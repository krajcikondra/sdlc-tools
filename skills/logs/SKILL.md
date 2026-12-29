---
name: logs
description: Reads the current project's logs through logs-tool, one interface over log files on disk, Sentry and the project's own log commands, configured in .sdlc/tools.json. Use whenever you need log lines or errors of the project - investigating a bug or an exception, checking whether an error still happens and since when, how many times it occurred, the stack trace and tags of a Sentry issue, tailing a log file - or the user asks "look in the logs", "is it still in Sentry", "find the error". Do not read log files, Sentry or docker logs any other way when this config exists.
argument-hint: "[what to look for]"
allowed-tools: Bash(logs-tool *), Read
---

# Project logs with logs-tool

`logs-tool` is on PATH while this plugin is enabled. Run it from the project folder (it finds
`.sdlc/tools.json` upwards) or pass `--project <dir>`. `logs-tool help` lists everything.

1. `logs-tool envs` shows the configured environments (e.g. `local` = files, `production` = Sentry).
   Choose one with `--env`; without it the config's `default_env` is used.
2. Find the error:
   - `logs-tool search --query "<text>" --env <env> [--period 7d] [--limit 20]`: matching lines
     (files, command) or issues (Sentry), newest first. Default period 7 days.
   - `logs-tool stats --query "<text>"` or `--issue <id>`: count, first and last occurrence.
   - `logs-tool detail --issue <id or SHORT-ID> --env <sentry env>`: the issue with its latest
     event: message, in-app stack trace with code lines, request, tags, user id.
   - `logs-tool files` and `logs-tool tail --file <name> --lines 200` for log files.
3. Add `--json` when you process the result further.

**Search by the message template, not by one issue.** Sentry often groups the same error into a
new issue after a deploy, so the old issue looks resolved while the error goes on. Search with
the message without its variable parts (ids, names in quotes, numbers, URLs): from
`no agentUid for person "novak" of client #9217` search `no agentUid for person`. "Still
happening" means the newest `lastSeen` over all matching issues, not over the one from the ticket.

**Periods**: `30m`, `24h`, `7d`, `2w`; times are UTC. Sentry's own period filter is not reliable
for the last occurrence, so logs-tool filters by `lastSeen` itself.

**When it fails**:
- `No .sdlc/tools.json found`: the project has no setup yet. Tell the user and offer `/tools:setup`.
- A missing or refused token names the variable: the user adds it to `.sdlc/.env` (not in git).
  Never print, echo or ask for the token value in the chat.
- An unknown environment lists the configured ones.

Quote what you found with its source (environment, issue short id or `file:line`, time).
