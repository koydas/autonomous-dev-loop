// Exercise fail-closed handoff and bounded edits without GitHub credentials.
import test from 'node:test';
import assert from 'node:assert/strict';
import {generate, target} from '../lib/coherence.mjs';
import {verify} from '../lib/coherence_scan.mjs';

const adr = {policy_id: 'P1', relationship_id: 'R1.adl', subject: 'claim:adrs',
  fix_sites: [{repo: 'profile', path: 'README.md'}], detail: {upstream_value: 68},
  comparison: {left: 59, right: 68, detail: {rule: 'numbered_adr_files'}}};
const row = '| [`autonomous-dev-loop`](url) | 59 ADRs |\n';
const skills = {policy_id: 'P6', relationship_id: 'R5.adl', subject: 'adopter_table',
  fix_sites: [{repo: 'adt', path: 'docs/consumer-repos.md'}],
  comparison: {comparator: 'set_equal', left: ['test'], right: ['draft-ticket', 'test']}};

test('only the intended count changes', () => {
  assert.equal(generate(adr, row + '59 ADRs'), row.replace('59', '68') + '59 ADRs');
  assert.throws(() => generate(adr, row + row));
  assert.throws(() => generate(adr, row.replace('59', '61')));
  assert.equal(target({...adr, detail: {}}), undefined);
  assert.equal(target({...adr, open_questions: ['Q2']}), undefined);
});
test('skill names are literal and only one cell changes', () => {
  const line = '| `autonomous-dev-loop` | `test` | docs |';
  assert.equal(generate(skills, line), line.replace('`test`', '`test`, `draft-ticket`'));
  assert.throws(() => generate(skills, line.replace('test', 'other')));
  assert.throws(() => generate({...skills, comparison: {...skills.comparison, right: ['|']}}, line));
});
test('disappearance is not proof, and regressions block drafts', () => {
  const report = {inputs: {declarations_digest: 'x'}, findings: [], consistent: [adr]};
  verify(report, report, adr);
  assert.throws(() => verify(report, {...report, consistent: []}, adr));
  assert.throws(() => verify(report, {...report, findings: [{fingerprint: 'new'}]}, adr));
});

import {mirror} from '../lib/coherence.mjs';
test('website mirror refuses unrelated counts and preserves other project rows', () => {
  const site = "id: 'autonomous-dev-loop', highlights: ['59 ADRs']\n  },\n'59 ADRs'";
  assert.equal(mirror(adr, site), site.replace('59', '68'));
  assert.throws(() => mirror(adr, site + site));
  assert.throws(() => mirror(adr, site.replace('59', '62')));
  assert.throws(() => mirror(skills, site));
});
