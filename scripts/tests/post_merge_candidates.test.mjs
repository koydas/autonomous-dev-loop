import { test } from 'node:test';
import assert from 'node:assert/strict';
import { escapeWindow, findEscapes, MIN_SAMPLE } from '../lib/post_merge_candidates.mjs';
import { collectPostMerge } from '../lib/post_merge_github.mjs';
import { assemblePipeline } from '../build_eval_site.mjs';

const repo = 'koydas/loop';
const head = 'a'.repeat(40), merge = 'b'.repeat(40);
const date = (day) => `2026-10-${String(day).padStart(2, '0')}T00:00:00Z`;
const pr = (over = {}) => ({ number: 42, headSha: head, mergeSha: merge, mergedAt: date(1), files: ['a.mjs'], ...over });
const review = (over = {}, meta = {}, when = date(1)) => ({ head_sha: head, events: [
  { event: 'review.start', meta: { model: 'test/model' } },
  { event: 'review.verdict', ts: when, meta: { prNumber: 42, verdict: 'APPROVE', adversarial_axes: ['types', 'secret raw text'], ...meta } },
], ...over });
const commit = (message, day = 2, files = ['a.mjs']) => ({ message, date: date(day), files });
const scan = (input = {}) => findEscapes({ mergedPrs: [pr()], runs: [review()], now: date(20), repository: repo, ...input });

test('approval must be for final head, pre-merge and the latest unambiguous verdict', () => {
  assert.equal(scan({ mergedPrs: [pr({ branch: 'other/no-filter' })] }).buckets[0].eligible, 1);
  for (const runs of [[], [review({ head_sha: merge })], [review({ events: [] })], [review({}, {}, date(2))],
    [review(), review({}, { verdict: 'WITHHELD' })], [review({}, { prNumber: 17 })],
    [review({}, {}, 'invalid')], [review({}, { verdict: 'REQUEST_CHANGES' })]]) {
    assert.equal(scan({ runs }).ineligible, 1);
  }
  assert.equal(scan({ mergedPrs: [pr({ headSha: undefined })] }).ineligible, 1);
  assert.equal(scan({ mergedPrs: [pr({ number: 0 }), pr({ mergedAt: date(21) })] }).buckets.length, 0);
});

test('revert SHA, boundaries, precedence, deduplication and raw-text exclusion', () => {
  const fix = commit('fix #42 raw secret', 3);
  const bug = { labels: ['bug'], createdAt: date(2), text: 'bug #42 raw secret' };
  const revert = commit(`Revert unrelated title\n\nThis reverts commit ${merge}.`, 15);
  const result = scan({ defaultBranchCommits: [fix, revert, revert], issues: [bug] });
  assert.deepEqual(result.records, [{ pr: 42, reason: 'revert', days_after_merge: 14, files_overlap: null, review_model: 'test/model', axes: ['types'] }]);
  assert.doesNotMatch(JSON.stringify(result), /secret/);
  assert.equal(result.lever, null);
  assert.equal(scan({ defaultBranchCommits: [commit(revert.message, 16), commit(revert.message, 1), commit('Revert title #42', 2, [])] }).records.length, 0);
});

test('follow-ups use exact same-repo references and identical filenames, including linked issue', () => {
  const source = pr({ issueNumber: 7 });
  const out = scan({ mergedPrs: [source, pr({ number: 44, mergedAt: date(2), text: 'Fixes koydas/loop#7' })] });
  assert.equal(out.records[0]?.reason, 'followup_fix');
  assert.equal(out.records[0]?.files_overlap, 1);
  for (const text of ['#420', 'someone/else#42', 'https://example.com/#42', 'foo#42', 'fix number 42', '#42-other']) {
    assert.equal(scan({ defaultBranchCommits: [commit(text)] }).records.length, 0);
  }
  assert.equal(scan({ defaultBranchCommits: [commit('Fix #42', 2, ['dir/a.mjs'])] }).records.length, 0);
  assert.equal(scan({ defaultBranchCommits: [commit('Fix #42', 2, null)] }).incomplete, 1);
});

