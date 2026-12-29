import { test } from "node:test";
import assert from "node:assert/strict";
import { guard, stripComments, splitStatements, withRowLimit } from "../lib/db/guard.mjs";

const ok = (sql) => guard(sql);
const no = (sql, re) => assert.throws(() => guard(sql), re, sql);

test("read statements pass", () => {
  for (const sql of [
    "SELECT * FROM users LIMIT 5",
    "select id, REPLACE(name, 'a', 'b') from users",
    "SELECT INSERT('abc', 1, 1, 'x')",
    "SHOW TABLES",
    "SHOW CREATE TABLE users",
    "DESCRIBE users",
    "EXPLAIN SELECT * FROM users",
    "WITH x AS (SELECT 1 AS a) SELECT * FROM x",
    "(SELECT 1) UNION (SELECT 2)",
    "SELECT * FROM t WHERE note = 'please DELETE me; UPDATE later'",
    "SELECT `update`, `delete` FROM t",
    "SELECT CAST(x AS CHAR CHARACTER SET utf8mb4) FROM t",
    "SELECT FIND_IN_SET('a', tags) FROM t",
    "SELECT 1;",
    "SELECT last_update, updated_at FROM t",
  ]) assert.ok(ok(sql).sql, sql);
});

test("changes and tricks are refused", () => {
  no("DELETE FROM users", /DELETE is not allowed/);
  no("UPDATE users SET a = 1", /UPDATE is not allowed/);
  no("drop table users", /DROP is not allowed/);
  no("SET @a = 1", /SET is not allowed/);
  no("SELECT 1; DELETE FROM users", /One statement/);
  no("WITH x AS (SELECT 1) DELETE FROM users", /DELETE/);
  no("SELECT * FROM users INTO OUTFILE '/tmp/x'", /OUTFILE/);
  no("SELECT * FROM users FOR UPDATE", /FOR UPDATE/);
  no("SELECT * FROM users LOCK IN SHARE MODE", /shared locks/);
  no("EXPLAIN UPDATE users SET a = 1", /UPDATE/);
  no("CALL do_things()", /CALL is not allowed/);
  no("-- only a comment", /only comments/);
  no("", /Empty SQL/);
});

test("executable comments are stripped, not run", () => {
  const r = guard("SELECT 1 /*! , (DELETE FROM users) */");
  assert.equal(r.sql.replace(/\s+/g, " ").trim(), "SELECT 1");
});

test("write mode allows a change but still one statement", () => {
  assert.equal(guard("UPDATE t SET a = 1", { write: true }).kind, "UPDATE");
  assert.throws(() => guard("UPDATE t SET a = 1; DROP TABLE t", { write: true }), /One statement/);
});

test("comments and literals", () => {
  assert.equal(stripComments("SELECT 1 -- x\n, 2 # y\n"), "SELECT 1 \n, 2 \n");
  assert.equal(stripComments("SELECT '-- not a comment', \"# no\""), "SELECT '-- not a comment', \"# no\"");
  assert.equal(stripComments("SELECT 1--2"), "SELECT 1--2"); // -- needs a space after it
  assert.deepEqual(splitStatements("SELECT ';'; SELECT 'it''s'"), ["SELECT ';'", "SELECT 'it''s'"]);
});

test("row limit is added only when missing", () => {
  assert.deepEqual(withRowLimit("SELECT * FROM t", "SELECT", 50), { sql: "SELECT * FROM t LIMIT 51", added: true });
  assert.equal(withRowLimit("SELECT * FROM t LIMIT 5", "SELECT", 50).added, false);
  assert.equal(withRowLimit("SELECT 'LIMIT' FROM t", "SELECT", 50).added, true);
  assert.equal(withRowLimit("SHOW TABLES", "SHOW", 50).added, false);
});
