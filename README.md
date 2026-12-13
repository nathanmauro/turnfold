# turnfold

Read what coding agents did, from the transcripts they already write.

Claude Code and Codex each keep a transcript of every session on disk, in their own format.
`turnfold` folds both into one model (sessions, turns, the shell commands an agent ran and
what they printed) and serves it through one contract, `agentic/1`, which a client in any
language can speak. Nothing is sent anywhere: it reads local files, and it never writes to them.

```sh
npm install -g turnfold    # Node 24 or later

ae sessions --limit 5              # the most recently active sessions, both harnesses
ae commands <session> --failed     # the commands an agent ran that failed
ae explain <session> 3             # what command 3 was, where it ran, how risky it looks
ae copy-out <session> 3            # its whole output, to the clipboard
ae doctor --recent 25              # was every transcript line accounted for?
```

A session is named by its id, a unique prefix of one, or its `agent://` uri. Every verb takes
`--json`, and `--harness claude|codex` reads one harness.

## The contract

`ae serve --stdio` is a child process that speaks `agentic/1`: one JSON request per line on
stdin, one response per line on stdout.

```sh
printf '%s\n' '{"id":1,"method":"hello","params":{}}' \
  '{"id":2,"method":"sessions","params":{"limit":3,"harness":"codex"}}' | ae serve --stdio
```

The contract is one JSON Schema file, [`contract/agentic-1.schema.json`](contract/agentic-1.schema.json),
and `ae schema` prints it byte for byte. Revision 1 is frozen: a later revision only adds to it,
and `hello` reports the revision and digest a server speaks. [`contract/`](contract/README.md)
is a kit for writing a client from the schema alone: validation vectors, recorded conversations
with the real server, and a client in standard-library Python that replays them.

Without `--allow`, a server is read-only. The one family of writes it has, Terraform and
OpenTofu applies and reverts (`ae infra`), runs only on a plan the caller has read and confirmed
by its hash.

## Packages

| Package                           | What it is                                                                  |
| :-------------------------------- | :-------------------------------------------------------------------------- |
| [`@turnfold/core`](packages/core) | The model, the contract and the folds. Pure: no I/O.                        |
| [`@turnfold/node`](packages/node) | Discovery, tailing and folding of transcripts on disk; the infra authority. |
| [`turnfold`](packages/cli)        | `ae`, and `ae serve --stdio`.                                               |

```js
import { CodexThreadAdapter } from '@turnfold/node';

// ClaudeTranscriptAdapter reads Claude Code the same way.
const codex = new CodexThreadAdapter();
const [latest] = codex.listSessions({ limit: 1 });
const session = codex.loadSession(latest.uri);

for (const command of session.commands) {
  const { phase } = command.state;

  console.log(phase === 'settled' ? command.state.outcome : phase, command.command);
}
```

## What it reads

- **Claude Code**: `~/.claude/projects/**/*.jsonl` (and any `CLAUDE_CONFIG_DIR`), subagents
  included.
- **Codex**: `~/.codex/sessions/**/rollout-*.jsonl` (or `$CODEX_HOME`), subagent threads
  included. Compressed rollouts (`*.jsonl.zst`) are not read yet.

A transcript is read as it grows: a resident server folds only what was appended since its last
read. [`DESIGN.md`](DESIGN.md) has the model, every decision and what is known not to work.

## Before and after a trace

[Herd](https://github.com/nathanmauro/herd) shows which terminal sessions are still running.
Use turnfold to reconstruct what happened in a Claude Code or Codex session. To save why a
change was made and what to do next, see [Black Box](https://github.com/nathanmauro/black-box).

The [Agent Field Manual](https://github.com/nathanmauro/agent-field-manual) includes example
handoffs and checks you can use with any of these tools.

## Licence

Apache-2.0. See [LICENSE](LICENSE).
