#!/usr/bin/env node
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import { requireEnv, loadLLMConfig, loadLabelsConfig } from './lib/config.mjs';
import { callLLM } from './lib/llm_client.mjs';
import { loadPrompt } from './lib/prompts.mjs';
import { validateAiOutput, writeGeneratedFiles, GuardrailError } from './lib/output_writer.mjs';
import { log, error as logError, setLogContext, logStart, logEnd, logSummary } from './lib/logger.mjs';
import { log as obsLog, createTracer } from './lib/observability.mjs';
import { retryWithBackoff, transientHttpError, isRetrySafeGitHubRequest } from './lib/retry.mjs';
import { writeCheckpoint, readCheckpoint } from './lib/checkpoint.mjs';
import { appendMetric, estimateTokens } from './lib/metrics.mjs';
import { guardrailErrorFor, guardrailRules } from './lib/static_verifier.mjs';
import { resolveBudgetRatios, fitAutofixBudget, listChangedFiles, buildAutofixContext, parseAutofixResponse, findAutofixViolations } from './lib/autofix_core.mjs';
import { stripUnsubstantiated } from './lib/review_findings.mjs';
import { parseReviewMarker, decideAutofixRun, hasNoProposedChanges, isCommitSha, findReviewComment } from './lib/review_marker.mjs';
import { randomUUID } from 'node:crypto';
import { isSelfTarget } from './lib/roots.mjs';
import { appendOutputs } from './lib/github_output.mjs';
import { loadLessons } from './lib/lessons_loader.mjs';

let tracer;

process.on('unhandledRejection', async (reason) => {
  const err = reason instanceof Error ? reason : new Error(String(reason));
  logError('Unhandled promise rejection', { error: err.message, stack: err.stack });
  logSummary({ success: false, stepsCompleted: [], errors: [err.message] });
  obsLog({ stage: 'autofix', event: 'autofix.error', level: 'error', meta: { error: err.message } });
  tracer?.endSpan('autofix', { outcome: 'failed', meta: { error: err.message } });
  await tracer?.finalize('failed');
  process.exit(1);
});

const MAX_ATTEMPTS = 3;
const ATTEMPT_LABEL_PREFIX = 'auto-fix-attempt-';

const TRUSTED_COMMENT_ASSOCIATIONS = ['OWNER', 'MEMBER', 'COLLABORATOR'];

function isManualRerunRequested(eventPayload) {
  const action = eventPayload?.action;
  const body = eventPayload?.comment?.body || '';
  if (!['created', 'edited'].includes(action) || typeof body !== 'string') return false;
  // Defense in depth: do not rely on the workflow `if:` filter alone.
  if (!TRUSTED_COMMENT_ASSOCIATIONS.includes(eventPayload?.comment?.author_association)) return false;
  return /-\s*\[x\]\s*(relancer\s+auto\s*fixer|rerun\s+auto\s*-?\s*fix(er)?)/i.test(body);
}

const CHECKPOINT_DIR = path.resolve('./checkpoints');

