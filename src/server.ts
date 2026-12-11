import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { checkContract, Contract, inferContractFor } from "./contract.js";
import { diffSnapshots } from "./diff.js";
import { Engine, QueryError } from "./engine.js";
import { renderFindings, type Finding } from "./findings.js";
import { profileDataset, renderProfile } from "./profile.js";

export const VERSION = "0.1.0";

export interface ServerOptions {
  engine: Engine;
  /** where saved contracts live; default <root>/.data-drift/contracts */
  contractsDir?: string;
}

const text = (t: string) => ({ content: [{ type: "text" as const, text: t }] });
const fail = (t: string) => ({ ...text(t), isError: true });

const dataset = z.string().min(1).max(1000).describe("Path relative to the data folder, e.g. orders/2026-12-10.csv. Globs work for partitioned data: events/*.parquet");

/** Wraps a handler so expected errors (bad SQL, missing file, outside the folder) come back as tool errors, not crashes. */
function guarded<A>(fn: (args: A) => Promise<ReturnType<typeof text>>) {
  return async (args: A) => {
    try {
      return await fn(args);
    } catch (e) {
      if (e instanceof QueryError || e instanceof z.ZodError) return fail(e.message);
      throw e;
    }
  };
}

export function contractPath(contractsDir: string, ds: string): string {
  const name = ds.replace(/\*/g, "_all").replace(/[^A-Za-z0-9._-]+/g, "__").replace(/^_+/, "");
  return resolve(contractsDir, `${name}.contract.json`);
}

