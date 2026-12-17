import { callGroq } from './groq_client.mjs';
import { callAnthropic } from './anthropic_client.mjs';
import { callLocal } from './local_client.mjs';
import { PROVIDERS, LOCAL_PROVIDER, detectProvider, detectFallbackProvider, loadProviderConfig } from './config.mjs';
import { classifyError } from './error_taxonomy.mjs';
import { log, withSpan } from './observability.mjs';
import { estimateTokens } from './metrics.mjs';
import { assertInputBudget } from './token_budget.mjs';

const PROVIDER_CALLS = {
  anthropic: callAnthropic,
  groq: callGroq,
  local: callLocal,
};

// A non-transient 4xx other than 401/403 (unknown model, unsupported parameter) is a misconfiguration
// as much as a bad key: logged at error level too, so a successful fallback does not hide it.
const CONFIG_ERROR_STATUSES = new Set([400, 404]);

// args: the primary provider's config (loadLLMConfig) + the call itself (prompt, systemPrompt, responseFormat)
// + stage, and optionally the primary's maxInputTokens (validation, generation). The fallback never reuses
// the primary's config: it loads its own key, model and budgets.
// Optional: fallback: false pins the call to the primary (live evals: a fallback answer would be published
// as the primary model's); onAnswer({ provider, model }) is told which provider answered.
// ADR-0041: each call is an `llm_call` child span (OpenTelemetry GenAI attribute names; token counts
// as the provider billed them, or estimated and flagged so when it reported none); retries and the
// fallback logged during the call carry its span_id.
export async function callLLM(args) {
  const attributes = {
    'gen_ai.operation.name': 'chat',
    'gen_ai.request.model': args.model ?? null,
    'adl.stage': args.stage ?? 'generation',
  };
  if (Number.isInteger(args.maxTokens)) attributes['gen_ai.request.max_tokens'] = args.maxTokens;
  if (Number.isInteger(args.maxInputTokens)) attributes['adl.llm.max_input_tokens'] = args.maxInputTokens;
  return withSpan('llm_call', attributes, (span) => callProviders(args, span));
}

