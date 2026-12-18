import { createServer } from 'node:http';
import { once } from 'node:events';
import { expect, test } from 'vitest';
import { callLlmJson } from '../server/services/ai/llmAdapter.js';

test('local chat completion transport and provider failure', async () => {
  const requests: unknown[] = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push({ url: req.url, body: JSON.parse(body) });
    if (requests.length > 1) {
      res.writeHead(503).end();
      return;
    }
    res.end(JSON.stringify({ choices: [{ message: { content: '{"sample":true}' } }] }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected loopback port');
    const env = { LLM_BASE_URL: 'http://127.0.0.1:' + address.port + '/v1', LLM_API_KEY: 'local-test' };
    const send = () => callLlmJson([{ role: 'user', content: 'sample' }], env);
    expect(await send()).toMatchObject({ ok: true, content: '{"sample":true}' });
    expect(requests[0]).toMatchObject({
      url: '/v1/chat/completions',
      body: { messages: [{ role: 'user', content: 'sample' }], response_format: { type: 'json_object' } },
    });
    expect(await send()).toMatchObject({
      ok: false,
      aiStatus: 'fallback_unverified',
      fallbackReason: 'provider_error',
    });
  } finally {
    server.close();
  }
});
