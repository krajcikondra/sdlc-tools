// SQL guard: strip comments (so nothing hides in them), allow one statement, and in read-only
// mode only statements that cannot change data.
import { fail } from "../common.mjs";

/**
 * Remove comments outside string literals: `-- ` and `#` to the end of the line, `/* *\/` blocks
 * including MySQL executable comments `/*! ... *\/` (those would run, so they go too).
 */
export function stripComments(sql) {
  let out = "";
  for (let i = 0; i < sql.length; ) {
    const c = sql[i], n = sql[i + 1];
    if (c === "'" || c === '"' || c === "`") {
      let j = i + 1;
      while (j < sql.length) {
        if (sql[j] === "\\" && c !== "`") { j += 2; continue; }
        if (sql[j] === c) { if (sql[j + 1] === c) { j += 2; continue; } break; }
        j++;
      }
      out += sql.slice(i, j + 1);
      i = j + 1;
    } else if (c === "-" && n === "-" && (i + 2 >= sql.length || /\s/.test(sql[i + 2]))) {
      while (i < sql.length && sql[i] !== "\n") i++;
    } else if (c === "#") {
      while (i < sql.length && sql[i] !== "\n") i++;
    } else if (c === "/" && n === "*") {
      const end = sql.indexOf("*/", i + 2);
      i = end < 0 ? sql.length : end + 2;
      out += " ";
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

/** Same text with every string literal and quoted identifier replaced by '' (for keyword checks). */
export function maskLiterals(sql) {
  return sql.replace(/'(?:[^'\\]|\\.|'')*'|"(?:[^"\\]|\\.|"")*"|`(?:[^`]|``)*`/gs, "''");
}

/** Split on ; outside literals; empty statements are dropped. */
export function splitStatements(sql) {
  const parts = [];
  let cur = "";
  for (let i = 0; i < sql.length; i++) {
    const c = sql[i];
    if (c === "'" || c === '"' || c === "`") {
      let j = i + 1;
      while (j < sql.length) {
        if (sql[j] === "\\" && c !== "`") { j += 2; continue; }
        if (sql[j] === c) { if (sql[j + 1] === c) { j += 2; continue; } break; }
        j++;
      }
      cur += sql.slice(i, j + 1);
      i = j;
    } else if (c === ";") { parts.push(cur); cur = ""; }
    else cur += c;
  }
  parts.push(cur);
  return parts.map((p) => p.trim()).filter(Boolean);
}

const READ_START = new Set(["SELECT", "SHOW", "DESCRIBE", "DESC", "EXPLAIN", "WITH", "VALUES", "TABLE", "HELP"]);
// Words that start a data or schema change. Checked inside SELECT / WITH / EXPLAIN / VALUES / TABLE
// (WITH ... DELETE, EXPLAIN-free tricks); SHOW, DESCRIBE and HELP cannot change anything.
const WRITE_WORDS = ["INSERT", "UPDATE", "DELETE", "REPLACE", "MERGE", "CREATE", "DROP", "ALTER", "TRUNCATE",
  "RENAME", "GRANT", "REVOKE", "LOAD", "CALL", "DO", "HANDLER", "LOCK", "UNLOCK", "SET", "KILL", "SHUTDOWN", "FLUSH",
  "RESET", "PURGE", "INSTALL", "UNINSTALL", "PREPARE", "EXECUTE", "DEALLOCATE"];
const NO_WORD_CHECK = new Set(["SHOW", "DESCRIBE", "DESC", "HELP"]);
const FORBIDDEN = [
  [/\bINTO\s+(OUTFILE|DUMPFILE)\b/, "INTO OUTFILE / DUMPFILE writes files"],
  [/\bFOR\s+UPDATE\b/, "FOR UPDATE takes locks"],
  [/\bFOR\s+SHARE\b|\bLOCK\s+IN\s+SHARE\s+MODE\b/, "shared locks are not allowed"],
];

/**
 * Check a statement for read-only use. Returns { sql, kind } with comments stripped.
 * `write: true` (environment allows writes and the caller passed --write) skips the keyword check
 * but still allows one statement only.
 */
export function guard(sql, { write = false } = {}) {
  if (!sql || !String(sql).trim()) fail("Empty SQL: pass --sql \"SELECT ...\".");
  const statements = splitStatements(stripComments(String(sql)));
  if (statements.length === 0) fail("The SQL has only comments.");
  if (statements.length > 1) fail(`One statement at a time (got ${statements.length}).`);
  const stmt = statements[0];
  const masked = maskLiterals(stmt).toUpperCase();
  const kind = masked.match(/^\(*\s*([A-Z]+)/)?.[1] || "";
  if (write) return { sql: stmt, kind };
  if (!READ_START.has(kind)) {
    fail(`Read-only: ${kind || "this statement"} is not allowed. Use SELECT, SHOW, DESCRIBE or EXPLAIN` +
      " (an environment with \"allow_write\": true plus --write allows changes).");
  }
  for (const [re, why] of FORBIDDEN) if (re.test(masked)) fail(`Read-only: ${why}.`);
  if (!NO_WORD_CHECK.has(kind)) {
    // CHARACTER SET / CHARSET in CAST and CONVERT is not a SET statement.
    const words = masked.replace(/\bCHARACTER\s+SET\b/g, "CHARSET");
    for (const w of WRITE_WORDS) {
      // REPLACE(), INSERT() ... followed by "(" are string functions, not statements.
      if (new RegExp(`\\b${w}\\b(?!\\s*\\()`).test(words)) fail(`Read-only: ${w} is not allowed inside a read statement.`);
    }
  }
  return { sql: stmt, kind };
}

/** Append LIMIT n+1 to a SELECT / WITH without any LIMIT, so a huge table does not flood the output. */
export function withRowLimit(stmt, kind, limit) {
  if (!["SELECT", "WITH", "TABLE", "VALUES"].includes(kind)) return { sql: stmt, added: false };
  if (/\bLIMIT\b/.test(maskLiterals(stmt).toUpperCase())) return { sql: stmt, added: false };
  return { sql: `${stmt} LIMIT ${limit + 1}`, added: true };
}
