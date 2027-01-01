/**
 * Test fixture: a hook that appends one line per run to hookConfig.file, holding
 * whether the assessment it was given is a failed model call.
 */

import { appendFile } from 'node:fs/promises';

export async function run(_event, assessment, hookConfig) {
  await appendFile(hookConfig.file, `${Boolean(assessment.assessment_failed)}\n`);
  return {};
}
