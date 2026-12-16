// Only a fresh, complete scan from a trusted local checkout may authorize a proposal.
import {mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';

export function scan(root, pins = []) {
  const dir = mkdtempSync(join(tmpdir(), 'coherence-'));
  try {
    const run = spawnSync('repo-orchestrator', ['scan', '--declarations', 'declarations/current',
      '--no-store', '--format', 'json', '--quiet', '--output-dir', dir, ...pins],
      {cwd: root, stdio: 'inherit'});
    if (![0, 1].includes(run.status)) throw Error('Scan failed');
    const {semantic} = JSON.parse(readFileSync(join(dir, 'report.json'), 'utf8'));
    if (semantic.run_status !== 'complete' || semantic.inputs.overlay_digest ||
        semantic.inputs.revisions.some(r => !/^[a-f0-9]{40}$/.test(r.sha))) throw Error('Incomplete evidence');
    return semantic;
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
}

export function verify(before, after, finding) {
  const known = new Set(before.findings.map(f => f.fingerprint));
  if (before.inputs.declarations_digest !== after.inputs.declarations_digest ||
      after.findings.some(f => !known.has(f.fingerprint)) ||
      !after.consistent.some(row => ['policy_id', 'relationship_id', 'subject'].every(k => row[k] === finding[k])))
    throw Error('Correction unconfirmed or new finding introduced');
}
