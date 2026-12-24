# Changelog

## 0.1.3

No change in behaviour. A comment in `@turnfold/node` now uses a neutral folder name as its
example. Contract, digest and schema ids are unchanged.

## 0.1.2 (2026-11-29)

Renamed again, for good; nothing else changed. The CLI is `turnfold` (`npx turnfold`, binary
`ae`), the libraries are `@turnfold/core` and `@turnfold/node`, and the repo is
github.com/nathanmauro/turnfold. The 0.1.0 and 0.1.1 packages under `@nathanmauro` are
deprecated in favour of these. Contract, digest and schema ids are unchanged.

## 0.1.1 (2026-11-29)

Renamed; nothing else changed. The CLI is now `@nathanmauro/agentlog`
(`npx @nathanmauro/agentlog`, binary `ae`), the libraries are `@nathanmauro/agentlog-core` and
`@nathanmauro/agentlog-node`, and the repo is github.com/nathanmauro/agentlog. The 0.1.0
packages under `@nathanmauro/agentic-sdk-*` are deprecated in favour of these. Contract `agentic/1`, revision 1, digest `sha256:d9114f2b`, and
the `urn:agentic-sdk:` schema ids are unchanged.

## 0.1.0 (2026-11-29)

The first release. Contract `agentic/1`, revision 1, digest `sha256:d9114f2b`.

- `@nathanmauro/agentic-sdk-core`: the session, turn and command model; folds for Claude Code
  transcripts and Codex rollouts; command views, shell parsing and risk; the `agentic/1` JSON
  Schema, its types, a validator and the compatibility gate.
- `@nathanmauro/agentic-sdk-node`: discovery and incremental tailing of transcripts on disk, the
  `TranscriptSource` seam with an adapter for each harness, and the infra authority (Terraform
  and OpenTofu plans; applies and reverts bound to a confirmed plan hash).
- `@nathanmauro/agentic-sdk-cli`: `ae sessions`, `commands`, `copy-cmd`, `copy-out`, `explain`,
  `doctor`, `schema`, `infra`, and `ae serve --stdio`.
