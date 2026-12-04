import { escapeWindow, findEscapes } from './post_merge_candidates.mjs';

const DAY = 86400000;

// Read-only and bounded. An incomplete GitHub listing is never interpreted as no candidates.
export async function collectPostMerge({ repository, branch, runs, now, windowDays = 14, fetchImpl = fetch }) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository ?? '') || !branch) return null;
  const end = Date.parse(now);
  const window = escapeWindow(windowDays);
  const since = new Date(end - 3 * window * DAY).toISOString();
  const base = `https://api.github.com/repos/${repository}`;
  let requests = 0;
  async function request(path) {
    // Never pass credentials into the Pages builder; public observations are optional.
    if (++requests > 45) throw new Error('GitHub observation request budget exhausted');
    const response = await fetchImpl(base + path, {
      redirect: 'error', signal: AbortSignal.timeout(8000),
      headers: { accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28' },
    });
    if (!response.ok) throw new Error('GitHub observation API unavailable');
    return response.json();
  }
  async function list(path, stop = () => false, allowPartial = false) {
    const items = [];
    for (let page = 1; page <= 5; page++) {
      const data = await request(`${path}${path.includes('?') ? '&' : '?'}per_page=100&page=${page}`);
      if (!Array.isArray(data)) throw new Error('GitHub observation listing malformed');
      items.push(...data);
      if (data.length < 100 || stop(data.at(-1))) return items;
    }
    if (allowPartial) return null;
    throw new Error('GitHub observation listing truncated');
  }
  const [pulls, commits, bugs] = await Promise.all([
    list(`/pulls?state=closed&base=${encodeURIComponent(branch)}&sort=updated&direction=desc`, (p) => p.updated_at < since),
    list(`/commits?sha=${encodeURIComponent(branch)}&since=${encodeURIComponent(since)}&until=${encodeURIComponent(now)}`),
    list('/issues?state=all&labels=bug&sort=created&direction=desc', (i) => i.created_at < since),
  ]);
  const mergedPrs = pulls.filter((p) => p.merged_at >= since && p.merged_at <= now).map((p) => {
    const body = p.body ?? '';
    return { number: p.number, headSha: p.head?.sha, mergeSha: p.merge_commit_sha, mergedAt: p.merged_at,
      issueNumber: Number(/\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s+#(\d+)\b/i.exec(body)?.[1]),
      text: `${p.title ?? ''}\n${body}` };
  });
  // Use only commits on the first-parent chain; side-branch commits can predate their integration.
  const bySha = new Map(commits.map((c) => [c.sha, c]));
  const defaultBranchCommits = [];
  for (let c = commits[0]; c; c = bySha.get(c.parents?.[0]?.sha)) {
    bySha.delete(c.sha);
    defaultBranchCommits.push({ sha: c.sha, message: c.commit?.message, date: c.commit?.committer?.date });
  }
  const issues = bugs.filter((i) => !i.pull_request && i.created_at >= since && i.created_at <= now)
    .map((i) => ({ labels: i.labels?.map((l) => l.name), createdAt: i.created_at, text: `${i.title ?? ''}\n${i.body ?? ''}` }));
  // Get filenames only for pairs that may qualify. Preserve unknowns on API/file-list limits.
  const preliminary = findEscapes({ mergedPrs, defaultBranchCommits, issues, runs, now, repository, windowDays: window, includePairs: true });
  const getFiles = async ({ kind, item }) => {
    if (kind === 'pr') {
      const files = await list(`/pulls/${item.number}/files`, () => false, true);
      if (files) item.files = files.map((f) => f.filename);
    } else {
      const c = await request(`/commits/${item.sha}?per_page=100`);
      if (Array.isArray(c.files) && c.files.length < 100) item.files = c.files.map((f) => f.filename);
    }
  };
  for (const entry of preliminary.pairs) {
    if (requests >= 35) break;
    try { await getFiles(entry); } catch { /* Missing changed paths exclude the affected denominator. */ }
  }
  return { ...findEscapes({ mergedPrs, defaultBranchCommits, issues, runs, now, repository, windowDays: window }), since, window, repository };
}
