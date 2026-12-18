/**
 * Local OpenAI-compatible endpoint for tests that drive the real assessor
 * (runPipeline, CLI main) without a model. Records every prompt it receives and
 * answers each with the same verdict payload.
 */

import { createServer } from 'node:http';

/**
 * @param {object} verdict - assessment payload returned as the model's JSON content
 * @returns {Promise<{ url: string, prompts: string[], close: () => Promise<void> }>}
 */
export async function startLlmStub(verdict) {
  const prompts = [];
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      prompts.push(JSON.parse(raw).messages[0].content);
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(verdict) } }] }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}/v1`,
    prompts,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

/** A needs_changes, respond-only verdict (the clarifying-question shape). */
export const NEEDS_INFO_VERDICT = {
  verdict: 'needs_changes',
  confidence: 0.9,
  reasoning: 'Needs the console version.',
  suggested_action: { classes: ['respond'], body: 'Which version are you running?', dispatch_target: null, labels: [] },
};
