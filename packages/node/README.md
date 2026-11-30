# @turnfold/node

Node adapters for [turnfold](https://github.com/nathanmauro/turnfold): they find Claude
Code and Codex transcripts on disk, tail them as they grow, and fold them with
[`@turnfold/core`](https://www.npmjs.com/package/@turnfold/core).

```js
import { ClaudeTranscriptAdapter, CodexThreadAdapter } from '@turnfold/node';

const claude = new ClaudeTranscriptAdapter();

for (const row of claude.listSessions({ limit: 5 })) {
  console.log(row.title.text, row.cwd);
}
```

Both adapters implement `TranscriptSource`, the seam the `ae` verbs call. The package also
holds the infra authority behind `ae infra`: Terraform and OpenTofu plans, and applies and
reverts bound to a plan's hash and a confirmation. Node 24 or later. Apache-2.0.
