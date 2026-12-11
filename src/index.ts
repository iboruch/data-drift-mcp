#!/usr/bin/env node
import { resolve } from "node:path";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { Engine } from "./engine.js";
import { createServer } from "./server.js";

/**
 * Usage: data-drift-mcp [data-folder]
 * The data folder defaults to $DATA_DRIFT_ROOT, then the current directory. The server can read
 * files inside it and nothing else. Contracts are saved to $DATA_DRIFT_CONTRACTS
 * (default <data-folder>/.data-drift/contracts).
 */
const root = resolve(process.argv[2] ?? process.env.DATA_DRIFT_ROOT ?? process.cwd());
const engine = await Engine.create(root);
const server = createServer({
  engine,
  contractsDir: process.env.DATA_DRIFT_CONTRACTS ? resolve(process.env.DATA_DRIFT_CONTRACTS) : undefined,
});

await server.connect(new StdioServerTransport());
// stdout belongs to the MCP protocol; log to stderr only.
console.error(`data-drift-mcp: reading ${root} (read-only)`);
