import { execFile } from 'node:child_process';
import { lstatSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canonicalJson, fingerprintChange } from './planhash.js';
import {
  type InfraChange,
  type InfraChangeAction,
  type InfraProvider,
  InfraProviderError,
  type ProviderApplyResult,
  type ProviderPlan,
  type SpecFile,
} from './provider.js';

export interface TerraformProviderOptions {
  /** `terraform` or `tofu`; both speak the same plan-file and `show -json` contract. */
  readonly binary?: string;
  /** Provider id recorded on stacks and artifacts. Defaults to the binary's product name. */
  readonly id?: string;
  /** Base environment for the child. Defaults to `process.env`. */
  readonly env?: NodeJS.ProcessEnv;
}

interface RunResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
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

const MAX_OUTPUT_BYTES = 256 * 1024 * 1024;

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
      changes.push(change);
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

/**
 * Drives Terraform or OpenTofu through saved plan files: `plan -out`, `show -json`, and
 * `apply <planfile>`. It never runs `apply -auto-approve`, `destroy` or anything else that
 * changes infrastructure without a plan the authority has hashed.
 */
export function terraformProvider(opts: TerraformProviderOptions = {}): InfraProvider {
  const binary = opts.binary ?? 'terraform';
  const id = opts.id ?? (binary.endsWith('tofu') ? 'opentofu' : 'terraform');

  const run = (specRoot: string, args: readonly string[], signal: AbortSignal) =>
    new Promise<RunResult>((resolve, reject) => {
      // argv only, never a shell string; `-chdir` keeps the working directory explicit.
      const argv = [`-chdir=${specRoot}`, ...args];

      const options = {
        env: childEnv(opts.env ?? process.env),
        maxBuffer: MAX_OUTPUT_BYTES,
        signal,
      };

      execFile(binary, argv, options, (err, stdout, stderr) => {
        if (err && typeof err.code !== 'number') {
          reject(new InfraProviderError(`${binary} could not run: ${err.message}`));

          return;
        }

        resolve({ code: err ? (err.code as number) : 0, stdout, stderr });
      });
    });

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

    async plan(specRoot: string, signal: AbortSignal): Promise<ProviderPlan> {
      // mkdtemp creates the directory 0700; the plan file can hold secrets in clear.
      const planDir = mkdtempSync(join(tmpdir(), 'agentic-plan-'));
      const handle: TerraformHandle = { specRoot, planDir, planFile: join(planDir, 'plan.tfplan') };

      try {
        const planned = await run(
          specRoot,
          [
            'plan',
            '-input=false',
            '-no-color',
            '-lock-timeout=0s',
            '-detailed-exitcode',
            `-out=${handle.planFile}`,
          ],
          signal
        );

        // -detailed-exitcode: 0 is no changes, 2 is changes, anything else is a failure.
        if (planned.code !== 0 && planned.code !== 2) {
          throw new InfraProviderError(planned.stderr.trim() || planned.stdout.trim());
        }

        const shown = await run(specRoot, ['show', '-json', handle.planFile], signal);

        if (shown.code !== 0) {
          throw new InfraProviderError(shown.stderr.trim());
        }

        return { changes: parseTerraformPlan(shown.stdout), handle };
      } catch (err) {
        discardHandle(handle);

        throw err;
      }
    },

    async apply(rawHandle: unknown, signal: AbortSignal): Promise<ProviderApplyResult> {
      const handle = rawHandle as TerraformHandle;

      // A saved plan applies exactly what was planned; Terraform itself refuses it when the
      // state moved since ("Saved plan is stale").
      const applied = await run(
        handle.specRoot,
        ['apply', '-input=false', '-no-color', '-lock-timeout=0s', handle.planFile],
        signal
      );

      return { ok: applied.code === 0, log: `${applied.stdout}${applied.stderr}`.trim() };
    },

    async discard(rawHandle: unknown): Promise<void> {
      discardHandle(rawHandle as TerraformHandle);
    },

    async init(specRoot: string, signal: AbortSignal): Promise<ProviderApplyResult> {
      const initialized = await run(specRoot, ['init', '-input=false', '-no-color'], signal);

      return {
        ok: initialized.code === 0,
        log: `${initialized.stdout}${initialized.stderr}`.trim(),
      };
    },
  };
}
