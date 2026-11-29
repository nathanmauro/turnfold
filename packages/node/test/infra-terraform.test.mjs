import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { holdToContract } from '../../core/test/helpers/contract.mjs';
import { createAuthority, parseTerraformPlan, terraformProvider } from '../dist/index.js';

/**
 * The lifecycle against the real Terraform binary. The "infrastructure" is `local_file`
 * resources in a temp dir, so nothing outside the temp dir is touched. Skips when Terraform is
 * not installed or the `hashicorp/local` provider cannot be fetched (first run needs network;
 * later runs use the plugin cache).
 */

// pnpm test and pnpm mutants give each run its own TMPDIR, and name the lasting cache here.
const PLUGIN_CACHE =
  process.env.AGENTIC_TF_PLUGIN_CACHE ?? join(tmpdir(), 'agentic-sdk-test-tf-plugin-cache');

const HEADER = `terraform {
  required_providers {
    local = {
      source  = "hashicorp/local"
      version = "~> 2.5"
    }
  }
}

variable "greeting" {
  type    = string
  default = "one"
}

resource "local_file" "a" {
  filename = "\${path.module}/out/a.txt"
  content  = var.greeting
}
`;

const RESOURCE_B = `
resource "local_file" "b" {
  filename = "\${path.module}/out/b.txt"
  content  = "second"
}
`;

const ACTION_IDS = {
  infra_plan: 'infraPlan',
  infra_apply: 'infraApply',
  infra_revert: 'infraRevert',
  infra_drift: 'infraDrift',
};

function makeRef(op, stateVersion = 0, confirmToken = undefined) {
  return {
    actionId: ACTION_IDS[op.op],
    subject: { kind: 'stack', uri: 'infra://stack/tf-demo' },
    target: { kind: 'stack', stack: 'tf-demo' },
    op,
    stateVersion,
    argsHash: '',
    ...(confirmToken === undefined ? {} : { confirmToken }),
  };
}

test('parseTerraformPlan drops no-ops, maps replace, and hashes values it never displays', () => {
  const planJson = (secret) =>
    JSON.stringify({
      resource_changes: [
        { address: 'x.noop', change: { actions: ['no-op'], before: { a: 1 }, after: { a: 1 } } },
        { address: 'x.read', change: { actions: ['read'], before: null, after: {} } },
        {
          address: 'x.replaced',
          change: { actions: ['delete', 'create'], before: { id: '1' }, after: { id: '2' } },
        },
        {
          address: 'x.updated',
          change: {
            actions: ['update'],
            before: { password: 'old', size: 1 },
            after: { password: secret, size: 1 },
            after_sensitive: { password: true },
          },
        },
      ],
      output_changes: { url: { actions: ['create'], before: null, after: 'https://x' } },
    });

  const changes = parseTerraformPlan(planJson('hunter2'));

  assert.deepEqual(
    changes.map((c) => [c.address, c.actions]),
    [
      ['output.url', ['create']],
      ['x.replaced', ['create', 'delete']],
      ['x.updated', ['update']],
    ]
  );

  assert.deepEqual(
    changes.filter((c) => c.output).map((c) => c.address),
    ['output.url']
  );

  // The summary names the attribute and never carries its value.
  const updated = changes.find((c) => c.address === 'x.updated');

  assert.equal(updated.summary, 'changes: password');
  assert.equal(JSON.stringify(changes).includes('hunter2'), false);

  // A different secret is a different plan, even though nothing displayed differs.
  const other = parseTerraformPlan(planJson('hunter3')).find((c) => c.address === 'x.updated');

  assert.notEqual(other.fingerprint, updated.fingerprint);

  // Live state moving under an update (same action, same target value) is a different plan.
  const replaceBefore = (json) => json.replace('"size":1},"after"', '"size":7},"after"');
  const moved = parseTerraformPlan(replaceBefore(planJson('hunter2')));

  assert.notEqual(moved.find((c) => c.address === 'x.updated').fingerprint, updated.fingerprint);
});

