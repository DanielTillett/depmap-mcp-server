#!/usr/bin/env node
/**
 * DepMap (Cancer Dependency Map) MCP Server
 * Single-tool server providing access to DepMap gene dependency,
 * drug sensitivity, and cell line data.
 */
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
/**
 * Poll a DepMap async task until completion.
 * Returns the task result or throws on failure/timeout.
 */
async function pollTask(taskId, maxWaitMs = 60000) {
    const start = Date.now();
    let delay = 1000;
    while (Date.now() - start < maxWaitMs) {
        const res = await api.get(`/task/${taskId}`);
        const task = res.data;
        if (task.state === 'SUCCESS')
            return task.result;
        if (task.state === 'FAILURE')
            throw new Error(task.message || 'Task failed');
        await new Promise((r) => setTimeout(r, delay));
        delay = Math.min(delay * 1.5, 5000);
    }
    throw new Error(`Task ${taskId} timed out after ${maxWaitMs}ms`);
}
/**
 * Submit a custom download task and return the CSV content (truncated).
 */
async function fetchCustomDownload(body, maxLines = 200) {
    const res = await api.post('/download/custom', body);
    const result = await pollTask(res.data.id);
    if (!result?.downloadUrl)
        throw new Error('No download URL in task result');
    // Download the CSV
    const csvRes = await axios.get(result.downloadUrl, {
        responseType: 'text',
        timeout: 30000,
    });
    const lines = csvRes.data.split('\n');
    const truncated = lines.length > maxLines;
    const output = lines.slice(0, maxLines).join('\n');
    return truncated ? output + `\n\n... (truncated, ${lines.length} total rows)` : output;
}
// ---------------------------------------------------------------------------
// Method handlers
// ---------------------------------------------------------------------------
async function listDatasets() {
    const res = await api.get('/download/datasets');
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
    const body = {
        datasetId,
        featureLabels: [gene],
        dropEmpty: true,
        addCellLineMetadata: true,
    };
    // Filter by cell line IDs if provided
    if (args.cellLineIds) {
        body.cellLineIds = args.cellLineIds;
    }
    const csv = await fetchCustomDownload(body, 300);
    const lines = csv.split('\n').filter((l) => l.trim());
    const header = lines[0];
    const dataLines = lines.slice(1);
    // Parse into structured data
    const cols = header.split(',');
    const geneCol = cols.length - 1; // gene score is the last column
    const rows = dataLines.map((line) => {
        const vals = line.split(',');
        return {
            depmap_id: vals[0],
            cell_line: vals[1],
            lineage: vals[2],
            subtype: vals[3],
            gene_effect: parseFloat(vals[geneCol]),
        };
    }).filter((r) => !isNaN(r.gene_effect));
    // Sort by gene effect (most dependent first)
    rows.sort((a, b) => a.gene_effect - b.gene_effect);
    // Compute summary stats
    const scores = rows.map((r) => r.gene_effect);
    const mean = scores.reduce((s, v) => s + v, 0) / scores.length;
    const dependent = scores.filter((s) => s <= -0.5).length;
    const stronglyDependent = scores.filter((s) => s <= -1.0).length;
    // Lineage breakdown
    const lineageCounts = {};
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
            mean_gene_effect: Math.round(mean * 1000) / 1000,
            dependent_lines: dependent,
            strongly_dependent_lines: stronglyDependent,
            pct_dependent: Math.round((dependent / rows.length) * 1000) / 10,
        },
        lineage_breakdown: Object.entries(lineageCounts)
            .map(([lineage, c]) => ({ lineage, ...c, pct_dependent: Math.round((c.dependent / c.total) * 1000) / 10 }))
            .sort((a, b) => b.pct_dependent - a.pct_dependent),
        most_dependent: rows.slice(0, 20),
        least_dependent: rows.slice(-10).reverse(),
    });
}
async function getGeneDependencySummary(args) {
    const res = await api.get('/download/gene_dep_summary', { responseType: 'text' });
    const lines = res.data.split('\n').filter((l) => l.trim());
    const header = lines[0];
    const dataLines = lines.slice(1);
    // Parse CSV
    const allGenes = dataLines.map((line) => {
        const vals = line.split(',');
        return {
            entrez_id: vals[0],
            gene: vals[1],
            dataset: vals[2],
            dependent_cell_lines: parseFloat(vals[3]),
            cell_lines_with_data: parseFloat(vals[4]),
            strongly_selective: vals[5] === 'True',
            common_essential: vals[6] === 'True',
        };
    });
    // Filter if gene list provided
    const genes = args.genes;
    const filtered = genes
        ? allGenes.filter((g) => genes.some((q) => g.gene.toLowerCase() === q.toLowerCase()))
        : allGenes;
    // Filter by dataset if specified
    const dataset = args.dataset;
    const datasetFiltered = dataset
        ? filtered.filter((g) => g.dataset.includes(dataset))
        : filtered;
    // Sort by dependent cell lines (descending)
    datasetFiltered.sort((a, b) => b.dependent_cell_lines - a.dependent_cell_lines);
    const limit = args.limit || (genes ? 100 : 50);
    return txt({
        total_genes: datasetFiltered.length,
        showing: Math.min(limit, datasetFiltered.length),
        results: datasetFiltered.slice(0, limit),
    });
}
async function getGeneExpression(args) {
    const gene = args.gene;
    if (!gene)
        return err('gene is required');
    const body = {
        datasetId: 'expression',
        featureLabels: [gene],
        dropEmpty: true,
        addCellLineMetadata: true,
    };
    if (args.cellLineIds) {
        body.cellLineIds = args.cellLineIds;
    }
    const csv = await fetchCustomDownload(body, 300);
    const lines = csv.split('\n').filter((l) => l.trim());
    const dataLines = lines.slice(1);
    const rows = dataLines.map((line) => {
        const vals = line.split(',');
        return {
            depmap_id: vals[0],
            cell_line: vals[1],
            lineage: vals[2],
            expression: parseFloat(vals[vals.length - 1]),
        };
    }).filter((r) => !isNaN(r.expression));
    rows.sort((a, b) => b.expression - a.expression);
    const expVals = rows.map((r) => r.expression);
    const mean = expVals.reduce((s, v) => s + v, 0) / expVals.length;
    return txt({
        gene,
        dataset: 'expression',
        summary: {
            total_cell_lines: rows.length,
            mean_expression: Math.round(mean * 1000) / 1000,
            max_expression: Math.round(Math.max(...expVals) * 1000) / 1000,
            min_expression: Math.round(Math.min(...expVals) * 1000) / 1000,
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
    const body = {
        datasetId,
        featureLabels: [gene],
        dropEmpty: true,
        addCellLineMetadata: true,
    };
    const csv = await fetchCustomDownload(body, 500);
    const lines = csv.split('\n').filter((l) => l.trim());
    const dataLines = lines.slice(1);
    const mutated = [];
    const wildtype = [];
    for (const line of dataLines) {
        const vals = line.split(',');
        const status = parseFloat(vals[vals.length - 1]);
        const entry = {
            depmap_id: vals[0],
            cell_line: vals[1],
            lineage: vals[2],
            mutated: status === 1,
        };
        if (status === 1)
            mutated.push(entry);
        else
            wildtype.push(entry);
    }
    // Lineage breakdown of mutations
    const lineageMuts = {};
    for (const line of dataLines) {
        const vals = line.split(',');
        const lineage = vals[2];
        const status = parseFloat(vals[vals.length - 1]);
        if (!lineageMuts[lineage])
            lineageMuts[lineage] = { total: 0, mutated: 0 };
        lineageMuts[lineage].total++;
        if (status === 1)
            lineageMuts[lineage].mutated++;
    }
    return txt({
        gene,
        mutation_type: mutationType,
        summary: {
            total_cell_lines: mutated.length + wildtype.length,
            mutated_lines: mutated.length,
            wildtype_lines: wildtype.length,
            pct_mutated: Math.round((mutated.length / (mutated.length + wildtype.length)) * 1000) / 10,
        },
        lineage_breakdown: Object.entries(lineageMuts)
            .map(([lineage, c]) => ({ lineage, ...c, pct_mutated: Math.round((c.mutated / c.total) * 1000) / 10 }))
            .filter((l) => l.mutated > 0)
            .sort((a, b) => b.pct_mutated - a.pct_mutated),
        mutated_cell_lines: mutated.slice(0, 50),
    });
}
async function getCopyNumber(args) {
    const gene = args.gene;
    if (!gene)
        return err('gene is required');
    const body = {
        datasetId: 'copy_number_relative',
        featureLabels: [gene],
        dropEmpty: true,
        addCellLineMetadata: true,
    };
    const csv = await fetchCustomDownload(body, 300);
    const lines = csv.split('\n').filter((l) => l.trim());
    const dataLines = lines.slice(1);
    const rows = dataLines.map((line) => {
        const vals = line.split(',');
        return {
            depmap_id: vals[0],
            cell_line: vals[1],
            lineage: vals[2],
            copy_number: parseFloat(vals[vals.length - 1]),
        };
    }).filter((r) => !isNaN(r.copy_number));
    rows.sort((a, b) => b.copy_number - a.copy_number);
    const cnVals = rows.map((r) => r.copy_number);
    const mean = cnVals.reduce((s, v) => s + v, 0) / cnVals.length;
    const amplified = cnVals.filter((v) => v > 1).length; // log2(CN/2) > 1 → CN > 4
    const deleted = cnVals.filter((v) => v < -1).length; // log2(CN/2) < -1 → CN < 1
    return txt({
        gene,
        dataset: 'copy_number_relative',
        note: 'Values are log2(CN/2). 0 = diploid, >0 = gain, <0 = loss',
        summary: {
            total_cell_lines: rows.length,
            mean_log2_cn: Math.round(mean * 1000) / 1000,
            amplified_lines: amplified,
            deleted_lines: deleted,
        },
        most_amplified: rows.slice(0, 20),
        most_deleted: rows.slice(-20).reverse(),
    });
}
async function getDrugSensitivity(args) {
    const drug = args.drug;
    if (!drug)
        return err('drug is required');
    const datasetId = args.dataset || 'Rep_all_single_pt';
    const body = {
        datasetId,
        featureLabels: [drug],
        dropEmpty: true,
        addCellLineMetadata: true,
    };
    const csv = await fetchCustomDownload(body, 300);
    const lines = csv.split('\n').filter((l) => l.trim());
    const dataLines = lines.slice(1);
    const rows = dataLines.map((line) => {
        const vals = line.split(',');
        return {
            depmap_id: vals[0],
            cell_line: vals[1],
            lineage: vals[2],
            sensitivity: parseFloat(vals[vals.length - 1]),
        };
    }).filter((r) => !isNaN(r.sensitivity));
    // Lower values = more sensitive (for log2 fold-change)
    rows.sort((a, b) => a.sensitivity - b.sensitivity);
    const vals = rows.map((r) => r.sensitivity);
    const mean = vals.reduce((s, v) => s + v, 0) / vals.length;
    return txt({
        drug,
        dataset: datasetId,
        summary: {
            total_cell_lines: rows.length,
            mean_sensitivity: Math.round(mean * 1000) / 1000,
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
    const body = {
        datasetId,
        featureLabels: genes,
        dropEmpty: true,
        addCellLineMetadata: true,
    };
    if (args.cellLineIds) {
        body.cellLineIds = args.cellLineIds;
    }
    const csv = await fetchCustomDownload(body, 500);
    return txt({
        genes,
        dataset: datasetId,
        note: 'Raw CSV data with gene effect scores for each gene across cell lines',
        data: csv,
    });
}
async function getContextInfo() {
    const res = await api.get('/context_explorer/context_search_options');
    return txt(res.data);
}
async function getBiomarkerAnalysis(args) {
    const targetGene = args.target_gene;
    const biomarkerGene = args.biomarker_gene;
    if (!targetGene || !biomarkerGene)
        return err('target_gene and biomarker_gene are required');
    // Get dependency scores for target gene
    const depBody = {
        datasetId: args.dataset || 'Chronos_Combined',
        featureLabels: [targetGene],
        dropEmpty: true,
        addCellLineMetadata: true,
    };
    const depCsv = await fetchCustomDownload(depBody, 2000);
    // Get mutation status for biomarker gene
    const mutBody = {
        datasetId: 'mutations_damaging',
        featureLabels: [biomarkerGene],
        dropEmpty: false,
        addCellLineMetadata: false,
    };
    const mutCsv = await fetchCustomDownload(mutBody, 2000);
    // Parse both CSVs
    const depLines = depCsv.split('\n').filter((l) => l.trim()).slice(1);
    const mutLines = mutCsv.split('\n').filter((l) => l.trim()).slice(1);
    const depMap = new Map();
    for (const line of depLines) {
        const vals = line.split(',');
        const score = parseFloat(vals[vals.length - 1]);
        if (!isNaN(score)) {
            depMap.set(vals[0], { score, lineage: vals[2], cell_line: vals[1] });
        }
    }
    const mutMap = new Map();
    for (const line of mutLines) {
        const vals = line.split(',');
        mutMap.set(vals[0], parseFloat(vals[vals.length - 1]));
    }
    // Split by mutation status
    const mutatedScores = [];
    const wtScores = [];
    const mutatedLines = [];
    const wtLines = [];
    for (const [id, dep] of depMap) {
        const mutStatus = mutMap.get(id);
        if (mutStatus === undefined)
            continue;
        if (mutStatus === 1) {
            mutatedScores.push(dep.score);
            mutatedLines.push({ ...dep, depmap_id: id });
        }
        else {
            wtScores.push(dep.score);
            wtLines.push({ ...dep, depmap_id: id });
        }
    }
    if (mutatedScores.length === 0)
        return err(`No ${biomarkerGene}-mutated cell lines found`);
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
    for (let i = 0; i < allScores.length; i++) {
        if (allScores[i].group === 'mut')
            rankSumMut += i + 1;
    }
    const n1 = mutatedScores.length;
    const n2 = wtScores.length;
    const U = rankSumMut - (n1 * (n1 + 1)) / 2;
    const meanU = (n1 * n2) / 2;
    const stdU = Math.sqrt((n1 * n2 * (n1 + n2 + 1)) / 12);
    const z = (U - meanU) / stdU;
    // Two-tailed approximate p-value
    const pval = 2 * (1 - normalCDF(Math.abs(z)));
    // Sort mutated lines by dependency
    mutatedLines.sort((a, b) => a.score - b.score);
    return txt({
        target_gene: targetGene,
        biomarker_gene: biomarkerGene,
        analysis: {
            n_mutated: n1,
            n_wildtype: n2,
            mean_effect_mutated: Math.round(meanMut * 1000) / 1000,
            mean_effect_wildtype: Math.round(meanWt * 1000) / 1000,
            effect_size: Math.round(effectSize * 1000) / 1000,
            z_score: Math.round(z * 100) / 100,
            approx_p_value: pval < 0.001 ? '<0.001' : Math.round(pval * 10000) / 10000,
            significant: pval < 0.05,
            interpretation: effectSize < -0.2 && pval < 0.05
                ? `${biomarkerGene}-mutated lines are MORE dependent on ${targetGene} (synthetic lethality signal)`
                : effectSize > 0.2 && pval < 0.05
                    ? `${biomarkerGene}-mutated lines are LESS dependent on ${targetGene}`
                    : `No significant differential dependency on ${targetGene} by ${biomarkerGene} mutation status`,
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
        (t * (0.3193815 + t * (-0.3565638 + t * (1.781478 + t * (-1.821256 + t * 1.330274)))));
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
server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [
        {
            name: 'depmap_data',
            description: 'Query the Cancer Dependency Map (DepMap) for CRISPR gene dependency scores, drug sensitivity, mutations, copy number, expression, and biomarker analysis across cancer cell lines. Choose a method and supply its parameters.',
            inputSchema: {
                type: 'object',
                properties: {
                    method: {
                        type: 'string',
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
                            'get_biomarker_analysis - Test if biomarker mutation predicts gene dependency',
                        ].join('\n'),
                    },
                    gene: {
                        type: 'string',
                        description: 'Gene symbol (e.g., KRAS, TP53, BRCA1). For get_gene_dependency, get_gene_expression, get_mutations, get_copy_number.',
                    },
                    genes: {
                        type: 'array',
                        items: { type: 'string' },
                        description: 'Array of gene symbols. For get_multi_gene_profile (up to 20) or get_gene_dependency_summary (filter).',
                    },
                    drug: {
                        type: 'string',
                        description: 'Drug/compound name for get_drug_sensitivity.',
                    },
                    dataset: {
                        type: 'string',
                        description: 'Dataset ID (use list_datasets to see options). Defaults: Chronos_Combined (dependency), expression (expression), Rep_all_single_pt (drug).',
                    },
                    mutation_type: {
                        type: 'string',
                        enum: ['damaging', 'hotspot'],
                        description: 'Mutation type filter for get_mutations (default: damaging).',
                    },
                    cellLineIds: {
                        type: 'array',
                        items: { type: 'string' },
                        description: 'Array of DepMap IDs (e.g., ACH-000001) to filter cell lines.',
                    },
                    target_gene: {
                        type: 'string',
                        description: 'Gene to assess dependency of (for get_biomarker_analysis).',
                    },
                    biomarker_gene: {
                        type: 'string',
                        description: 'Gene whose mutation may predict dependency (for get_biomarker_analysis).',
                    },
                    limit: {
                        type: 'integer',
                        description: 'Max results for get_gene_dependency_summary (default: 50).',
                    },
                },
                required: ['method'],
            },
        },
    ],
}));
server.setRequestHandler(CallToolRequestSchema, async (request) => {
    if (request.params.name !== 'depmap_data') {
        return err(`Unknown tool: ${request.params.name}`);
    }
    const args = (request.params.arguments ?? {});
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
