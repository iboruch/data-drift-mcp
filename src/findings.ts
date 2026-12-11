export type Severity = "error" | "warn" | "info";

export interface Finding {
  severity: Severity;
  /** machine-readable check name, e.g. "unique", "scale_change" */
  check: string;
  column?: string;
  message: string;
  /** offending row count, when the check counts rows */
  count?: number;
  /** a few offending rows */
  sample?: Record<string, unknown>[];
  /** SQL the agent can run (via the query tool) to see the offending rows */
  sql?: string;
}

const ORDER: Record<Severity, number> = { error: 0, warn: 1, info: 2 };

export const isAlarm = (f: Finding) => f.severity !== "info";

export function renderFindings(title: string, findings: Finding[]): string {
  const sorted = [...findings].sort((a, b) => ORDER[a.severity] - ORDER[b.severity]);
  const alarms = sorted.filter(isAlarm).length;
  const head = alarms
    ? `${title}: ${alarms} problem${alarms === 1 ? "" : "s"} found. Do not trust numbers from this data until they are explained.`
    : `${title}: no problems found.`;
  const lines = [head];
  for (const f of sorted) {
    lines.push(`- [${f.severity.toUpperCase()}] ${f.check}${f.column ? ` (${f.column})` : ""}: ${f.message}`);
    if (f.sample?.length) lines.push(`  e.g. ${f.sample.map((r) => JSON.stringify(r)).join("; ")}`);
    if (f.sql) lines.push(`  see: ${f.sql}`);
  }
  return lines.join("\n");
}
