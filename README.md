# sdlc-tools

Two command line tools that give AI agents one safe way into a project's **logs** and **database**,
whatever the project uses:

- **`logs-tool`** reads log files on disk, Sentry (sentry.io or self-hosted) or anything else
  through your own shell commands (`docker logs`, `journalctl`, `kubectl`, a Graylog/Loki CLI).
- **`db-tool`** queries MariaDB / MySQL in a docker container or over TCP. It is read-only by
  default, runs one statement at a time and can show the schema.

Part of [krajcik-sdlc](https://github.com/krajcikondra/sdlc), a family of Claude Code plugins for the
whole software development life cycle. Other tools of the family (bug analysis, review) read logs and
data only through these two, so each project decides where its logs and database are.

## Install

In Claude Code:

```
/plugin marketplace add krajcikondra/sdlc
/plugin install tools@krajcik-sdlc
```

Then in your project: `/tools:setup`. It finds your log folders, Sentry and database, asks what
it cannot tell, writes `.sdlc/tools.json` and tests every source.

While the plugin is enabled, `logs-tool` and `db-tool` are on the PATH of Claude's shell (the plugin's
`bin/` folder), so every skill and agent runs them as plain commands. They need Node.js 20+ and have no
dependencies; without Claude, run `node <plugin>/bin/logs-tool ...`.

Skills: `/tools:setup` (configure), `tools:logs` and `tools:db` (how agents use the tools; Claude loads
them by itself when it needs logs or data).

## Configuration

`.sdlc/tools.json` in the project root (commit it):

```json
{
  "logs": {
    "default_env": "local",
    "envs": {
      "local": { "type": "files", "path": "var/log", "pattern": "*.log", "recursive": false },
      "production": { "type": "sentry", "url": "https://sentry.io", "org": "acme", "project": "backend",
                      "environment": "production", "token_env": "SENTRY_AUTH_TOKEN" },
      "staging": { "type": "command",
                   "search": "ssh staging docker logs app --since {period} 2>&1 | grep -i -- {query}",
                   "tail": "ssh staging docker logs app --tail {lines} 2>&1",
                   "check": "ssh staging true" }
    }
  },
  "db": {
    "default_env": "local",
    "row_limit": 50,
    "timeout": 30,
    "envs": {
      "local": { "type": "mariadb", "transport": "docker", "container": "app-db", "user": "app",
                 "password_env": "DB_PASSWORD", "database": "app", "allow_write": true },
      "staging": { "type": "mysql", "transport": "tcp", "host": "127.0.0.1", "port": 13306, "user": "readonly",
                   "password_env": "STAGING_DB_PASSWORD", "database": "app" }
    }
  }
}
```

**Secrets** are never in this file, only the names of variables (`token_env`, `password_env`). Values
come from `.sdlc/.env` (add it to `.gitignore`) or from the environment, which wins:

```
SENTRY_AUTH_TOKEN=sntryu_...
DB_PASSWORD=...
```

The tools never print secrets; `logs-tool config` / `db-tool config` show them as `set` or `missing`.

| Logs type | Needs | Commands |
|---|---|---|
| `files` | `path` (relative to the project or absolute), `pattern` (default `*.log`), `recursive` | search, stats, files, tail |
| `sentry` | `org`, `project`, token with `event:read`, `project:read`, `org:read`; `url` (default sentry.io), `environment` | search, stats, detail |
| `command` | any of `search`, `tail`, `detail`, `check`; placeholders `{query}` `{period}` `{limit}` `{lines}` `{issue}` `{file}` are shell-quoted; variables from `.sdlc/.env` are in the command's environment | search, stats, tail, detail |

| Database field | Meaning |
|---|---|
| `type` | `mariadb` or `mysql` (the `mariadb` client is tried first, then `mysql`, or set `client`) |
| `transport` | `docker` (`docker exec -i` into `container`) or `tcp` (`host`, `port`, local client) |
| `allow_write` | `true` lets `db-tool sql --write` change data; without it the environment is read-only |

## logs-tool

```
logs-tool envs
logs-tool search --query "Portfolio not found" --env production --period 7d
logs-tool stats  --query "Portfolio not found"        # count, first and last occurrence
logs-tool stats  --issue BACKEND-12
logs-tool detail --issue BACKEND-12                     # latest event: message, in-app stack trace, request, tags
logs-tool files
logs-tool tail --file app-2026-12-29.log --lines 200
logs-tool check --all
```

`--json` gives machine output, `--project <dir>` works from another folder. Periods: `30m`, `24h`,
`7d`, `2w`; times are UTC. Lines and messages are shortened for language models.

Finding out whether an error **still happens**: search by the message without its variable parts,
not by one Sentry issue, because Sentry may group the same error into a new issue after a deploy.
Sentry's period filter does not reliably filter by the last occurrence, so logs-tool filters by
`lastSeen` itself. Event details keep only the user's id and username, not e-mail or IP.

## db-tool

```
db-tool envs
db-tool schema tables
db-tool schema columns --table orders
db-tool schema relationships --table orders
db-tool schema full
db-tool sql --sql "SELECT id, state FROM orders WHERE customer_id = 42" [--limit 50]
db-tool sql --sql "UPDATE orders SET state = 'new' WHERE id = 7" --write   # only where allow_write is true
db-tool check --all
```

Read-only mode (every environment without `allow_write`, and every call without `--write`):

- one statement only; comments are stripped first, including MySQL `/*! ... */` comments, so nothing
  can hide in them;
- the statement must start with SELECT, SHOW, DESCRIBE, EXPLAIN, WITH, VALUES or TABLE, and must not
  contain data or schema changes (`WITH ... DELETE`), `INTO OUTFILE/DUMPFILE` or locking reads;
- the session runs `SET SESSION TRANSACTION READ ONLY` before the statement;
- a SELECT without LIMIT gets `LIMIT <row_limit + 1>` and the output says when more rows exist;
  values are cut at 200 characters;
- the password goes to the client through `MYSQL_PWD` (and `docker exec -e MYSQL_PWD`), never on the
  command line; SQL goes through stdin.

For production data, prefer a database user with only SELECT rights as well: the tool's checks are a
safety net, not a permission system.

## Development

```
npm test        # node --test, no dependencies
```

The tests run the tools against temporary projects: log files, a fake Sentry HTTP server, real
shell commands, and a fake `mariadb` / `mysql` client on PATH.

## License

MIT
