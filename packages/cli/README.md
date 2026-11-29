# @nathanmauro/agentic-sdk-cli

`ae`, the command line of [agentic-sdk](https://github.com/nathanmauro/agentic-sdk): list the
sessions of Claude Code and Codex, the shell commands their agents ran, and what those commands
printed, from the transcripts on disk.

```sh
npm install -g @nathanmauro/agentic-sdk-cli

ae sessions --limit 5
ae commands <session> --failed
ae explain <session> 3
ae serve --stdio          # the agentic/1 contract, NDJSON over stdin and stdout
ae schema                 # the contract's JSON Schema
```

`ae --help` lists every verb. Node 24 or later. Apache-2.0.
