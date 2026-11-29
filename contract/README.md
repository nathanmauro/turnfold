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
union, a new method or op, a new rule. Nothing is removed or renamed, and no type, bound,
pattern, closed enum or closed union (`x-agentic-closed`) changes; a keyword that was not on a
node stays off it. A description may be reworded and never changes what a value means. A
definition marked `x-agentic-stability: experimental` is the exception: nothing produces it yet,
and it may change until the mark is dropped (the same goes for a row of `x-agentic.ops` that
carries the mark).

One revision is one file. Any change, a reworded description included, is a new revision with a
new digest. So: an equal digest means the server speaks exactly your file; otherwise compare
`hello.contract.revision`. A higher one only adds to what you know, and a lower one lacks what
your file added.

## Writing a client

1. **Validate with the profile.** The schema uses 14 keywords (`x-agentic.profile` lists them).
   A validator is about 150 lines; `kit/replay.py` has one. `vectors/validate.json` is how you
   know yours is right. The cases that catch a second implementation are in there on purpose: a
   boolean is not an integer, `1.0` is, string length counts code points, and `$` in a pattern is
   the end of the string, not the place before a final newline.
2. **Read tolerantly.** A response may carry properties, enum values and union members your
   schema file does not have. Drop the properties, read an unknown value of an open enum as its
   `x-agentic-unknown`, and treat a union member you cannot name as one you cannot act on.
   `vectors/read.json` pins this down.
3. **Branch on what is closed.** `error.phase` (did the request start? It does not say whether
   another try would work) and `result.outcome` (done, refused or failed). Everything else
   explains them and may grow. A refusal that carries `confirmToken` is a question: send the
   same ref again with the token. The token being there is the signal, not the reason.
4. **Send a ref back as it came.** `infra.status` and every done or refused result carry
   `actions`: what the server offers next. Pick one whose `availability.ok` is true and send
   its `effect.ref` back with `confirmToken` added when you are confirming and nothing else
   touched: keep it whole, unknown properties included, and never run the tolerant reader over
   it (`x-agentic-verbatim`; `vectors/read.json` has the case). To show what a ref is about,
   read a copy. A client that starts from `infra.status` writes no ref at all; one for a stack
   you name yourself you may still write: `target` and `op`, plus `stateVersion` for an op
   that mutates. A result without `actions` (a failed one never has them) offers nothing:
   read `infra.status`.
5. **Pin the digest.** `hello.contract.digest` is the sha256 of the schema file the server was
   built from. Compare it with the file you were written against.
6. **Run against `ae serve --stdio --grease`.** It adds a property named `x-grease-…` to every
   object in every response, at a different position each time. A client that passes its tests
   against a greased server will not break when the contract grows. No name in the contract
   starts with `x-grease-`, and a greased server accepts its own grease back inside a ref.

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

Transcripts are recorded, never written by hand: `node scripts/transcripts.mjs record`, from
the scenarios in that script. `node scripts/transcripts.mjs check` replays them.
