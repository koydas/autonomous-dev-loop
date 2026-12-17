import { classifyError } from './error_taxonomy.mjs';
import { retryWithBackoff } from './retry.mjs';
import { groqUsage } from './groq_client.mjs';

// ADR-0066: an opt-in provider for a local OpenAI-compatible server (Ollama, mlx-lm, llama.cpp, LM Studio).
// The default path never reaches it: AI_PROVIDER(_<STAGE>)=local and LOCAL_API_URL must both be set, and it is never
// a fallback nor falls back (llm_client.mjs). Unlike the Groq client there is no TPM window to wait out, and a
// `seed` can be pinned (LOCAL_SEED), but that is a request, not a guarantee: measured with gpt-oss:20b at T>0, the same
// prompt and seed gave 3 distinct answers in 3 runs (koydas/harness-bench#8). Only a runtime that honours it, checked
// per model, makes a run reproducible.

// A model being loaded answers 503 on some servers; a connection refused means the server is not up yet.
const RETRYABLE_STATUS_CODES = new Set([429, 500, 502, 503, 504]);

/** LOCAL_SEED as an integer, or undefined (unset, empty, or not an integer: never sent). */
export function localSeed(env = process.env) {
  const raw = String(env.LOCAL_SEED ?? '').trim();
  return /^-?\d+$/.test(raw) ? Number(raw) : undefined;
}

export async function callLocal({
  prompt,
  systemPrompt,
  apiKey,
  model,
  apiUrl,
  temperature = 0,
  maxTokens,
  responseFormat = { type: 'json_object' },
  reasoningEffort,
  seed = localSeed(),
  stage,
  onUsage,
}) {
  if (!apiUrl) throw new Error('local provider: no API URL (set LOCAL_API_URL)');
  const payload = {
    model,
    temperature,
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: prompt },
    ],
  };
  if (maxTokens != null) payload.max_tokens = maxTokens;
  if (responseFormat) payload.response_format = responseFormat;
  // Ollama's /v1 switches Qwen3 thinking off with "none"; other servers ignore or reject unknown values.
  if (reasoningEffort) payload.reasoning_effort = reasoningEffort;
  if (seed !== undefined) payload.seed = seed;

  const rawText = await retryWithBackoff(async () => {
    let response;
    try {
      response = await fetch(apiUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}) },
        body: JSON.stringify(payload),
      });
    } catch (fetchErr) {
      fetchErr.retryable = true;
      throw fetchErr;
    }
    const text = await response.text();
    if (!response.ok) {
      const err = new Error(`Local API HTTP error ${response.status}: ${text.slice(0, 500)}`);
      err.status = response.status;
      err.errorType = classifyError(String(response.status));
      err.retryable = RETRYABLE_STATUS_CODES.has(response.status);
      throw err;
    }
    return text;
  });

  let raw;
  try {
    raw = JSON.parse(rawText);
  } catch (err) {
    throw new Error('Local API returned non-JSON response', { cause: err });
  }

  // Same OpenAI usage shape as Groq.
  const usage = groqUsage(raw);
  if (usage) onUsage?.(usage);

  const content = raw?.choices?.[0]?.message?.content;
  // A reasoning model spends max_tokens on its reasoning first: the answer can be cut before a single visible token
  // (gpt-oss:20b, reasoning_effort low: all empty at 64, some at 512, none at 2048; koydas/harness-bench#8). Raising
  // the cap is the fix; sending the same request again would end the same way, so it is never retried.
  const emptyContent = typeof content !== 'string' || content.trim() === '';
  if (emptyContent && raw?.choices?.[0]?.finish_reason === 'length') {
    const err = new Error(`Local API response truncated (finish_reason: length, max_tokens: ${maxTokens ?? 'server default'}): reasoning used the whole budget before any answer; raise local_${stage ?? '<stage>'}_max_tokens or lower the reasoning effort`);
    err.retryable = false;
    err.finishReason = 'length';
    throw err;
  }
  if (typeof content !== 'string' || content.trim() === '') {
    throw new Error('Unexpected local API response format: expected non-empty string at choices[0].message.content');
  }
  return content;
}
