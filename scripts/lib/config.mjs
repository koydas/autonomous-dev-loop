import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { loadPrompt, interpolatePrompt } from './prompts.mjs';
import { loadModelsConfig, loadLabelsConfigAll } from './layered_config.mjs';
import { PIPELINE_ROOT } from './roots.mjs';
import { log } from './observability.mjs';

// Pipeline defaults, with the target repository's keys laid over them when ADL_CONFIG_DIR is set (ADR-0045).
export const GROQ_MODEL_DEFAULTS = loadModelsConfig();

export function loadLabelsConfig(group) {
  const all = loadLabelsConfigAll();
  const section = all[group];
  if (!section) throw new Error(`Unknown label group "${group}" in labels.yaml`);
  return section;
}

export const GROQ_API_URL_DEFAULT = 'https://api.groq.com/openai/v1/chat/completions';

const ANTHROPIC_FALLBACK_MODEL = 'claude-opus-5-5';
const ANTHROPIC_MAX_TOKENS_DEFAULT = 16000;
const ANTHROPIC_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
// `off` sends no effort, which is not "thinking off": these models cannot disable thinking (`disabled` is a 400) and,
// without an effort, run at their own default (Opus 5.5 medium, Sonnet 5.5 high). Rejected rather than silently run so.
const THINKING_ALWAYS_ON_MODELS = new Set(['claude-opus-5-5', 'claude-sonnet-5-5']);

const STAGES = ['validation', 'generation', 'review', 'autofix', 'conflicts'];

// anthropic_<stage> in config/models.yaml; ANTHROPIC_MODEL overrides every stage at runtime.
export const ANTHROPIC_MODEL_DEFAULTS = Object.fromEntries(
  STAGES.map(stage => [stage, GROQ_MODEL_DEFAULTS[`anthropic_${stage}`] ?? ANTHROPIC_FALLBACK_MODEL]),
);

