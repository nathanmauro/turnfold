# @nathanmauro/agentlog-core

The model and the `agentic/1` contract of [agentlog](https://github.com/nathanmauro/agentlog),
and the folds that read Claude Code and Codex transcript lines into it. Pure: no file system,
no process, no network, so it runs anywhere JavaScript does.

- `@nathanmauro/agentlog-core`: the model (sessions, turns, commands, outputs), command views, shell
  parsing and risk, actions, display sanitising.
- `@nathanmauro/agentlog-core/fold`: `claudeFold` and `codexFold`, incremental folds over transcript lines.
- `@nathanmauro/agentlog-core/contract`: the JSON Schema, its generated types, a validator, and the
  compatibility gate between revisions.

To read transcripts from disk, use [`@nathanmauro/agentlog-node`](https://www.npmjs.com/package/@nathanmauro/agentlog-node).
Apache-2.0.
