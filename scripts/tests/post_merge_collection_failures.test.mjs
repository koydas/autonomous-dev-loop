import { test } from 'node:test';
import assert from 'node:assert/strict';
import { collectPostMerge } from '../lib/post_merge_github.mjs';

const repo = 'koydas/loop';
const head = 'a'.repeat(40), merge = 'b'.repeat(40);
const date = (day) => `2026-10-${String(day).padStart(2, '0')}T00:00:00Z`;
const approval = (prNumber) => ({
  head_sha: head,
  events: [{ event: 'review.verdict', ts: date(1), meta: { prNumber, verdict: 'APPROVE' } }],
});

const collectorInput = { repository: repo, branch: 'main', now: date(20) };
const pathOf = (url) => new URL(url).pathname.replace(`/repos/${repo}`, '');
const listedPr = (number, merged_at, title = '') =>
  ({ number, merged_at, head: { sha: head }, merge_commit_sha: merge, title });
const overlappingFiles = [{ filename: 'a.mjs' }];

for (const missing of ['PR file pagination limit', 'commit file cutoff', 'failed file detail request']) {
  test(`collector excludes an otherwise eligible merge at the ${missing}`, async () => {
    const change = '1'.repeat(40);
    let prFileCalls = 0;
    let commitFileCalls = 0;
    const result = await collectPostMerge({
      ...collectorInput,
      runs: [approval(42)],
      fetchImpl: async (url) => {
        const path = pathOf(url);
        if (path === '/pulls') return Response.json([listedPr(42, date(1))]);
        if (path === '/issues') return Response.json([]);
        if (path === '/commits') return Response.json([
          { sha: change, parents: [], commit: { committer: { date: date(2) }, message: 'Fix #42' } },
        ]);
        if (path === '/pulls/42/files') {
          prFileCalls++;
          return Response.json(missing === 'PR file pagination limit'
            ? Array.from({ length: 100 }, (_, i) => ({ filename: i === 0 ? 'a.mjs' : `f-${i}.mjs` }))
            : overlappingFiles);
        }
        if (path === `/commits/${change}`) {
          commitFileCalls++;
          if (missing === 'failed file detail request') return new Response('', { status: 429 });
          return Response.json({ files: missing === 'commit file cutoff'
            ? Array.from({ length: 100 }, (_, i) => ({ filename: i === 0 ? 'a.mjs' : `f-${i}.mjs` }))
            : overlappingFiles });
        }
        assert.fail(`Unexpected request: ${path}`);
      },
    });
    assert.equal(prFileCalls, missing === 'PR file pagination limit' ? 5 : 1);
    assert.equal(commitFileCalls, 1);
    assert.equal(result.ineligible, 0);
    assert.equal(result.incomplete, 1);
    assert.equal(result.records.length, 0);
    assert.equal(result.buckets.length, 0);
  });
}

test('collector excludes pairs left unresolved by the request budget without losing complete pairs', async () => {
  const originals = Array.from({ length: 18 }, (_, i) => listedPr(100 + i, date(1)));
  const fixes = originals.map((p, i) => listedPr(200 + i, date(2), `Fix #${p.number}`));
  let fileCalls = 0;
  const result = await collectPostMerge({
    ...collectorInput,
    runs: originals.map((p) => approval(p.number)),
    fetchImpl: async (url) => {
      const path = pathOf(url);
      if (path === '/pulls') return Response.json([...originals, ...fixes]);
      if (path === '/issues' || path === '/commits') return Response.json([]);
      if (/^\/pulls\/\d+\/files$/.test(path)) {
        fileCalls++;
        return Response.json(overlappingFiles);
      }
      assert.fail(`Unexpected request: ${path}`);
    },
  });
  assert.equal(fileCalls, 32);
  assert.equal(result.incomplete, 2);
  assert.equal(result.ineligible, fixes.length);
  assert.equal(result.records.length, 16);
  assert.deepEqual(result.buckets[0], { kind: 'overall', key: 'All', eligible: 16, candidates: 16 });
  assert.ok(result.records.every((record) => record.pr < 116));
});
