/**
 * Env-file loader for one-off CLI invocations.
 *
 * The systemd unit gets its environment from `EnvironmentFile=`; a manual
 * `clagentic-triage approve ...` has no such source, so config values that only
 * live in that file (e.g. CLAGENTIC_TRIAGE_GITHUB_APP_PRIVATE_KEY_FILE) are
 * invisible to it. This loads a KEY=VALUE file into an env object before
 * loadConfig runs.
 *
 * Hand-rolled instead of process.loadEnvFile: that API needs node >= 20.12 and
 * package.json's engines floor is >= 20.
 *
 * Format (the subset of systemd EnvironmentFile syntax the service file uses):
 *   - blank lines and lines starting with # or ; are ignored
 *   - KEY=VALUE, one per line; an optional leading `export ` is tolerated
 *   - a value wrapped in matching single or double quotes is unwrapped; the
 *     contents are otherwise literal (no escape processing, no multi-line)
 *
 * Variables already present in the target env are never overwritten, so an
 * explicit `FOO=bar clagentic-triage ...` always wins over the file.
 */

import { readFileSync } from 'node:fs';

export class EnvFileError extends Error {
  constructor(message) {
    super(message);
    this.name = 'EnvFileError';
  }
}

const KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Parse env-file text into an array of [key, value] pairs.
 *
 * @param {string} text
 * @returns {Array<[string, string]>}
 */
export function parseEnvText(text) {
  const pairs = [];
  for (const rawLine of text.split(/\r?\n/)) {
    let line = rawLine.trim();
    if (line === '' || line.startsWith('#') || line.startsWith(';')) {
      continue;
    }
    if (line.startsWith('export ')) {
      line = line.slice('export '.length).trimStart();
    }
    const eq = line.indexOf('=');
    if (eq === -1) {
      continue;
    }
    const key = line.slice(0, eq).trim();
    if (!KEY_RE.test(key)) {
      continue;
    }
    let value = line.slice(eq + 1).trim();
    if (value.length >= 2) {
      const first = value[0];
      if ((first === '"' || first === "'") && value[value.length - 1] === first) {
        value = value.slice(1, -1);
      }
    }
    pairs.push([key, value]);
  }
  return pairs;
}

/**
 * Load an env file into `env` without overwriting variables already set.
 *
 * @param {string} filePath
 * @param {object} [env] - target (default: process.env)
 * @returns {string[]} names of the variables that were set from the file
 * @throws {EnvFileError} naming the path when the file cannot be read
 */
export function loadEnvFile(filePath, env = process.env) {
  let text;
  try {
    text = readFileSync(filePath, 'utf8');
  } catch (e) {
    throw new EnvFileError(`cannot read env file ${filePath}: ${e.message}`);
  }
  // A repeated key resolves to its last line, matching systemd.
  const applied = [];
  for (const [key, value] of new Map(parseEnvText(text))) {
    if (env[key] === undefined) {
      env[key] = value;
      applied.push(key);
    }
  }
  return applied;
}