test('real Terraform: plan, hash-bound apply, drift, fail-closed refusal and revert', async (t) => {
  if (spawnSync('terraform', ['version']).status !== 0) {
    t.skip('terraform is not installed');

    return;
  }

  // realpath: on macOS the temp dir is a symlink, and the registry stores the canonical path.
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agentic-tf-')));

  t.after(() => rmSync(root, { recursive: true, force: true }));

  const specRoot = join(root, 'spec');
  const mainTf = join(specRoot, 'main.tf');
  const outDir = join(specRoot, 'out');
  const env = { ...process.env, TF_PLUGIN_CACHE_DIR: PLUGIN_CACHE };

  mkdirSync(specRoot);
  mkdirSync(PLUGIN_CACHE, { recursive: true });
  writeFileSync(mainTf, HEADER);

  // Results from the real provider are held to the published schema too.
  const authority = holdToContract(
    createAuthority({
      stateDir: join(root, 'state'),
      providers: { terraform: terraformProvider({ env }) },
    })
  );

  try {
    await authority.initStack({ stack: 'tf-demo', provider: 'terraform', specRoot });
  } catch (err) {
    t.skip(`terraform init failed (offline?): ${String(err.message).slice(0, 200)}`);

    return;
  }

  const plan = async () => {
    const res = await authority.execute(makeRef({ op: 'infra_plan' }));

    assert.equal(res.outcome, 'done', JSON.stringify(res));

    return res.data;
  };

  const applyConfirmed = async () => {
    const planned = await plan();
    const op = { op: 'infra_apply', planHash: planned.planHash };
    const asked = await authority.execute(makeRef(op, planned.stateVersion));

    assert.equal(asked.reason, 'needs_confirmation');

    return authority.execute(makeRef(op, planned.stateVersion, asked.confirmToken));
  };

  const live = (name) => {
    const path = join(outDir, name);

    return existsSync(path) ? readFileSync(path, 'utf8') : null;
  };

  await t.test(
    'an output is a change of its own, and the summary counts only resources',
    async () => {
      appendFileSync(mainTf, '\noutput "where" {\n  value = "out/a.txt"\n}\n');

      const withOutput = await plan();

      assert.deepEqual(
        withOutput.changes.map((c) => [c.address, c.action]),
        [
          ['local_file.a', 'create'],
          ['output.where', 'create'],
        ]
      );
      assert.deepEqual(withOutput.summary, { add: 1, change: 0, destroy: 0 });

      writeFileSync(mainTf, HEADER);
    }
  );

  await t.test(
    'the plan hash is stable, and moves with the spec, variables and live state',
    async () => {
      const first = await plan();

      assert.deepEqual(first.summary, { add: 1, change: 0, destroy: 0 });
      assert.equal((await plan()).planHash, first.planHash);

      // A comment changes no resource, but it is a different spec.
      appendFileSync(mainTf, '# a comment\n');

      const commented = await plan();

      assert.deepEqual(commented.changes, first.changes);
      assert.notEqual(commented.planHash, first.planHash);

      writeFileSync(mainTf, HEADER);

      assert.equal((await plan()).planHash, first.planHash);

      // A variable from the environment changes no spec file, but it changes what is applied.
      const withVar = createAuthority({
        stateDir: join(root, 'state'),
        providers: { terraform: terraformProvider({ env: { ...env, TF_VAR_greeting: 'other' } }) },
      });
      const varied = await withVar.execute(makeRef({ op: 'infra_plan' }));

      assert.equal(varied.outcome, 'done', JSON.stringify(varied));
      assert.notEqual(varied.data.planHash, first.planHash);
    }
  );

  await t.test('apply runs only with the token for this plan and records revision 1', async () => {
    const applied = await applyConfirmed();

    assert.equal(applied.outcome, 'done', JSON.stringify(applied));
    assert.equal(applied.receipt.seq, 1);
    assert.equal(live('a.txt'), 'one');

    const drift = await authority.execute(makeRef({ op: 'infra_drift' }));

    assert.equal(drift.data.status, 'in_sync');
  });

  await t.test('an out-of-band delete is reported as drift', async () => {
    rmSync(join(outDir, 'a.txt'));

    const drift = await authority.execute(makeRef({ op: 'infra_drift' }));

    assert.equal(drift.data.status, 'drifted');
    assert.deepEqual(
      drift.data.plan.changes.map((c) => [c.address, c.action]),
      [['local_file.a', 'create']]
    );

    // Repairing drift is an ordinary planned, confirmed apply.
    assert.equal((await applyConfirmed()).receipt.seq, 2);
    assert.equal(live('a.txt'), 'one');
  });

  await t.test('live state moving after the confirmation refuses the apply', async () => {
    appendFileSync(mainTf, RESOURCE_B);

    const planned = await plan();
    const op = { op: 'infra_apply', planHash: planned.planHash };
    const asked = await authority.execute(makeRef(op, 2));

    assert.equal(asked.reason, 'needs_confirmation');
    assert.deepEqual(asked.data.summary, { add: 1, change: 0, destroy: 0 });

    rmSync(join(outDir, 'a.txt'));

    const refused = await authority.execute(makeRef(op, 2, asked.confirmToken));

    assert.equal(refused.reason, 'plan_drifted');
    assert.deepEqual(refused.data.summary, { add: 2, change: 0, destroy: 0 });

    // Nothing was applied and nothing was claimed.
    assert.equal(live('a.txt'), null);
    assert.equal(live('b.txt'), null);
    assert.equal(authority.status('tf-demo').stateVersion, 2);

    // The plan as it is now, confirmed, applies both.
    assert.equal((await applyConfirmed()).receipt.seq, 3);
    assert.equal(live('a.txt'), 'one');
    assert.equal(live('b.txt'), 'second');
  });

  await t.test('revert plans the earlier spec, and restores it only once confirmed', async () => {
    const working = readFileSync(mainTf, 'utf8');
    const asked = await authority.execute(makeRef({ op: 'infra_revert', targetRevision: 2 }, 3));

    assert.equal(asked.reason, 'needs_confirmation');

    // Step 1 changed nothing: not live state, and not the spec file it planned from.
    assert.notEqual(working, HEADER);
    assert.equal(readFileSync(mainTf, 'utf8'), working);
    assert.equal(live('b.txt'), 'second');
    assert.deepEqual(
      asked.data.changes.map((c) => [c.address, c.action]),
      [['local_file.b', 'delete']]
    );
    assert.deepEqual(asked.data.irreversible, ['local_file.b']);

    const reverted = await authority.execute(
      makeRef({ op: 'infra_revert', targetRevision: 2 }, 3, asked.confirmToken)
    );

    assert.equal(reverted.outcome, 'done', JSON.stringify(reverted));
    assert.equal(readFileSync(mainTf, 'utf8'), HEADER);
    assert.equal(reverted.receipt.op, 'infra_revert');
    assert.equal(reverted.receipt.seq, 4);
    assert.equal(live('a.txt'), 'one');
    assert.equal(live('b.txt'), null);

    const drift = await authority.execute(makeRef({ op: 'infra_drift' }));

    assert.equal(drift.data.status, 'in_sync');
  });

  await t.test('no revision ever snapshots state files or the provider cache', () => {
    const { entries } = authority.status('tf-demo');
    const paths = new Set(entries.flatMap((entry) => entry.intent.manifest.map((m) => m.path)));

    assert.equal(entries.length, 4);
    assert.deepEqual([...paths].sort(), ['.terraform.lock.hcl', 'main.tf']);

    // The state file exists right next to the spec, so the allowlist is what kept it out.
    assert.equal(existsSync(join(specRoot, 'terraform.tfstate')), true);
  });

  await t.test(
    'an earlier spec that names its own absolute path is refused, not misapplied',
    async () => {
      const absolute = `${HEADER}
resource "local_file" "c" {
  filename = "\${abspath(path.module)}/out/c.txt"
  content  = "absolute"
}
`;

      writeFileSync(mainTf, absolute);
      assert.equal((await applyConfirmed()).receipt.seq, 5);
      writeFileSync(mainTf, HEADER);
      assert.equal((await applyConfirmed()).receipt.seq, 6);
      assert.equal(live('c.txt'), null);

      // Planned apart from the working tree, revision 5 would name the scratch copy's path.
      const refused = await authority.execute(makeRef({ op: 'infra_plan', targetRevision: 5 }));

      assert.equal(refused.reason, 'plan_failed', JSON.stringify(refused));
      assert.match(refused.detail, /absolute path/);
      assert.equal(readFileSync(mainTf, 'utf8'), HEADER);

      // Planning an earlier revision that uses only relative paths still works next to it.
      const relative = await authority.execute(makeRef({ op: 'infra_plan', targetRevision: 3 }));

      assert.equal(relative.outcome, 'done', JSON.stringify(relative));
      assert.deepEqual(
        relative.data.changes.map((c) => [c.address, c.action]),
        [['local_file.b', 'create']]
      );
    }
  );
});
