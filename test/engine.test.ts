import { mkdirSync, mkdtempSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Engine, QueryError } from "../src/engine.js";

let dir: string;
let engine: Engine;

beforeAll(async () => {
  const base = mkdtempSync(join(tmpdir(), "ddm-"));
  dir = join(base, "data");
  mkdirSync(join(dir, "sub"), { recursive: true });
  writeFileSync(join(dir, "orders.csv"), "id,status,amount\n1,paid,100\n2,placed,250\n3,paid,75\n");
  writeFileSync(join(dir, "sub", "o'brien.csv"), "id\n1\n");
  writeFileSync(join(base, "secret.csv"), "token\nhunter2\n");
  engine = await Engine.create(dir);
});
afterAll(() => engine.close());

describe("query sandbox", () => {
  it("runs a SELECT with {{path}} placeholders", async () => {
    const r = await engine.query("SELECT status, count(*) AS n FROM {{orders.csv}} GROUP BY 1 ORDER BY 1");
    expect(r.rows).toEqual([{ status: "paid", n: "2" }, { status: "placed", n: "1" }]);
  });

  it("caps rows and says so", async () => {
    const r = await engine.query("SELECT * FROM range(50)", { limit: 10 });
    expect(r.rows).toHaveLength(10);
    expect(r.truncated).toBe(true);
  });

  it.each([
    ["COPY (SELECT 1) TO 'out.csv'", /Only SELECT|Permission Error/],
    ["CREATE TABLE x AS SELECT 1", /Only SELECT/],
    ["ATTACH 'x.db'", /Only SELECT/],
    ["SET enable_external_access = true", /Only SELECT/],
    ["INSTALL httpfs", /Only SELECT/],
    ["SELECT 1; SELECT 2", /exactly one/],
  ])("refuses %s", async (sql, msg) => {
    await expect(engine.query(sql)).rejects.toThrow(msg);
    expect(existsSync(join(dir, "out.csv"))).toBe(false);
  });

  it("can't read files outside the data folder, even by absolute path in SQL", async () => {
    const outside = join(dir, "..", "secret.csv").replace(/\\/g, "/");
    await expect(engine.query(`SELECT * FROM read_csv('${outside}')`)).rejects.toThrow(QueryError);
    await expect(engine.query("SELECT * FROM {{../secret.csv}}")).rejects.toThrow(/outside the data folder/);
  });

  it("can't read arbitrary system files", async () => {
    await expect(engine.query("SELECT * FROM read_text('/etc/passwd')")).rejects.toThrow(QueryError);
  });

  it("quotes paths safely", async () => {
    const r = await engine.query("SELECT count(*) AS n FROM {{sub/o'brien.csv}}");
    expect(r.rows[0].n).toBe("1");
  });

  it("lists datasets", () => {
    expect(engine.listDatasets().map((d) => d.path)).toEqual(["orders.csv", "sub/o'brien.csv"]);
  });

  it("stops a runaway query", async () => {
    await expect(engine.query("SELECT count(*) FROM range(10000000000) a, range(1000) b", { timeoutMs: 200 })).rejects.toThrow(QueryError);
  }, 20_000);
});
