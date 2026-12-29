import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { main } from "../lib/db/cli.mjs";
import { buildCommand, parseBatch } from "../lib/db/client.mjs";
import { capture, project } from "./helpers.mjs";

/**
 * A fake "mariadb" client on PATH: logs argv, stdin and whether MYSQL_PWD came through, and
 * answers like `mariadb --batch` would.
 */
function fakeClient({ name = "mariadb" } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "fake-mariadb-"));
  const log = join(dir, "calls.jsonl");
  writeFileSync(join(dir, name), `#!/usr/bin/env node
const fs = require("fs");
const sql = fs.readFileSync(0, "utf8");
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ argv: process.argv.slice(2), sql, pwd: process.env.MYSQL_PWD || null }) + "\\n");
if (/ERROR_PLEASE/.test(sql)) { process.stderr.write("ERROR 1146 (42S02) at line 2: Table 'app.nope' doesn't exist\\n"); process.exit(1); }
if (/VERSION\\(\\)/.test(sql)) { process.stdout.write("version\\tdatabase\\tuser\\n11.4.2-MariaDB\\tapp\\tapp@%\\n"); process.exit(0); }
if (/information_schema.COLUMNS/.test(sql) && /'users'/.test(sql)) { process.stdout.write("column\\ttype\\tnullable\\tkey\\tdefault\\textra\\tcomment\\nid\\tint(11)\\tNO\\tPRI\\tNULL\\tauto_increment\\t\\n"); process.exit(0); }
if (/information_schema.COLUMNS/.test(sql)) { process.exit(0); }
const n = /LIMIT (\\d+)/.exec(sql) ? Number(/LIMIT (\\d+)/.exec(sql)[1]) : 3;
let out = "id\\tnote\\tid\\n";
for (let i = 1; i <= Math.min(n, 60); i++) out += i + "\\tline\\\\none\\\\ttab\\tNULL\\n";
process.stdout.write(out);
`);
  chmodSync(join(dir, name), 0o755);
  return { dir, calls: () => readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l)) };
}

function withPath(dir, fn) {
  const prev = process.env.PATH;
  process.env.PATH = dir + delimiter + prev;
  return fn().finally(() => { process.env.PATH = prev; });
}

const tcpConfig = (extra = {}) => ({ db: { envs: { local: { type: "mariadb", transport: "tcp", host: "127.0.0.1", port: 3307, user: "app", password_env: "DB_PASSWORD", database: "app", ...extra } } } });

test("sql: read-only session, row limit, password only through MYSQL_PWD", async () => {
  const fake = fakeClient();
  const root = project(tcpConfig(), "DB_PASSWORD=s3cret\n");
  await withPath(fake.dir, async () => {
    const r = await capture(main, ["sql", "--sql", "SELECT id, note, id FROM t", "--limit", "5", "--json", "--project", root]);
    assert.equal(r.error, undefined, r.error?.message);
    const data = JSON.parse(r.out);
    assert.equal(data.rowCount, 5);
    assert.equal(data.truncated, true);
    assert.deepEqual(data.columns, ["id", "note", "id_2"]);
    assert.equal(data.rows[0].note, "line\none\ttab");
    assert.equal(data.rows[0].id_2, null);
    const call = fake.calls()[0];
    assert.match(call.sql, /^SET SESSION TRANSACTION READ ONLY;\nSELECT id, note, id FROM t LIMIT 6;/);
    assert.equal(call.pwd, "s3cret");
    assert.ok(!call.argv.join(" ").includes("s3cret"), "password not in argv");
    assert.ok(call.argv.includes("--host=127.0.0.1") && call.argv.includes("--port=3307") && call.argv.includes("--database=app"));
  });
});

