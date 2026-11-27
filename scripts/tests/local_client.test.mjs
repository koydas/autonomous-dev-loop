import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { callLocal, localSeed } from '../lib/local_client.mjs';

const BASE = { prompt: 'go', systemPrompt: 'sys', model: 'qwen3:14b', apiUrl: 'http://127.0.0.1:11434/v1/chat/completions' };
const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; delete process.env.LOCAL_SEED; });

const ok = (content, usage) => new Response(JSON.stringify({ choices: [{ message: { content } }], ...(usage && { usage }) }), { status: 200 });

test('callLocal sends an OpenAI-compatible request with JSON mode, and no Authorization without a key', async () => {
  let url, init;
  globalThis.fetch = async (u, i) => { url = u; init = i; return ok('{"a":1}'); };
  assert.equal(await callLocal(BASE), '{"a":1}');
  assert.equal(url, BASE.apiUrl);
  const body = JSON.parse(init.body);
  assert.equal(body.model, 'qwen3:14b');
  assert.equal(body.temperature, 0);
  assert.deepEqual(body.response_format, { type: 'json_object' });
  assert.deepEqual(body.messages, [{ role: 'system', content: 'sys' }, { role: 'user', content: 'go' }]);
  assert.equal('seed' in body, false);
  assert.equal('reasoning_effort' in body, false);
  assert.equal('Authorization' in init.headers, false);
});

test('callLocal pins the seed from LOCAL_SEED and forwards reasoning_effort, max_tokens and a key', async () => {
  let init;
  process.env.LOCAL_SEED = '42';
  globalThis.fetch = async (_u, i) => { init = i; return ok('x'); };
  await callLocal({ ...BASE, reasoningEffort: 'none', maxTokens: 100, apiKey: 'k' });
  const body = JSON.parse(init.body);
  assert.equal(body.seed, 42);
  assert.equal(body.reasoning_effort, 'none');
  assert.equal(body.max_tokens, 100);
  assert.equal(init.headers.Authorization, 'Bearer k');
});

test('localSeed: only an integer is a seed', () => {
  assert.equal(localSeed({ LOCAL_SEED: '7' }), 7);
  assert.equal(localSeed({ LOCAL_SEED: '-3' }), -3);
  assert.equal(localSeed({ LOCAL_SEED: '' }), undefined);
  assert.equal(localSeed({ LOCAL_SEED: '1.5' }), undefined);
  assert.equal(localSeed({}), undefined);
});

test('callLocal reports provider usage in the OpenAI shape', async () => {
  let usage;
  globalThis.fetch = async () => ok('x', { prompt_tokens: 12, completion_tokens: 3 });
  await callLocal({ ...BASE, onUsage: (u) => { usage = u; } });
  assert.deepEqual(usage, { input: 12, output: 3, cache_read: 0, cache_write: 0 });
});

test('callLocal retries a 503 (model loading) and fails fast on a 400', async () => {
  let calls = 0;
  globalThis.fetch = async () => { calls += 1; return calls === 1 ? new Response('loading', { status: 503 }) : ok('done'); };
  assert.equal(await callLocal(BASE), 'done');
  assert.equal(calls, 2);
  calls = 0;
  globalThis.fetch = async () => { calls += 1; return new Response('bad model', { status: 400 }); };
  await assert.rejects(() => callLocal(BASE), (err) => err.status === 400 && /Local API HTTP error 400/.test(err.message));
  assert.equal(calls, 1);
});

test('callLocal refuses an empty answer and a missing URL', async () => {
  globalThis.fetch = async () => ok('  ');
  await assert.rejects(() => callLocal(BASE), /expected non-empty string/);
  await assert.rejects(() => callLocal({ ...BASE, apiUrl: undefined }), /LOCAL_API_URL/);
});
