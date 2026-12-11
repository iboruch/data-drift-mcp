import { existsSync, readdirSync, statSync } from "node:fs";
import { extname, isAbsolute, relative, resolve, sep } from "node:path";
import { DuckDBInstance, StatementType, type DuckDBConnection } from "@duckdb/node-api";

export type Row = Record<string, unknown>;

const READERS: Record<string, string> = {
  ".csv": "read_csv",
  ".tsv": "read_csv",
  ".txt": "read_csv",
  ".parquet": "read_parquet",
  ".json": "read_json_auto",
  ".jsonl": "read_json_auto",
  ".ndjson": "read_json_auto",
};

export const DATA_EXTENSIONS = Object.keys(READERS);

const sqlString = (s: string) => `'${s.replace(/'/g, "''")}'`;
export const ident = (s: string) => `"${s.replace(/"/g, '""')}"`;

export class QueryError extends Error {}

/** Text files up to this size are parsed once into memory and reused while unchanged. */
const CACHE_FILE_BYTES = 256 * 1024 * 1024;
const CACHE_ENTRIES = 8;

/**
 * A DuckDB instance sandboxed to one data folder: it can read files under `root` and nothing else,
 * cannot load extensions, cannot reach the network, and its configuration is locked so a query
 * cannot undo any of that. User SQL is further restricted to a single SELECT.
 */
export class Engine {
  /** path → in-memory table holding the parsed file, valid while the file's size and mtime match */
  private cache = new Map<string, { table: string; stamp: string }>();
  private seq = 0;

  private constructor(
    readonly root: string,
    private readonly db: DuckDBInstance,
  ) {}

  static async create(root: string): Promise<Engine> {
    const abs = resolve(root);
    const db = await DuckDBInstance.create(":memory:", {
      autoinstall_known_extensions: "false",
      autoload_known_extensions: "false",
      threads: "4",
    });
    const con = await db.connect();
    const dir = abs.replace(/\\/g, "/").replace(/\/?$/, "/");
    await con.run(`SET allowed_directories = [${sqlString(dir)}]`);
    await con.run("SET enable_external_access = false");
    await con.run("SET lock_configuration = true");
    con.closeSync();
    return new Engine(abs, db);
  }

  /** Resolves a dataset path (relative to the root) and refuses anything outside it. */
  resolvePath(path: string): string {
    const abs = isAbsolute(path) ? resolve(path) : resolve(this.root, path);
    const rel = relative(this.root, abs);
    if (rel.startsWith("..") || isAbsolute(rel)) throw new QueryError(`"${path}" is outside the data folder.`);
    return abs;
  }

  /** The table expression that reads a dataset, e.g. read_csv('C:/data/orders.csv'). Globs are allowed. */
  source(path: string): string {
    const hit = this.cache.get(this.resolvePath(path));
    if (hit && hit.stamp === stampOf(this.resolvePath(path))) return hit.table;
    return this.fileSource(path);
  }

