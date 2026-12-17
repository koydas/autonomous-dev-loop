// ADR-0066: the local provider is opt-in, never a fallback, never falls back, and leaves the default path unchanged.
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { PROVIDERS, LOCAL_PROVIDER, detectProvider, detectFallbackProvider, loadLLMConfig } from '../lib/config.mjs';
import { callLLM } from '../lib/llm_client.mjs';
import { fitAutofixBudget } from '../lib/autofix_core.mjs';

const KEYS = ['AI_PROVIDER', 'AI_PROVIDER_GENERATION', 'AI_PROVIDER_REVIEW', 'LOCAL_API_URL', 'LOCAL_MODEL', 'LOCAL_REASONING_EFFORT', 'LOCAL_CONTEXT_WINDOW', 'LOCAL_TEMPERATURE', 'GROQ_API_KEY', 'ANTHROPIC_API_KEY', 'GROQ_MAX_RETRIES'];
const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
const realFetch = globalThis.fetch;
afterEach(() => {
  for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  globalThis.fetch = realFetch;
});
const setEnv = (vars) => { for (const k of KEYS) delete process.env[k]; Object.assign(process.env, vars); };
const URL_ = 'http://127.0.0.1:11434/v1/chat/completions';

test('PROVIDERS is unchanged: local is not one of the cloud providers', () => {
  assert.deepEqual(PROVIDERS, ['groq', 'anthropic']);
  assert.equal(LOCAL_PROVIDER, 'local');
});

test('default path: without AI_PROVIDER=local nothing selects local, whatever LOCAL_* says', () => {
  setEnv({ GROQ_API_KEY: 'g', LOCAL_API_URL: URL_, LOCAL_MODEL: 'm' });
  assert.equal(detectProvider('generation'), 'groq');
  setEnv({ ANTHROPIC_API_KEY: 'a', LOCAL_API_URL: URL_ });
  assert.equal(detectProvider('generation'), 'anthropic');
});

test('AI_PROVIDER=local without LOCAL_API_URL fails loudly instead of using a cloud provider', () => {
  setEnv({ AI_PROVIDER: 'local', GROQ_API_KEY: 'g' });
  assert.throws(() => detectProvider('generation'), /AI_PROVIDER=local needs LOCAL_API_URL/);
});

test('AI_PROVIDER=local: config needs no key, defaults the context window, forwards reasoning effort', () => {
  setEnv({ AI_PROVIDER: 'local', LOCAL_API_URL: URL_, LOCAL_MODEL: 'qwen3:14b', LOCAL_REASONING_EFFORT: 'none' });
  const c = loadLLMConfig('generation');
  assert.equal(c.provider, 'local');
  assert.equal(c.model, 'qwen3:14b');
  assert.equal(c.apiUrl, URL_);
  assert.equal(c.apiKey, undefined);
  assert.equal(c.contextWindow, 32768);
  assert.equal(c.reasoningEffort, 'none');
  assert.equal(c.maxInputTokens, undefined);
  assert.equal(c.temperature, 0);
});

test('AI_PROVIDER=local: no model configured is an error, not a silent default', () => {
  setEnv({ AI_PROVIDER: 'local', LOCAL_API_URL: URL_ });
  assert.throws(() => loadLLMConfig('generation'), /no model for stage "generation"/);
});

test('a per-stage AI_PROVIDER_<STAGE>=local only moves that stage', () => {
  setEnv({ AI_PROVIDER_REVIEW: 'local', LOCAL_API_URL: URL_, GROQ_API_KEY: 'g' });
  assert.equal(detectProvider('review'), 'local');
  assert.equal(detectProvider('generation'), 'groq');
});

test('a local primary has no fallback, even with both cloud keys set', () => {
  setEnv({ AI_PROVIDER: 'local', LOCAL_API_URL: URL_, GROQ_API_KEY: 'g', ANTHROPIC_API_KEY: 'a' });
  assert.equal(detectFallbackProvider('generation'), null);
});

test('callLLM: a local answer is reported as local; a local failure never reaches a cloud provider', async () => {
  setEnv({ AI_PROVIDER: 'local', LOCAL_API_URL: URL_, LOCAL_MODEL: 'm', GROQ_API_KEY: 'g', ANTHROPIC_API_KEY: 'a' });
  const urls = [];
  globalThis.fetch = async (u) => { urls.push(String(u)); return new Response(JSON.stringify({ choices: [{ message: { content: '{"ok":true}' } }] }), { status: 200 }); };
  let answered;
  const text = await callLLM({ ...loadLLMConfig('generation'), stage: 'generation', prompt: 'p', systemPrompt: 's', onAnswer: (a) => { answered = a; } });
  assert.equal(text, '{"ok":true}');
  assert.deepEqual(answered, { provider: 'local', model: 'm' });

  urls.length = 0;
  globalThis.fetch = async (u) => { urls.push(String(u)); return new Response('bad request', { status: 400 }); };
  await assert.rejects(
    () => callLLM({ ...loadLLMConfig('generation'), stage: 'generation', prompt: 'p', systemPrompt: 's' }),
    (err) => /All providers failed: local:/.test(err.message) && err.providerErrors.length === 1 && err.providerErrors[0].provider === 'local',
  );
  assert.ok(urls.length > 0 && urls.every((u) => u === URL_), `only the local server is called: ${urls.join(', ')}`);
});

test('fitAutofixBudget: a local model is budgeted on the configured window, not on a name lookup', () => {
  const args = { model: 'openai/gpt-oss-120b', systemTokens: 0, userWrapperTokens: 0, maxOutputBudget: 0, maxInputTokens: null, diffRatio: 0.15, feedbackRatio: 0.25 };
  assert.equal(fitAutofixBudget({ ...args, provider: 'local', localContextWindow: 16384 }).contextWindow, 16384);
  assert.equal(fitAutofixBudget({ ...args, provider: 'local' }).contextWindow, 32768);
  assert.equal(fitAutofixBudget({ ...args, provider: 'groq' }).contextWindow, 131072);
});

test('callLLM: a local answer cut by max_tokens fails once, names the key, and never falls back or re-sends the same request', async () => {
  setEnv({ AI_PROVIDER: 'local', LOCAL_API_URL: URL_, LOCAL_MODEL: 'gpt-oss:20b', GROQ_API_KEY: 'g', ANTHROPIC_API_KEY: 'a' });
  const urls = [];
  globalThis.fetch = async (u) => { urls.push(u); return new Response(JSON.stringify({ choices: [{ message: { content: '' }, finish_reason: 'length' }] }), { status: 200 }); };
  await assert.rejects(
    () => callLLM({ stage: 'review', prompt: 'p', systemPrompt: 's', model: 'gpt-oss:20b', apiUrl: URL_, maxTokens: 64 }),
    (err) => /All providers failed: local: .*finish_reason: length.*max_tokens: 64.*local_review_max_tokens/.test(err.message)
      && err.providerErrors.length === 1 && err.providerErrors[0].provider === 'local',
  );
  assert.deepEqual(urls, [URL_]);
});
