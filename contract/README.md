# The agentic/1 contract kit

Everything a client of `ae serve --stdio` or `ae <verb> --json` needs, for any language. Nothing
in this directory depends on the TypeScript packages, and the Python client in `kit/` is written
from these files alone to prove it.

| Path                    | What it is                                                                |
| :---------------------- | :------------------------------------------------------------------------ |
| `agentic-1.schema.json` | The contract. One JSON Schema file, hand-kept; the code is held to it.    |
| `frozen/`               | Every frozen revision, byte for byte. The schema only ever adds to these. |
| `vectors/validate.json` | Values, and whether a tolerant client and a strict server accept them.    |
| `vectors/read.json`     | Values from a newer server, and what a client of this schema reads.       |
| `transcripts/*.ndjson`  | Conversations recorded from the real binary, replayable against a server. |
| `transcripts/fixture/`  | The files those conversations are about.                                  |
| `kit/replay.py`         | A client in Python, standard library only. Runs all of the above.         |

```sh
python3 contract/kit/replay.py --ae "node packages/cli/dist/cli.js"             # exact
python3 contract/kit/replay.py --ae "node packages/cli/dist/cli.js" --grease 7  # as a client reads
```

## What may change

Revision 1 is frozen. A later revision is the one before it plus additions: a new definition, a
new optional property, a new value of an open enum (`x-agentic-known`), a new member of an open
union, a new method, document or op, a new rule. Nothing is removed or renamed, and no type,
bound, pattern, closed enum or closed union (`x-agentic-closed`) changes; a keyword that was not
on a node stays off it.

A description is frozen like any other key. It is where the contract says what a value means,
in what order things come and how they are counted, and nothing else could tell "oldest first"
from "newest first", so no description is ever reworded, not even to fix a typo. What only
explains is in this file, which may change.

Two marks take a definition out of the promise. `x-agentic-stability: experimental` is a shape
that may still change until the mark is dropped (`ae` produces none of them, and its tests hold
it to that). `unstable` (`Diagnostics`) is a shape servers do produce and whose contents are
never promised. A reader checks a value of
either for its JSON type and, in a union, its discriminator, may show it, and acts on nothing
inside it; those two things stay as they are even while the rest changes. A row of
`x-agentic.ops` that carries the experimental mark is as unpromised as its op. You never write
a value of such a shape. If a server issues a ref with one inside, it goes back with the ref
like everything else in it.

One revision is one file, byte for byte. Any difference, the order of two keys or a line ending
included, is a new revision with a new digest (`.gitattributes` keeps git from converting this
directory). So: an equal digest means the server speaks exactly your file; otherwise compare
`hello.contract.revision`. A higher one only adds to what you know (shapes your file marks
experimental apart), and a lower one lacks what your file added. An equal revision with another
digest is a build from a file that was never frozen: read it as you would a newer one, and
do not pin it.

Rules and profile lines are only ever added at the end, so a rule keeps its number. Where the
file leaves something unsaid, a later rule may say it; it never contradicts what is there.

## Writing a client

1. **Validate with the profile.** The schema uses 15 keywords (`x-agentic.profile` lists them);
   one of them, `description`, a validator skips. A validator is about 150 lines;
   `kit/replay.py` has one. `vectors/validate.json` is how you know yours is right. The cases
   that catch a second implementation are in there on purpose: a boolean is not an integer,
   `1.0` is, string length counts code points, and `$` in a pattern is the end of the string,
   not the place before a final newline. Two kinds of value a client checks for their JSON type
   and no further: one marked `x-agentic-verbatim` (a ref, which you send back and do not
   judge), and one of an experimental or unstable shape (in a union, its discriminator too).
2. **Read tolerantly.** A response may carry properties, enum values and union members your
   schema file does not have. Drop the properties. Read an unknown value of an open enum as
   its `x-agentic-unknown`; where that is `null` there is no stand-in, so keep the string as it
   came and show it (a refusal reason, an error code, a failure reason: all three are carried,
   because replacing one would hide what the server said). Treat a union member you cannot
   name, or one your file marks experimental, as one you cannot act on. `vectors/read.json`
   pins this down.
