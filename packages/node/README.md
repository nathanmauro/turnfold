# @nathanmauro/agentic-sdk-node

Node adapters for [agentic-sdk](https://github.com/nathanmauro/agentic-sdk): they find Claude
Code and Codex transcripts on disk, tail them as they grow, and fold them with
[`@nathanmauro/agentic-sdk-core`](https://www.npmjs.com/package/@nathanmauro/agentic-sdk-core).

```js
import { ClaudeTranscriptAdapter, CodexThreadAdapter } from '@nathanmauro/agentic-sdk-node';

const claude = new ClaudeTranscriptAdapter();

for (const row of claude.listSessions({ limit: 5 })) {
  console.log(row.title.text, row.cwd);
}
```

Both adapters implement `TranscriptSource`, the seam the `ae` verbs call. The package also
holds the infra authority behind `ae infra`: Terraform and OpenTofu plans, and applies and
reverts bound to a plan's hash and a confirmation. Node 24 or later. Apache-2.0.
