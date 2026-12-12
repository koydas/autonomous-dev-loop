// Stub both executables. A rejected scan must not reach GitHub, and a failed ref must not open a PR.
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, writeFileSync, rmSync, readFileSync, existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';

import {assertFresh} from '../lib/coherence_github.mjs';
import {verify} from '../lib/coherence_scan.mjs';

test('reject foreign owners before GitHub access and changed rules before publication', () => {
  assert.throws(() => assertFresh({inputs:{revisions:[{slug:'other/project'}]}}), /Default branch moved/);
  const report = {inputs:{declarations_digest:'first'}, findings:[], consistent:[]};
  assert.throws(() => verify(report, {...report, inputs:{declarations_digest:'second'}}, {}), /unconfirmed/);
});

const script = fileURLToPath(new URL('../coherence.mjs', import.meta.url));
const key = '28c4d58c699b81ac';
const finding = {fingerprint: key, policy_id: 'P6', relationship_id: 'R5.adl', subject: 'adopter_table',
  fix_sites: [{repo: 'adt', path: 'docs/consumer-repos.md'}],
  comparison: {comparator: 'set_equal', left: ['test'], right: ['test', 'draft-ticket']}};
for (const reason of ['exit', 'partial', 'overlay', 'moved', 'duplicate', 'ref', 'unverified', 'success']) {
  test('coherence handoff: ' + reason, () => {
    const dir = mkdtempSync(join(tmpdir(), 'handoff-'));
    try {
      const stub = (name, code) => writeFileSync(join(dir, name), '#!' + process.execPath + '\n' + code, {mode: 0o755});
      const inputs = {overlay_digest: reason === 'overlay', revisions: [{repo: 'adt', slug: 'koydas/ai-dev-tools', sha: 'a'.repeat(40)}]};
      const report = {inputs, run_status: reason === 'partial' ? 'partial' : 'complete', findings: [finding], consistent: []};
      stub('repo-orchestrator', `
        if (process.env.CASE === 'exit') process.exit(3);
        const semantic = ${JSON.stringify(report)};
        if (process.argv.includes('--pin') && process.env.CASE === 'success') semantic.consistent.push(semantic.findings.pop());
        require('fs').writeFileSync(process.argv[process.argv.indexOf('--output-dir')+1] + '/report.json', JSON.stringify({semantic}));`);
      stub('gh', `
        const path = process.argv[5], reason = process.env.CASE;
        require('fs').appendFileSync('calls', path+'\\n');
        if (path.endsWith('/git/refs') && reason === 'ref') process.exit(1);
        const row = '| \`autonomous-dev-loop\` | \`test\` | docs |';
        console.log(JSON.stringify(path.includes('state=open') ? (reason === 'duplicate' ? [{body:'${key}'}] : []) :
          {sha: (reason === 'moved' ? 'b' : 'a').repeat(40), tree:{sha:'c'.repeat(40)}, content:Buffer.from(row).toString('base64')}));`);
      const run = spawnSync(process.execPath, [script, dir, key, '--draft'], {cwd:dir,
        env: {...process.env, CASE:reason, PATH:dir}, encoding:'utf8'});
      const calls = existsSync(join(dir, 'calls')) ? readFileSync(join(dir, 'calls'), 'utf8') : '';
      assert.equal(run.status === 0, reason === 'success', run.stderr);
      assert.equal(calls.includes('/pulls\n'), reason === 'success');
      assert.equal(calls.includes('/git/refs'), ['ref','unverified','success'].includes(reason));
      if (['exit','partial','overlay'].includes(reason)) assert.equal(calls, '');
    } finally { rmSync(dir, {recursive:true, force:true}); }
  });
}
