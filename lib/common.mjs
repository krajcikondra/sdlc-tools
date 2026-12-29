// Shared helpers of logs-tool and db-tool: arguments, project config, secrets, output, time.
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

export class ToolError extends Error {}

export function fail(message) {
  throw new ToolError(message);
}

/** Parse `cmd sub --key value --flag` into { _: [...positionals], key: value, flag: true }. */
export function parseArgs(argv, booleans = []) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") { out._.push(...argv.slice(i + 1)); break; }
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      if (eq > 0) { out[a.slice(2, eq)] = a.slice(eq + 1); continue; }
      const key = a.slice(2);
      if (booleans.includes(key) || i + 1 >= argv.length || argv[i + 1].startsWith("--")) out[key] = true;
      else out[key] = argv[++i];
    } else out._.push(a);
  }
  return out;
}

export const CONFIG_PATH = join(".sdlc", "tools.json");
export const ENV_PATH = join(".sdlc", ".env");

/** Find the project root: the nearest folder upwards that has .sdlc/tools.json. */
export function findProject(start = process.env.SDLC_PROJECT || process.cwd()) {
  let dir = resolve(start);
  for (;;) {
    if (existsSync(join(dir, CONFIG_PATH))) return dir;
    const up = dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
}

/** Minimal KEY=VALUE parser: # comments, optional `export`, surrounding quotes. */
export function parseEnvFile(text) {
  const out = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const m = line.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!m) continue;
    let v = m[2].trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    out[m[1]] = v;
  }
  return out;
}

/**
 * Load the project's config. Returns { root, config, env } where env merges .sdlc/.env with
 * process.env (process.env wins). Throws a ToolError that says how to create the config.
 */
export function loadProject({ project, section } = {}) {
  const root = project ? resolve(project) : findProject();
  if (!root || !existsSync(join(root, CONFIG_PATH))) {
    fail(`No ${CONFIG_PATH} found from ${resolve(project || process.cwd())} upwards. ` +
      "Create it with /tools:setup (or /factory:setup), see the sdlc-tools README.");
  }
  let config;
  try {
    config = JSON.parse(readFileSync(join(root, CONFIG_PATH), "utf8"));
  } catch (e) {
    fail(`${join(root, CONFIG_PATH)} is not valid JSON: ${e.message}`);
  }
  const fileEnv = existsSync(join(root, ENV_PATH)) ? parseEnvFile(readFileSync(join(root, ENV_PATH), "utf8")) : {};
  const env = { ...fileEnv, ...process.env };
  if (section && !config[section]) fail(`${CONFIG_PATH} has no "${section}" section.`);
  return { root, config, env };
}

/** Pick the environment block: --env, else default_env, else "local", else the only one. */
export function pickEnv(section, name, what) {
  const envs = section?.envs || {};
  const names = Object.keys(envs);
  if (!names.length) fail(`No ${what} environments are configured.`);
  const chosen = name || section.default_env || (envs.local ? "local" : names.length === 1 ? names[0] : null);
  if (!chosen) fail(`Several ${what} environments (${names.join(", ")}): choose one with --env.`);
  if (!envs[chosen]) fail(`Unknown ${what} environment "${chosen}". Configured: ${names.join(", ")}.`);
  return { name: chosen, ...envs[chosen] };
}

/** Read a secret named by an `*_env` key. The value itself is never printed. */
export function secret(env, varName, purpose) {
  if (!varName) return undefined;
  const v = env[varName];
  if (!v) fail(`${purpose} is missing: set ${varName} in ${ENV_PATH} or in the environment.`);
  return v;
}

/** Copy of a config block with every *_env key shown as "NAME (set|missing)". */
export function describeSecrets(block, env) {
  if (Array.isArray(block)) return block.map((b) => describeSecrets(b, env));
  if (!block || typeof block !== "object") return block;
  const out = {};
  for (const [k, v] of Object.entries(block)) {
    if (k.endsWith("_env") && typeof v === "string") out[k] = `${v} (${env[v] ? "set" : "missing"})`;
    else if (/password|token|secret/i.test(k) && typeof v === "string") out[k] = "*** (write it in .sdlc/.env instead)";
    else out[k] = describeSecrets(v, env);
  }
  return out;
}

export function truncate(value, max) {
  if (value === null || value === undefined) return value;
  const s = String(value);
  return s.length > max ? s.slice(0, max - 1) + "…" : s;
}

/** Plain text table for terminals and LLMs: aligned columns, one line per row. */
export function table(rows, columns, maxWidth = 80) {
  if (!rows.length) return "(no rows)";
  const cols = columns || Object.keys(rows[0]);
  const cell = (v) => (v === null || v === undefined ? "NULL" : truncate(String(v).replace(/\s+/g, " "), maxWidth));
  const widths = cols.map((c) => Math.max(c.length, ...rows.map((r) => cell(r[c]).length)));
  const line = (vals) => vals.map((v, i) => v.padEnd(widths[i])).join("  ").trimEnd();
  return [line(cols), line(widths.map((w) => "-".repeat(w))), ...rows.map((r) => line(cols.map((c) => cell(r[c]))))].join("\n");
}

const UNITS = { s: 1e3, m: 60e3, h: 3600e3, d: 86400e3, w: 7 * 86400e3 };

/** "30m", "24h", "7d", "2w" → milliseconds. */
export function periodMs(period) {
  const m = String(period).trim().match(/^(\d+)\s*([smhdw])$/);
  if (!m) fail(`Unknown period "${period}": use e.g. 30m, 24h, 7d or 2w.`);
  return Number(m[1]) * UNITS[m[2]];
}

const MONTHS = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };

/**
 * Time at the start of a log line, if it has one: ISO 8601 / "YYYY-MM-DD HH:MM:SS" (Monolog,
 * Laravel, most loggers) or "[29-Dec-2026 10:00:00 ...]" (PHP error_log). Returns ms or null.
 */
export function lineTime(line) {
  let m = line.match(/(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:[.,]\d+)?(Z|[+-]\d{2}:?\d{2})?/);
  if (m && m.index < 40) {
    const iso = `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}${m[7] ? (m[7] === "Z" ? "Z" : m[7].replace(/^([+-]\d{2})(\d{2})$/, "$1:$2")) : ""}`;
    const t = Date.parse(iso);
    return Number.isNaN(t) ? null : t;
  }
  m = line.match(/\[(\d{2})-([A-Za-z]{3})-(\d{4}) (\d{2}):(\d{2}):(\d{2})/);
  if (m && m.index < 5 && MONTHS[m[2].toLowerCase()] !== undefined) {
    return new Date(Number(m[3]), MONTHS[m[2].toLowerCase()], Number(m[1]), Number(m[4]), Number(m[5]), Number(m[6])).getTime();
  }
  return null;
}

export function iso(ms) {
  return ms === null || ms === undefined ? null : new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
}

/** Run a CLI main: print ToolErrors as one line and exit 1, other errors with their stack. */
export async function runMain(main, argv) {
  try {
    await main(argv);
  } catch (e) {
    if (e instanceof ToolError) {
      process.stderr.write(`Error: ${e.message}\n`);
      process.exit(1);
    }
    throw e;
  }
}

let writeOut = (s) => process.stdout.write(s);

/** Redirect what print() writes (tests); returns the previous writer. */
export function setWriter(fn) {
  const prev = writeOut;
  writeOut = fn;
  return prev;
}

export function print(args, data, text) {
  if (args.json) writeOut(JSON.stringify(data, null, 1) + "\n");
  else writeOut((typeof text === "function" ? text(data) : text) + "\n");
}
