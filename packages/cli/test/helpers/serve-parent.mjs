import { spawn } from 'node:child_process';
import { SERVE_CHILD } from './serve-client.mjs';

// A parent that can be killed without the server's pipes noticing. It gives the server its
// own stdout and stderr, and a stdin whose write end is also held by a third process (the
// "holder"). When this parent dies, the server sees no end of input and no failed write:
// the only thing that changes is its parent pid.
const server = spawn(process.execPath, [SERVE_CHILD, ...process.argv.slice(2)], {
  stdio: ['pipe', 'inherit', 'inherit'],
});

const holder = spawn(process.execPath, ['-e', 'setTimeout(() => undefined, 30000)'], {
  stdio: ['ignore', 'ignore', 'ignore', server.stdin],
});

// The test kills the holder by pid when it is done.
process.stderr.write(`${JSON.stringify({ holderPid: holder.pid })}\n`);

process.stdin.pipe(server.stdin);
