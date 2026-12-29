// Running SQL through the mariadb / mysql command line client, in a docker container or locally.
//   { "type": "mariadb", "transport": "docker", "container": "app-db",
//     "user": "app", "password_env": "DB_PASSWORD", "database": "app", "allow_write": false }
//   { "type": "mariadb", "transport": "tcp", "host": "127.0.0.1", "port": 3306, ... }
// The password goes through MYSQL_PWD (docker exec -e MYSQL_PWD inherits it), never on the
// command line. SQL goes through stdin.
import { spawn } from "node:child_process";
import { fail, secret, truncate } from "../common.mjs";

export const TYPES = new Set(["mariadb", "mysql"]);

export function connection(env, vars) {
  if (!TYPES.has(env.type)) fail(`Database environment "${env.name}" has type "${env.type}": supported are mariadb and mysql.`);
  const transport = env.transport || (env.container ? "docker" : "tcp");
  if (transport === "docker" && !env.container) fail(`Database environment "${env.name}" (docker) needs "container".`);
  if (!["docker", "tcp"].includes(transport)) fail(`Database environment "${env.name}" has unknown transport "${transport}": use docker or tcp.`);
  const password = env.password_env ? secret(vars, env.password_env, `Database password for "${env.name}"`) : undefined;
  return { ...env, transport, password };
}

/** argv for one client binary ("mariadb" or "mysql"). */
export function buildCommand(conn, client) {
  const opts = ["--batch", "--default-character-set=utf8mb4"];
  if (conn.user) opts.push(`--user=${conn.user}`);
  if (conn.transport === "tcp") {
    opts.push(`--host=${conn.host || "127.0.0.1"}`, `--port=${conn.port || 3306}`, "--protocol=TCP");
  }
  if (conn.database) opts.push(`--database=${conn.database}`);
  const env = conn.password ? { MYSQL_PWD: conn.password } : {};
  if (conn.transport === "docker") {
    return { file: "docker", args: ["exec", "-i", ...(conn.password ? ["-e", "MYSQL_PWD"] : []), conn.container, client, ...opts], env };
  }
  return { file: client, args: opts, env };
}

function spawnOnce({ file, args, env }, input, timeoutMs) {
  return new Promise((resolvePromise) => {
    const child = spawn(file, args, { env: { ...process.env, ...env }, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "", stderr = "", timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, timeoutMs);
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    child.on("error", (error) => { clearTimeout(timer); resolvePromise({ code: 127, stdout, stderr: error.code === "ENOENT" ? `${file}: not found` : error.message }); });
    child.on("close", (code) => { clearTimeout(timer); resolvePromise({ code, stdout, stderr, timedOut }); });
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  });
}

const NOT_FOUND = /not found|no such file|executable file not found|exec: .*: not found|OCI runtime exec failed/i;

/** Run SQL; tries the "mariadb" client first and falls back to "mysql". Returns stdout. */
export async function execute(conn, sql, { timeoutMs = 30000, spawnImpl = spawnOnce } = {}) {
  const clients = conn.client && conn.client !== "auto" ? [conn.client] : ["mariadb", "mysql"];
  let last;
  for (const client of clients) {
    const cmd = buildCommand(conn, client);
    const r = await spawnImpl(cmd, sql.endsWith(";") ? sql + "\n" : sql + ";\n", timeoutMs);
    if (r.timedOut) fail(`The query ran longer than ${timeoutMs / 1000} s and was stopped.`);
    if (r.code === 0) return r.stdout;
    last = r;
    const missing = r.code === 127 || (r.code === 126) || NOT_FOUND.test(r.stderr);
    if (cmd.file === "docker" && /No such container|is not running|Cannot connect to the Docker daemon/i.test(r.stderr)) {
      fail(`Docker: ${truncate(r.stderr.trim(), 300)} (database environment "${conn.name}", container "${conn.container}").`);
    }
    if (!missing) break;
  }
  const msg = (last.stderr || last.stdout || "").trim().replace(/^(mariadb|mysql): \[Warning\].*\n?/gm, "");
  if (last.code === 127 || NOT_FOUND.test(msg)) {
    fail(conn.transport === "docker"
      ? `Neither mariadb nor mysql client found in container "${conn.container}".`
      : "Neither mariadb nor mysql client is installed here: install one, or use transport docker.");
  }
  fail(truncate(msg, 800) || `The client exited with ${last.code}.`);
}

function unescape(v) {
  if (v === "NULL") return null;
  return v.replace(/\\(.)/g, (_, c) => ({ n: "\n", t: "\t", "0": "\0", "\\": "\\" }[c] ?? c));
}

/** Parse --batch output (tab separated, first line = column names). */
export function parseBatch(stdout) {
  const lines = stdout.replace(/\n$/, "").split("\n").filter((l, i) => i > 0 || l !== "");
  if (!lines.length || (lines.length === 1 && lines[0] === "")) return { columns: [], rows: [] };
  const seen = {};
  // SELECT a.id, b.id gives two "id" columns: the second becomes "id_2".
  const columns = lines[0].split("\t").map((c) => (seen[c] = (seen[c] || 0) + 1) > 1 ? `${c}_${seen[c]}` : c);
  const rows = lines.slice(1).map((l) => {
    const vals = l.split("\t");
    return Object.fromEntries(columns.map((c, i) => [c, vals[i] === undefined ? null : unescape(vals[i])]));
  });
  return { columns, rows };
}
