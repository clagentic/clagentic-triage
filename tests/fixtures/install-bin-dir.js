/**
 * Throwaway folders for every test that runs deploy/install.sh. The installer's
 * defaults are real directories of the host.
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const BIN_DIR = mkdtempSync(join(tmpdir(), 'triage-bin-'));

process.on('exit', () => rmSync(BIN_DIR, { recursive: true, force: true }));

/**
 * The settings naming the folders the installer uses: all below `dir`, but for
 * the command's folder, which is the shared BIN_DIR.
 */
export const sandboxEnv = (dir) => ({
  CLAGENTIC_TRIAGE_CODE_DIR: join(dir, 'code'),
  CLAGENTIC_TRIAGE_INSTALL_DIR: join(dir, 'opt', 'clagentic-triage'),
  CLAGENTIC_TRIAGE_BIN_DIR: BIN_DIR,
  CLAGENTIC_TRIAGE_SYSTEMD_UNIT_DIR: join(dir, 'systemd'),
  CLAGENTIC_TRIAGE_ENV_FILE: join(dir, 'triage.env'),
});