export function requireEnv(name) {
  const value = (process.env[name] || '').trim();
  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

export const PROVIDERS = ['groq', 'anthropic'];
export const DEFAULT_PROVIDER = 'groq';

// ADR-0066: a local OpenAI-compatible server, outside PROVIDERS on purpose. It is never detected from a key, never a
// fallback and never falls back: only an explicit AI_PROVIDER(_<STAGE>)=local with LOCAL_API_URL set selects it.
export const LOCAL_PROVIDER = 'local';
export const LOCAL_CONTEXT_WINDOW_DEFAULT = 32768;
const LOCAL_MAX_TOKENS_DEFAULT = 4096;

const PROVIDER_KEY_ENV = { groq: 'GROQ_API_KEY', anthropic: 'ANTHROPIC_API_KEY' };
const hasKey = (provider) => Boolean(process.env[PROVIDER_KEY_ENV[provider]]?.trim());

// detectProvider() runs several times per LLM call: report each misconfiguration once per process.
const reportedConfigWarnings = new Set();
function warnConfigOnce(message, meta) {
  if (reportedConfigWarnings.has(message)) return;
  reportedConfigWarnings.add(message);
  log({ stage: 'config', event: 'provider_config_fallback', level: 'warn', meta: { message, ...meta } });
}

// AI_PROVIDER (or AI_PROVIDER_<STAGE>) resolved to a provider. A bad value never fails the job: an unknown
// value yields to `otherwise`, and a provider whose key is missing yields to the one that has a key. Both are logged.
function resolveProvider(name, raw, otherwise) {
  const otherThan = (p) => PROVIDERS.find(x => x !== p);
  const explicit = raw.toLowerCase();
  // Opt-in only, and loud: a local run silently served by a cloud provider would be published as the local model's.
  if (explicit === LOCAL_PROVIDER) {
    if (!process.env.LOCAL_API_URL?.trim()) throw new Error(`${name}=local needs LOCAL_API_URL (the chat completions URL of the local server)`);
    return LOCAL_PROVIDER;
  }
  if (!PROVIDERS.includes(explicit)) {
    const provider = otherwise();
    warnConfigOnce(`${name} "${raw}" is not ${PROVIDERS.join(' or ')}: using ${provider}`, { variable: name, ai_provider: raw, provider });
    return provider;
  }
  if (!hasKey(explicit) && hasKey(otherThan(explicit))) {
    const other = otherThan(explicit);
    warnConfigOnce(`${name}=${explicit} but ${PROVIDER_KEY_ENV[explicit]} is not set: using ${other}`, { variable: name, ai_provider: raw, provider: other });
    return other;
  }
  return explicit;
}

function repoWideProvider() {
  const keyBased = hasKey('anthropic') && !hasKey('groq') ? 'anthropic' : DEFAULT_PROVIDER;
  const raw = process.env.AI_PROVIDER?.trim();
  return raw ? resolveProvider('AI_PROVIDER', raw, () => keyBased) : keyBased;
}

// Primary provider (ADR-0032). With a stage, AI_PROVIDER_<STAGE> (VALIDATION, GENERATION, REVIEW, AUTOFIX, CONFLICTS)
// overrides AI_PROVIDER for that stage only; an unknown per-stage value yields to the repo-wide provider.
export function detectProvider(stage) {
  const name = STAGES.includes(stage) ? `AI_PROVIDER_${stage.toUpperCase()}` : null;
  const raw = name && process.env[name]?.trim();
  return raw ? resolveProvider(name, raw, repoWideProvider) : repoWideProvider();
}

// ADR-0038 amendment: review diff cap of a provider with no input budget. Groq's diff is bounded by
// review_max_input_tokens instead, so it has none (null).
export const ANTHROPIC_REVIEW_MAX_DIFF_CHARS_DEFAULT = 200000;

/** Review diff cap in chars for `provider`: anthropic_review_max_diff_chars on Anthropic (default 200000), null on Groq. */
export function reviewMaxDiffChars(provider, defaults = GROQ_MODEL_DEFAULTS) {
  if (provider !== 'anthropic') return null;
  const raw = defaults.anthropic_review_max_diff_chars;
  if (raw === undefined) return ANTHROPIC_REVIEW_MAX_DIFF_CHARS_DEFAULT;
  const chars = Number(raw);
  if (!Number.isInteger(chars) || chars <= 0) {
    throw new Error(`Invalid anthropic_review_max_diff_chars: ${raw} (must be a positive integer)`);
  }
  return chars;
}

// The provider that is not the stage's primary one, when its API key is set; null otherwise (no fallback).
export function detectFallbackProvider(stage) {
  const primary = detectProvider(stage);
  if (primary === LOCAL_PROVIDER) return null;
  const fallback = PROVIDERS.find(p => p !== primary);
  return process.env[PROVIDER_KEY_ENV[fallback]]?.trim() ? fallback : null;
}

export function loadLLMConfig(stage = 'generation') {
  return loadProviderConfig(detectProvider(stage), stage);
}

// Config for one provider, independent of AI_PROVIDER(_<STAGE>): the fallback call needs its own key, model and budgets.
export function loadProviderConfig(provider, stage = 'generation') {
  if (provider === LOCAL_PROVIDER) return loadLocalConfig(stage);
  if (!PROVIDERS.includes(provider)) {
    throw new Error(`Unknown provider "${provider}" (must be ${PROVIDERS.join(' or ')})`);
  }

  if (provider === 'anthropic') {
    const apiKey = requireEnv('ANTHROPIC_API_KEY');
    const model = (process.env.ANTHROPIC_MODEL || ANTHROPIC_MODEL_DEFAULTS[stage] || ANTHROPIC_MODEL_DEFAULTS.generation).trim();
    const apiUrl = process.env.ANTHROPIC_API_URL?.trim() || undefined;

    // Thinking tokens count toward max_tokens: the Groq budgets (8K TPM) do not apply here.
    const rawMaxTokens = GROQ_MODEL_DEFAULTS[`anthropic_${stage}_max_tokens`] ?? GROQ_MODEL_DEFAULTS.anthropic_max_tokens;
    const maxTokens = rawMaxTokens === undefined ? ANTHROPIC_MAX_TOKENS_DEFAULT : parseInt(rawMaxTokens, 10);
    if (isNaN(maxTokens) || maxTokens <= 0) {
      throw new Error(`Invalid anthropic max_tokens for stage "${stage}": ${rawMaxTokens} (must be a positive integer)`);
    }

    // Sent as output_config.effort. ANTHROPIC_EFFORT overrides every stage; `off` sends none (model default),
    // for models that reject effort (Sonnet 4.5, Haiku 4.5) only.
    const envEffort = process.env.ANTHROPIC_EFFORT?.trim().toLowerCase();
    let effort = envEffort || (GROQ_MODEL_DEFAULTS[`anthropic_${stage}_effort`] ?? GROQ_MODEL_DEFAULTS.anthropic_effort);
    if (effort === 'off' && THINKING_ALWAYS_ON_MODELS.has(model)) {
      const source = envEffort ? 'ANTHROPIC_EFFORT' : `config/models.yaml anthropic_${stage}_effort`;
      throw new Error(`Invalid anthropic effort for stage "${stage}": ${source}=off is not supported by ${model} (thinking cannot be disabled; without an effort it runs at its default). Use low, medium, high, xhigh or max`);
    }
    if (effort === 'off') effort = undefined;
    if (effort !== undefined && !ANTHROPIC_EFFORTS.includes(effort)) {
      throw new Error(`Invalid anthropic effort for stage "${stage}": ${effort} (must be ${ANTHROPIC_EFFORTS.join(', ')} or off)`);
    }

    // No temperature: sampling parameters are rejected (400) by Opus 4.7+ and Opus 5.x.
    return { provider, apiKey, model, apiUrl, maxTokens, reasoningEffort: effort };
  }

  const apiKey = requireEnv('GROQ_API_KEY');
  const model = (process.env.GROQ_MODEL || GROQ_MODEL_DEFAULTS[stage] || GROQ_MODEL_DEFAULTS.generation).trim();
  const apiUrl = (process.env.GROQ_API_URL || GROQ_API_URL_DEFAULT).trim();
  const rawTemp = GROQ_MODEL_DEFAULTS[`${stage}_temperature`] ?? GROQ_MODEL_DEFAULTS.temperature;
  let temperature;
  if (rawTemp !== undefined) {
    temperature = parseFloat(rawTemp);
    if (isNaN(temperature) || temperature < 0 || temperature > 2) {
      throw new Error(`Invalid temperature for stage "${stage}": ${rawTemp} (must be a number between 0 and 2)`);
    }
  }
  const rawMaxTokens = GROQ_MODEL_DEFAULTS[`${stage}_max_tokens`] ?? GROQ_MODEL_DEFAULTS.max_tokens;
  let maxTokens;
  if (rawMaxTokens !== undefined) {
    maxTokens = parseInt(rawMaxTokens, 10);
    if (isNaN(maxTokens) || maxTokens <= 0) {
      throw new Error(`Invalid max_tokens for stage "${stage}": ${rawMaxTokens} (must be a positive integer)`);
    }
  }

  const rawMaxInputTokens = GROQ_MODEL_DEFAULTS[`${stage}_max_input_tokens`] ?? GROQ_MODEL_DEFAULTS.max_input_tokens;
  let maxInputTokens;
  if (rawMaxInputTokens !== undefined) {
    maxInputTokens = parseInt(rawMaxInputTokens, 10);
    if (isNaN(maxInputTokens) || maxInputTokens <= 0) {
      throw new Error(`Invalid max_input_tokens for stage "${stage}": ${rawMaxInputTokens} (must be a positive integer)`);
    }
  }

  const rawDiffRatio = GROQ_MODEL_DEFAULTS[`${stage}_diff_ratio`] ?? GROQ_MODEL_DEFAULTS.diff_ratio;
  let diffRatio;
  if (rawDiffRatio !== undefined) {
    diffRatio = parseFloat(rawDiffRatio);
    if (isNaN(diffRatio) || diffRatio <= 0 || diffRatio >= 1) {
      throw new Error(`Invalid diff_ratio for stage "${stage}": ${rawDiffRatio} (must be a number between 0 and 1 exclusive)`);
    }
  }

  const rawFeedbackRatio = GROQ_MODEL_DEFAULTS[`${stage}_feedback_ratio`] ?? GROQ_MODEL_DEFAULTS.feedback_ratio;
  let feedbackRatio;
  if (rawFeedbackRatio !== undefined) {
    feedbackRatio = parseFloat(rawFeedbackRatio);
    if (isNaN(feedbackRatio) || feedbackRatio <= 0 || feedbackRatio >= 1) {
      throw new Error(`Invalid feedback_ratio for stage "${stage}": ${rawFeedbackRatio} (must be a number between 0 and 1 exclusive)`);
    }
  }

  if (diffRatio !== undefined && feedbackRatio !== undefined && diffRatio + feedbackRatio >= 1) {
    throw new Error(`Invalid ratio config for stage "${stage}": autofix_diff_ratio (${diffRatio}) + autofix_feedback_ratio (${feedbackRatio}) must sum to less than 1.0`);
  }

  // GROQ_REASONING_EFFORT overrides every stage (like GROQ_MODEL); `off` drops the parameter for non-reasoning models.
  const envReasoningEffort = process.env.GROQ_REASONING_EFFORT?.trim().toLowerCase();
  let reasoningEffort = envReasoningEffort || (GROQ_MODEL_DEFAULTS[`${stage}_reasoning_effort`] ?? GROQ_MODEL_DEFAULTS.reasoning_effort);
  if (reasoningEffort === 'off') reasoningEffort = undefined;
  if (reasoningEffort !== undefined && !['low', 'medium', 'high'].includes(reasoningEffort)) {
    throw new Error(`Invalid reasoning_effort for stage "${stage}": ${reasoningEffort} (must be low, medium, high or off)`);
  }

  return { provider, apiKey, model, apiUrl, temperature, maxTokens, maxInputTokens, diffRatio, feedbackRatio, reasoningEffort };
}

const positiveInt = (raw, what) => {
  if (raw === undefined || raw === null || String(raw).trim() === '') return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) throw new Error(`Invalid ${what}: ${raw} (must be a positive integer)`);
  return n;
};

