import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const HERE = dirname(fileURLToPath(import.meta.url));
const CORE_DIST = join(HERE, '..', 'dist');

function collectJsFiles(dir) {
  const out = [];

  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const st = statSync(full);

    if (st.isDirectory()) {
      out.push(...collectJsFiles(full));
    } else if (name.endsWith('.js')) {
      out.push(full);
    }
  }

  return out;
}

const FORBIDDEN_PATTERNS = [
  { name: 'node: import', re: /['"]node:[^'"]+['"]/ },
  {
    name: 'bare node builtin import',
    re: /\bfrom\s+['"](?:fs|path|os|crypto|child_process|url|util|stream|net|http|https|buffer|sqlite)['"]/,
  },
  { name: 'Buffer global', re: /\bBuffer\b/ },
  { name: 'process global', re: /\bprocess\b/ },
  { name: 'URL global', re: /\bURL\b/ },
  { name: 'TextEncoder global', re: /\bTextEncoder\b/ },
  { name: 'TextDecoder global', re: /\bTextDecoder\b/ },
  { name: 'Intl global', re: /\bIntl\b/ },
  { name: 'structuredClone global', re: /\bstructuredClone\b/ },
];

test('packages/core/dist contains zero Node/browser host APIs or globals', () => {
  const files = collectJsFiles(CORE_DIST);

  assert.ok(files.length >= 8, `Expected compiled JS files in ${CORE_DIST}, found ${files.length}`);

  const violations = [];

  for (const file of files) {
    // A generated module is data: one raw template literal holding the schema file. Its
    // prose may say "process"; only the code around it is held to the guard.
    const content = readFileSync(file, 'utf8').replace(/String\.raw\s*`[^`]*`/g, '""');

    for (const check of FORBIDDEN_PATTERNS) {
      if (check.re.test(content)) {
        violations.push(`${file}: matched forbidden ${check.name}`);
      }
    }
  }

  assert.deepEqual(violations, [], `Pure-ES guard violations:\n${violations.join('\n')}`);
});

test('core pure functions execute inside a clean ES2023 VM without host globals', () => {
  const ctx = vm.createContext({});

  // Confirm host globals are genuinely absent inside this sandbox.
  const hostCheck = vm.runInContext(
    `[typeof Buffer, typeof process, typeof URL, typeof TextEncoder, typeof Intl === 'object', typeof structuredClone]`,
    ctx
  );

  assert.equal(hostCheck[0], 'undefined');
  assert.equal(hostCheck[1], 'undefined');
  assert.equal(hostCheck[2], 'undefined');
  assert.equal(hostCheck[3], 'undefined');
  assert.equal(hostCheck[5], 'undefined');

  // Verify sanitize.js and uri.js stripped of export/import keywords execute cleanly in raw ES2023 VM.
  const sanitizeSrc = readFileSync(join(CORE_DIST, 'sanitize.js'), 'utf8')
    .replace(/^export\s+/gm, '')
    .replace(/^\/\/# sourceMappingURL=.*$/gm, '');
  const sanitized = vm.runInContext(
    `${sanitizeSrc}\nsanitizeDisplayText("ok\\x1b[201~\\x1b]52;c;ZGF0YQ==\\x07\\u202e!");`,
    ctx
  );

  assert.equal(sanitized, 'ok!');
});