  /**
   * Parses a CSV/JSON file once into an in-memory table so the many aggregate queries of a profile
   * don't re-parse it. Parquet is already columnar and globs may be large, so those stream as before.
   */
  async load(path: string): Promise<void> {
    const abs = this.resolvePath(path);
    if (/[*?[]/.test(path) || /\.parquet$/i.test(abs) || !existsSync(abs)) return;
    const stamp = stampOf(abs);
    if (!stamp || Number(stamp.split(":")[0]) > CACHE_FILE_BYTES) return;
    if (this.cache.get(abs)?.stamp === stamp) return;
    const table = `__ddm_${++this.seq}`;
    await this.run(`CREATE OR REPLACE TABLE ${table} AS SELECT * FROM ${this.fileSource(path)}`);
    const old = this.cache.get(abs);
    this.cache.delete(abs);
    this.cache.set(abs, { table, stamp });
    if (old) await this.run(`DROP TABLE IF EXISTS ${old.table}`);
    while (this.cache.size > CACHE_ENTRIES) {
      const [k, v] = this.cache.entries().next().value!;
      this.cache.delete(k);
      await this.run(`DROP TABLE IF EXISTS ${v.table}`);
    }
  }

  private fileSource(path: string): string {
    const abs = this.resolvePath(path);
    const ext = extname(abs.replace(/\*+$/, "")).toLowerCase();
    const reader = READERS[ext];
    if (!reader) throw new QueryError(`Unsupported file type "${ext || path}". Supported: ${DATA_EXTENSIONS.join(", ")}.`);
    const opts = ext === ".tsv" ? ", delim='\\t'" : "";
    return `${reader}(${sqlString(abs.replace(/\\/g, "/"))}${opts})`;
  }

  listDatasets(maxDepth = 3): { path: string; bytes: number }[] {
    const out: { path: string; bytes: number }[] = [];
    const walk = (dir: string, depth: number) => {
      for (const name of readdirSync(dir)) {
        if (name.startsWith(".") || name === "node_modules") continue;
        const full = resolve(dir, name);
        const st = statSync(full);
        if (st.isDirectory()) {
          if (depth < maxDepth) walk(full, depth + 1);
        } else if (READERS[extname(name).toLowerCase()]) {
          out.push({ path: relative(this.root, full).split(sep).join("/"), bytes: st.size });
        }
        if (out.length >= 500) return;
      }
    };
    walk(this.root, 0);
    return out.sort((a, b) => a.path.localeCompare(b.path));
  }

  /** Runs trusted, internally built SQL. Values come back JSON-safe (numbers as strings for big ints/decimals). */
  async run(sql: string, timeoutMs = 60_000): Promise<Row[]> {
    const con = await this.db.connect();
    const timer = setTimeout(() => con.interrupt(), timeoutMs);
    try {
      const r = await con.runAndReadAll(sql);
      return r.getRowObjectsJson() as Row[];
    } catch (e) {
      throw new QueryError(cleanError(e));
    } finally {
      clearTimeout(timer);
      con.closeSync();
    }
  }

  /**
   * Runs untrusted SQL from an agent: exactly one SELECT, a row cap and a timeout.
   * `{{path}}` placeholders are replaced by the reader for that dataset, e.g. SELECT * FROM {{orders.csv}}.
   */
  async query(userSql: string, { limit = 200, timeoutMs = 30_000 } = {}): Promise<{ rows: Row[]; columns: string[]; truncated: boolean }> {
    const sql = this.expandPlaceholders(userSql).trim().replace(/;\s*$/, "");
    const con = await this.db.connect();
    const timer = setTimeout(() => con.interrupt(), timeoutMs);
    try {
      await assertSingleSelect(con, sql);
      const r = await con.runAndReadAll(`SELECT * FROM (${sql}) AS q LIMIT ${limit + 1}`);
      const rows = r.getRowObjectsJson() as Row[];
      return { rows: rows.slice(0, limit), columns: r.columnNames(), truncated: rows.length > limit };
    } catch (e) {
      if (e instanceof QueryError) throw e;
      throw new QueryError(cleanError(e));
    } finally {
      clearTimeout(timer);
      con.closeSync();
    }
  }

  expandPlaceholders(sql: string): string {
    return sql.replace(/\{\{\s*([^}]+?)\s*\}\}/g, (_, p: string) => this.source(p));
  }

  close() {
    this.db.closeSync();
  }
}

function stampOf(abs: string): string | undefined {
  try {
    const st = statSync(abs);
    return `${st.size}:${st.mtimeMs}`;
  } catch {
    return undefined;
  }
}

async function assertSingleSelect(con: DuckDBConnection, sql: string) {
  let extracted;
  try {
    extracted = await con.extractStatements(sql);
  } catch (e) {
    throw new QueryError(cleanError(e));
  }
  if (extracted.count !== 1) throw new QueryError("Send exactly one SELECT statement.");
  const prepared = await extracted.prepare(0).catch((e) => {
    throw new QueryError(cleanError(e));
  });
  if (prepared.statementType !== StatementType.SELECT) throw new QueryError("Only SELECT queries are allowed (this server is read-only).");
}

function cleanError(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e);
  return msg.split("\n").slice(0, 3).join("\n");
}
