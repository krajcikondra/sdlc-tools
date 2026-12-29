// db-tool: safe database access for AI agents (MariaDB / MySQL for now).
import { describeSecrets, fail, loadProject, parseArgs, pickEnv, print, table, truncate } from "../common.mjs";
import { connection, execute, parseBatch } from "./client.mjs";
import { guard, withRowLimit } from "./guard.mjs";

export const HELP = `db-tool - query the project's database safely (config: .sdlc/tools.json, section "db")

Usage:
  db-tool envs                                   configured databases
  db-tool sql --sql "<one statement>" [--env E] [--limit 50] [--write]
                                                 run SQL; read-only unless the environment has
                                                 "allow_write": true AND you pass --write
  db-tool schema tables [--env E]                tables with row estimates and comments
  db-tool schema columns --table <t> [--env E]   columns of a table: type, null, key, default, comment
  db-tool schema relationships [--table <t>]     foreign keys (all, or to and from one table)
  db-tool schema full [--env E]                  every table with its columns, compact
  db-tool check [--env E | --all]                test the connection (version, database, user)
  db-tool config                                 the db config, secrets shown only as set / missing

Common: --json for machine output, --project <dir> when not run inside the project.
Read-only means one statement of SELECT, SHOW, DESCRIBE, EXPLAIN or WITH ... SELECT, comments
stripped, no INTO OUTFILE and no locking reads; the session also runs as READ ONLY.`;

const VALUE_MAX = 200;
const IDENT = /^[A-Za-z0-9_$]+$/;

async function query(conn, sql, { readOnly = true, timeoutMs, spawnImpl } = {}) {
  const prefix = readOnly ? "SET SESSION TRANSACTION READ ONLY;\n" : "";
  return parseBatch(await execute(conn, prefix + sql, { timeoutMs, spawnImpl }));
}

function ident(name, what) {
  if (!name || !IDENT.test(name)) fail(`${what} must be a plain table name (letters, digits, _ and $).`);
  return name;
}

function shortRows(rows, max = VALUE_MAX) {
  return rows.map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, typeof v === "string" ? truncate(v, max) : v])));
}