// ADR-0066. Model: LOCAL_MODEL over local_<stage> over local_model (config/models.yaml); no default, a local model is a
// choice. The Groq budgets (8K TPM) do not apply: local_<stage>_max_input_tokens is optional, and the context window
// (LOCAL_CONTEXT_WINDOW, local_context_window) bounds the auto-fix budget instead. Ratios are the stage's own keys.
function loadLocalConfig(stage) {
  const d = GROQ_MODEL_DEFAULTS;
  const model = (process.env.LOCAL_MODEL || d[`local_${stage}`] || d.local_model || '').trim();
  if (!model) throw new Error(`local provider: no model for stage "${stage}" (set LOCAL_MODEL or local_${stage} in config/models.yaml)`);
  const apiUrl = process.env.LOCAL_API_URL?.trim();
  if (!apiUrl) throw new Error('local provider: LOCAL_API_URL is not set');
  const apiKey = process.env.LOCAL_API_KEY?.trim() || undefined;

  const rawTemp = process.env.LOCAL_TEMPERATURE ?? d[`local_${stage}_temperature`] ?? d[`${stage}_temperature`];
  let temperature;
  if (rawTemp !== undefined && String(rawTemp).trim() !== '') {
    temperature = Number(rawTemp);
    if (!Number.isFinite(temperature) || temperature < 0 || temperature > 2) throw new Error(`Invalid local temperature for stage "${stage}": ${rawTemp} (must be a number between 0 and 2)`);
  }
  const maxTokens = positiveInt(d[`local_${stage}_max_tokens`], `local_${stage}_max_tokens`) ?? LOCAL_MAX_TOKENS_DEFAULT;
  const maxInputTokens = positiveInt(d[`local_${stage}_max_input_tokens`], `local_${stage}_max_input_tokens`);
  const contextWindow = positiveInt(process.env.LOCAL_CONTEXT_WINDOW ?? d.local_context_window, 'local context window') ?? LOCAL_CONTEXT_WINDOW_DEFAULT;

  const ratio = (key) => {
    const raw = d[`${stage}_${key}`] ?? d[key];
    if (raw === undefined) return undefined;
    const v = parseFloat(raw);
    if (isNaN(v) || v <= 0 || v >= 1) throw new Error(`Invalid ${key} for stage "${stage}": ${raw} (must be a number between 0 and 1 exclusive)`);
    return v;
  };
  const diffRatio = ratio('diff_ratio');
  const feedbackRatio = ratio('feedback_ratio');
  if (diffRatio !== undefined && feedbackRatio !== undefined && diffRatio + feedbackRatio >= 1) {
    throw new Error(`Invalid ratio config for stage "${stage}": diff_ratio (${diffRatio}) + feedback_ratio (${feedbackRatio}) must sum to less than 1.0`);
  }
  // Sent as is (e.g. `none` switches Qwen3 thinking off on Ollama); `off` or empty sends nothing.
  const rawEffort = (process.env.LOCAL_REASONING_EFFORT ?? d[`local_${stage}_reasoning_effort`] ?? '').trim().toLowerCase();
  const reasoningEffort = rawEffort && rawEffort !== 'off' ? rawEffort : undefined;

  return { provider: LOCAL_PROVIDER, apiKey, model, apiUrl, temperature, maxTokens, maxInputTokens, contextWindow, diffRatio, feedbackRatio, reasoningEffort };
}

