import assert from 'node:assert/strict';
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { claudeFold } from '@nathanmauro/agentic-sdk-core/fold';
import { ClaudeTranscriptAdapter, TailCursorCache, foldFileIncremental } from '../dist/index.js';

/**
 * A resident process keeps fold cursors between reads. That is only allowed to change how
 * long a read takes (Invariant #2), so the test is one sentence: whatever happens to the
 * file, a read through the cache equals a read that folds the whole file.
 */

const SID = 'cache-sess-0001';

/** Small deterministic PRNG, so a failure names a seed that reproduces it. */
function prng(seed) {
  let state = seed >>> 0;

  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;

    return state / 0x100000000;
  };
}

/** One exchange: a prompt, a Bash call and its result. Ids come from `n`, text from `rand`. */
function exchange(n, rand) {
  const words = ['café', '日本語', 'plain', '🚀', 'x'.repeat(1 + Math.floor(rand() * 40))];
  const text = Array.from(
    { length: 1 + Math.floor(rand() * 6) },
    () => words[Math.floor(rand() * words.length)]
  ).join(' ');
  const at = (step) => new Date(Date.UTC(2026, 10, 25, 12, 0, n * 3 + step)).toISOString();

  return [
    {
      type: 'user',
      uuid: `u${n}`,
      parentUuid: n === 0 ? null : `r${n - 1}`,
      isSidechain: false,
      sessionId: SID,
      cwd: '/tmp/work',
      timestamp: at(0),
      message: { role: 'user', content: `prompt ${n}: ${text}` },
    },
    {
      type: 'assistant',
      uuid: `a${n}`,
      parentUuid: `u${n}`,
      isSidechain: false,
      sessionId: SID,
      timestamp: at(1),
      message: {
        id: `m${n}`,
        role: 'assistant',
        content: [
          { type: 'tool_use', id: `toolu_${n}`, name: 'Bash', input: { command: `echo ${n}` } },
        ],
      },
    },
    {
      type: 'user',
      uuid: `r${n}`,
      parentUuid: `a${n}`,
      isSidechain: false,
      sessionId: SID,
      timestamp: at(2),
      message: {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: `toolu_${n}`, content: text, is_error: rand() < 0.2 },
        ],
      },
    },
  ].map((row) => JSON.stringify(row));
}

function makeRoot(t) {
  const root = mkdtempSync(join(tmpdir(), 'agentic-cursors-'));

  t.after(() => rmSync(root, { recursive: true, force: true }));

  const dir = join(root, 'projects', '-tmp-work');

  mkdirSync(dir, { recursive: true });

  return { root, file: join(dir, `${SID}.jsonl`) };
}

/** Everything a read returns except the blob store, which is a handle, not an answer. */
function answer(adapter) {
  const loaded = adapter.loadSession(SID);

  return JSON.stringify([
    loaded.session,
    loaded.turns,
    loaded.items,
    loaded.commands,
    loaded.diagnostics,
  ]);
}