async function callProviders(args, span) {
  const stage = args.stage ?? 'generation';
  // Per stage: AI_PROVIDER_<STAGE> over AI_PROVIDER (ADR-0032 amendment).
  const primary = detectProvider(stage);
  // ADR-0066: a local primary has no fallback (a cloud answer would be published as the local model's).
  const fallback = primary === LOCAL_PROVIDER ? null : PROVIDERS.find(p => p !== primary);

  const errors = [];
  // Per-provider outcome on the thrown error (err.providerErrors), for callers that must tell an exhausted
  // quota from a bad response (eval circuit breaker): { provider, status } for a provider that was called
  // (status null without an HTTP response), { provider, status: null, skipped } for one that was not.
  const providerErrors = [];
  // ADR-0040: one llm_call (provider and model that answered) or llm_call_failed event per call.
  const startMs = Date.now();
  const inputTokensEst = estimateTokens(String(args.systemPrompt ?? '') + String(args.prompt ?? ''));
  const providerOutcomes = () => providerErrors.map((e) => [e.provider, e.skipped ?? e.status ?? 'error'].join(':'));
  const budgetSkipped = () => providerErrors.filter((e) => e.skipped === 'over_input_budget').map((e) => e.provider);
  // Billed usage per provider, as the API reported it (onUsage); an estimate stands in when a provider gave none.
  const usageOf = {};
  const tracked = (provider, call) => ({ ...call, onUsage: (usage) => { usageOf[provider] = usage; } });
  const usageAttributes = (usage, outputEst) => (usage
    ? {
      'gen_ai.usage.input_tokens': usage.input,
      'gen_ai.usage.output_tokens': usage.output,
      'gen_ai.usage.cache_read.input_tokens': usage.cache_read,
      'gen_ai.usage.cache_creation.input_tokens': usage.cache_write,
      'adl.usage.estimated': false,
    }
    : { 'gen_ai.usage.input_tokens': inputTokensEst, 'gen_ai.usage.output_tokens': outputEst, 'adl.usage.estimated': true });
  const answeredBy = (provider, model, isFallback, answer) => {
    span.setAttributes({
      'gen_ai.system': provider,
      'gen_ai.response.model': model,
      ...usageAttributes(usageOf[provider], estimateTokens(String(answer ?? ''))),
      'adl.llm.fallback': isFallback,
      ...(isFallback && { 'adl.llm.fallback_from': primary, 'adl.llm.providers': providerOutcomes() }),
      ...(budgetSkipped().length && { 'adl.llm.input_budget_skipped': budgetSkipped() }),
    });
    log({ stage, event: 'llm_call', level: 'info', duration_ms: Date.now() - startMs, meta: { provider, model, fallback: isFallback } });
  };
  const fail = () => {
    const providers = providerOutcomes();
    span.setAttributes({
      'gen_ai.system': primary,
      // A billed answer that failed anyway (refusal, max_tokens truncation, empty text) still costs.
      ...(usageOf[primary] && usageAttributes(usageOf[primary])),
      'adl.llm.providers': providers,
      'error.type': errorType ?? 'unknown',
      ...(budgetSkipped().length && { 'adl.llm.input_budget_skipped': budgetSkipped() }),
    });
    log({ stage, event: 'llm_call_failed', level: 'warn', duration_ms: Date.now() - startMs, meta: { providers } });
    return Object.assign(new Error(`All providers failed: ${errors.join(', ')}`), { providerErrors });
  };
  const httpStatus = (error) => (Number.isInteger(error.status) ? error.status : null);
  let errorType;
  let status;
  // Published for the fallback events instead of the message (ADR-0040 amendment, F01): the provider's
  // structured code when it gave one, else the error class.
  let providerCode;
  let called = false;
  let answered = false;
  let text;
  try {
    // An over-budget Groq primary can only end in a 413 retried until the job timeout (ADR-0028): skip it
    // without a request, so the fallback (Anthropic: no input budget) gets the prompt instead.
    assertInputBudget(stage, estimateTokens(args.systemPrompt + args.prompt), args.maxInputTokens);
    called = true;
    text = await PROVIDER_CALLS[primary](tracked(primary, args));
    answered = true;
  } catch (error) {
    errorType = error.errorType ?? classifyError(String(error.status ?? ''));
    status = error.status;
    if (typeof error.code === 'string') providerCode = error.code;
    errors.push(`${primary}: ${error.message}`);
    providerErrors.push(called
      ? { provider: primary, status: httpStatus(error) }
      : { provider: primary, status: null, skipped: 'over_input_budget' });
    // A provider's structured error code (Groq `json_validate_failed`) names the failure more precisely than
    // the status taxonomy. Logged once, before any fallback: code and status only, never the body.
    if (typeof error.code === 'string' && httpStatus(error) != null) {
      log({ stage, event: 'llm_provider_error', level: 'warn', meta: { provider: primary, error_type: error.code, status: error.status } });
    }
  }
  if (answered) {
    answeredBy(primary, args.model ?? null, false, text);
    args.onAnswer?.({ provider: primary, model: args.model ?? null });
    return text;
  }

  if (fallback === null) {
    log({ stage, event: 'llm_fallback_disabled', level: 'warn', meta: { from: primary, error_type: providerCode ?? errorType, status: status ?? null, error: errors[0] } });
    throw fail();
  }

  if (args.fallback === false) {
    errors.push(`${fallback}: skipped (fallback disabled)`);
    providerErrors.push({ provider: fallback, status: null, skipped: 'disabled' });
    log({ stage, event: 'llm_fallback_disabled', level: 'warn', meta: { from: primary, error_type: providerCode ?? errorType, status: status ?? null, error: errors[0] } });
    throw fail();
  }

  if (detectFallbackProvider(stage) !== fallback) {
    errors.push(`${fallback}: skipped (no API key configured)`);
    providerErrors.push({ provider: fallback, status: null, skipped: 'no_api_key' });
    throw fail();
  }

  let fallbackConfig;
  try {
    fallbackConfig = loadProviderConfig(fallback, stage);
  } catch (error) {
    errors.push(`${fallback}: ${error.message}`);
    providerErrors.push({ provider: fallback, status: null, skipped: 'config_error' });
    throw fail();
  }

  // The prompt was sized for the primary. A prompt over the fallback's input budget (Groq: 8K TPM) can only
  // end in a 413 retried as a rate limit until the job timeout (ADR-0028): skip the call instead.
  // The autofix budget bounds the user prompt only; the other stages bound system + user.
  const inputTokens = estimateTokens(stage === 'autofix' ? args.prompt : args.systemPrompt + args.prompt);
  if (fallbackConfig.maxInputTokens != null && inputTokens > fallbackConfig.maxInputTokens) {
    errors.push(`${fallback}: skipped (prompt ~${inputTokens} tokens over ${stage}_max_input_tokens ${fallbackConfig.maxInputTokens})`);
    providerErrors.push({ provider: fallback, status: null, skipped: 'over_input_budget' });
    throw fail();
  }

  // Any primary failure falls back. 401/403 means the primary's key is wrong: logged as an error
  // (GitHub annotation) so the misconfiguration stays visible while the fallback keeps the job running.
  const level = errorType === 'PERMANENT' || CONFIG_ERROR_STATUSES.has(status) ? 'error' : 'warn';
  log({ stage, event: 'llm_fallback', level, meta: { from: primary, to: fallback, error_type: providerCode ?? errorType, status: status ?? null, error: errors[0] } });
  try {
    const call = { prompt: args.prompt, systemPrompt: args.systemPrompt };
    if ('responseFormat' in args) call.responseFormat = args.responseFormat;
    text = await PROVIDER_CALLS[fallback](tracked(fallback, { ...fallbackConfig, ...call }));
  } catch (error) {
    errors.push(`${fallback}: ${error.message}`);
    providerErrors.push({ provider: fallback, status: httpStatus(error) });
    throw fail();
  }
  answeredBy(fallback, fallbackConfig.model ?? null, true, text);
  args.onAnswer?.({ provider: fallback, model: fallbackConfig.model ?? null });
  return text;
}
