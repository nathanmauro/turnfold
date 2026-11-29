# @agentic-sdk/core

The model and the `agentic/1` contract of [agentic-sdk](https://github.com/nathanmauro/agentic-sdk),
and the folds that read Claude Code and Codex transcript lines into it. Pure: no file system,
no process, no network, so it runs anywhere JavaScript does.

- `@agentic-sdk/core`: the model (sessions, turns, commands, outputs), command views, shell
  parsing and risk, actions, display sanitising.
- `@agentic-sdk/core/fold`: `claudeFold` and `codexFold`, incremental folds over transcript lines.
- `@agentic-sdk/core/contract`: the JSON Schema, its generated types, a validator, and the
  compatibility gate between revisions.

To read transcripts from disk, use [`@agentic-sdk/node`](https://www.npmjs.com/package/@agentic-sdk/node).
Apache-2.0.