test("sql: refused before anything runs; writes need allow_write and --write", async () => {
  const fake = fakeClient();
  const root = project(tcpConfig(), "DB_PASSWORD=x\n");
  await withPath(fake.dir, async () => {
    assert.match((await capture(main, ["sql", "--sql", "DELETE FROM t", "--project", root])).error.message, /Read-only/);
    assert.match((await capture(main, ["sql", "--sql", "DELETE FROM t", "--write", "--project", root])).error.message, /is read-only/);
    const root2 = project(tcpConfig({ allow_write: true }), "DB_PASSWORD=x\n");
    assert.match((await capture(main, ["sql", "--sql", "DELETE FROM t", "--project", root2])).error.message, /Read-only/);
    const ok = await capture(main, ["sql", "--sql", "DELETE FROM t WHERE id = 1", "--write", "--project", root2]);
    assert.equal(ok.error, undefined);
    const calls = fake.calls();
    assert.equal(calls.length, 1, "only the allowed write reached the client");
    assert.equal(calls[0].sql, "DELETE FROM t WHERE id = 1;\n");
  });
});

test("database errors and missing password are reported plainly", async () => {
  const fake = fakeClient();
  await withPath(fake.dir, async () => {
    const root = project(tcpConfig(), "DB_PASSWORD=x\n");
    const r = await capture(main, ["sql", "--sql", "SELECT * FROM ERROR_PLEASE", "--project", root]);
    assert.match(r.error.message, /Table 'app.nope' doesn't exist/);
    const root2 = project(tcpConfig());
    assert.match((await capture(main, ["sql", "--sql", "SELECT 1", "--project", root2])).error.message, /DB_PASSWORD/);
  });
});

test("falls back to the mysql client when mariadb is missing", async () => {
  const fake = fakeClient({ name: "mysql" });
  const root = project(tcpConfig(), "DB_PASSWORD=x\n");
  // PATH with only the fake mysql and node, so a real mariadb client cannot be found.
  const prev = process.env.PATH;
  process.env.PATH = [fake.dir, join(process.execPath, "..")].join(delimiter);
  try {
    const r = await capture(main, ["check", "--project", root]);
    assert.equal(r.error, undefined, r.error?.message);
    assert.match(r.out, /OK local: 11.4.2-MariaDB database=app user=app@%/);
  } finally { process.env.PATH = prev; }
});

test("schema columns validates the table name and reports unknown tables", async () => {
  const fake = fakeClient();
  const root = project(tcpConfig(), "DB_PASSWORD=x\n");
  await withPath(fake.dir, async () => {
    const r = await capture(main, ["schema", "columns", "--table", "users", "--project", root]);
    assert.match(r.out, /id\s+int\(11\)\s+NO\s+PRI/);
    assert.match((await capture(main, ["schema", "columns", "--table", "x' OR 1=1 --", "--project", root])).error.message, /plain table name/);
    assert.match((await capture(main, ["schema", "columns", "--table", "nope", "--project", root])).error.message, /does not exist/);
  });
});

test("docker transport: docker exec -i -e MYSQL_PWD <container> mariadb ...", () => {
  const cmd = buildCommand({ transport: "docker", container: "app-db", user: "app", database: "app", password: "pw" }, "mariadb");
  assert.equal(cmd.file, "docker");
  assert.deepEqual(cmd.args.slice(0, 6), ["exec", "-i", "-e", "MYSQL_PWD", "app-db", "mariadb"]);
  assert.ok(!cmd.args.includes("pw"));
  assert.deepEqual(cmd.env, { MYSQL_PWD: "pw" });
});

test("parseBatch: empty output, NULL and escapes", () => {
  assert.deepEqual(parseBatch(""), { columns: [], rows: [] });
  assert.deepEqual(parseBatch("a\tb\n1\tNULL\n"), { columns: ["a", "b"], rows: [{ a: "1", b: null }] });
  assert.deepEqual(parseBatch("a\nx\\\\y\n").rows[0].a, "x\\y");
});

test("envs and config never show the password", async () => {
  const root = project(tcpConfig({ password: "inline-oops" }), "DB_PASSWORD=s3cret\n");
  const cfg = (await capture(main, ["config", "--project", root])).out;
  assert.doesNotMatch(cfg, /s3cret|inline-oops/);
  assert.match(cfg, /DB_PASSWORD \(set\)/);
  const envs = (await capture(main, ["envs", "--project", root])).out;
  assert.match(envs, /local\s+mariadb\s+yes\s+127.0.0.1:3307\s+app\s+read-only/);
});
