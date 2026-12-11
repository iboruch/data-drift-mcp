import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { checkContract, inferContract } from "../src/contract.js";
import { detectHourShift, detectScale, diffSnapshots, psi } from "../src/diff.js";
import { Engine } from "../src/engine.js";
import { isAlarm } from "../src/findings.js";
import { profileDataset } from "../src/profile.js";

let engine: Engine;
let dir: string;

const csv = (name: string, rows: string[][]) => writeFileSync(join(dir, name), rows.map((r) => r.join(",")).join("\n") + "\n");
const header = ["order_id", "status", "amount_cents", "country", "created_at"];
const STATUSES = ["paid", "placed", "shipped"];
function day(n: number, opts: { scale?: number; status?: (i: number) => string; hourShift?: number; dupes?: number } = {}) {
  const rows = [header];
  for (let i = 0; i < n; i++) {
    const h = ([9, 12, 12, 18, 19, 19, 19, 20, 21][i % 9] + (opts.hourShift ?? 0)) % 24;
    rows.push([
      String(1000 + i),
      opts.status?.(i) ?? STATUSES[i % 3],
      String(((1000 + ((i * 37) % 900)) * (opts.scale ?? 1))),
      ["DE", "PL", "FR"][i % 3],
      `2026-12-10 ${String(h).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}:00`,
    ]);
  }
  for (let i = 0; i < (opts.dupes ?? 0); i++) rows.push(rows[1 + i]);
  return rows;
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "ddm-checks-"));
  csv("base.csv", day(300));
  csv("clean.csv", day(320));
  csv("euros.csv", day(300, { scale: 0.01 }));
  csv("chargeback.csv", day(300, { status: (i) => (i % 25 === 0 ? "chargeback" : STATUSES[i % 3]) }));
  csv("dupes.csv", day(300, { dupes: 15 }));
  csv("shifted.csv", day(300, { hourShift: 2 }));
  engine = await Engine.create(dir);
});
afterAll(() => engine.close());

const alarms = async (ds: string) => {
  const contract = inferContract(await profileDataset(engine, "base.csv"));
  const c = await checkContract(engine, ds, contract);
  const d = await diffSnapshots(engine, "base.csv", ds);
  return [...c, ...d].filter(isAlarm).map((f) => f.check);
};

describe("contract + diff", () => {
  it("infers strict rules for keys and enums, loose ones for ranges", async () => {
    const c = inferContract(await profileDataset(engine, "base.csv"));
    const rule = (n: string) => c.columns.find((x) => x.name === n)!;
    expect(rule("order_id").unique).toBe(true);
    expect(rule("status").allowedValues).toEqual(["paid", "placed", "shipped"]);
    expect(rule("country").allowedValues).toEqual(["DE", "FR", "PL"]);
    expect(rule("amount_cents").min).toBe(0);
    expect(c.rowCount).toEqual({ min: 150, max: 600 });
  });

  it("stays quiet on an ordinary next day", async () => {
    expect(await alarms("clean.csv")).toEqual([]);
  });

  it("catches a cents → euros change", async () => {
    expect(await alarms("euros.csv")).toContain("scale_change");
  });

  it("catches a new enum value", async () => {
    const a = await alarms("chargeback.csv");
    expect(a).toContain("allowed_values");
    expect(a).toContain("new_values");
  });

  it("catches duplicate keys", async () => {
    expect(await alarms("dupes.csv")).toContain("unique");
  });

  it("catches timestamps shifted by whole hours", async () => {
    expect(await alarms("shifted.csv")).toContain("time_shift");
  });

  it("catches a replayed file", async () => {
    const d = await diffSnapshots(engine, "base.csv", "base.csv");
    expect(d.map((f) => f.check)).toContain("identical");
  });

  it("matches rows by key and spots unit changes in changed values", async () => {
    const d = await diffSnapshots(engine, "base.csv", "euros.csv", { key: ["order_id"] });
    const f = d.find((x) => x.check === "changed_values" && x.column === "amount_cents");
    expect(f?.severity).toBe("error");
    expect(f?.message).toMatch(/×0.01/);
  });
});

describe("detectors", () => {
  it("detectScale only fires near powers of ten", () => {
    expect(detectScale(4500, 45)).toBe(-2);
    expect(detectScale(45, 45_000)).toBe(3);
    expect(detectScale(4500, 4700)).toBeUndefined();
    expect(detectScale(4500, 1500)).toBeUndefined();
    expect(detectScale(0, 10)).toBeUndefined();
  });

  it("detectHourShift finds a circular lag", () => {
    const base = Array.from({ length: 24 }, (_, h) => Math.exp(-((h - 19) ** 2) / 8));
    const s = base.reduce((a, b) => a + b);
    const b = base.map((x) => x / s);
    const shifted = b.map((_, h) => b[(h - 2 + 24) % 24]);
    expect(detectHourShift(b, shifted)?.lag).toBe(2);
    expect(detectHourShift(b, b)).toBeUndefined();
  });

  it("psi is ~0 for the same mix and large for a collapsed one", () => {
    const a = new Map([["EUR", 0.6], ["USD", 0.25], ["PLN", 0.15]]);
    expect(psi(a, a)).toBeCloseTo(0);
    expect(psi(a, new Map([["EUR", 1]]))).toBeGreaterThan(1);
  });
});