export function loadConfigFromEnv() {
  const issueNumber = requireEnv('ISSUE_NUMBER');
  const issueTitle = requireEnv('ISSUE_TITLE');
  const issueBody = (process.env.ISSUE_BODY || '').trim() || '(no body provided)';

  const { apiKey, model, apiUrl, temperature, maxTokens, reasoningEffort } = loadLLMConfig('generation');

  return {
    issueNumber,
    issueTitle,
    issueBody,
    apiKey,
    model,
    apiUrl,
    temperature,
    maxTokens,
    reasoningEffort,
  };
}

export function buildDeterministicPrompt({
  issueNumber,
  issueTitle,
  issueBody,
  fileContents = 'No existing files identified as relevant to this issue.',
}) {
  const template = loadPrompt('generation-user');
  return interpolatePrompt(template, { issueNumber, issueTitle, issueBody, fileContents });
}

export function validateStartup(promptsDirOverride) {
  requireEnv('GITHUB_TOKEN');
  requireEnv('GITHUB_REPOSITORY');
  requireEnv('GITHUB_EVENT_PATH');
  requireEnv('ISSUE_NUMBER');
  requireEnv('ISSUE_TITLE');
  const promptsDir = promptsDirOverride ?? resolve(PIPELINE_ROOT, 'prompts');
  const generationSystemPromptPath = resolve(promptsDir, 'generation-system.md');
  const generationUserPromptPath = resolve(promptsDir, 'generation-user.md');
  if (!existsSync(generationSystemPromptPath)) {
    throw new Error(`Prompt file not found: ${generationSystemPromptPath}`);
  }
  if (!existsSync(generationUserPromptPath)) {
    throw new Error(`Prompt file not found: ${generationUserPromptPath}`);
  }
}
