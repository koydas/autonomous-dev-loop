// Manual ADL handoff. Default is read-only. Never merge or grant a generation label.
import {target, generate, mirror} from './lib/coherence.mjs';
import {api, assertFresh, propose} from './lib/coherence_github.mjs';
import {scan, verify} from './lib/coherence_scan.mjs';

const [root, key, mode = '--preview', ...extra] = process.argv.slice(2);
if (!root || !/^[a-f0-9]{16}$/.test(key) || extra.length || !['--preview', '--draft', '--ticket'].includes(mode))
  throw Error('Usage: node scripts/coherence.mjs RO_CHECKOUT FINGERPRINT [--draft|--ticket]');
const before = scan(root);
const f = before.findings.find(row => row.fingerprint === key);
if (!f) throw Error('Finding no longer confirmed');
const id = target(f);
const repo = id ? {profile: 'koydas', adt: 'ai-dev-tools'}[id] : 'autonomous-dev-loop';
const branch = 'repo-orchestrator/' + key;
const title = 'docs: reconcile ' + f.relationship_id + ' ' + f.subject + ' [' + key + ']';
const marker = 'Repo Orchestrator fingerprint: ' + key;
if (mode !== '--preview') {
  assertFresh(before);
  for (const kind of ['issues', 'pulls']) {
    for (let page = 1; ; page++) {
      const rows = api(repo, kind + '?state=open&per_page=100&page=' + page);
      if (rows.some(r => r.head?.ref === branch || [r.title, r.body].some(t => t?.includes(key))))
        throw Error('Existing proposal for ' + key);
      if (rows.length < 100) break;
    }
  }
}
if (!id) {
  const body = marker + '\n\nReview ' + f.policy_id + ' / ' + f.relationship_id + ' / ' + f.subject +
    '. Confirm ownership and reproduce against current HEAD. Do not edit other repositories from ADL.\n\n' +
    'Acceptance: document the decision and confirm consistency in a fresh scan.\nDigest: ' + before.result_digest;
  if (mode === '--ticket') console.log(api(repo, 'issues', {title, body}).html_url);
  else if (mode === '--preview') console.log(body);
  else throw Error('Only --ticket is available');
} else {
  if (mode === '--ticket') throw Error('Use --draft for supported repairs');
  const path = f.fix_sites[0].path;
  const sha = before.inputs.revisions.find(r => r.repo === id).sha;
  const file = api(repo, 'contents/' + path + '?ref=' + sha);
  const content = generate(f, Buffer.from(file.content, 'base64').toString('utf8'));
  const files = [{path, content}];
  if (id === 'profile') {
    const site = 'site/src/data/projects.ts';
    const original = Buffer.from(api(repo, 'contents/' + site + '?ref=' + sha).content, 'base64').toString('utf8');
    const updated = mirror(f, original);
    if (updated !== original) files.push({path: site, content: updated});
  }
  if (mode === '--preview') console.log(files.map(x => x.path), repo, path, content.split('\n').find(l => l.startsWith('| ') && l.includes('autonomous-dev-loop')));
  else {
    const commit = propose(repo, sha, files, branch, title);
    const pins = before.inputs.revisions.flatMap(r => ['--pin', r.repo + '=' + (r.repo === id ? commit : r.sha)]);
    const after = scan(root, pins);
    verify(before, after, f);
    assertFresh(before);
    const body = marker + '\n\nPinned verification: ' + before.result_digest + ' → ' + after.result_digest;
    console.log(api(repo, 'pulls', {title, body, head: branch, base: 'main', draft: true}).html_url);
  }
}
