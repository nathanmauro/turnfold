import { createAuthority } from '../../dist/index.js';
import { fakeProvider } from './fake-provider.mjs';

// Runs one execute() in its own process so tests can race writers and crash one mid-apply.
const input = JSON.parse(process.argv[2]);

const authority = createAuthority({
  stateDir: input.stateDir,
  providers: {
    fake: fakeProvider({
      liveDir: input.liveDir,
      metaDir: input.metaDir,
      crashAfterApply: input.crashAfterApply === true,
      isolatedApplyRelease: input.isolatedApplyRelease ?? null,
      planRelease: input.planRelease ?? null,
    }),
  },
});

const result = await authority.execute(input.ref);

process.stdout.write(`${JSON.stringify(result)}\n`);
