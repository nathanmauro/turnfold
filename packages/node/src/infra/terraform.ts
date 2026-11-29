import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { assertSafeSpecPath } from './ledger.js';
import { canonicalJson, fingerprintChange } from './planhash.js';
import {
  type ApplyContext,
  type InfraChange,
  type InfraChangeAction,
  type InfraProvider,
  InfraProviderError,
  type ProviderApplyResult,
  type ProviderPlan,
  type SpecFile,
} from './provider.js';
import { runIsolated } from './run.js';

export interface TerraformProviderOptions {
  /** `terraform` or `tofu`; both speak the same plan-file and `show -json` contract. */
  readonly binary?: string;
  /** Provider id recorded on stacks and artifacts. Defaults to the binary's product name. */
  readonly id?: string;
  /** Base environment for the child. Defaults to `process.env`. */
  readonly env?: NodeJS.ProcessEnv;
}

interface TerraformHandle {
  readonly specRoot: string;
  readonly planDir: string;
  readonly planFile: string;
}

interface TerraformChange {
  readonly actions?: readonly string[];
  readonly before?: unknown;
  readonly after?: unknown;
  readonly after_unknown?: unknown;
}

interface TerraformPlanJson {
  readonly resource_changes?: readonly {
    readonly address: string;
    readonly change?: TerraformChange;
  }[];
  readonly output_changes?: Record<string, TerraformChange>;
}

const SPEC_SUFFIXES = ['.tf', '.tf.json', '.tfvars', '.tfvars.json'];
const SPEC_EXACT = new Set(['.terraform.lock.hcl']);

// `.terraform` holds provider binaries and can hold a state copy; neither is spec.
const SKIPPED_DIRS = new Set(['.terraform', '.git', 'node_modules']);

function isSpecFileName(name: string): boolean {
  return SPEC_EXACT.has(name) || SPEC_SUFFIXES.some((suffix) => name.endsWith(suffix));
}

/**
 * The child inherits the caller's credentials but not flags that could change what a plan or
 * apply means behind the authority's back.
 */
function childEnv(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};

  for (const [key, value] of Object.entries(base)) {
    if (key.startsWith('TF_CLI_ARGS') || key === 'TF_WORKSPACE') {
      continue;
    }

    env[key] = value;
  }

  env['TF_IN_AUTOMATION'] = '1';
  env['TF_INPUT'] = '0';
  env['CHECKPOINT_DISABLE'] = '1';

  return env;
}

/** Maps Terraform's action list onto create/update/delete; no-ops and reads map to none. */
function mapActions(actions: readonly string[] | undefined): InfraChangeAction[] {
  const mapped = new Set<InfraChangeAction>();

  for (const action of actions ?? []) {
    if (action === 'create' || action === 'update' || action === 'delete') {
      mapped.add(action);
    }

    // `forget` stops managing the resource. Count it as a delete so it is never called
    // reversible.
    if (action === 'forget') {
      mapped.add('delete');
    }
  }

  return [...mapped].sort();
}

/** Names the top-level attributes an update touches. Names only, so no value can leak. */
function updateSummary(change: TerraformChange): string | undefined {
  const before = change.before;
  const after = change.after;

  if (
    before === null ||
    after === null ||
    typeof before !== 'object' ||
    typeof after !== 'object'
  ) {
    return undefined;
  }

  const beforeRecord = before as Record<string, unknown>;
  const afterRecord = after as Record<string, unknown>;
  const unknown = (change.after_unknown ?? {}) as Record<string, unknown>;
  const keys = new Set([...Object.keys(beforeRecord), ...Object.keys(afterRecord)]);
  const changed: string[] = [];

  for (const key of keys) {
    const differs = canonicalJson(beforeRecord[key]) !== canonicalJson(afterRecord[key]);

    if (differs || unknown[key] !== undefined) {
      changed.push(key);
    }
  }

  return changed.length > 0 ? `changes: ${changed.sort().join(', ')}` : undefined;
}

function toInfraChange(address: string, change: TerraformChange | undefined): InfraChange | null {
  const actions = mapActions(change?.actions);

  if (!change || actions.length === 0) {
    return null;
  }

  // The fingerprint hashes real values, sensitive ones included, so a changed secret changes
  // the plan hash. `before` is in it so live state moving under the spec changes it too.
  const fingerprint = fingerprintChange({
    address,
    actions,
    before: change.before ?? null,
    after: change.after ?? null,
    afterUnknown: change.after_unknown ?? null,
  });

  const isUpdate = actions.length === 1 && actions[0] === 'update';
  const summary = isUpdate ? updateSummary(change) : undefined;

  return summary === undefined
    ? { address, actions, fingerprint }
    : { address, actions, summary, fingerprint };
}