test('bug requires exact reference and label, and pending records are not counted in rates', () => {
  const issues = [{ labels: ['bug'], createdAt: date(2), text: 'https://github.com/koydas/loop/pull/42' }];
  const result = scan({ issues, now: date(3) });
  assert.equal(result.records[0]?.reason, 'bug_link');
  assert.equal(result.buckets.length, 0);
  assert.equal(result.pending, 1);
  assert.equal(scan({ issues: [{ ...issues[0], labels: ['feature'] }] }).records.length, 0);
  assert.equal(scan({ issues }).buckets[0].candidates, 1);
  assert.equal(escapeWindow(), 14);
  for (const w of [0, -1, 1.5, 'abc', '9999999999999999999']) assert.throws(() => scan({ windowDays: w }), /ESCAPE_WINDOW_DAYS/);
  assert.throws(() => scan({ now: 'bad' }), /observation time/);
});

test('diagnostics applies 9/10 display boundary and does not render raw text', () => {
  assert.equal(MIN_SAMPLE, 10);
  const scorecard = { suites: {} };
  const { files: before } = assemblePipeline({ pipeline: { records: [], traces: [], runsJsonl: '' }, scorecard });
  assert.match(before['pipeline/diagnostics.html'], /Observation unavailable/);
  for (const n of [9, 10]) {
    const pipeline = { records: [], traces: [], runsJsonl: '', postMerge: {
      ...scan(), repository: repo, since: date(1), window: 14, buckets: [{ kind: 'overall', key: 'All', eligible: n, candidates: 1 }],
    } };
    const html = assemblePipeline({ pipeline, scorecard }).files['pipeline/diagnostics.html'];
    assert.match(html, n === 9 ? /1 \/ 9 \(insufficient data\)/ : /1 \/ 10 \(10\.0%\)/);
  }
});

test('collector reads only the required data and correlates an overlapping commit', async () => {
  const sha1 = '1'.repeat(40);
  const responses = new Map([
    ['/pulls', [{ number: 42, merged_at: date(1), head: { sha: head }, merge_commit_sha: merge }]],
    ['/commits', [{ sha: sha1, parents: [], commit: { committer: { date: date(2) }, message: 'Fix #42' } }]],
    ['/issues', []], ['/pulls/42/files', [{ filename: 'a.mjs' }]], [`/commits/${sha1}`, { files: [{ filename: 'a.mjs' }] }],
  ]);
  const input = { repository: repo, branch: 'main', runs: [review()], now: date(20) };
  const fetchImpl = async (url, opts) => {
    assert.equal(new URL(url).origin, 'https://api.github.com');
    assert.equal(opts.redirect, 'error');
    const key = new URL(url).pathname.replace(`/repos/${repo}`, '');
    assert.ok(responses.has(key), key);
    assert.equal(opts.headers.authorization, undefined);
    return Response.json(responses.get(key));
  };
  const result = await collectPostMerge({ ...input, fetchImpl });
  assert.equal(result.records[0]?.reason, 'followup_fix');
  assert.equal(await collectPostMerge({ ...input, branch: '' }), null);
  await assert.rejects(() => collectPostMerge({ ...input, fetchImpl: async () => new Response('', { status: 429 }) }), /unavailable/);
  await assert.rejects(() => collectPostMerge({ ...input, fetchImpl: async () => Response.json({}) }), /malformed/);
  await assert.rejects(() => collectPostMerge({ ...input, fetchImpl: async () => Response.json(Array(100).fill({})) }), /truncated/);
});

test('recognizes Git’s mainline merge-revert trailer, not the parent SHA or a loose mention', () => {
  const parent = 'c'.repeat(40);
  const trailer = (target, newline = '\n') =>
    `Revert "Merge branch"\n\nThis reverts commit ${target}, reversing${newline}changes made to ${parent}.`;
  for (const newline of ['\n', '\r\n']) {
    const result = scan({ defaultBranchCommits: [commit(trailer(merge, newline), 2, [])] });
    assert.equal(result.records[0]?.reason, 'revert');
    assert.equal(result.buckets[0].candidates, 1);
  }
  for (const text of [trailer(head), trailer(merge).split('\nchanges')[0], `Message mentions This reverts commit ${merge}.`]) {
    const result = scan({ defaultBranchCommits: [commit(text, 2, [])] });
    assert.equal(result.records.length, 0);
    assert.equal(result.buckets[0].candidates, 0);
  }
});
