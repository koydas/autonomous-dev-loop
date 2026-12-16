// Fixed GitHub repositories only. Create a new ref atomically, never update an existing branch.
import {execFileSync} from 'node:child_process';

export function api(repo, path, payload, method = 'POST') {
  const args = ['api', '--hostname', 'github.com', 'repos/koydas/' + repo + '/' + path];
  if (payload) args.push('-X', method, '--input', '-');
  return JSON.parse(execFileSync('gh', args, {input: JSON.stringify(payload), encoding: 'utf8'}));
}

export function assertFresh(report) {
  for (const {slug, sha} of report.inputs.revisions) {
    if (!/^koydas\/[a-z0-9-]+$/.test(slug) || api(slug.split('/')[1], 'commits/HEAD').sha !== sha)
      throw Error('Default branch moved; rerun');
  }
}

export function propose(repo, sha, files, branch, title) {
  const base = api(repo, 'git/commits/' + sha);
  const tree = api(repo, 'git/trees', {base_tree: base.tree.sha, tree: files.map(file => ({...file, mode: '100644', type: 'blob'}))});
  const commit = api(repo, 'git/commits', {tree: tree.sha, parents: [sha], message: title});
  api(repo, 'git/refs', {ref: 'refs/heads/' + branch, sha: commit.sha});
  return commit.sha;
}
