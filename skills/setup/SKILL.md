---
name: setup
description: Sets up logs-tool and db-tool for the current project - finds where its logs are (log folders, Sentry, docker) and how to reach its database (docker compose, .env), asks the user what it cannot tell, writes .sdlc/tools.json, keeps secrets in .sdlc/.env outside git, and tests every source. Use when the user wants to connect the project's logs or database for AI agents, when logs-tool or db-tool reports that .sdlc/tools.json is missing, or runs /tools:setup. sdlc-factory's installer uses it too.
argument-hint: "[logs|db]"
allowed-tools: Bash(logs-tool *), Bash(db-tool *), Bash(git *), Bash(ls *), Bash(docker ps *), Bash(docker compose config *), Read, Write, Edit, Glob, Grep, AskUserQuestion
---

# Set up logs-tool and db-tool

Run in the project root (`git rev-parse --show-toplevel`). With the argument `logs` or `db` set up
only that section. If `.sdlc/tools.json` exists, read it and change only what the user wants.

## 1. Find candidates (read only)

- **Log files**: folders such as `var/log`, `storage/logs`, `log`, `logs`, `data/log`, `tmp/logs`
  with `*.log` files (`ls`), and log paths in the framework config.
- **Sentry**: a `SENTRY_DSN` in `.env*` or config, `sentry/*` packages in `composer.json` or
  `@sentry/*` in `package.json`. The DSN gives the host; the organization and project **slugs** are
  in the Sentry URL (`https://<host>/organizations/<org>/projects/<project>/`), not in the DSN.
- **Database**: services `mariadb` / `mysql` in `docker-compose*.yml` / `compose*.yml`
  (container name, port mapping, `MYSQL_DATABASE`, `MYSQL_USER`), `DATABASE_URL` or `DB_*` in `.env*`,
  running containers (`docker ps --format '{{.Names}} {{.Image}}'`).

## 2. Ask

One AskUserQuestion with what the files did not settle, each option saying what it configures:
- logs per environment: files (which folder), Sentry (url, org, project, environment name), own
  command (the user writes it), none;
- database per environment: docker container or host and port, user, database name; whether
  local writes are allowed (recommended: read-only everywhere, `allow_write` only for local).

Never ask for passwords or tokens in the chat.

## 3. Write

`.sdlc/tools.json`, for example:

```json
{
  "logs": {
    "default_env": "local",
    "envs": {
      "local": { "type": "files", "path": "var/log", "pattern": "*.log" },
      "production": { "type": "sentry", "url": "https://sentry.io", "org": "acme", "project": "backend",
                      "environment": "production", "token_env": "SENTRY_AUTH_TOKEN" }
    }
  },
  "db": {
    "default_env": "local",
    "envs": {
      "local": { "type": "mariadb", "transport": "docker", "container": "app-db", "user": "app",
                 "password_env": "DB_PASSWORD", "database": "app", "allow_write": false }
    }
  }
}
```

Other logs source: `{ "type": "command", "search": "docker logs app --since {period} 2>&1 | grep -i -- {query}", "tail": "docker logs app --tail {lines} 2>&1" }`.
Database over TCP: `"transport": "tcp", "host": "127.0.0.1", "port": 3306`.

Secrets are only named (`token_env`, `password_env`). Add `.sdlc/.env` to `.gitignore` (create the
line if missing) and tell the user to write the values into `.sdlc/.env` themselves
(`SENTRY_AUTH_TOKEN=...`, a Sentry token with event:read, project:read, org:read). A local
database password that is already committed in `docker-compose.yml` may be copied there by you.

## 4. Test

`logs-tool check --all` and `db-tool check --all`. Show each line. A failure names its cause
(missing variable, folder, container, refused token): fix the config or tell the user what to add,
then run the check again. Done when every configured environment says OK, or the user decided to
leave one for later.
