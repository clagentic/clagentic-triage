/**
 * Local OpenAI-compatible endpoint for tests that drive the real assessor
 * (runPipeline, CLI main) without a model. Records every prompt it receives and
 * answers each with the same verdict payload. Setting `status` on the returned
 * stub to an error status makes it fail with that status; `verdict` may be changed too,
 * and `onRequest`, when set, is awaited before each answer.
 */

import { createServer } from 'node:http';

/**
 * @param {object} verdict - assessment payload returned as the model's JSON content
 * @returns {Promise<{ url: string, prompts: string[], status: number, verdict: object, close: () => Promise<void> }>}
 */
export async function startLlmStub(verdict) {
  const prompts = [];
  const stub = { prompts, status: 200, verdict };
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', async () => {
      prompts.push(JSON.parse(raw).messages[0].content);
      await stub.onRequest?.();
      res.setHeader('content-type', 'application/json');
      if (stub.status !== 200) {
        res.statusCode = stub.status;
        res.setHeader('x-request-secret', 'hidden-header-value');
        res.end('upstream said: Bearer hidden-body-value');
        return;
      }
      res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(stub.verdict) } }] }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return Object.assign(stub, {
    url: `http://127.0.0.1:${port}/v1`,
    close: () => new Promise((resolve) => server.close(resolve)),
  });
}

/** A needs_changes, respond-only verdict (the clarifying-question shape). */
export const NEEDS_INFO_VERDICT = {
  verdict: 'needs_changes',
  confidence: 0.9,
  reasoning: 'Needs the console version.',
  suggested_action: { classes: ['respond'], body: 'Which version are you running?', dispatch_target: null, labels: [] },
};
