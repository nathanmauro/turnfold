import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * A temp dir for one run of tests, handed to every process the run starts as TMPDIR.
 *
 * The suite kills writers on purpose (SIGKILL mid-apply), and a killed writer cannot remove
 * its own plan or log dir: that is the point of those tests. Under one dir per run, what they
 * leave goes when the run ends instead of piling up in the system temp dir, saved Terraform
 * plans included. The Terraform plugin cache stays outside it, so providers are not fetched
 * again on every run.
 */
export function createRunScratch() {
  const base = tmpdir();
  const dir = mkdtempSync(join(base, 'agentic-test-'));

  const env = {
    TMPDIR: dir,
    AGENTIC_TF_PLUGIN_CACHE: join(base, 'agentic-sdk-test-tf-plugin-cache'),
  };

  const remove = () => {
    rmSync(dir, { recursive: true, force: true });
  };

  return { dir, env, remove };
}
