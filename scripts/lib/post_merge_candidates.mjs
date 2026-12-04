import { ADVERSARIAL_AXES } from './adversarial_review.mjs';

export const MIN_SAMPLE = 10;
const DAY = 86400000;
// git revert -m adds a second line identifying the mainline parent.
const REVERT_TRAILER = /^This reverts commit ([0-9a-f]{40})(?:\.|, reversing\r?\nchanges made to [0-9a-f]{40}\.)?[ \t]*\r?$/m;
const axes = new Set(ADVERSARIAL_AXES.map(({ id }) => id));
const sha = (s) => typeof s === 'string' && /^[0-9a-f]{40}$/.test(s);
const time = (v) => typeof v === 'number' ? v : Date.parse(v);
const number = (n) => Number.isSafeInteger(n) && n > 0;

export function escapeWindow(value = '14') {
  if (!/^\d+$/.test(String(value)) || !number(Number(value)) || !Number.isSafeInteger(Number(value) * DAY * 3)) {
    throw new Error('ESCAPE_WINDOW_DAYS must be a positive integer');
  }
  return Number(value);
}

// Recognize GitHub reference syntax, excluding numerals in words, external URLs and qualified foreign refs.
function references(text, repository) {
  const result = new Set();
  const clean = String(text ?? '').replace(/https?:\/\/[^\s<>"`)]+/gi, (url) => {
    const m = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/(?:issues|pull)\/(\d+)(?:[?#].*)?$/i.exec(url.replace(/[.,;:]+$/, ''));
    if (m?.[1].toLowerCase() === repository.toLowerCase()) result.add(Number(m[2]));
    return ' ';
  });
  for (const m of clean.matchAll(/(?:^|[\s(`[,;:])(?:([\w.-]+\/[\w.-]+))?#(\d+)(?![\w-])/g)) {
    if (!m[1] || m[1].toLowerCase() === repository.toLowerCase()) result.add(Number(m[2]));
  }
  return result;
}

function reviewIndex(runs) {
  const index = new Map();
  for (const run of runs) {
    if (!sha(run.head_sha)) continue;
    let model = 'unknown';
    for (const e of run.events ?? []) {
      if (['review.start', 'review.llm_request'].includes(e.event) && /^[\w./:-]{1,100}$/.test(e.meta?.model ?? '')) model = e.meta.model;
      if (e.event !== 'review.verdict' || !number(e.meta?.prNumber) || !Number.isFinite(time(e.ts))) continue;
      const key = `${e.meta.prNumber}@${run.head_sha}`;
      const list = index.get(key) ?? [];
      list.push({ at: time(e.ts), verdict: e.meta.verdict, model, axes: [...new Set((Array.isArray(e.meta.adversarial_axes) ? e.meta.adversarial_axes : []).filter((a) => axes.has(a)))].sort() });
      index.set(key, list);
    }
  }
  return index;
}

export function findEscapes({ mergedPrs = [], defaultBranchCommits = [], issues = [], now, runs = [], repository = '', windowDays = 14, includePairs = false }) {
  const end = time(now);
  if (!Number.isFinite(end)) throw new Error('A valid observation time is required');
  const window = escapeWindow(windowDays) * DAY;
  const index = reviewIndex(runs);
  const commits = defaultBranchCommits.map((c) => ({ ...c, at: time(c.date), refs: references(c.message, repository), revert: REVERT_TRAILER.exec(c.message ?? '')?.[1] }));
  const prs = mergedPrs.map((p) => ({ ...p, at: time(p.mergedAt), refs: references(p.text, repository) }));
  const bugs = issues.filter((i) => i.labels?.includes('bug')).map((i) => ({ at: time(i.createdAt), refs: references(i.text, repository) }));
  const records = [], buckets = new Map(), pairs = new Map();
  let ineligible = 0, pending = 0, incomplete = 0;
  const add = (kind, key, record) => {
    const id = JSON.stringify([kind, key]);
    const b = buckets.get(id) ?? { kind, key, eligible: 0, candidates: 0 };
    b.eligible += 1;
    b.candidates += Number(Boolean(record));
    buckets.set(id, b);
  };
  for (const p of prs) {
    if (!number(p.number) || !Number.isFinite(p.at) || p.at > end) continue;
    const reviews = (index.get(`${p.number}@${p.headSha}`) ?? []).filter((r) => r.at <= p.at).sort((a, b) => b.at - a.at);
    const approval = reviews[0];
    if (approval?.verdict !== 'APPROVE' || reviews.some((r) => r.at === approval.at && JSON.stringify(r) !== JSON.stringify(approval))) {
      ineligible++;
      continue;
    }
    const inWindow = (at) => at > p.at && at <= Math.min(end, p.at + window);
    const related = (r) => r.refs.has(p.number) || (number(p.issueNumber) && r.refs.has(p.issueNumber));
    const byDate = (a, b) => a.at - b.at;
    const reverted = sha(p.mergeSha) && commits.filter((c) => inWindow(c.at) && c.revert === p.mergeSha).sort(byDate)[0];
    const relatedChanges = [...commits, ...prs.filter((q) => q.number !== p.number)].filter((r) => inWindow(r.at) && related(r));
    if (includePairs && relatedChanges.length) {
      pairs.set(`pr:${p.number}`, { kind: 'pr', item: mergedPrs.find((original) => original.number === p.number) });
      for (const r of relatedChanges) {
        const kind = r.number ? 'pr' : 'commit';
        const key = r.number ?? r.sha;
        const item = kind === 'pr' ? mergedPrs.find((original) => original.number === key) : defaultBranchCommits.find((original) => original.sha === key);
        if (item) pairs.set(`${kind}:${key}`, { kind, item });
      }
    }
    const files = new Set(p.files ?? []);
    const followups = relatedChanges.flatMap((r) => {
      const overlap = new Set((r.files ?? []).filter((f) => files.has(f))).size;
      return overlap ? [{ at: r.at, overlap }] : [];
    }).sort(byDate);
    const bug = bugs.filter((i) => inWindow(i.at) && i.refs.has(p.number)).sort(byDate)[0];
    const signal = reverted || followups[0] || bug;
    const record = signal && {
      pr: p.number, reason: reverted ? 'revert' : followups[0] ? 'followup_fix' : 'bug_link',
      days_after_merge: Math.floor((signal.at - p.at) / DAY), files_overlap: signal.overlap ?? null,
      review_model: approval.model, axes: approval.axes,
    };
    if (record) records.push(record);
    if (p.at + window > end) { pending++; continue; }
    if (relatedChanges.some((r) => !Array.isArray(p.files) || !Array.isArray(r.files))) { incomplete++; continue; }
    add('overall', 'All', record);
    add('model', approval.model, record);
    for (const axis of approval.axes) add('axis', axis, record);
  }
  return { ...(includePairs && { pairs: [...pairs.values()] }), lever: null, records: records.sort((a, b) => b.pr - a.pr), ineligible, pending, incomplete,
    buckets: [...buckets.values()].sort((a, b) => ['overall', 'model', 'axis'].indexOf(a.kind) - ['overall', 'model', 'axis'].indexOf(b.kind) || a.key.localeCompare(b.key)) };
}
