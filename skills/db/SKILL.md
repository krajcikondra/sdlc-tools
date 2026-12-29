---
name: db
description: Queries the current project's database through db-tool (MariaDB / MySQL, in docker or over TCP, configured in .sdlc/tools.json) - read-only by default, one statement at a time, with schema introspection. Use whenever you need data or the schema of the project's database - verifying a hypothesis about a bug, checking which records are in a given state, finding a table's columns or foreign keys - or the user asks "look in the database", "how many rows", "what is in table X". Do not run mysql, mariadb or docker exec ... mysql directly when this config exists.
argument-hint: "[what to find out]"
allowed-tools: Bash(db-tool *), Read
---

# Project database with db-tool

`db-tool` is on PATH while this plugin is enabled. Run it from the project folder or pass
`--project <dir>`. `db-tool help` lists everything.

1. `db-tool envs`: configured databases, which one is the default, which allow writes.
2. Learn the schema before writing SQL, never guess column names:
   - `db-tool schema tables`, `db-tool schema columns --table <t>`,
     `db-tool schema relationships --table <t>`, or `db-tool schema full` for everything at once.
3. `db-tool sql --sql "SELECT ..." [--env <env>] [--limit 50]`. One statement per call. A
   SELECT without LIMIT gets one; the output says when more rows exist.
4. `--json` when you process the result further.

**Read-only** unless the environment has `"allow_write": true` **and** you pass `--write`.
Read-only allows SELECT, SHOW, DESCRIBE, EXPLAIN and WITH ... SELECT; comments are stripped,
INTO OUTFILE and locking reads are refused, and the session runs as READ ONLY. Use `--write` only
when the user asked for that change in this conversation; say what it changes first.

**Data care**: select ids, states, flags and dates that answer the question. Leave out personal
data (names, e-mails, phone numbers, addresses, national ids) unless the task needs it, and do
not copy it into tickets or reports.

**When it fails**:
- `No .sdlc/tools.json found`: tell the user and offer `/tools:setup`.
- A missing password names the variable for `.sdlc/.env`. Never print or ask for its value.
- Docker errors (container not running, daemon down) are environment problems: say which
  container and how to start it, do not work around the tool.
- An SQL error comes back as the database's message: fix the query (check the schema).
