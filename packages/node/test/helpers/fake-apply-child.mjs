import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// The provider process of an isolated fake apply. It holds the apply open until the test
// creates `releaseFile`, so a test can kill the writer first and watch this finish alone.
const { liveDir, observed, desired, releaseFile } = JSON.parse(process.argv[2]);

// An interrupt is a request to stop at a safe point; before the release nothing has changed.
process.on('SIGINT', () => process.exit(130));

while (!existsSync(releaseFile)) {
  await new Promise((resolve) => setTimeout(resolve, 10));
}

for (const name of Object.keys(observed)) {
  if (desired[name] === undefined) {
    rmSync(join(liveDir, name));
  }
}

for (const [name, content] of Object.entries(desired)) {
  writeFileSync(join(liveDir, name), content);
}
