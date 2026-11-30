# @turnfold/core

The model and the `agentic/1` contract of [turnfold](https://github.com/nathanmauro/turnfold),
and the folds that read Claude Code and Codex transcript lines into it. Pure: no file system,
no process, no network, so it runs anywhere JavaScript does.

- `@turnfold/core`: the model (sessions, turns, commands, outputs), command views, shell
  parsing and risk, actions, display sanitising.
- `@turnfold/core/fold`: `claudeFold` and `codexFold`, incremental folds over transcript lines.
- `@turnfold/core/contract`: the JSON Schema, its generated types, a validator, and the
  compatibility gate between revisions.

To read transcripts from disk, use [`@turnfold/node`](https://www.npmjs.com/package/@turnfold/node).
Apache-2.0.
