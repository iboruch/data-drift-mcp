import { mkdtempSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Engine } from "../src/engine.js";
import { createServer } from "../src/server.js";

let dir: string;
let engine: Engine;
let client: Client;

const rows = (n: number, cents = 1) =>
  ["order_id,status,amount_cents", ...Array.from({ length: n }, (_, i) => `${i + 1},${["paid", "placed"][i % 2]},${(1000 + ((i * 37) % 500)) * cents}`)].join("\n") + "\n";

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "ddm-server-"));
  writeFileSync(join(dir, "monday.csv"), rows(200));
  writeFileSync(join(dir, "tuesday.csv"), rows(210, 0.01));
  engine = await Engine.create(dir);
  const server = createServer({ engine });
  const [c, s] = InMemoryTransport.createLinkedPair();
  await server.connect(s);
  client = new Client({ name: "test", version: "0.0.0" });
  await client.connect(c);
});
afterAll(() => engine.close());

const call = async (name: string, args: Record<string, unknown> = {}) => {
  const r = (await client.callTool({ name, arguments: args })) as { content: { text: string }[]; isError?: boolean };
  return { text: r.content[0]?.text ?? "", isError: !!r.isError };
};

describe("MCP server", () => {
  it("exposes the tools", async () => {
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(
      ["check_contract", "describe_dataset", "diff_snapshots", "infer_contract", "list_datasets", "query", "vet_dataset"],
    );
  });

  it("lists and profiles datasets", async () => {
    expect((await call("list_datasets")).text).toContain("monday.csv");
    const p = await call("describe_dataset", { dataset: "monday.csv" });
    expect(p.text).toContain("200 rows");
    expect(p.text).toContain("values: paid 50%, placed 50%");
  });

  it("runs read-only SQL and returns errors as tool errors", async () => {
    expect((await call("query", { sql: "SELECT count(*) AS n FROM {{monday.csv}}" })).text).toContain('{"n":"200"}');
    const bad = await call("query", { sql: "COPY (SELECT 1) TO 'x.csv'" });
    expect(bad.isError).toBe(true);
    const outside = await call("describe_dataset", { dataset: "../etc/passwd.csv" });
    expect(outside.isError).toBe(true);
  });

  it("saves a contract and vets the next load with it", async () => {
    const saved = await call("infer_contract", { dataset: "monday.csv", save: true });
    expect(saved.text).toContain("Saved to");
    expect(existsSync(join(dir, ".data-drift", "contracts", "monday.csv.contract.json"))).toBe(true);

    const vet = await call("vet_dataset", { dataset: "tuesday.csv", previous: "monday.csv" });
    expect(vet.text).toMatch(/problems? found/);
    expect(vet.text).toContain("scale_change");
  });

  it("explains how to get a contract when none is saved", async () => {
    const r = await call("check_contract", { dataset: "tuesday.csv" });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("infer_contract");
  });
});
