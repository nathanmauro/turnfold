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
no server produces yet: it may change until the mark is dropped. `unstable` (`Diagnostics`) is a
shape servers do produce and whose contents are never promised. A reader checks a value of
either for its JSON type and, in a union, its discriminator, may show it, and acts on nothing
inside it; those two things stay as they are even while the rest changes. A row of
`x-agentic.ops` that carries the experimental mark is as unpromised as its op.

One revision is one file, byte for byte. Any difference, the order of two keys or a line ending
included, is a new revision with a new digest (`.gitattributes` keeps git from converting this
directory). So: an equal digest means the server speaks exactly your file; otherwise compare
`hello.contract.revision`. A higher one only adds to what you know, and a lower one lacks what
your file added.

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
   same ref again with the token, and that is the whole of the next request, for a revert as
   for an apply. The token being there is the signal, not the reason. From revision 2 the
   refusal names the plan it is about in `planHash`, and the token is bound to that plan. If
   the plan itself was left out to fit a line (`dataOmitted`), read it with an `infra_plan`
   (naming `targetRevision` when the refusal was of a revert) and confirm only when the two
   hashes are equal.
4. **Send a ref back as it came.** `infra.status` and every done or refused result carry
   `actions`: what the server offers next. Pick one whose `availability.ok` is true and send
   its `effect.ref` back, with `confirmToken` added when you are confirming and nothing else
   touched. "As it came" is the JSON value: key order and how a number is spelled do not
   count, every property does, the ones your file does not name included. In a language that
   decodes into structs, hold a ref as raw JSON (`json.RawMessage`, `serde_json::Value`,
   `JsonNode`), never as a struct, and never run the tolerant reader over the one you send
   (`x-agentic-verbatim`; `vectors/read.json` has the case). To show what a ref is about, read
   a copy. The server holds you to it: a ref it issued carries a `seal`, and one that comes
   back with anything but the token changed is `bad_params` before any gate hears of it. The
   seal is not a secret and grants nothing. It catches a ref that lost something on the way,
   which would otherwise be a valid request for something broader.
5. **Or write the ref yourself, from nothing.** A client that starts from `infra.status`
   writes no ref at all. For a stack you name yourself you may write one: `target` and `op`,
   plus `stateVersion` for a mutating op on a stack, and no `seal`. Never build one from the
   parts of a ref you were issued: after `stale_state`, read `infra.status` and take the ref
   it offers. A result without `actions` (a failed one never has them) offers nothing and
   rules nothing out: read `infra.status`.
6. **Name things the way the server did.** A session is its `uri`, an id or an id prefix, and
   a subagent's session is its `uri` and nothing else. A command is an index, `=` followed by
   its id, an id, or an id prefix. Send an id you were handed as `=<id>`: it is exact, and text
   that is all digits is always an index. An index counts within the session that ran the command
   (`command.sessionUri`), every branch included and its subagents left out, so it does not
   move when a list is filtered or grows; send it with that session, not with the one you
   listed. A `BlobHandle` is read with `output`: `session` is its `sessionUri`, `command` is
   `=` and its `itemId`, `stream` is its `part`. Compare a uri or send it back; never build one.
7. **Take "not known" at its word.** A token count of `null` is not zero, an absent `usage`
   means the harness reports none, and `atMs`, `pid` and `pidStart` can be `null`. Every string
   is well-formed Unicode, a preview is never cut inside a surrogate pair, and a `...Units`
   field counts UTF-16 code units of the text as sent: a size to show, never an offset.
8. **Pin the digest.** `hello.contract.digest` is the sha256 of the bytes of the schema file
   the server was built from. Compare it with the file you were written against.
9. **Run against `ae serve --stdio --grease`.** It adds a property named `x-grease-…` to every
   object whose properties the contract lists, at a different position each time (a map is
   left alone: its keys are data). A client that passes its tests against a greased server
   will not break when the contract grows. It also seals each ref over the grease inside it,
   so a client that decodes a ref into the fields it knows and encodes it again is told
   `bad_params` on the spot. No name and no value in the contract starts with `x-grease-`, and
   a greased server accepts grease inside a ref and nowhere else. It also adds to every list of actions one that
   cannot be taken, whose id and effect kind start with `x-grease-`: pick an action by its
   id, never by its place in the list, and give a switch on effect kind a default.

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
