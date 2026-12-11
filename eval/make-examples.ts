/** Writes examples/orders: two clean days and a third where amounts silently switched to euros. */
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { DEV_FAULTS } from "./faults.js";
import { generateDay, rng, toCsv } from "./generate.js";

const out = resolve(import.meta.dirname, "../examples/orders");
mkdirSync(out, { recursive: true });
const unit = DEV_FAULTS.find((f) => f.id === "unit_change")!;
const d = (n: number) => `2026-12-${String(n).padStart(2, "0")}`;
// days 37..39 = 2026-12-08..10
writeFileSync(resolve(out, `${d(8)}.csv`), toCsv(generateDay(37, 42)));
const prev = generateDay(38, 42);
writeFileSync(resolve(out, `${d(9)}.csv`), toCsv(prev));
writeFileSync(resolve(out, `${d(10)}.csv`), toCsv(unit.apply(generateDay(39, 42), { previous: prev, r: rng(1) })));
