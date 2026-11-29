import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  InfraProviderError,
  canonicalJson,
  fingerprintChange,
  runIsolated,
} from '../../dist/index.js';

const APPLY_CHILD = fileURLToPath(new URL('./fake-apply-child.mjs', import.meta.url));

/**
 * A file-backed InfraProvider for tests. The spec is `spec.json` ({ files: { name: content } })
 * and the "infrastructure" is a directory of files. It is file-backed, not in-memory, so that
 * several processes can race on it and a child can crash mid-apply.
 */

export function readLive(liveDir) {
  const live = {};

  if (!existsSync(liveDir)) {
    return live;
  }

  for (const name of readdirSync(liveDir).sort()) {
    live[name] = readFileSync(join(liveDir, name), 'utf8');
  }

  return live;
}

export function applyCount(metaDir) {
  const log = join(metaDir, 'applies.log');

  if (!existsSync(log)) {
    return 0;
  }

  return readFileSync(log, 'utf8').split('\n').filter(Boolean).length;
}

export function writeSpec(specRoot, files) {
  mkdirSync(specRoot, { recursive: true });
  writeFileSync(join(specRoot, 'spec.json'), `${JSON.stringify({ files }, null, 2)}\n`);
}

/** What the provider did, in order: one JSON object per line of `events.log`. */
export function readEvents(metaDir) {
  const log = join(metaDir, 'events.log');

  if (!existsSync(log)) {
    return [];
  }

  return readFileSync(log, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

/** Resolves true when `signal` aborts first, false when `ms` passes first. */
function sleepUnless(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve(true);

      return;
    }

    if (ms <= 0) {
      resolve(false);

      return;
    }

    const onAbort = () => {
      clearTimeout(timer);
      resolve(true);
    };

    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve(false);
    }, ms);

    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function fakeProvider({
  liveDir,
  metaDir,
  crashAfterApply = false,
  failOn = null,
  onPlan = null,
  planDelayMs = 0,
  applyDelayMs = 0,
  // When set, the apply runs in its own process, the way a real provider binary does, and
  // changes nothing until this file exists.
  isolatedApplyRelease = null,
  // When set, every plan stays open until this file exists, so a test can hold the plans of
  // several processes open at once.
  planRelease = null,
}) {
  mkdirSync(liveDir, { recursive: true });
  mkdirSync(metaDir, { recursive: true });

  // How many plans and applies this provider is inside right now. A correct authority
  // never lets it pass 1 for one stack in one process.
  let active = 0;

  const note = (event) => {
    appendFileSync(
      join(metaDir, 'events.log'),
      `${JSON.stringify({ event, pid: process.pid, active })}\n`
    );
  };

  return {
    id: 'fake',

    async specFiles(specRoot) {
      const path = join(specRoot, 'spec.json');

      return existsSync(path) ? [{ path: 'spec.json', bytes: readFileSync(path) }] : [];
    },

    // With `spec`, those files are planned in place of the ones under `specRoot`, which is
    // not written to: the way the authority plans an earlier revision.
    async plan(specRoot, cancel, spec) {
      active += 1;
      note('plan-start');

      while (planRelease && !existsSync(planRelease) && !cancel?.aborted) {
        await sleepUnless(10, cancel);
      }

      // A function lets a test hold one plan open without slowing every other plan down.
      const delayMs = typeof planDelayMs === 'function' ? planDelayMs() : planDelayMs;
      const wasCancelled = await sleepUnless(delayMs, cancel);

      active -= 1;

      if (wasCancelled) {
        note('plan-cancelled');

        throw new InfraProviderError('the plan was cancelled');
      }

      note('plan-end');

      const planned = spec?.find((file) => file.path === 'spec.json')?.bytes;
      const specJson = planned ?? readFileSync(join(specRoot, 'spec.json'));
      const desired = JSON.parse(Buffer.from(specJson).toString('utf8')).files;
      const observed = readLive(liveDir);
      const names = [...new Set([...Object.keys(desired), ...Object.keys(observed)])].sort();
      const changes = [];

      for (const name of names) {
        const before = observed[name];
        const after = desired[name];

        if (before === after) {
          continue;
        }

        const actions =
          before === undefined ? ['create'] : after === undefined ? ['delete'] : ['update'];

        changes.push({
          address: `file.${name}`,
          actions,
          fingerprint: fingerprintChange({
            name,
            actions,
            before: before ?? null,
            after: after ?? null,
          }),
        });
      }

      if (onPlan) {
        onPlan();
      }

      return { changes, handle: { observed: canonicalJson(observed), desired } };
    },

    async apply(handle, ctx) {
      // The provider contract: apply exactly the planned change set, or fail.
      if (canonicalJson(readLive(liveDir)) !== handle.observed) {
        return { ok: false, log: 'live state moved since the plan' };
      }

      appendFileSync(join(metaDir, 'applies.log'), `${process.pid}\n`);

      if (isolatedApplyRelease) {
        const input = {
          liveDir,
          observed: JSON.parse(handle.observed),
          desired: handle.desired,
          releaseFile: isolatedApplyRelease,
        };

        note('apply-start');

        const ran = await runIsolated(process.execPath, [APPLY_CHILD, JSON.stringify(input)], {
          env: process.env,
          interrupt: ctx?.interrupt,
          onChild: ctx?.onChild,
        });

        note(ran.code === 0 ? 'apply-end' : 'apply-interrupted');

        return { ok: ran.code === 0, log: ran.code === 0 ? 'applied' : `exit ${ran.code}` };
      }

      active += 1;
      note('apply-start');

      // The delay stands for the work before the provider's first safe point.
      const wasInterrupted = await sleepUnless(applyDelayMs, ctx?.interrupt);

      active -= 1;

      if (wasInterrupted) {
        note('apply-interrupted');

        return { ok: false, log: 'interrupted before any resource changed' };
      }

      note('apply-end');

      const observed = JSON.parse(handle.observed);

      for (const name of Object.keys(observed)) {
        if (handle.desired[name] === undefined) {
          rmSync(join(liveDir, name));
        }
      }

      for (const [name, content] of Object.entries(handle.desired)) {
        if (name === failOn) {
          return { ok: false, log: `could not create file.${name}` };
        }

        writeFileSync(join(liveDir, name), content);
      }

      if (crashAfterApply) {
        // Dies after changing live state and before the authority can record an outcome.
        process.exit(0);
      }

      return { ok: true, log: 'applied' };
    },

    async discard() {},
  };
}
