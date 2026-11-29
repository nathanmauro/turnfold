import { renameSync, writeFileSync } from 'node:fs';
import { createAuthority } from '../../../node/dist/index.js';
import { fakeProvider } from '../../../node/test/helpers/fake-provider.mjs';
import { runServeCli } from '../../dist/cli.js';

// `ae serve` as a real process, with a fake provider so a test can hold a plan or an apply
// open while it closes pipes and sends signals. Arguments are the `ae serve` arguments.
const world = JSON.parse(process.env.SERVE_WORLD);

const authority = createAuthority({
  stateDir: world.stateDir,
  surface: 'serve-stdio',
  providers: {
    fake: fakeProvider({
      liveDir: world.liveDir,
      metaDir: world.metaDir,
      planDelayMs: world.planDelayMs ?? 0,
      applyDelayMs: world.applyDelayMs ?? 0,
    }),
  },
});

const io = {
  stdout: (text) => process.stdout.write(text),
  stderr: (text) => process.stderr.write(text),
};

// argv is `node serve-child.mjs serve <args>`, the shape of the real `ae serve <args>`.
const code = await runServeCli(process.argv.slice(3), io, { authority });

// A grandchild's exit code is invisible to the test, so it is also left on disk.
if (world.exitFile) {
  writeFileSync(`${world.exitFile}.tmp`, String(code));
  renameSync(`${world.exitFile}.tmp`, world.exitFile);
}

process.exit(code);