/** Parses `terraform show -json <planfile>` into the provider-neutral change set. */
export function parseTerraformPlan(json: string): InfraChange[] {
  const plan = JSON.parse(json) as TerraformPlanJson;
  const changes: InfraChange[] = [];

  for (const resource of plan.resource_changes ?? []) {
    const change = toInfraChange(resource.address, resource.change);

    if (change) {
      changes.push(change);
    }
  }

  for (const [name, output] of Object.entries(plan.output_changes ?? {})) {
    const change = toInfraChange(`output.${name}`, output);

    if (change) {
      changes.push({ ...change, output: true });
    }
  }

  changes.sort((a, b) => (a.address < b.address ? -1 : a.address > b.address ? 1 : 0));

  return changes;
}

function collectSpecFiles(root: string, relDir: string, out: SpecFile[]): void {
  const absDir = relDir === '' ? root : join(root, relDir);

  for (const name of readdirSync(absDir).sort()) {
    const rel = relDir === '' ? name : `${relDir}/${name}`;
    const abs = join(absDir, name);
    const stat = lstatSync(abs);

    // Symlinks are skipped: following one could pull files from outside the spec root.
    if (stat.isSymbolicLink()) {
      continue;
    }

    if (stat.isDirectory()) {
      if (!SKIPPED_DIRS.has(name)) {
        collectSpecFiles(root, rel, out);
      }

      continue;
    }

    if (stat.isFile() && isSpecFileName(name)) {
      out.push({ path: rel, bytes: readFileSync(abs) });
    }
  }
}

/** Every directory, relative to the root, that holds one of `paths`, the root (`''`) included. */
function dirsHolding(paths: readonly string[]): Set<string> {
  const dirs = new Set<string>(['']);

  for (const path of paths) {
    const segments = path.split('/');

    for (let depth = 1; depth < segments.length; depth += 1) {
      dirs.add(segments.slice(0, depth).join('/'));
    }
  }

  return dirs;
}

/**
 * Lays out `spec` in `mirror` over everything else in `root`. A directory that holds spec files,
 * the working ones or the planned ones, is made for real; every other entry is a symlink back
 * into `root` (state, `.terraform`, templates, modules without spec changes). So the plan sees
 * the same state and the same provider install, and nothing it does can write a spec file of
 * the working tree.
 */
function buildMirror(
  root: string,
  mirror: string,
  working: readonly SpecFile[],
  spec: readonly SpecFile[]
): void {
  const realDirs = dirsHolding([...working, ...spec].map((file) => file.path));
  const workingPaths = new Set(working.map((file) => file.path));

  const walk = (relDir: string): void => {
    const absDir = relDir === '' ? root : join(root, relDir);

    for (const name of readdirSync(absDir)) {
      const rel = relDir === '' ? name : `${relDir}/${name}`;

      if (workingPaths.has(rel)) {
        continue;
      }

      if (realDirs.has(rel) && lstatSync(join(absDir, name)).isDirectory()) {
        mkdirSync(join(mirror, rel));
        walk(rel);

        continue;
      }

      symlinkSync(join(absDir, name), join(mirror, rel));
    }
  };

  walk('');

  for (const file of spec) {
    assertSafeSpecPath(file.path);

    const dest = join(mirror, ...file.path.split('/'));

    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, file.bytes, { mode: 0o600 });
  }
}

/**
 * Drives Terraform or OpenTofu through saved plan files: `plan -out`, `show -json`, and
 * `apply <planfile>`. It never runs `apply -auto-approve`, `destroy` or anything else that
 * changes infrastructure without a plan the authority has hashed.
 */
