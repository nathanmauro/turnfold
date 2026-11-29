# Changelog

## 0.1.0 (unreleased)

The first release. Contract `agentic/1`, revision 1, digest `sha256:d9114f2b`.

- `@nathanmauro/agentic-sdk-core`: the session, turn and command model; folds for Claude Code
  transcripts and Codex rollouts; command views, shell parsing and risk; the `agentic/1` JSON
  Schema, its types, a validator and the compatibility gate.
- `@nathanmauro/agentic-sdk-node`: discovery and incremental tailing of transcripts on disk, the
  `TranscriptSource` seam with an adapter for each harness, and the infra authority (Terraform
  and OpenTofu plans; applies and reverts bound to a confirmed plan hash).
- `@nathanmauro/agentic-sdk-cli`: `ae sessions`, `commands`, `copy-cmd`, `copy-out`, `explain`,
  `doctor`, `schema`, `infra`, and `ae serve --stdio`.