test('a read through the cursor cache equals a cold read, whatever happens to the file', (t) => {
  for (let seed = 1; seed <= 12; seed++) {
    const { root, file } = makeRoot(t);
    const rand = prng(seed);
    const cached = new ClaudeTranscriptAdapter({ roots: [root], cursors: new TailCursorCache() });
    const cold = new ClaudeTranscriptAdapter({ roots: [root] });
    let next = 0;

    const rows = (count) => {
      const lines = [];

      for (let i = 0; i < count; i++) {
        lines.push(...exchange(next++, rand));
      }

      return `${lines.join('\n')}\n`;
    };

    const mutations = {
      append: () => appendFileSync(file, rows(1 + Math.floor(rand() * 3))),

      // A writer caught mid-line, then finishing it.
      appendPartial: () => {
        const text = rows(1);
        const cut = 1 + Math.floor(rand() * (text.length - 2));

        appendFileSync(file, text.slice(0, cut));
        assert.equal(answer(cached), answer(cold), `seed ${seed}: partial line`);
        appendFileSync(file, text.slice(cut));
      },

      // Same size, different bytes near the end: only a content check can see it.
      rewriteSameSize: () => {
        const bytes = readFileSync(file);
        const at = bytes.lastIndexOf(Buffer.from('prompt '));

        bytes[at] = 0x50;
        writeFileSync(file, bytes);
      },

      truncateAndGrow: () => {
        const bytes = readFileSync(file);
        const keep = bytes.indexOf(0x0a, Math.floor(bytes.length * rand() * 0.8)) + 1;

        truncateSync(file, keep);
        appendFileSync(file, rows(1 + Math.floor(rand() * 4)));
      },

      // A new file under the old name, as a log rotation or an editor's save would leave.
      replace: () => {
        rmSync(file);
        writeFileSync(file, rows(1 + Math.floor(rand() * 3)));
      },

      // Timestamps reset to the past: a cache keyed on mtime would trust a stale answer.
      touchBackwards: () => {
        appendFileSync(file, rows(1));
        utimesSync(file, new Date(1_000_000_000_000), new Date(1_000_000_000_000));
      },

      nothing: () => undefined,
    };

    writeFileSync(file, rows(2));
    assert.equal(answer(cached), answer(cold), `seed ${seed}: first read`);

    const names = Object.keys(mutations);

    for (let step = 0; step < 40; step++) {
      const name = names[Math.floor(rand() * names.length)];

      mutations[name]();

      assert.equal(answer(cached), answer(cold), `seed ${seed}, step ${step}: ${name}`);
    }
  }
});

test('a cursor is reused only for a file that grew from the bytes it consumed', (t) => {
  const { file } = makeRoot(t);
  const rand = prng(7);
  const text = Array.from({ length: 30 }, (_, n) => exchange(n, rand).join('\n')).join('\n');

  writeFileSync(file, `${text}\n`);

  const first = foldFileIncremental(file, claudeFold);
  const size = statSync(file).size;

  appendFileSync(file, `${exchange(30, rand).join('\n')}\n`);

  const grown = foldFileIncremental(file, claudeFold, first.cursor);

  assert.equal(grown.refolded, false);

  // Past the first 4 KiB, so the head hash matches; the bytes before the cursor do not.
  const bytes = readFileSync(file);
  const at = bytes.lastIndexOf(Buffer.from('prompt 29'), size);

  assert.ok(at > 4096);

  bytes[at] = 0x50;
  writeFileSync(file, bytes);

  const rewritten = foldFileIncremental(file, claudeFold, first.cursor);

  assert.equal(rewritten.refolded, true);
  assert.equal(rewritten.refoldReason, 'tail_hash_changed');
});

test('the cursor cache is bounded by entries and by size, least recently used first out', () => {
  const cursor = (units) => ({ snapshot: 'x'.repeat(units) });
  const byCount = new TailCursorCache({ maxEntries: 2 });

  byCount.set('a', cursor(1));
  byCount.set('b', cursor(1));
  byCount.get('a');
  byCount.set('c', cursor(1));

  assert.equal(byCount.size, 2);
  assert.equal(byCount.get('b'), undefined);
  assert.ok(byCount.get('a'));
  assert.ok(byCount.get('c'));

  const bySize = new TailCursorCache({ maxUnits: 100 });

  bySize.set('a', cursor(60));
  bySize.set('b', cursor(60));

  assert.equal(bySize.get('a'), undefined);
  assert.ok(bySize.get('b'));

  // One snapshot over the whole budget is not kept, and does not evict what fits.
  bySize.set('huge', cursor(101));

  assert.equal(bySize.get('huge'), undefined);
  assert.ok(bySize.get('b'));

  // Replacing an entry does not count its old size twice.
  bySize.set('b', cursor(90));
  bySize.set('b', cursor(90));

  assert.equal(bySize.size, 1);
});
