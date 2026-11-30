# @nathanmauro/agentlog-node

Node adapters for [agentlog](https://github.com/nathanmauro/agentlog): they find Claude
Code and Codex transcripts on disk, tail them as they grow, and fold them with
[`@nathanmauro/agentlog-core`](https://www.npmjs.com/package/@nathanmauro/agentlog-core).

```js
import { ClaudeTranscriptAdapter, CodexThreadAdapter } from '@nathanmauro/agentlog-node';

const claude = new ClaudeTranscriptAdapter();

for (const row of claude.listSessions({ limit: 5 })) {
  console.log(row.title.text, row.cwd);
}
```

Both adapters implement `TranscriptSource`, the seam the `ae` verbs call. The package also
holds the infra authority behind `ae infra`: Terraform and OpenTofu plans, and applies and
reverts bound to a plan's hash and a confirmation. Node 24 or later. Apache-2.0.
