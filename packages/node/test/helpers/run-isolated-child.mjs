import { runIsolated } from '../../dist/index.js';

// A writer that starts a provider and is then killed by the test. Prints the provider's pid
// so the test can watch it finish on its own.
const [script] = process.argv.slice(2);

await runIsolated(process.execPath, ['-e', script], {
  env: process.env,
  onChild: (pid) => process.stdout.write(`${pid}\n`),
});
