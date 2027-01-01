/**
 * A throwaway CLAGENTIC_TRIAGE_BIN_DIR for every test that runs
 * deploy/install.sh. The installer's default is a real directory of the host.
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const BIN_DIR = mkdtempSync(join(tmpdir(), 'triage-bin-'));

process.on('exit', () => rmSync(BIN_DIR, { recursive: true, force: true }));