export async function main(argv, { spawnImpl } = {}) {
  const args = parseArgs(argv, ["json", "write", "all", "help"]);
  const cmd = args._[0];
  if (!cmd || cmd === "help" || args.help) return print(args, { help: HELP }, HELP);
  const { config, env: vars } = loadProject({ project: args.project, section: "db" });
  const db = config.db;

  if (cmd === "config") return print(args, describeSecrets(db, vars), (d) => JSON.stringify(d, null, 2));
  if (cmd === "envs") {
    const rows = Object.entries(db.envs || {}).map(([name, e]) => ({
      env: name, type: e.type, default: (db.default_env || "local") === name ? "yes" : "",
      where: (e.transport || (e.container ? "docker" : "tcp")) === "docker" ? `docker ${e.container}` : `${e.host || "127.0.0.1"}:${e.port || 3306}`,
      database: e.database || "", writes: e.allow_write ? "allowed with --write" : "read-only",
    }));
    return print(args, rows, () => table(rows));
  }

  const timeoutMs = (Number(args.timeout) || db.timeout || 30) * 1000;
  const runCheck = async (name) => {
    const env = pickEnv(db, name, "database");
    const r = await query(connection(env, vars), "SELECT VERSION() AS version, DATABASE() AS `database`, CURRENT_USER() AS user", { timeoutMs, spawnImpl });
    const row = r.rows[0] || {};
    return { ok: true, env: env.name, detail: `${row.version} database=${row.database} user=${row.user}` };
  };

  if (cmd === "check") {
    const names = args.all ? Object.keys(db.envs || {}) : [args.env];
    const results = [];
    for (const n of names) {
      try { results.push(await runCheck(n)); } catch (e) { if (!args.all) throw e; results.push({ ok: false, env: n, detail: e.message }); }
    }
    print(args, results, () => results.map((r) => `${r.ok ? (args.all ? "OK  " : "OK") : "FAIL"} ${r.env}: ${r.detail}`).join("\n"));
    if (results.some((r) => !r.ok)) process.exitCode = 1;
    return;
  }

  const env = pickEnv(db, args.env, "database");
  const conn = connection(env, vars);

  if (cmd === "sql") {
    if (args.write && !env.allow_write) fail(`Database environment "${env.name}" is read-only ("allow_write" is not true).`);
    const write = Boolean(args.write && env.allow_write);
    const limit = Number(args.limit || db.row_limit || 50);
    const { sql, kind } = guard(args.sql, { write });
    const limited = write ? { sql, added: false } : withRowLimit(sql, kind, limit);
    const r = await query(conn, limited.sql, { readOnly: !write, timeoutMs, spawnImpl });
    const truncated = r.rows.length > limit;
    const rows = shortRows(r.rows.slice(0, limit));
    const data = { env: env.name, columns: r.columns, rows, rowCount: rows.length, truncated };
    return print(args, data, () => {
      if (!r.columns.length) return write ? "Done (no result set)." : "(no result set)";
      return `${table(rows, r.columns, VALUE_MAX)}\n\n${rows.length} row(s)${truncated ? `, more exist: add WHERE / LIMIT or raise --limit (now ${limit})` : ""}`;
    });
  }

  if (cmd === "schema") {
    const what = args._[1];
    let sql, columns;
    if (what === "tables") {
      sql = "SELECT TABLE_NAME AS `table`, TABLE_ROWS AS rows_estimate, TABLE_COMMENT AS comment FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() ORDER BY TABLE_NAME";
    } else if (what === "columns") {
      const t = ident(args.table, "--table");
      sql = "SELECT COLUMN_NAME AS `column`, COLUMN_TYPE AS type, IS_NULLABLE AS nullable, COLUMN_KEY AS `key`, COLUMN_DEFAULT AS `default`, EXTRA AS extra, COLUMN_COMMENT AS comment " +
        `FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = '${t}' ORDER BY ORDINAL_POSITION`;
    } else if (what === "relationships") {
      const t = args.table ? ident(args.table, "--table") : null;
      sql = "SELECT TABLE_NAME AS `table`, COLUMN_NAME AS `column`, REFERENCED_TABLE_NAME AS ref_table, REFERENCED_COLUMN_NAME AS ref_column, CONSTRAINT_NAME AS `constraint` " +
        "FROM information_schema.KEY_COLUMN_USAGE WHERE TABLE_SCHEMA = DATABASE() AND REFERENCED_TABLE_NAME IS NOT NULL" +
        (t ? ` AND (TABLE_NAME = '${t}' OR REFERENCED_TABLE_NAME = '${t}')` : "") + " ORDER BY TABLE_NAME, COLUMN_NAME";
    } else if (what === "full") {
      sql = "SET SESSION group_concat_max_len = 1048576;\nSELECT TABLE_NAME AS `table`, GROUP_CONCAT(CONCAT(COLUMN_NAME, ' ', COLUMN_TYPE, IF(COLUMN_KEY = 'PRI', ' PK', '')) ORDER BY ORDINAL_POSITION SEPARATOR ', ') AS columns " +
        "FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() GROUP BY TABLE_NAME ORDER BY TABLE_NAME";
    } else fail(`schema needs tables, columns, relationships or full.\n\n${HELP}`);
    const r = await query(conn, sql, { timeoutMs, spawnImpl });
    if (what === "columns" && !r.rows.length) fail(`Table "${args.table}" does not exist in ${env.name}.`);
    const data = { env: env.name, schema: what, rows: r.rows };
    return print(args, data, () => (what === "full" ? r.rows.map((x) => `${x.table}: ${x.columns}`).join("\n") : table(r.rows, columns, 120)));
  }

  fail(`Unknown command "${cmd}".\n\n${HELP}`);
}