export function createServer({ engine, contractsDir = resolve(engine.root, ".data-drift/contracts") }: ServerOptions): McpServer {
  const server = new McpServer({ name: "data-drift-mcp", version: VERSION });

  const loadContract = (ds: string): Contract | undefined => {
    const p = contractPath(contractsDir, ds);
    return existsSync(p) ? Contract.parse(JSON.parse(readFileSync(p, "utf8"))) : undefined;
  };

  server.registerTool(
    "list_datasets",
    {
      title: "List datasets",
      description: "Lists the data files this server can read (CSV, TSV, Parquet, JSON, NDJSON) under its data folder, with sizes and whether a contract is saved for each.",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    guarded(async () => {
      const files = engine.listDatasets();
      if (!files.length) return text(`No data files under ${engine.root}.`);
      const kb = (b: number) => (b > 1e6 ? `${(b / 1e6).toFixed(1)} MB` : `${Math.ceil(b / 1e3)} KB`);
      return text(files.map((f) => `- ${f.path} (${kb(f.bytes)})${existsSync(contractPath(contractsDir, f.path)) ? " [contract]" : ""}`).join("\n"));
    }),
  );

  server.registerTool(
    "describe_dataset",
    {
      title: "Profile a dataset",
      description:
        "Schema and a statistical profile of every column: types, null rates, distinct counts, ranges, medians, most common values, value shapes, and the hour-of-day pattern of timestamps. Read this before writing SQL against a dataset you haven't seen: it is much cheaper than reading rows.",
      inputSchema: { dataset },
      annotations: { readOnlyHint: true },
    },
    guarded(async ({ dataset: ds }) => text(renderProfile(await profileDataset(engine, ds)))),
  );

  server.registerTool(
    "query",
    {
      title: "Run a read-only SQL query",
      description:
        "Runs one DuckDB SELECT over the data files. Refer to a file as {{path}}, e.g. SELECT status, count(*) FROM {{orders.csv}} GROUP BY 1. Read-only: the engine can't write files, reach the network or read outside the data folder. Results are capped at `limit` rows.",
      inputSchema: {
        sql: z.string().min(1).max(20_000),
        limit: z.number().int().min(1).max(1000).default(100),
      },
      annotations: { readOnlyHint: true },
    },
    guarded(async ({ sql, limit }) => {
      const r = await engine.query(sql, { limit });
      const body = r.rows.length ? r.rows.map((row) => JSON.stringify(row)).join("\n") : "(no rows)";
      return text(`${r.rows.length} row${r.rows.length === 1 ? "" : "s"}${r.truncated ? ` (truncated at ${limit})` : ""}; columns: ${r.columns.join(", ")}\n${body}`);
    }),
  );

  server.registerTool(
    "infer_contract",
    {
      title: "Infer a data contract",
      description:
        "Infers a data contract from a known-good dataset: columns and types, nullability, unique keys, allowed values, value shapes, numeric bounds and an expected row-count range. With save=true it is written to .data-drift/contracts/ so check_contract and vet_dataset use it for later loads. Show the contract to the user: they should confirm the rules match their intent before relying on it.",
      inputSchema: { dataset, save: z.boolean().default(false) },
    },
    guarded(async ({ dataset: ds, save }) => {
      const contract = await inferContractFor(engine, ds);
      const json = JSON.stringify(contract, null, 2);
      if (!save) return text(json);
      const p = contractPath(contractsDir, ds);
      mkdirSync(dirname(p), { recursive: true });
      writeFileSync(p, json + "\n");
      return text(`Saved to ${p}\n${json}`);
    }),
  );

  server.registerTool(
    "check_contract",
    {
      title: "Check a dataset against a contract",
      description:
        "Validates a dataset against a contract (pass it inline, or omit it to use the one saved for `contract_for`, default the same dataset). Every violation comes with a count, sample rows and SQL to inspect it.",
      inputSchema: {
        dataset,
        contract: Contract.optional().describe("an inline contract; omit to use a saved one"),
        contract_for: z.string().optional().describe("use the contract saved for this dataset, e.g. the dataset it was inferred from"),
      },
      annotations: { readOnlyHint: true },
    },
    guarded(async ({ dataset: ds, contract, contract_for }) => {
      const c = contract ?? loadContract(contract_for ?? ds);
      if (!c) return fail(`No contract given and none saved for "${contract_for ?? ds}". Call infer_contract on a known-good dataset with save=true first.`);
      return text(renderFindings(`Contract check of ${ds}`, await checkContract(engine, ds, c)));
    }),
  );

  server.registerTool(
    "diff_snapshots",
    {
      title: "Diff two snapshots",
      description:
        "Compares two versions of a dataset (yesterday's and today's load, or two exports) and reports changes a schema check and a row count miss: unit changes (×100), timestamps shifted by whole hours, new or vanished categories, placeholder values, null spikes, replayed files, renamed columns. Give `key` to also match rows and count changed values.",
      inputSchema: {
        base: dataset.describe("the older, trusted version"),
        current: dataset.describe("the newer version to check"),
        key: z.array(z.string()).max(5).optional().describe("column(s) identifying a row, to match rows across snapshots"),
      },
      annotations: { readOnlyHint: true },
    },
    guarded(async ({ base, current, key }) => text(renderFindings(`Diff ${base} → ${current}`, await diffSnapshots(engine, base, current, { key })))),
  );

  server.registerTool(
    "vet_dataset",
    {
      title: "Vet a dataset before using it",
      description:
        "One call to run before trusting numbers from a dataset: checks it against its saved contract (if any) and diffs it against a previous version (if given). Returns a verdict and every problem found. Use it before reporting metrics, building on a new load or answering questions from data that changed.",
      inputSchema: {
        dataset,
        previous: z.string().optional().describe("an earlier, trusted version of the same data to compare with"),
        contract_for: z.string().optional().describe("use the contract saved for this dataset instead of the dataset's own"),
        key: z.array(z.string()).max(5).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    guarded(async ({ dataset: ds, previous, contract_for, key }) => {
      const profile = await profileDataset(engine, ds);
      const findings: Finding[] = [];
      const notes: string[] = [];
      const contract = loadContract(contract_for ?? ds) ?? (previous ? loadContract(previous) : undefined);
      if (contract) findings.push(...(await checkContract(engine, ds, contract, profile)));
      else notes.push("No saved contract: run infer_contract on a known-good version with save=true to enable contract checks.");
      if (previous) findings.push(...(await diffSnapshots(engine, previous, ds, { key, currentProfile: profile })));
      else notes.push("No previous version given: pass `previous` to catch drift such as unit changes and shifted timestamps.");
      return text([renderFindings(`Vetting ${ds} (${profile.rows} rows)`, findings), ...notes].join("\n"));
    }),
  );

  return server;
}
