#!/usr/bin/env node
/**
 * DepMap (Cancer Dependency Map) MCP Server
 * Single-tool server providing access to DepMap gene dependency,
 * drug sensitivity, and cell line data.
 */
import { parse } from 'csv-parse/sync';
import { stringify } from 'csv-stringify/sync';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema, } from '@modelcontextprotocol/sdk/types.js';
import axios from 'axios';
// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
function txt(data) {
    return {
        content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
    };
}
function err(msg) {
    return {
        content: [{ type: 'text', text: JSON.stringify({ error: msg }) }],
        isError: true,
    };
}
// ---------------------------------------------------------------------------
// API client
// ---------------------------------------------------------------------------
const BASE_URL = 'https://depmap.org/portal/api';
const api = axios.create({
    baseURL: BASE_URL,
    timeout: 30000,
    headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'User-Agent': 'DepMap-MCP-Server/1.0.0',
    },
});
api.interceptors.response.use((response) => {
    if (typeof response.data === 'string' && /^\s*</.test(response.data)) {
        throw new Error('DepMap returned an HTML page instead of data. Portal verification may be required.');
    }
    return response;
});
async function download(body) {
    const { data } = await api.post('/download/custom', body);
    if (typeof data?.id !== 'string' || !/^[\w-]+$/.test(data.id))
        throw new Error('Missing DepMap task identifier');
    const deadline = Date.now() + 60000;
    let delay = 1000;
    while (Date.now() < deadline) {
        const { data: task } = await api.get(`/task/${data.id}`, {
            timeout: Math.max(1, Math.min(30000, deadline - Date.now())),
        });
        if (task?.state === 'SUCCESS') {
            const path = task.result?.downloadUrl;
            if (typeof path !== 'string' || !path.trim())
                throw new Error('Missing DepMap download URL');
            const url = new URL(path, BASE_URL + '/');
            if (url.origin !== new URL(BASE_URL).origin ||
                url.username ||
                url.password)
                throw new Error('Invalid DepMap download URL');
            const result = await api.get(url.href, {
                responseType: 'text',
                maxRedirects: 0,
            });
            return result.data;
        }
        if (!['PENDING', 'STARTED', 'PROGRESS', 'RETRY', 'PROCESSING'].includes(task?.state))
            throw new Error('DepMap download failed or returned an invalid task state');
        await new Promise((resolve) => setTimeout(resolve, Math.min(delay, Math.max(0, deadline - Date.now()))));
        delay = Math.min(5000, delay * 1.5);
    }
    throw new Error('DepMap download timed out');
}
function readCsv(text, required) {
    if (typeof text !== 'string' || !text.trim())
        throw new Error('Empty DepMap download');
    const [columns, ...data] = parse(text, {
        bom: true,
        skip_empty_lines: true,
        trim: true,
    });
    if (!columns ||
        new Set(columns).size !== columns.length ||
        required.some((name) => !columns.includes(name)))
        throw new Error('Invalid DepMap CSV header');
    const rows = data.map((values) => Object.fromEntries(columns.map((key, index) => [key, values[index]])));
    return { columns, rows };
}
function numeric(value) {
    const n = Number(value);
    if (!value.trim() || !Number.isFinite(n))
        throw new Error('Invalid numeric value in DepMap CSV');
    return n;
}
function flag(value) {
    if (!/^(true|false|1|0)$/i.test(value))
        throw new Error('Invalid flag in DepMap CSV');
    return /^(true|1)$/i.test(value);
}
async function matrix(args, datasetId, features) {
    const csv = await download({
        datasetId,
        featureLabels: features,
        dropEmpty: false,
        addCellLineMetadata: true,
        ...(args.cellLineIds ? { cellLineIds: args.cellLineIds } : {}),
    });
    const table = readCsv(csv, [
        'depmap_id',
        'cell_line_display_name',
        'lineage_1',
    ]);
    for (const feature of features) {
        if (!table.columns.includes(feature))
            throw new Error(`No DepMap feature named ${feature} in dataset ${datasetId}`);
    }
    const ids = new Set(args.cellLineIds);
    const lineage = args.lineage?.trim().toLowerCase();
    const labels = [
        ...new Set(table.rows.map((row) => row.lineage_1.trim()).filter(Boolean)),
    ];
    if (lineage &&
        table.rows.length &&
        !labels.some((label) => label.toLowerCase() === lineage)) {
        throw new Error(`Unknown lineage "${args.lineage}" for this selection. Available labels: ${labels.sort().join(', ') || 'none'}`);
    }
    const seen = new Set();
    const rows = table.rows.filter((row) => {
        if (!row.depmap_id || seen.has(row.depmap_id))
            throw new Error('Missing or repeated DepMap row identifier');
        seen.add(row.depmap_id);
        return ((!ids.size || ids.has(row.depmap_id)) &&
            (!lineage || row.lineage_1.trim().toLowerCase() === lineage));
    });
    return { columns: table.columns, rows };
}
async function measurements(args, datasetId, feature, binary = false) {
    const { rows } = await matrix(args, datasetId, [feature]);
    return rows.flatMap((row) => {
        const raw = row[feature].trim();
        if (/^(?:NA|NaN|null)?$/i.test(raw))
            return [];
        const value = binary && /^(true|false)$/i.test(raw) ? Number(flag(raw)) : numeric(raw);
        if (binary && ![0, 1, 2].includes(value))
            throw new Error('Invalid mutation status in DepMap CSV');
        return [
            {
                depmap_id: row.depmap_id,
                cell_line: row.cell_line_display_name,
                lineage: row.lineage_1,
                subtype: row.lineage_2,
                value: binary ? Number(value > 0) : value,
            },
        ];
    });
}
function average(values) {
    return values.length
        ? Math.round((values.reduce((sum, n) => sum + n, 0) * 1000) / values.length) / 1000
        : null;
}
async function listDatasets() {
    const res = await api.get('/download/datasets');
    if (!Array.isArray(res.data) ||
        res.data.some((d) => !d?.id || !d.display_name))
        throw new Error('Invalid DepMap dataset catalogue');
    return txt({
        total: res.data.length,
        datasets: res.data.map((d) => ({
            id: d.id,
            name: d.display_name,
            data_type: d.data_type,
        })),
    });
}
async function getGeneDependency(args) {
    const gene = args.gene;
    if (!gene)
        return err('gene is required');
    const datasetId = args.dataset || 'Chronos_Combined';
    const rows = (await measurements(args, datasetId, gene)).map(({ value, ...item }) => ({ ...item, gene_effect: value }));
    // Sort by gene effect (most dependent first)
    rows.sort((a, b) => a.gene_effect - b.gene_effect);
    // Compute summary stats
    const scores = rows.map((r) => r.gene_effect);
    const dependent = scores.filter((s) => s <= -0.5).length;
    const stronglyDependent = scores.filter((s) => s <= -1.0).length;
    // Lineage breakdown
    const lineageCounts = Object.create(null);
    for (const r of rows) {
        if (!lineageCounts[r.lineage])
            lineageCounts[r.lineage] = { total: 0, dependent: 0 };
        lineageCounts[r.lineage].total++;
        if (r.gene_effect <= -0.5)
            lineageCounts[r.lineage].dependent++;
    }
    return txt({
        gene,
        dataset: datasetId,
        summary: {
            total_cell_lines: rows.length,
            mean_gene_effect: average(scores),
            dependent_lines: dependent,
            strongly_dependent_lines: stronglyDependent,
            pct_dependent: rows.length
                ? Math.round((dependent / rows.length) * 1000) / 10
                : null,
        },
        lineage_breakdown: Object.entries(lineageCounts)
            .map(([lineage, c]) => ({
            lineage,
            ...c,
            pct_dependent: Math.round((c.dependent / c.total) * 1000) / 10,
        }))
            .sort((a, b) => b.pct_dependent - a.pct_dependent),
        most_dependent: rows.slice(0, 20),
        least_dependent: rows.slice(-10).reverse(),
    });
}
async function getGeneDependencySummary(args) {
    const res = await api.get('/download/gene_dep_summary', {
        responseType: 'text',
    });
    const { rows } = readCsv(res.data, [
        'Entrez Id',
        'Gene',
        'Dataset',
        'Dependent Cell Lines',
        'Cell Lines with Data',
        'Strongly Selective',
        'Common Essential',
    ]);
    const genes = args.genes?.map((name) => name.toLowerCase());
    const label = (name) => name
        .trim()
        .replace(/^DependencyEnum\./i, '')
        .toLowerCase();
    const dataset = args.dataset ? label(args.dataset) : undefined;
    if (dataset && !rows.some((row) => label(row.Dataset) === dataset)) {
        const available = [...new Set(rows.map((row) => row.Dataset))].sort();
        throw new Error(`Unknown summary dataset. Available labels: ${available.join(', ')}`);
    }
    const count = (value) => {
        if (!value.trim())
            return null;
        const n = numeric(value);
        if (!Number.isSafeInteger(n) || n < 0)
            throw new Error('Invalid summary count');
        return n;
    };
    const optionalFlag = (value) => (value.trim() ? flag(value) : null);
    const results = rows
        .filter((row) => (!genes || genes.includes(row.Gene.toLowerCase())) &&
        (!dataset || label(row.Dataset) === dataset))
        .map((row) => ({
        entrez_id: row['Entrez Id'],
        gene: row.Gene,
        dataset: row.Dataset,
        dependent_cell_lines: count(row['Dependent Cell Lines']),
        cell_lines_with_data: count(row['Cell Lines with Data']),
        strongly_selective: optionalFlag(row['Strongly Selective']),
        common_essential: optionalFlag(row['Common Essential']),
    }))
        .sort((a, b) => (b.dependent_cell_lines ?? -1) - (a.dependent_cell_lines ?? -1));
    const limit = args.limit ?? (genes ? 100 : 50);
    return txt({
        total_genes: new Set(results.map((r) => r.entrez_id)).size,
        total_rows: results.length,
        showing: Math.min(limit, results.length),
        truncated: results.length > limit,
        results: results.slice(0, limit),
    });
}
async function getGeneExpression(args) {
    const gene = args.gene;
    if (!gene)
        return err('gene is required');
    const rows = (await measurements(args, 'expression', gene)).map(({ value, ...item }) => ({ ...item, expression: value }));
    rows.sort((a, b) => b.expression - a.expression);
    const expVals = rows.map((r) => r.expression);
    return txt({
        gene,
        dataset: 'expression',
        summary: {
            total_cell_lines: rows.length,
            mean_expression: average(expVals),
            max_expression: expVals.length
                ? Math.round(expVals[0] * 1000) / 1000
                : null,
            min_expression: expVals.length
                ? Math.round(expVals[expVals.length - 1] * 1000) / 1000
                : null,
        },
        highest_expression: rows.slice(0, 20),
        lowest_expression: rows.slice(-10).reverse(),
    });
}
async function getMutations(args) {
    const gene = args.gene;
    if (!gene)
        return err('gene is required');
    const mutationType = args.mutation_type || 'damaging';
    const datasetId = mutationType === 'hotspot' ? 'mutations_hotspot' : 'mutations_damaging';
    const rows = await measurements(args, datasetId, gene, true);
    const mutated = rows
        .filter((row) => row.value === 1)
        .map(({ value, ...item }) => ({ ...item, mutated: Boolean(value) }));
    const lineageMuts = Object.create(null);
    for (const { lineage, value } of rows) {
        const group = (lineageMuts[lineage] ??= { total: 0, mutated: 0 });
        group.total++;
        group.mutated += value;
    }
    return txt({
        gene,
        mutation_type: mutationType,
        summary: {
            total_cell_lines: rows.length,
            mutated_lines: mutated.length,
            no_recorded_event_lines: rows.length - mutated.length,
            pct_mutated: rows.length
                ? Math.round((mutated.length / rows.length) * 1000) / 10
                : null,
        },
        lineage_breakdown: Object.entries(lineageMuts)
            .map(([lineage, c]) => ({
            lineage,
            ...c,
            pct_mutated: Math.round((c.mutated / c.total) * 1000) / 10,
        }))
            .filter((l) => l.mutated > 0)
            .sort((a, b) => b.pct_mutated - a.pct_mutated),
        mutated_cell_lines: mutated.slice(0, 50),
    });
}
async function getCopyNumber(args) {
    const gene = args.gene;
    if (!gene)
        return err('gene is required');
    const rows = (await measurements(args, 'copy_number_relative', gene)).map(({ value, ...item }) => ({ ...item, copy_number: value }));
    rows.sort((a, b) => b.copy_number - a.copy_number);
    const cnVals = rows.map((r) => r.copy_number);
    // DepMap reports log2(1 + relative copy ratio), not absolute copy calls.
    const above = cnVals.filter((value) => value > Math.log2(3)).length;
    const below = cnVals.filter((value) => value < Math.log2(1.5)).length;
    return txt({
        gene,
        dataset: 'copy_number_relative',
        note: 'Values are log2(1 + relative copy ratio). A ratio of 1 is the sample baseline. Relative thresholds do not establish absolute copy number.',
        summary: {
            total_cell_lines: rows.length,
            mean_log2_cn: average(cnVals),
            above_twice_baseline: above,
            below_half_baseline: below,
        },
        highest_relative_copy_number: rows.slice(0, 20),
        lowest_relative_copy_number: rows.slice(-20).reverse(),
    });
}
async function getDrugSensitivity(args) {
    const drug = args.drug;
    if (!drug)
        return err('drug is required');
    const datasetId = args.dataset || 'Rep_all_single_pt';
    const rows = (await measurements(args, datasetId, drug)).map(({ value, ...item }) => ({ ...item, sensitivity: value }));
    // Lower values = more sensitive (for log2 fold-change)
    rows.sort((a, b) => a.sensitivity - b.sensitivity);
    const vals = rows.map((r) => r.sensitivity);
    return txt({
        drug,
        dataset: datasetId,
        summary: {
            total_cell_lines: rows.length,
            mean_sensitivity: average(vals),
        },
        most_sensitive: rows.slice(0, 20),
        least_sensitive: rows.slice(-10).reverse(),
    });
}
async function getMultiGeneProfile(args) {
    const genes = args.genes;
    if (!genes || genes.length === 0)
        return err('genes array is required');
    if (genes.length > 20)
        return err('Maximum 20 genes per request');
    const datasetId = args.dataset || 'Chronos_Combined';
    const { columns, rows } = await matrix(args, datasetId, genes);
    const page = rows.slice(0, 500);
    return txt({
        genes,
        dataset: datasetId,
        total: rows.length,
        returned: page.length,
        truncated: page.length < rows.length,
        data: stringify(page, { columns, header: true }),
    });
}
async function getContextInfo() {
    const res = await api.get('/context_explorer/context_search_options');
    if (!res.data || typeof res.data !== 'object')
        throw new Error('Invalid DepMap context response');
    return txt(res.data);
}
async function getBiomarkerAnalysis(args) {
    const targetGene = args.target_gene;
    const biomarkerGene = args.biomarker_gene;
    if (!targetGene || !biomarkerGene)
        return err('target_gene and biomarker_gene are required');
    const [scores, statuses] = await Promise.all([
        measurements(args, args.dataset || 'Chronos_Combined', targetGene),
        measurements(args, 'mutations_damaging', biomarkerGene, true),
    ]);
    const statusById = new Map(statuses.map((row) => [row.depmap_id, row.value]));
    const matched = scores.filter((row) => statusById.has(row.depmap_id));
    const mutatedLines = matched
        .filter((row) => statusById.get(row.depmap_id) === 1)
        .map(({ value, ...item }) => ({ ...item, score: value }));
    const mutatedScores = mutatedLines.map((row) => row.score);
    const wtScores = matched
        .filter((row) => statusById.get(row.depmap_id) === 0)
        .map((row) => row.value);
    if (!mutatedScores.length || !wtScores.length)
        return err('Both comparison groups require non-missing observations');
    const meanMut = mutatedScores.reduce((s, v) => s + v, 0) / mutatedScores.length;
    const meanWt = wtScores.reduce((s, v) => s + v, 0) / wtScores.length;
    const effectSize = meanMut - meanWt;
    // Simple Mann-Whitney U approximation (rank-based)
    const allScores = [
        ...mutatedScores.map((s) => ({ s, group: 'mut' })),
        ...wtScores.map((s) => ({ s, group: 'wt' })),
    ];
    allScores.sort((a, b) => a.s - b.s);
    let rankSumMut = 0;
    let tieCorrection = 0;
    const n = allScores.length;
    for (let i = 0; i < n;) {
        let end = i + 1;
        while (end < n && allScores[end].s === allScores[i].s)
            end++;
        const rank = (i + 1 + end) / 2;
        for (let j = i; j < end; j++)
            if (allScores[j].group === 'mut')
                rankSumMut += rank;
        const ties = end - i;
        tieCorrection += ties ** 3 - ties;
        i = end;
    }
    const n1 = mutatedScores.length;
    const n2 = wtScores.length;
    const U = rankSumMut - (n1 * (n1 + 1)) / 2;
    const variance = ((n1 * n2) / 12) * (n + 1 - tieCorrection / (n * (n - 1)));
    const z = variance > 0 ? (U - (n1 * n2) / 2) / Math.sqrt(variance) : 0;
    const pval = z === 0 ? 1 : 2 * (1 - normalCDF(Math.abs(z)));
    // Sort mutated lines by dependency
    mutatedLines.sort((a, b) => a.score - b.score);
    return txt({
        target_gene: targetGene,
        biomarker_gene: biomarkerGene,
        analysis: {
            n_mutated: n1,
            n_no_recorded_event: n2,
            mean_effect_mutated: Math.round(meanMut * 1000) / 1000,
            mean_effect_no_recorded_event: Math.round(meanWt * 1000) / 1000,
            effect_size: Math.round(effectSize * 1000) / 1000,
            z_score: Math.round(z * 100) / 100,
            approx_p_value: pval < 0.001 ? '<0.001' : Math.round(pval * 10000) / 10000,
            significant: pval < 0.05,
            note: 'Exploratory two-sided Mann-Whitney normal approximation with tie correction. Small groups may be unreliable. This association cannot establish causality.',
        },
        most_dependent_mutated: mutatedLines.slice(0, 15),
    });
}
// Standard normal CDF approximation
function normalCDF(x) {
    const t = 1 / (1 + 0.2316419 * Math.abs(x));
    const d = 0.3989422804014327;
    const p = d *
        Math.exp((-x * x) / 2) *
        (t *
            (0.3193815 +
                t * (-0.3565638 + t * (1.781478 + t * (-1.821256 + t * 1.330274)))));
    return x > 0 ? 1 - p : p;
}
// ---------------------------------------------------------------------------
// Server setup
// ---------------------------------------------------------------------------
const METHODS = [
    'list_datasets',
    'get_gene_dependency',
    'get_gene_dependency_summary',
    'get_gene_expression',
    'get_mutations',
    'get_copy_number',
    'get_drug_sensitivity',
    'get_multi_gene_profile',
    'get_context_info',
    'get_biomarker_analysis',
];
const server = new Server({ name: 'depmap-server', version: '1.0.0' }, { capabilities: { tools: {} } });
const parameters = {
    list_datasets: [[], []],
    get_context_info: [[], []],
    get_gene_dependency_summary: [[], ['genes', 'dataset', 'limit']],
    get_biomarker_analysis: [
        ['target_gene', 'biomarker_gene'],
        ['target_gene', 'biomarker_gene', 'dataset', 'cellLineIds', 'lineage'],
    ],
    get_multi_gene_profile: [
        ['genes'],
        ['genes', 'dataset', 'cellLineIds', 'lineage'],
    ],
    get_drug_sensitivity: [
        ['drug'],
        ['drug', 'dataset', 'cellLineIds', 'lineage'],
    ],
    get_gene_dependency: [
        ['gene'],
        ['gene', 'cellLineIds', 'lineage', 'dataset'],
    ],
    get_mutations: [
        ['gene'],
        ['gene', 'cellLineIds', 'lineage', 'mutation_type'],
    ],
    get_gene_expression: [['gene'], ['gene', 'cellLineIds', 'lineage']],
    get_copy_number: [['gene'], ['gene', 'cellLineIds', 'lineage']],
};
function methodConstraints(method) {
    const [required, fields] = parameters[method];
    const properties = Object.fromEntries(['method', ...fields].map((field) => [field, {}]));
    const constraints = {
        type: 'object',
        required,
        properties,
        additionalProperties: false,
    };
    if (method === 'get_multi_gene_profile')
        properties.genes = { type: 'array', maxItems: 20 };
    return {
        if: { properties: { method: { const: method } } },
        then: constraints,
    };
}
// Some tool clients reject top-level schema combinators. Keep the strict
// method rules on the server and expose them separately to MCP consumers.
const methodRules = METHODS.map(methodConstraints);
const catalog = {
    tools: [
        {
            name: 'depmap_data',
            description: 'Query the Cancer Dependency Map (DepMap) for CRISPR gene dependency scores, drug sensitivity, mutations, copy number, expression, and biomarker analysis across cancer cell lines. Choose a method and supply its parameters. For summary filters use genes. For comparisons provide both target_gene and biomarker_gene. Matrix filters are cellLineIds and lineage.',
            _meta: { methodRules },
            inputSchema: {
                type: 'object',
                additionalProperties: false,
                properties: {
                    method: {
                        type: 'string',
                        pattern: '\\S',
                        enum: METHODS,
                        description: [
                            'list_datasets - List all available DepMap datasets',
                            'get_gene_dependency - CRISPR Chronos dependency scores for a gene across cell lines',
                            'get_gene_dependency_summary - Summary stats for all genes (or a subset)',
                            'get_gene_expression - mRNA expression for a gene across cell lines',
                            'get_mutations - Mutation status (damaging/hotspot) for a gene',
                            'get_copy_number - Copy number data for a gene',
                            'get_drug_sensitivity - Drug sensitivity scores across cell lines',
                            'get_multi_gene_profile - Multi-gene dependency profile (up to 20 genes)',
                            'get_context_info - List available cancer lineages and subtypes',
                            'get_biomarker_analysis - Compare observed scores for two recorded status groups',
                        ].join('\n'),
                    },
                    gene: {
                        type: 'string',
                        pattern: '\\S',
                        description: 'Gene symbol (e.g., KRAS, TP53, BRCA1). For get_gene_dependency, get_gene_expression, get_mutations, get_copy_number.',
                    },
                    genes: {
                        type: 'array',
                        minItems: 1,
                        uniqueItems: true,
                        items: { type: 'string', pattern: '\\S' },
                        description: 'Array of gene symbols. For get_multi_gene_profile (up to 20) or get_gene_dependency_summary (filter).',
                    },
                    drug: {
                        type: 'string',
                        pattern: '\\S',
                        description: 'Drug/compound name for get_drug_sensitivity.',
                    },
                    dataset: {
                        type: 'string',
                        pattern: '\\S',
                        description: 'Dataset ID (use list_datasets to see options). Defaults: Chronos_Combined (dependency), expression (expression), Rep_all_single_pt (drug).',
                    },
                    mutation_type: {
                        type: 'string',
                        pattern: '\\S',
                        enum: ['damaging', 'hotspot'],
                        description: 'Mutation type filter for get_mutations (default: damaging).',
                    },
                    lineage: {
                        type: 'string',
                        pattern: '\\S',
                        description: 'Exact primary lineage label, case insensitive.',
                    },
                    cellLineIds: {
                        type: 'array',
                        minItems: 1,
                        uniqueItems: true,
                        items: { type: 'string', pattern: '\\S' },
                        description: 'Array of DepMap IDs (e.g., ACH-000001) to filter cell lines.',
                    },
                    target_gene: {
                        type: 'string',
                        pattern: '\\S',
                        description: 'Gene to assess dependency of (for get_biomarker_analysis).',
                    },
                    biomarker_gene: {
                        type: 'string',
                        pattern: '\\S',
                        description: 'Gene used to group observed scores (for get_biomarker_analysis).',
                    },
                    limit: {
                        type: 'integer',
                        minimum: 1,
                        maximum: 1000,
                        description: 'Maximum summary results (default 50 or 100 for selected genes).',
                    },
                },
                required: ['method'],
            },
        },
    ],
};
const check = new AjvJsonSchemaValidator().getValidator({
    ...catalog.tools[0].inputSchema,
    allOf: methodRules,
});
server.setRequestHandler(ListToolsRequestSchema, async () => catalog);
server.setRequestHandler(CallToolRequestSchema, async (request) => {
    if (request.params.name !== 'depmap_data') {
        return err(`Unknown tool: ${request.params.name}`);
    }
    const args = (request.params.arguments ?? {});
    const validation = check(args);
    if (!validation.valid)
        return err(validation.errorMessage);
    const method = args.method;
    try {
        switch (method) {
            case 'list_datasets':
                return await listDatasets();
            case 'get_gene_dependency':
                return await getGeneDependency(args);
            case 'get_gene_dependency_summary':
                return await getGeneDependencySummary(args);
            case 'get_gene_expression':
                return await getGeneExpression(args);
            case 'get_mutations':
                return await getMutations(args);
            case 'get_copy_number':
                return await getCopyNumber(args);
            case 'get_drug_sensitivity':
                return await getDrugSensitivity(args);
            case 'get_multi_gene_profile':
                return await getMultiGeneProfile(args);
            case 'get_context_info':
                return await getContextInfo();
            case 'get_biomarker_analysis':
                return await getBiomarkerAnalysis(args);
            default:
                return err(`Unknown method: ${method}. Valid: ${METHODS.join(', ')}`);
        }
    }
    catch (e) {
        const axErr = e;
        if (axErr.response) {
            return err(`DepMap API ${axErr.response.status}: ${axErr.response.statusText}`);
        }
        return err(e instanceof Error ? e.message : String(e));
    }
});
async function main() {
    const transport = new StdioServerTransport();
    await server.connect(transport);
    console.error('DepMap MCP Server running on stdio');
}
main().catch((e) => {
    console.error('Server error:', e);
    process.exit(1);
});
