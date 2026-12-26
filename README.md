# DepMap MCP server

Inspect dataset metadata and compare reported dependency and expression measurements.

A portal verification page means that the server could not obtain data. Do not interpret it as an empty result.

## Connect a client

Use Node.js 26 or later. Run these commands in the repository directory.

```sh
npm ci
npm test
```

Replace `/absolute/path/to` with the directory that contains your checkout. Add this entry to your client’s Model Context Protocol (MCP) configuration. The client starts the server over standard input and output.

```json
{
  "mcpServers": {
    "depmap": {
      "command": "node",
      "args": [
        "/absolute/path/to/depmap-mcp-server/build/index.js"
      ]
    }
  }
}
```

## Try a request

Select `depmap_data` in your MCP client. Pass this JSON as the tool arguments.

```json
{
  "method": "list_datasets"
}
```

## Use with BioClaw

Set `DEPMAP_MCP_SERVER_PATH` in BioClaw’s `.env` to the absolute path of this checkout. Run `npm run test:cancer` from BioClaw to check the [whole suite](https://github.com/DanielTillett/bioclaw/blob/main/docs/servers.md). Prepare the other servers in the suite first.

## Operation reference

The server exposes 1 tool and 10 operations.

### `depmap_data`

Pass one of these values in `method`. Use `tools/list` to check the input schema. Each row shows the other fields in one example request. A dash means the example used only `method`.

| Method | Example fields |
| --- | --- |
| `list_datasets` | — |
| `get_gene_dependency` | `gene` |
| `get_gene_dependency_summary` | `genes` |
| `get_gene_expression` | `gene` |
| `get_mutations` | `gene` |
| `get_copy_number` | `gene` |
| `get_drug_sensitivity` | `drug` |
| `get_multi_gene_profile` | `genes` |
| `get_context_info` | — |
| `get_biomarker_analysis` | `target_gene`, `biomarker_gene` |

## Parameters

The `depmap_data` tool accepts a `method` and its corresponding arguments. Use MCP `tools/list` for the full schema. Unsupported arguments return an error.

The server uses the [DepMap portal](https://depmap.org/portal/). Portal verification, malformed data and failed download tasks return MCP errors. The server cannot complete interactive verification.

Use `list_datasets` to check available dataset identifiers. `get_context_info` lists context labels. Matrix methods accept `cellLineIds` and an exact, case-insensitive primary `lineage` label. Summary counts use all matching records with valid measurements. Empty groups have null means and percentages. The multi-gene CSV preview includes up to 500 rows, with separate counts and a truncation flag.

`get_gene_dependency_summary` takes an optional `genes` array and a summary dataset label. `total_genes` counts distinct identifiers while `total_rows` counts dataset records. `get_biomarker_analysis` requires `target_gene` and `biomarker_gene`. It compares two non-empty groups using a tie-corrected normal approximation. These descriptive results cannot establish causation or predict individual treatment response.

## Reading the results

The [DepMap mutation matrix](https://forum.depmap.org/t/mutation-binary/2423) uses codes 1 and 2 for recorded events. Zero means no recorded event of the selected type. Missing observations are excluded. The comparison fields use `no_recorded_event` in place of `wildtype`. Blank counts and flags in summary data are returned as null.

`get_copy_number` reports [relative copy number](https://forum.depmap.org/t/what-is-relative-copy-number-copy-number-ratio/104) on the `log2(1 + ratio)` scale. A value of 1 represents the sample baseline. The summary counts ratios above twice or below half that baseline. These replace the previous amplification and deletion counts. The ranked lists are now `highest_relative_copy_number` and `lowest_relative_copy_number`.
