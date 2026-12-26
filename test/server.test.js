import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const client = new Client({ name: 'test', version: '1' });
before(async () => {
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: ['--import', './fixtures/api.js', 'build/index.js'],
    }),
  );
  const { tools } = await client.listTools();
  assert.equal(tools.length, 1);
});
after(() => client.close());

async function call(method, args) {
  const result = await client.callTool({
    name: 'depmap_data',
    arguments: { method, ...args },
  });
  const text = result.content[0].text;
  if (result.isError) throw new Error(text);
  return JSON.parse(text);
}

test('recognises catalogue and context payloads', async () => {
  assert.equal((await call('list_datasets', {})).datasets[0].id, 'example');
  assert.equal((await call('get_context_info', {})).lineages.length, 2);
});
test('reads all rows before aggregation and maps quoted columns by header', async () => {
  const result = await call('get_gene_dependency', { gene: 'BIG' });
  assert.equal(result.summary.total_cell_lines, 602);
  assert.equal(result.summary.mean_gene_effect, 300.5);
  assert.equal(result.most_dependent[0].cell_line, 'Example, 0');
  assert.equal(result.least_dependent[0].gene_effect, 601);
});
test('applies cell line and lineage filters consistently', async () => {
  const filters = { lineage: 'ALPHA', cellLineIds: ['id1', 'id2'] };
  for (const method of [
    'get_gene_expression',
    'get_copy_number',
    'get_gene_dependency',
  ]) {
    const data = await call(method, { gene: 'TEST', ...filters });
    assert.equal(data.summary.total_cell_lines, 1);
  }
  const drug = await call('get_drug_sensitivity', {
    drug: 'example',
    ...filters,
  });
  assert.equal(drug.summary.mean_sensitivity, 2);
});
test('does not turn missing measurements into negative status calls', async () => {
  const status = await call('get_mutations', { gene: 'TEST' });
  assert.equal(status.summary.total_cell_lines, 3);
  assert.equal(status.summary.no_recorded_event_lines, 2);
  assert.equal(
    (await call('get_gene_expression', { gene: 'MISSING' })).summary
      .mean_expression,
    null,
  );
});
test('handles ties, missing observations and empty comparison groups', async () => {
  const result = await call('get_biomarker_analysis', {
    target_gene: 'TIED',
    biomarker_gene: 'TEST',
  });
  assert.equal(result.analysis.n_no_recorded_event, 2);
  assert.equal(result.analysis.approx_p_value, 1);
  await assert.rejects(
    call('get_biomarker_analysis', {
      target_gene: 'TIED',
      biomarker_gene: 'TEST',
      lineage: 'Alpha',
    }),
    /Both/,
  );
});
test('handles reordered summary columns and distinguishes records from genes', async () => {
  const data = await call('get_gene_dependency_summary', {
    genes: ['test'],
    limit: 1,
  });
  assert.equal(data.total_genes, 1);
  assert.equal(data.total_rows, 2);
  assert.equal(data.results[0].dependent_cell_lines, 9);
  const page = await call('get_gene_dependency_summary', { dataset: 'A, B' });
  assert.equal(page.results[0].common_essential, true);
});
test('keeps truncation metadata outside the CSV', async () => {
  const result = await call('get_multi_gene_profile', {
    genes: ['BIG', 'TEST'],
  });
  assert.equal(result.total, 602);
  assert.equal(result.returned, 500);
  assert.equal(result.truncated, true);
  assert.doesNotMatch(result.data, /truncated/);
});
test('reports malformed CSV, verification pages, failed tasks and invalid arguments', async () => {
  for (const [gene, pattern] of [
    ['HTML', /verification/],
    ['BAD', /header/],
    ['FAIL', /failed/],
    ['INVALID', /numeric/],
  ]) {
    await assert.rejects(call('get_gene_dependency', { gene }), pattern);
  }
  await assert.rejects(
    call('get_gene_dependency_summary', { gene: 'TEST' }),
    /must/,
  );
  await assert.rejects(call('get_multi_gene_profile', { genes: [] }), /must/);
  await assert.rejects(
    call('get_mutations', { gene: 'TEST', mutation_type: 'missing' }),
    /must/,
  );
});

test('accepts status 2 and uses the relative copy number scale', async () => {
  const result = await call('get_mutations', { gene: 'STATUS' });
  assert.equal(result.summary.mutated_lines, 1);
  assert.equal(result.summary.pct_mutated, 33.3);
  const copy = await call('get_copy_number', { gene: 'TEST' });
  assert.equal(copy.summary.above_twice_baseline, 2);
  assert.equal(copy.summary.below_half_baseline, 1);
});
test('distinguishes blanks from zero and normalises dataset prefixes', async () => {
  const summary = await call('get_gene_dependency_summary', {
    dataset: 'Example',
  });
  assert.equal(summary.total_rows, 1);
  assert.equal(summary.results[0].dependent_cell_lines, null);
  assert.equal(summary.results[0].common_essential, null);
  const all = await call('get_gene_dependency_summary', {});
  assert.equal(all.results.at(-1).gene, 'OTHER');
  await assert.rejects(
    call('get_gene_dependency_summary', { dataset: 'unknown' }),
    /Available labels/,
  );
});
test('reports unmatched labels and features', async () => {
  await assert.rejects(
    call('get_gene_expression', { gene: 'TEST', lineage: 'unknown' }),
    /Alpha, Beta/,
  );
  await assert.rejects(
    call('get_gene_dependency', { gene: 'ABSENT' }),
    /feature named ABSENT/,
  );
});

test('an unrelated context object cannot be treated as a list of lineages', async (t) => {
  const session = new Client({ name: 'test', version: '1' });
  t.after(() => session.close());
  await session.connect(new StdioClientTransport({
    command: process.execPath,
    args: ['--import', './fixtures/api.js', 'build/index.js'],
    env: { BAD_CONTEXT: '1' },
  }));
  const result = await session.callTool({
    name: 'depmap_data', arguments: { method: 'get_context_info' },
  });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /Invalid DepMap context/);
});
