import { spawn } from 'node:child_process';
import { SERVE_CHILD } from './serve-client.mjs';

// A parent that can be killed without the server's stdin noticing: its write end is also
// held by a third process (the "holder"), so the server sees no end of input when this
// parent dies. The only thing that is sure to change is its parent pid.
//
// By default the server writes straight to this parent's own stdout and stderr, which
// outlive it. With SERVE_PARENT_PIPES=own they are pipes only this parent reads, as a
// supervisor that captures its child's output would have: they die with it, and every
// diagnostic the server writes afterwards fails.
const ownPipes = process.env.SERVE_PARENT_PIPES === 'own';

const server = spawn(process.execPath, [SERVE_CHILD, ...process.argv.slice(2)], {
  stdio: ['pipe', ownPipes ? 'pipe' : 'inherit', ownPipes ? 'pipe' : 'inherit'],
});

if (ownPipes) {
  server.stdout.pipe(process.stdout);
  server.stderr.resume();
}

const holder = spawn(process.execPath, ['-e', 'setTimeout(() => undefined, 30000)'], {
  stdio: ['ignore', 'ignore', 'ignore', server.stdin],
});

// The test kills the holder by pid when it is done.
process.stderr.write(`${JSON.stringify({ holderPid: holder.pid, serverPid: server.pid })}\n`);

process.stdin.pipe(server.stdin);
