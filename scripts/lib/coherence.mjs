// Limit generated edits to one proven cell. All other cases require review.
export function target(f) {
  if (f.open_questions?.length || f.fix_sites?.length !== 1) return;
  const site = f.fix_sites[0];
  const key = [f.policy_id, f.relationship_id, f.subject, site.repo, site.path].join('/');
  if (key === 'P1/R1.adl/claim:adrs/profile/README.md' &&
      f.comparison.detail?.rule === 'numbered_adr_files' && f.detail?.upstream_value === f.comparison.right) return 'profile';
  if (key === 'P6/R5.adl/adopter_table/adt/docs/consumer-repos.md' &&
      f.comparison.comparator === 'set_equal') return 'adt';
}

export function generate(f, text) {
  const id = target(f);
  if (!id) throw Error('Requires triage');
  const {left, right} = f.comparison;
  const lines = text.split('\n');
  const matches = lines.filter(line => line.startsWith(id === 'profile'
    ? '| [`autonomous-dev-loop`]' : '| `autonomous-dev-loop` |'));
  if (matches.length !== 1) throw Error('Missing or ambiguous row');
  const row = matches[0];
  let replacement;
  if (id === 'profile') {
    if (![left, right].every(n => Number.isSafeInteger(n) && n > 0) ||
        row.match(/\b\d+ ADRs\b/g)?.join() !== left + ' ADRs') throw Error('Unexpected count');
    replacement = row.replace(/\b\d+ ADRs\b/, right + ' ADRs');
  } else {
    const cells = row.split('|');
    const valid = names => Array.isArray(names) && names.length && new Set(names).size === names.length &&
      names.every(name => typeof name === 'string' && /^[a-z0-9-]+$/.test(name));
    if (cells.length !== 5 || !valid(left) || !valid(right)) throw Error('Unexpected skills');
    const names = cells[2].trim().split(', ').map(s => s.slice(1, -1));
    const format = list => ' ' + list.map(n => '`' + n + '`').join(', ') + ' ';
    if (format(names) !== cells[2] || names.slice().sort().join() !== [...left].sort().join()) throw Error('Stale row');
    cells[2] = format([...names.filter(n => right.includes(n)), ...right.filter(n => !names.includes(n)).sort()]);
    replacement = cells.join('|');
  }
  if (replacement === row) throw Error('No change');
  lines[lines.indexOf(row)] = replacement;
  return lines.join('\n');
}

// Keep the website mirror in the same commit, rejecting ambiguous or unrelated edits.
export function mirror(f, source) {
  if (target(f) !== 'profile') throw Error('Wrong target');
  const blocks = source.split("id: 'autonomous-dev-loop',");
  if (blocks.length !== 2) throw Error('Ambiguous project');
  const section = blocks[1].split('\n  },')[0];
  const counts = section.match(/'\d+ ADRs'/g);
  const old = "'" + f.comparison.left + " ADRs'";
  const next = "'" + f.comparison.right + " ADRs'";
  if (counts?.length !== 1 || ![old, next].includes(counts[0])) throw Error('Unexpected mirror count');
  return blocks[0] + "id: 'autonomous-dev-loop'," + blocks[1].replace(counts[0], next);
}