export function terraformProvider(opts: TerraformProviderOptions = {}): InfraProvider {
  const binary = opts.binary ?? 'terraform';
  const id = opts.id ?? (binary.endsWith('tofu') ? 'opentofu' : 'terraform');

  // argv only, never a shell string; `-chdir` keeps the working directory explicit.
  const run = (
    specRoot: string,
    args: readonly string[],
    control: { cancel?: AbortSignal; interrupt?: AbortSignal; onChild?: (pid: number) => void }
  ) =>
    runIsolated(binary, [`-chdir=${specRoot}`, ...args], {
      env: childEnv(opts.env ?? process.env),
      ...control,
    });

  // A plan changes nothing, so cancelling one is a kill. An apply is never killed.
  const runPlanStep = async (specRoot: string, args: readonly string[], cancel: AbortSignal) => {
    const result = await run(specRoot, args, { cancel });

    if (result.stopped) {
      throw new InfraProviderError(`${binary} ${args[0]} was cancelled`);
    }

    return result;
  };

  const discardHandle = (handle: TerraformHandle): void => {
    rmSync(handle.planDir, { recursive: true, force: true });
  };

  return {
    id,

    async specFiles(specRoot: string): Promise<readonly SpecFile[]> {
      const files: SpecFile[] = [];

      collectSpecFiles(specRoot, '', files);

      return files;
    },

    async plan(
      specRoot: string,
      cancel: AbortSignal,
      spec?: readonly SpecFile[]
    ): Promise<ProviderPlan> {
      // mkdtemp creates the directory 0700; the plan file can hold secrets in clear.
      const planDir = mkdtempSync(join(tmpdir(), 'agentic-plan-'));
      const handle: TerraformHandle = { specRoot, planDir, planFile: join(planDir, 'plan.tfplan') };

      // An earlier spec is planned in a mirror of the root. The saved plan carries its own
      // configuration, so it still applies from the real root.
      const mirrorDir = spec === undefined ? null : mkdtempSync(join(tmpdir(), 'agentic-spec-'));
      const mirror = mirrorDir === null ? null : realpathSync(mirrorDir);
      const planRoot = mirror ?? specRoot;

      try {
        if (mirror !== null && spec !== undefined) {
          const working: SpecFile[] = [];

          collectSpecFiles(specRoot, '', working);
          buildMirror(specRoot, mirror, working, spec);
        }

        const planned = await runPlanStep(
          planRoot,
          [
            'plan',
            '-input=false',
            '-no-color',
            '-lock-timeout=0s',
            '-detailed-exitcode',
            `-out=${handle.planFile}`,
          ],
          cancel
        );

        // -detailed-exitcode: 0 is no changes, 2 is changes, anything else is a failure.
        if (planned.code !== 0 && planned.code !== 2) {
          throw new InfraProviderError(planned.stderr.trim() || planned.stdout.trim());
        }

        const shown = await runPlanStep(planRoot, ['show', '-json', handle.planFile], cancel);

        if (shown.code !== 0) {
          throw new InfraProviderError(shown.stderr.trim());
        }

        // A spec that reads its own absolute path (abspath, path.cwd) planned the mirror, and
        // its apply would act there. Refuse rather than apply a plan of the wrong place.
        const leaked = [mirror, mirrorDir].some((path) => path && shown.stdout.includes(path));

        if (leaked) {
          throw new InfraProviderError(
            'the spec refers to its own absolute path, so an earlier revision of it cannot be ' +
              'planned apart from the working tree'
          );
        }

        return { changes: parseTerraformPlan(shown.stdout), handle };
      } catch (err) {
        discardHandle(handle);

        throw err;
      } finally {
        if (mirror !== null) {
          rmSync(mirror, { recursive: true, force: true });
        }
      }
    },

    async apply(rawHandle: unknown, ctx: ApplyContext): Promise<ProviderApplyResult> {
      const handle = rawHandle as TerraformHandle;

      // A saved plan applies exactly what was planned; Terraform itself refuses it when the
      // state moved since ("Saved plan is stale"). An interrupt is one SIGINT: Terraform
      // finishes the resource it is on, writes its state and exits non-zero.
      const applied = await run(
        handle.specRoot,
        ['apply', '-input=false', '-no-color', '-lock-timeout=0s', handle.planFile],
        { interrupt: ctx.interrupt, onChild: ctx.onChild }
      );

      return { ok: applied.code === 0, log: `${applied.stdout}${applied.stderr}`.trim() };
    },

    async discard(rawHandle: unknown): Promise<void> {
      discardHandle(rawHandle as TerraformHandle);
    },

    async init(specRoot: string, cancel: AbortSignal): Promise<ProviderApplyResult> {
      const initialized = await run(specRoot, ['init', '-input=false', '-no-color'], { cancel });

      return {
        ok: initialized.code === 0,
        log: `${initialized.stdout}${initialized.stderr}`.trim(),
      };
    },
  };
}