3. **Branch on what is closed.** `error.phase` (did the request start? It does not say whether
   another try would work) and `result.outcome` (done, refused or failed). Everything else
   explains them and may grow. A refusal that carries `confirmToken` is a question: send the
   ref again with the token (the ref that was refused, or the one the refusal offers in its
   place), and that is the whole of the next request, for a revert as for an apply. The token
   being there is the signal, not the reason. The refusal names the plan it is about in
   `planHash`, and the token is bound to that plan: add it only when that hash is the hash of
   the plan you read and decided on. A question about any other plan, such as the one that
   follows a `plan_drifted`, is a new offer, and is shown again before it is sent. A token is
   good once, for a limited time (ten minutes in `ae`), and only while the stack is at the
   `stateVersion` it was issued at; it is bound to the stack, the op, the plan, that version
   and, for a revert, the target revision. Nothing else ends it. Reads (`infra.status`,
   `infra_plan`, `infra_drift`) never spend one or end one, and asking again issues another
   token and leaves the first one good (`ae` keeps up to 32 for a stack and drops the oldest
   first). A token belongs to the authority, not to the connection: another process may
   send it, as `ae infra apply` with `--confirm` does. One the authority does not accept is
   treated as absent, so the answer is the question again: a person is shown the plan again,
   and a client with nobody watching stops the second time. It counts questions by intent,
   what it set out to do on that stack, and not by ref, so a question that comes back on the
   ref a refusal offered counts as the second.
   A refusal whose plan was left out to fit a line (`dataOmitted`) carries no token: nobody
   confirms a plan that could not be shown. Run the op where it can be (`ae infra apply` on
   the server's machine prints the whole plan). `plan_drifted` is never a question either.
4. **Send a ref back as it came.** `infra.status` and a done or refused result may carry `actions`:
   what the server offers next (`ae` always sends them, unless a result was too large for the line).
   Pick one whose `availability.ok` is true and send its `effect.ref` back, with `confirmToken`
   added when you are confirming and nothing else touched. "As it came" is the JSON value a parser
   yields: key order, white space and how a number or a string is spelled do not count, every
   property does, the ones your file does not name included. In a language that decodes into
   structs, hold a ref as raw JSON (`json.RawMessage`, `serde_json::Value`, `JsonNode`), never as a
   struct, and never run the tolerant reader over the one you send (`x-agentic-verbatim`;
   `vectors/read.json` has the case). To show what a ref is about, or to decide whether to send it,
   read its `target` and `op` from a copy. The server holds you to it: every ref it issues carries a
   `seal`, and one that comes back with anything but the token changed is `bad_params` before any
   gate hears of it. The seal is not a secret and grants nothing. It catches a ref that lost
   something on the way. A sealed ref is good on the connection that issued it; if a server does not
   know a seal (you kept the ref across a restart or an upgrade), that is `bad_params` too, and the
   remedy is to read again and take the ref offered then. One more thing protects a client that
   drops the seal along with everything else it has no field for: no revision will ever add to a ref
   a property that changes what it asks for, narrower or wider. Another request is a new op or a new
   kind of target, and a ref with one of those cannot be cut down into a valid request for something
   else. That is also why `target` and `op` are enough to decide on. An invoke effect's `cliArgv` is
   the same request for a surface that can only spawn: element 0 is `ae`, and the confirmation is
   that argv with `--confirm` and the token added at the end.
5. **Or write the ref yourself, from nothing.** A client that takes only what `infra.status` and
   each result offer writes no ref at all. For anything they do not offer (a revert to a revision
   you choose, a plan of one) you write one: `target` and `op`, plus `stateVersion` for a mutating
   op on a stack, and no `seal`. It may also carry `actionId`, `subject` and `argsHash`: a server
   refuses one whose `actionId` is not the op's as `unsupported`, and ignores the other two. Never
   build one from the parts of a ref you were issued. After `stale_state`, read `infra.status`: the
   stack moved, so what it offers now is a new offer. A revert in it may go to another revision than
   the one you were about to send, and an apply is not there at all (plan again). Show a person the
   new offer before sending it. A result without `actions` (a failed one never has them) offers
   nothing and rules nothing out: read `infra.status`, which always arrives. When a ledger is too
   long for a line the server leaves out the oldest sequences (the first `seq` is then above 1) and
   the `changes` of the ones it keeps, never the latest sequence.
6. **Name things the way the server did.** A session is its `uri`, an id (`nativeId`) or an
   id prefix, and a subagent's session is its `uri` and nothing else. A command is an index,
   `=` followed by its id, an id, or an id prefix. Send an id you were handed as `=<id>`: it
   is exact, and text made only of the digits `0` to `9` is always an index. An id is unique
   within its session and no further: two subagents can each have run a command with the
   same id, and from the session that started them that id then names neither (`not_found`),
   so send a command's id or index with the session that ran it (`command.sessionUri`), not
   with the one you listed. An index counts within that session, every branch included and
   its subagents left out, so it does not move when a list is filtered, and it holds for as
   long as the harness only appends to the transcript. A `BlobHandle` is read with `output`:
   `session` is its `sessionUri`, `command` is `=` and its `itemId`, `stream` is its `part`
   (a part `output` has no stream for, such as `raw`, `diff` or `image`, is `bad_params`; no
   server sends one yet). To read output with its terminal escapes kept, send `raw: true`
   with the stream. Compare a uri or send it back; never build one. A uri has room for four
   levels of subagent; `ae` names every subagent of a Claude session directly under that
   session, however deep it ran, and `lineage.parent` says what started it.
7. **Take "not known" at its word.** A token count of `null` is not zero, an absent `usage`
   means the harness reports none, and `atMs`, `pid` and `pidStart` can be `null`. Compare a
   `pidStart` only with another hello's: it tells one process from a later one with the same
   pid, and it is no reason to signal `pid`. Every string is well-formed Unicode, a preview is
   never cut inside a surrogate pair, and a `...Units` field counts UTF-16 code units of the
   text as sent: a size to show, never an offset. The text a person decides on (a plan
   change's `address` and `summary`, `irreversible`, an action's `label`, and the `detail` of a
   refusal, a failed result and a revision) carries no control or bidi character but, in a
   `detail`, line feed and tab. Nothing else is cleaned: a command, a `present_text` text and a
   copy's `inline` are as the agent wrote them, so sanitise them before a terminal shows them.
8. **Pin the digest.** `hello.contract.digest` is the sha256 of the bytes of the schema file
   the server was built from. Compare it with the file you were written against. A `hello`
   that names a schema the server does not speak is `unsupported_schema` and does not count
   as the first, so you may name another next. `ae` speaks only `agentic/1`, and its error
   does not list what it speaks.
9. **Frame lines exactly.** UTF-8, no byte order mark, one line feed at the end of each
   line. A carriage return before it is tolerated as white space, and a blank line is
   skipped. A line that holds a JSON object with a usable id is a request, and whatever else
   is wrong with it comes back as an error with that id. Anything else (bytes that are not
   UTF-8, text that is not JSON, an array, an id of the wrong type or still in use, a string
   id with an escaped surrogate standing alone, a `jsonrpc` member, one member name twice in
   one object at any depth) ends the connection with one `id: null` line. Names are compared
   as they decode, so `"a"` and `"\u0061"` are one name. An integer id comes back as an
   optional minus sign and digits: `7.0` and `7` are one id, and `-0` comes back as `0`. Both
   byte limits in `hello.limits` count a line without its line feed. You may send a request
   before the last one is answered. Answers come in any order and carry their ids. Executes
   that name one stack run one after another in the order sent, and a second change of a
   stack while one is running or waiting is refused `owned_elsewhere`; `infra.status` does not
   wait for them, so read it after the answer you want it to reflect.
10. **Run against `ae serve --stdio --grease`.** It adds a property named `x-grease-…` to every
    object whose properties the contract lists, at a different position each time (a map is
    left alone: its keys are data). A client that passes its tests against a greased server
    will not break when the contract grows. It also seals each ref over the grease inside it,
    and remembers the refs it issued, so a client that decodes a ref into the fields it knows
    and encodes it again is told `bad_params` on the spot, whether or not it kept the seal. No name and no value in the contract starts with `x-grease-`, and
    a greased server accepts grease inside a ref and nowhere else. It also adds to every list of actions one that
    cannot be taken, whose id and effect kind start with `x-grease-`: find an action by its
    id, never by its place in the list, check it by its op, and give a switch on effect kind
    a default.

## The transcript format

NDJSON. The first line is a header; every other line is one step, and steps happen in order.

```json
{
  "transcript": "agentic/1",
  "name": "…",
  "about": "…",
  "requires": ["terraform"],
  "setup": [["infra", "init", "…"]],
  "args": ["--root", "@ROOT@/claude"],
  "env": { "AGENTIC_STATE_DIR": "@ROOT@/state" }
}
```

Before a replay, copy `transcripts/fixture/` to a fresh directory and replace `@ROOT@` with that
directory's real path in every file, in the header, and in every expected response. `requires`
names tools the transcript needs on the `PATH` (skip it when one is missing); `setup` lists
`ae` invocations to run first; `args` and `env` are for `ae serve --stdio`.

| Step                                          | Meaning                                                                                                                                                    |
| :-------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `{"send": {…}, "use": {pointer: name}}`       | Write the object as one line. First set each JSON Pointer in `use` to a copy of the value captured under that name, shortest pointer first.                |
| `{"sendText": "…"}`                           | Write the text as it is. For lines that are not requests.                                                                                                  |
| `{"sendHex": "…"}`                            | Write these bytes. For input that is not UTF-8.                                                                                                            |
| `{"write": "path", "text": "…"}`              | Write a file under the fixture root, as an engineer's edit would.                                                                                          |
| `{"close": true}`                             | Close the server's stdin.                                                                                                                                  |
| `{"recv": {…}, "ignore": […], "capture": {}}` | Read the next line. It equals `recv` once every pointer in `ignore` is removed from both (an array element is set to null, so the rest keep their places). |
| `{"exit": n}`                                 | The server writes nothing more and exits with this status.                                                                                                 |

Every `send` and `recv` is a line that crossed the pipe when the transcript was recorded, so the
values behind an `ignore` or a `use` are real ones: a pid, a plan hash, a confirm token.
`capture` maps a name to a JSON Pointer into the response just read, and what it keeps is a
copy of the value as it arrived: a captured ref goes back whole, whatever was ignored in it.

Replaying against a greased server, first drop from every list the actions whose id and
effect kind start with `x-grease-` (pointers count places in the list as recorded). Then
compare as a client reads: run the tolerant reader over both lines, reading a copy of each ref, and take the `seal` off the refs before comparing. A
greased server seals over its grease, so its seals are not the recorded ones. What is sent
back is still the ref as it arrived, seal and grease and all.

Transcripts are recorded, never written by hand: `node scripts/transcripts.mjs record`, from
the scenarios in that script. `node scripts/transcripts.mjs check` replays them.