// Layout matches lib/checkpoint.mjs: checkpoints/<runId>/<step>.json. Only the
// `autofix` step is reset; `review.json` is a workflow prerequisite and must survive.
async function cleanupCheckpointFiles(checkpointRunId) {
  const autofixFile = path.join(CHECKPOINT_DIR, String(checkpointRunId), 'autofix.json');
  try {
    await fsPromises.unlink(autofixFile);
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
  return [path.relative(CHECKPOINT_DIR, autofixFile)];
}

const githubToken = requireEnv('GITHUB_TOKEN');
const repository = requireEnv('GITHUB_REPOSITORY');
const eventPath = requireEnv('GITHUB_EVENT_PATH');
const { provider: llmProvider, apiKey: llmApiKey, model, apiUrl, temperature: llmTemperature, maxTokens: llmMaxTokens, maxInputTokens: cfgMaxInputTokens, diffRatio: cfgDiffRatio, feedbackRatio: cfgFeedbackRatio, reasoningEffort, contextWindow: localContextWindow } = loadLLMConfig('autofix');
const baseSystemPrompt = loadPrompt('auto-fix-system');
const userPromptTemplate = loadPrompt('auto-fix-user');

let event;
try {
  event = JSON.parse(fs.readFileSync(eventPath, 'utf8'));
} catch (err) {
  throw new Error(`Failed to parse GitHub event payload: ${err.message}`, { cause: err });
}
if (!event || typeof event !== 'object') throw new Error('GitHub event payload is not a valid object');

const prNumber = event.pull_request?.number ?? event.issue?.number;
if (!prNumber) throw new Error('Missing GitHub payload field: expected pull_request.number or issue.number');

// Defense in depth: the workflow `if:` already filters issue_comment events, but the
// script must not run the LLM loop for any comment that is not a trusted rerun request.
if (event.issue && event.comment && !isManualRerunRequested(event)) {
  log('Ignoring issue_comment event: not a trusted manual rerun request', {
    prNumber,
    authorAssociation: event.comment.author_association ?? null,
  });
  // Before the tracer: stderr only, no trace file and so no run record (ADR-0040).
  obsLog({ stage: 'autofix', event: 'autofix.skipped', level: 'info', meta: { reason: 'untrusted_comment', prNumber } });
  process.exit(0);
}

const reviewBody = (event.review?.body || '').trim();
const reviewId = event.review?.id;

const [owner, repo] = repository.split('/');
const githubApiBase = (process.env.GITHUB_API_URL || 'https://api.github.com').trim();

const githubHeaders = {
  Authorization: `Bearer ${githubToken}`,
  'Content-Type': 'application/json',
  'X-GitHub-Api-Version': '2022-11-28',
};

async function ghFetch(endpoint, options = {}) {
  // 429/5xx are retried (ADR-0022); every other status is returned unchanged so callers
  // keep checking .ok. When retries are exhausted, the last 429/5xx Response is returned.
  // Non-retry-safe POSTs (comments) are not replayed after a 5xx or network error.
  const retrySafe = isRetrySafeGitHubRequest(options.method, endpoint);
  let lastTransientRes = null;
  try {
    return await retryWithBackoff(async () => {
      lastTransientRes = null;
      let res;
      try {
        res = await fetch(`${githubApiBase}${endpoint}`, {
          ...options,
          headers: { ...githubHeaders, ...(options.headers || {}) },
        });
      } catch (fetchErr) {
        if (!retrySafe) fetchErr.retryable = false;
        throw fetchErr;
      }
      const transientErr = transientHttpError(res, `GitHub API (${endpoint})`, { retrySafe });
      if (transientErr) {
        lastTransientRes = res;
        throw transientErr;
      }
      return res;
    });
  } catch (err) {
    if (lastTransientRes) return lastTransientRes;
    throw new Error(`Network error calling GitHub API (${endpoint}): ${err.message}`, { cause: err });
  }
}

// ADR-0040: the html_url GitHub returns for a created object, for the run journal; never throws.
const htmlUrlOf = (res) => Promise.resolve().then(() => res?.json()).then((o) => o?.html_url ?? null, () => null);

// GET /issues/{n}/comments lists oldest first and ignores sort/direction: read every page,
// then keep the most recent comment by a trusted author (review_marker.mjs).
async function loadLatestAutomatedReviewComment() {
  const comments = [];
  for (let page = 1; ; page++) {
    const commentsRes = await ghFetch(
      `/repos/${owner}/${repo}/issues/${prNumber}/comments?per_page=100&page=${page}`,
    );
    if (!commentsRes.ok) {
      logError('Automated review comment fallback fetch failed', { prNumber, statusCode: commentsRes.status, page });
      return null;
    }

    const batch = await commentsRes.json();
    if (!Array.isArray(batch)) break;
    comments.push(...batch);
    if (batch.length < 100) break;
  }
  return findReviewComment(comments, '## \u{1F50D} Automated Code Review')?.body ?? null;
}

const runId = process.env.GITHUB_RUN_ID ?? randomUUID();
const traceDir = path.join(process.cwd(), 'observability', 'traces');
tracer = createTracer({ runId, issueNumber: null, traceDir });
tracer.startSpan('autofix', { prNumber });

let nextAttempt = null;
let autofixStartMs = Date.now();

async function applyAttemptLabel(attempt) {
  const attemptLabelName = `${ATTEMPT_LABEL_PREFIX}${attempt}`;
  const createLabelRes = await ghFetch(`/repos/${owner}/${repo}/labels`, {
    method: 'POST',
    body: JSON.stringify({
      name: attemptLabelName,
      color: 'fbca04',
      description: `Auto-fix iteration ${attempt}`,
    }),
  });
  if (!createLabelRes.ok && createLabelRes.status !== 422) {
    throw new Error(`Auto-fix label create failed: ${createLabelRes.status}`);
  }

  const applyLabelRes = await ghFetch(`/repos/${owner}/${repo}/issues/${prNumber}/labels`, {
    method: 'POST',
    body: JSON.stringify({ labels: [attemptLabelName] }),
  });
  if (!applyLabelRes.ok) {
    throw new Error(`Auto-fix label apply failed: ${applyLabelRes.status}`);
  }
  obsLog({ stage: 'autofix', event: 'autofix.attempt_labeled', level: 'info', meta: { prNumber, attempt, label: attemptLabelName } });
}

// No-op exit (ADR-0028): no push, no failed check.
async function skipAutofix(reason, meta = {}, level = 'info') {
  log('Auto-fix skipped', { prNumber, reason, ...meta });
  obsLog({ stage: 'autofix', event: 'autofix.skipped', level, duration_ms: Date.now() - autofixStartMs, meta: { reason, attempt: nextAttempt, prNumber, ...meta } });
  tracer.endSpan('autofix', { outcome: 'skipped', meta: { reason } });
  await tracer.finalize('partial');
  process.exit(0);
}

try {
// A changes-requested label can outlive its review: when the latest automated review
// approved the current head, there is nothing to fix and no LLM call is made. An explicit
// checkbox rerun by a trusted human still runs.
const prMetaRes = await ghFetch(`/repos/${owner}/${repo}/pulls/${prNumber}`);
if (!prMetaRes.ok) throw new Error(`PR metadata fetch failed: ${prMetaRes.status}`);
const prMeta = await prMetaRes.json();
const headSha = isCommitSha(prMeta?.head?.sha) ? prMeta.head.sha : null;
const latestReviewCommentBody = await loadLatestAutomatedReviewComment();
const autofixDecision = decideAutofixRun({ headSha, previous: parseReviewMarker(latestReviewCommentBody), manualRerun: isManualRerunRequested(event) });
if (!autofixDecision.run) await skipAutofix(autofixDecision.reason, { headSha });

const labelsRes = await ghFetch(`/repos/${owner}/${repo}/issues/${prNumber}/labels`);
if (!labelsRes.ok) throw new Error(`Label list failed: ${labelsRes.status}`);
const prLabels = await labelsRes.json();

const manualRerunRequested = isManualRerunRequested(event);
if (manualRerunRequested) {
  const attemptLabels = prLabels
    .map((l) => l.name)
    .filter((name) => name.startsWith(ATTEMPT_LABEL_PREFIX));
  for (const labelName of attemptLabels) {
    const removeRes = await ghFetch(`/repos/${owner}/${repo}/issues/${prNumber}/labels/${encodeURIComponent(labelName)}`, { method: 'DELETE' });
    if (!removeRes.ok && removeRes.status !== 404) {
      throw new Error(`Failed to remove label ${labelName}: ${removeRes.status}`);
    }
  }
  const removedCheckpointFiles = await cleanupCheckpointFiles(process.env.CHECKPOINT_RUN_ID ?? `pr-${prNumber}`);
  appendOutputs([['summary', 'Manual auto-fix reset triggered via checkbox.'], ['attempt_number', 1]]);
  log('Manual auto-fix rerun requested via comment checkbox', { prNumber, removedLabels: attemptLabels.length, removedCheckpointFiles: removedCheckpointFiles.length });
  obsLog({ stage: 'autofix', event: 'autofix.reset', level: 'info', meta: { prNumber, removed_labels: attemptLabels, removed_checkpoints: removedCheckpointFiles.length } });
}

const refreshedLabelsRes = await ghFetch(`/repos/${owner}/${repo}/issues/${prNumber}/labels`);
if (!refreshedLabelsRes.ok) throw new Error(`Label list failed after reset: ${refreshedLabelsRes.status}`);
const refreshedLabels = await refreshedLabelsRes.json();
const attemptCount = refreshedLabels.filter((l) => l.name.startsWith(ATTEMPT_LABEL_PREFIX)).length;

if (attemptCount >= MAX_ATTEMPTS) {
  const exhaustedBody = `## \u{1F92A} Auto-Fix Exhausted\n\nMaximum auto-fix attempts (${MAX_ATTEMPTS}) reached on this PR. Please review the remaining issues manually.`;
  const exhaustedRes = await ghFetch(`/repos/${owner}/${repo}/issues/${prNumber}/comments`, {
    method: 'POST',
    body: JSON.stringify({ body: exhaustedBody }),
  });
  log('Max auto-fix attempts reached', { prNumber, attemptCount });
  obsLog({ stage: 'autofix', event: 'autofix.max_attempts_reached', level: 'warn', meta: { attempt: MAX_ATTEMPTS, prNumber, url: exhaustedRes?.ok ? await htmlUrlOf(exhaustedRes) : null } });
  tracer.startSpan('autofix', { prNumber, attempt: MAX_ATTEMPTS });
  tracer.endSpan('autofix', { outcome: 'skipped', meta: { reason: 'max_attempts_reached' } });
  await tracer.finalize('partial');

  const exhaustedRunId = process.env.CHECKPOINT_RUN_ID ?? `pr-${prNumber}`;
  const exhaustedMetricsCheckpoint = await readCheckpoint(exhaustedRunId, 'pr_metrics');
  if (exhaustedMetricsCheckpoint?.data) {
    const m = exhaustedMetricsCheckpoint.data;
    await appendMetric({
      type: 'pr',
      run_id: process.env.GITHUB_RUN_ID ? `${process.env.GITHUB_RUN_ID}-${process.env.GITHUB_RUN_ATTEMPT ?? 1}` : `local-${Date.now()}`,
      pr_number: prNumber,
      issue_number: m.issue_number,
      final_verdict: 'MANUAL',
      review_cycles: m.review_cycles,
      request_changes_count: m.request_changes_count,
      auto_fix_pushes: m.auto_fix_pushes,
      started_at: m.started_at,
      ended_at: new Date().toISOString(),
      total_input_tokens_est: m.total_input_tokens_est,
      total_output_tokens_est: m.total_output_tokens_est,
    });
    log('PR metrics recorded', { prNumber, verdict: 'MANUAL' });
  }

  process.exit(0);
}

nextAttempt = attemptCount + 1;
autofixStartMs = Date.now();

log('Starting auto-fix', { prNumber, attempt: nextAttempt });
obsLog({ stage: 'autofix', event: 'autofix.start', level: 'info', meta: { attempt: nextAttempt, prNumber } });
tracer.startSpan('autofix', { prNumber, attempt: nextAttempt });

setLogContext({ run_id: runId, step: 'auto-fix', attempt: nextAttempt });

const feedbackParts = [];
if (reviewBody) feedbackParts.push(reviewBody);

if (reviewId) {
  const inlineRes = await ghFetch(
    `/repos/${owner}/${repo}/pulls/${prNumber}/reviews/${reviewId}/comments`,
  );
  if (!inlineRes.ok) {
    throw new Error(`Review inline comments fetch failed: ${inlineRes.status}`);
  }
  const inlineComments = await inlineRes.json();
  for (const c of inlineComments) {
    feedbackParts.push(`**${c.path}** (line ${c.original_line || c.line || '?'}):\n${c.body}`);
  }
}

if (!feedbackParts.length) {
  if (latestReviewCommentBody) {
    // RV-05: the findings the review could not substantiate are in a section of their own, which the fixer is not sent.
    feedbackParts.push(stripUnsubstantiated(latestReviewCommentBody));
    log('Using latest automated review comment as feedback fallback', { prNumber });
  }
}

const { diffRatio: effectiveDiffRatio, feedbackRatio: effectiveFeedbackRatio } = resolveBudgetRatios({ diffRatio: cfgDiffRatio, feedbackRatio: cfgFeedbackRatio });

// ADR-0051: constraints the recent runs of this repository broke again and again, appended to the system prompt
// (empty when none recurs, the metrics branch cannot be read, or ADL_LESSONS=off). Counted in the budget below.
const { context: lessonsContext } = await loadLessons({ stage: 'autofix', repository, token: githubToken, apiBase: githubApiBase });
const systemPrompt = baseSystemPrompt + lessonsContext;
const systemTokens = estimateTokens(systemPrompt);
const userWrapperTokens = estimateTokens(userPromptTemplate.replace(/\{\{[^}]+\}\}/g, ''));
const maxOutputBudget = llmMaxTokens ?? 4096;
const budgets = fitAutofixBudget({ provider: llmProvider, model, systemTokens, userWrapperTokens, maxOutputBudget, maxInputTokens: cfgMaxInputTokens, diffRatio: effectiveDiffRatio, feedbackRatio: effectiveFeedbackRatio, localContextWindow });
const { inputBudget, diffBudget, feedbackBudget, fileBudget } = budgets;

const diffRes = await ghFetch(`/repos/${owner}/${repo}/pulls/${prNumber}`, {
  headers: { Accept: 'application/vnd.github.v3.diff' },
});
if (!diffRes.ok) throw new Error(`Diff fetch failed: ${diffRes.status}`);
const rawDiff = await diffRes.text();
const allChangedFiles = listChangedFiles(rawDiff);

const SELF_PATH = 'scripts/auto_fix_pr.mjs';
// ADR-0045: SELF_PATH names this pipeline's script; in another repository it is just a path.
if (isSelfTarget() && allChangedFiles.includes(SELF_PATH)) {
  const selfModRes = await ghFetch(`/repos/${owner}/${repo}/issues/${prNumber}/comments`, {
    method: 'POST',
    body: JSON.stringify({
      body: `## 🤖 Auto-Fix Skipped\n\nThis PR modifies \`${SELF_PATH}\`. Automated self-modification is disabled to prevent feedback loops. Please review and merge this PR manually.`,
    }),
  });
  log('Auto-fix skipped: PR modifies auto_fix_pr.mjs itself', { prNumber });
  obsLog({ stage: 'autofix', event: 'autofix.skipped', level: 'warn', duration_ms: Date.now() - autofixStartMs, meta: { reason: 'self_modification', attempt: nextAttempt, prNumber, url: selfModRes?.ok ? await htmlUrlOf(selfModRes) : null } });
  tracer.endSpan('autofix', { outcome: 'skipped', meta: { reason: 'self_modification' } });
  await tracer.finalize('partial');
  process.exit(0);
}

const repoRoot = path.resolve(process.cwd());
// Snapshot of the dependencies before the LLM call, for the import check (ADR-0019); the files are shown or
// withheld, never cut silently (ADR-0029). The context is built by the module shared with the autofix eval suite.
const { reviewFeedback, diff, dependencies, shownPaths, hiddenPaths, fileContents, userPrompt, budgetCuts } = await buildAutofixContext({
  root: repoRoot,
  userPromptTemplate,
  feedbackParts,
  rawDiff,
  budgets,
  onWithheld: ({ path: filePath, reason }) => obsLog({ stage: 'autofix', event: 'autofix.file_withheld', level: 'warn', meta: { prNumber, attempt: nextAttempt, path: filePath, reason } }),
});

log('token_estimate', {
  system: systemTokens,
  wrapper: userWrapperTokens,
  diff: estimateTokens(diff),
  feedback: estimateTokens(reviewFeedback),
  files: estimateTokens(fileContents),
  max_tokens: maxOutputBudget,
  budget: { input: inputBudget, diff: diffBudget, feedback: feedbackBudget, files: fileBudget },
  total: systemTokens + userWrapperTokens + estimateTokens(diff) + estimateTokens(reviewFeedback) + estimateTokens(fileContents) + maxOutputBudget,
});

// ADR-0040: what the token budget cut from the prompt (budgetCuts comes from the shared context builder).
obsLog({ stage: 'autofix', event: 'autofix.prompt_budget', level: budgetCuts.hidden_files.length || budgetCuts.skipped_files || budgetCuts.diff_truncated || budgetCuts.feedback_truncated ? 'warn' : 'info', meta: { prNumber, attempt: nextAttempt, input_budget: inputBudget, shown_files: [...shownPaths], ...budgetCuts } });

const inputTokensEst = estimateTokens(systemPrompt + userPrompt);
obsLog({ stage: 'autofix', event: 'autofix.llm_request', level: 'info', meta: { model, input_tokens_est: inputTokensEst, attempt: nextAttempt, prNumber } });

const raw = await callLLM({
  stage: 'autofix',
  prompt: userPrompt,
  systemPrompt,
  apiKey: llmApiKey,
  model,
  apiUrl,
  temperature: llmTemperature,
  maxTokens: maxOutputBudget,
  responseFormat: null,
  reasoningEffort,
});

obsLog({ stage: 'autofix', event: 'autofix.llm_response', level: 'info', meta: { output_tokens_est: estimateTokens(raw), attempt: nextAttempt, prNumber } });

let aiOutput;
try {
  aiOutput = parseAutofixResponse(raw);
} catch (parseErr) {
  if (parseErr.kind === 'json') {
    logError('AI response was not valid JSON', { preview: raw.slice(0, 500) });
    obsLog({ stage: 'autofix', event: 'autofix.error', level: 'error', duration_ms: Date.now() - autofixStartMs, meta: { error: 'JSON parse failed', attempt: nextAttempt, prNumber } });
    tracer.endSpan('autofix', { outcome: 'failed', meta: { error: 'JSON parse failed' } });
    await tracer.finalize('failed');
    throw new Error(`AI response was not valid JSON: ${parseErr.cause.message}`, { cause: parseErr.cause });
  }
  obsLog({ stage: 'autofix', event: 'autofix.error', level: 'error', duration_ms: Date.now() - autofixStartMs, meta: { error: 'invalid JSON shape', attempt: nextAttempt, prNumber } });
  tracer.endSpan('autofix', { outcome: 'failed', meta: { error: 'invalid JSON shape' } });
  await tracer.finalize('failed');
  throw new Error('AI response JSON must be an object');
}

// Surface the run to a human and count the attempt so re-triggers stay capped. Exits 0 without a push.
async function escalateToHuman(reason, heading, explanation, details, metricExtra = {}) {
  await applyAttemptLabel(nextAttempt);
  const needsHuman = loadLabelsConfig('autofix').needs_human;
  const createNeedsHumanRes = await ghFetch(`/repos/${owner}/${repo}/labels`, { method: 'POST', body: JSON.stringify(needsHuman) });
  if (!createNeedsHumanRes.ok && createNeedsHumanRes.status !== 422) {
    throw new Error(`Label create failed for "${needsHuman.name}": ${createNeedsHumanRes.status}`);
  }
  const applyNeedsHumanRes = await ghFetch(`/repos/${owner}/${repo}/issues/${prNumber}/labels`, { method: 'POST', body: JSON.stringify({ labels: [needsHuman.name] }) });
  if (!applyNeedsHumanRes.ok) throw new Error(`Add label "${needsHuman.name}" failed: ${applyNeedsHumanRes.status}`);
  const escalationRes = await ghFetch(`/repos/${owner}/${repo}/issues/${prNumber}/comments`, {
    method: 'POST',
    body: JSON.stringify({
      body: `## ${heading}\n\nAttempt ${nextAttempt}/${MAX_ATTEMPTS}: ${explanation} A human needs to decide (\`${needsHuman.name}\`).\n\n${details}`,
    }),
  });
  if (!escalationRes.ok) throw new Error(`Escalation comment failed (${reason}): ${escalationRes.status}`);
  obsLog({ stage: 'autofix', event: 'autofix.escalated', level: 'warn', meta: { prNumber, attempt: nextAttempt, reason, labels_added: [`${ATTEMPT_LABEL_PREFIX}${nextAttempt}`, needsHuman.name], url: await htmlUrlOf(escalationRes) } });
  await appendMetric({
    type: 'autofix_skip',
    run_id: process.env.GITHUB_RUN_ID ? `${process.env.GITHUB_RUN_ID}-${process.env.GITHUB_RUN_ATTEMPT ?? 1}-autofix-skip` : `local-${Date.now()}`,
    pr_number: prNumber,
    attempt: nextAttempt,
    reason,
    ...metricExtra,
    ts: new Date().toISOString(),
  });
  await skipAutofix(reason, metricExtra, 'warn');
}

// Reviewer and fixer disagree, or the model declined with a blocked_reason.
if (hasNoProposedChanges(aiOutput)) {
  // Model text lands in a PR comment: one line, bounded.
  const modelSummary = String(aiOutput.blocked_reason || aiOutput.summary || '(no summary)').replace(/\s+/g, ' ').trim().slice(0, 500);
  await escalateToHuman(
    'no_changes',
    '\u{1F914} Auto-Fix: No Changes Proposed',
    'the model proposed no change for the review feedback, so the reviewer and the fixer disagree.',
    `**Model summary:** ${modelSummary}`,
  );
}

// The write guard (ADR-0029), the static rules (ADR-0019), the write denylist and the shrink
// guard (ADR-0021, ADR-0009) reject the patch before any write.
let summary;
let outputPaths;
try {
  const validated = validateAiOutput(aiOutput);
  summary = validated.summary;
  const violations = findAutofixViolations({ changes: validated.changes, context: { shownPaths, hiddenPaths, dependencies }, root: repoRoot, mentionText: reviewFeedback });
  if (violations.length) throw guardrailErrorFor(violations);
  outputPaths = await writeGeneratedFiles(validated.changes);
} catch (rejection) {
  if (!(rejection instanceof GuardrailError)) throw rejection;
  await escalateToHuman(
    'guardrail_rejected',
    '\u{1F6E1}\u{FE0F} Auto-Fix: Patch Rejected',
    'the proposed patch was rejected by the output guardrails, so nothing was written or pushed.',
    `**Rules:** ${guardrailRules(rejection).join(', ')}\n\n**Reason:** ${String(rejection.message).slice(0, 2000)}`,
    { rules: guardrailRules(rejection) },
  );
}

obsLog({ stage: 'autofix', event: 'autofix.push', level: 'info', duration_ms: Date.now() - autofixStartMs, meta: { paths: outputPaths, attempt: nextAttempt, prNumber } });

await applyAttemptLabel(nextAttempt);

// The summary is model text: random heredoc delimiter, written before fixed_paths and attempt_number (F04).
appendOutputs([['summary', summary], ['fixed_paths', outputPaths.join('\n')], ['attempt_number', nextAttempt]]);

const checkpointRunId = process.env.CHECKPOINT_RUN_ID ?? `pr-${prNumber}`;
await writeCheckpoint(checkpointRunId, 'autofix', { prNumber, attempt: nextAttempt, outputPaths });
log('Checkpoint written', { runId: checkpointRunId, step: 'autofix' });

const prMetricsCheckpoint = await readCheckpoint(checkpointRunId, 'pr_metrics');
const prMetrics = prMetricsCheckpoint?.data ?? {
  pr_number: prNumber,
  issue_number: null,
  started_at: new Date().toISOString(),
  request_changes_count: 0,
  auto_fix_pushes: 0,
  review_cycles: 0,
  total_input_tokens_est: 0,
  total_output_tokens_est: 0,
};
await writeCheckpoint(checkpointRunId, 'pr_metrics', {
  ...prMetrics,
  auto_fix_pushes: prMetrics.auto_fix_pushes + 1,
  total_input_tokens_est: prMetrics.total_input_tokens_est + estimateTokens(systemPrompt + userPrompt),
  total_output_tokens_est: prMetrics.total_output_tokens_est + estimateTokens(raw),
});
log('PR metrics checkpoint updated', { prNumber, auto_fix_pushes: prMetrics.auto_fix_pushes + 1 });

tracer.endSpan('autofix', { outcome: 'success', meta: { attempt: nextAttempt, paths: outputPaths } });
await tracer.finalize('partial');

log('Auto-fix complete', { prNumber, attempt: nextAttempt, paths: outputPaths.join(', ') });
} catch (err) {
  obsLog({ stage: 'autofix', event: 'autofix.error', level: 'error', duration_ms: Date.now() - autofixStartMs, meta: { error: err.message, attempt: nextAttempt, prNumber } });
  tracer.endSpan('autofix', { outcome: 'failed', meta: { error: err.message } });
  await tracer.finalize('failed');
  throw err;
}
