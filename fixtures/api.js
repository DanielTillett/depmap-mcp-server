import axios from 'axios';

const tasks = new Map();
axios.defaults.adapter = async (config) => {
  const { url } = config;
  const ok = (data) => ({ config, status: 200, data, headers: {} });
  if (url === '/download/datasets')
    return ok([
      { id: 'example', display_name: 'Example', data_type: 'numeric' },
    ]);
  if (url === '/context_explorer/context_search_options')
    return ok(process.env.BAD_CONTEXT ? { unexpected: true } : { lineages: ['Alpha', 'Beta'] });
  if (url === '/download/gene_dep_summary')
    return ok(
      '\uFEFFGene,Dataset,Dependent Cell Lines,Cell Lines with Data,Entrez Id,Common Essential,Strongly Selective\r\nTEST,"A, B",8,10,7,True,False\r\nTEST,A,9,10,7,False,True\r\nOTHER,DependencyEnum.Example,,,8,,\r\n',
    );
  if (url === '/download/custom') {
    const body = JSON.parse(config.data);
    const id = String(tasks.size + 1);
    tasks.set(id, body);
    return ok({ id });
  }
  if (url.startsWith('/task/')) {
    const id = url.slice(6);
    const { featureLabels } = tasks.get(id);
    if (featureLabels[0] === 'FAIL') return ok({ state: 'FAILURE' });
    return ok({
      state: 'SUCCESS',
      result: { downloadUrl: '/portal/file/' + id },
    });
  }
  if (url.startsWith('https://depmap.org/portal/file/')) {
    const { featureLabels, datasetId } = tasks.get(url.split('/').at(-1));
    const feature = featureLabels[0];
    if (feature === 'HTML')
      return ok('<!doctype html><title>Verification</title>');
    if (feature === 'BAD') return ok('depmap_id,unrelated\nx,9');
    if (feature === 'ABSENT')
      return ok('depmap_id,cell_line_display_name,lineage_1\nx,X,Alpha\n');
    const columns = [
      'lineage_1',
      'depmap_id',
      'cell_line_display_name',
      ...featureLabels,
      'lineage_2',
    ];
    const binary = datasetId.startsWith('mutations_');
    const size = feature === 'BIG' ? 602 : 4;
    const rows = Array.from({ length: size }, (_, i) => {
      const score =
        feature === 'MISSING'
          ? ''
          : feature === 'INVALID'
            ? '5x'
            : binary
              ? [feature === 'STATUS' ? '2' : '1', '0', '', '0'][i % 4]
              : feature === 'TIED'
                ? 1
                : i;
      return [
        i % 2 ? 'Beta' : 'Alpha',
        'id' + i,
        '"Example, ' + i + '"',
        ...featureLabels.map(() => score),
        'detail',
      ].join(',');
    });
    return ok([columns.join(','), ...rows].join('\r\n') + '\r\n');
  }
  throw new Error('Unexpected request ' + url);
};
