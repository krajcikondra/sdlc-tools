// logs-tool: one interface over the project's log sources (files, Sentry, own commands).
import { describeSecrets, fail, iso, loadProject, parseArgs, periodMs, pickEnv, print, table, truncate } from "../common.mjs";
import * as files from "./files.mjs";
import * as sentry from "./sentry.mjs";
import * as command from "./command.mjs";

export const HELP = `logs-tool - read the project's logs (config: .sdlc/tools.json, section "logs")

Usage:
  logs-tool envs                                     configured environments and their sources
  logs-tool search --query <text> [--env E] [--period 7d] [--limit 20] [--regex]
                                                     matching lines (files, command) or issues (sentry), newest first
  logs-tool stats  --query <text> | --issue <id> [--env E] [--period 7d]
                                                     how many times, first and last occurrence
  logs-tool detail --issue <id> [--env E]            issue with its latest event: message, stack trace, tags (sentry, command)
  logs-tool files  [--env E]                         log files, newest first (files)
  logs-tool tail   --file <name> [--lines 100] [--env E]
                                                     last lines of a log file (files, command)
  logs-tool check  [--env E | --all]                 test that the source answers
  logs-tool config                                   the logs config, secrets shown only as set / missing

Common: --json for machine output, --project <dir> when not run inside the project.
Periods: 30m, 24h, 7d, 2w. Times are UTC.`;

const BACKENDS = { files, sentry, command };

function backendOf(env) {
  const b = BACKENDS[env.type];
  if (!b) fail(`Logs environment "${env.name}" has unknown type "${env.type}": use files, sentry or command.`);
  return b;
}

const when = (ms) => (ms ? iso(ms).replace("T", " ").replace("Z", "") : "-");

function textSearch(r) {
  const head = `${r.results.length} result(s) for "${r.query}" in ${r.env} (${r.backend})${r.more ? ", more exist: narrow the query or raise --limit" : ""}`;
  if (!r.results.length) return head;
  if (r.backend === "sentry") {
    return head + "\n" + table(r.results.map((i) => ({ issue: i.shortId, count: i.count, users: i.users ?? "", last: when(i.lastSeen), first: when(i.firstSeen), status: i.status, title: i.title })), null, 90) +
      "\n\n" + r.results.map((i) => `${i.shortId}: ${i.url}`).join("\n");
  }
  return head + "\n" + r.results.map((h) => `${h.file ? `${h.file}:${h.line} ` : ""}${h.text}`).join("\n");
}

function textStats(r) {
  const lines = [`${r.issue || `"${r.query}"`} in ${r.env} (${r.backend}): ${r.count} occurrence(s)${r.users !== undefined ? `, ${r.users} user(s)` : ""}`,
    `first: ${when(r.firstSeen)}   last: ${when(r.lastSeen)}${r.timeSource ? `   (time from ${r.timeSource})` : ""}`];
  if (r.status) lines.push(`status: ${r.status}`);
  if (r.byIssue?.length) lines.push("", table(r.byIssue.map((i) => ({ issue: i.shortId, count: i.count, last: when(i.lastSeen), title: i.title })), null, 90));
  return lines.join("\n");
}

function textDetail(r) {
  if (r.backend !== "sentry") return r.lines.join("\n");
  const i = r.issue, e = r.latestEvent;
  const out = [`${i.shortId} ${i.title}`, `${i.count}× (${i.users ?? "?"} users), first ${when(i.firstSeen)}, last ${when(i.lastSeen)}, ${i.status}, ${i.url}`];
  if (i.culprit) out.push(`culprit: ${i.culprit}`);
  if (e) {
    out.push("", `latest event ${e.eventId} at ${when(e.time)}`);
    if (e.message) out.push(`message: ${e.message}`);
    if (e.request) out.push(`request: ${e.request.method || ""} ${e.request.url || ""}`.trim());
    if (e.user) out.push(`user: ${Object.entries(e.user).map(([k, v]) => `${k}=${v}`).join(" ")}`);
    for (const x of e.exceptions) {
      out.push("", `${x.type}: ${x.value}`);
      for (const f of x.frames) out.push(`  at ${f.file}:${f.line ?? "?"} ${f.function || ""}${f.code ? `\n      ${truncate(f.code, 160)}` : ""}`);
    }
    const tags = Object.entries(e.tags);
    if (tags.length) out.push("", "tags: " + tags.map(([k, v]) => `${k}=${v}`).join("  "));
  }
  return out.join("\n");
}

export async function main(argv, { fetchImpl, runImpl } = {}) {
  const args = parseArgs(argv, ["json", "regex", "all", "help"]);
  const cmd = args._[0];
  if (!cmd || cmd === "help" || args.help) return print(args, { help: HELP }, HELP);
  const { root, config, env: vars } = loadProject({ project: args.project, section: "logs" });
  const logs = config.logs;

  if (cmd === "config") return print(args, describeSecrets(logs, vars), (d) => JSON.stringify(d, null, 2));
  if (cmd === "envs") {
    const rows = Object.entries(logs.envs || {}).map(([name, e]) => ({
      env: name, type: e.type, default: (logs.default_env || "local") === name ? "yes" : "",
      source: e.type === "files" ? `${e.path} (${e.pattern || "*.log"})` : e.type === "sentry" ? `${e.url || "https://sentry.io"} ${e.org}/${e.project}${e.environment ? ` env=${e.environment}` : ""}` : "own commands",
    }));
    return print(args, rows, () => table(rows));
  }

  if (cmd === "check" && args.all) {
    const results = [];
    for (const name of Object.keys(logs.envs || {})) {
      const env = pickEnv(logs, name, "logs");
      try { results.push(await check(env, root, vars, { fetchImpl, runImpl })); } catch (e) { results.push({ ok: false, env: name, backend: env.type, detail: e.message }); }
    }
    print(args, results, () => results.map((r) => `${r.ok ? "OK  " : "FAIL"} ${r.env} (${r.backend}): ${r.detail}`).join("\n"));
    if (results.some((r) => !r.ok)) process.exitCode = 1;
    return;
  }

  const env = pickEnv(logs, args.env, "logs");
  const b = backendOf(env);
  const limit = args.limit ? Number(args.limit) : undefined;
  const period = args.period ? String(args.period) : cmd === "search" || (cmd === "stats" && args.query) ? "7d" : undefined;
  const sinceMs = period ? Date.now() - periodMs(period) : undefined;
  const ctx = env.type === "sentry" ? vars : root;
  const impl = env.type === "sentry" ? fetchImpl : runImpl;

  switch (cmd) {
    case "search": {
      const r = await b.search(env, ctx, { query: args.query, regex: args.regex, period, sinceMs, limit: limit ?? (env.type === "sentry" ? 20 : 50), vars }, impl);
      return print(args, r, textSearch);
    }
    case "stats": {
      const r = await b.stats(env, ctx, { query: args.query, issue: args.issue, regex: args.regex, period, sinceMs, vars }, impl);
      return print(args, r, textStats);
    }
    case "detail": {
      if (!b.detail) fail(`Logs environment "${env.name}" (${env.type}) has no issues: use search or tail.`);
      const r = await b.detail(env, ctx, { issue: args.issue, vars }, impl);
      return print(args, r, textDetail);
    }
    case "files": {
      if (env.type !== "files") fail(`files works only with a files environment; "${env.name}" is ${env.type}.`);
      const rows = files.listFiles(env, root).map((f) => ({ file: f.file, size: f.size, modified: when(f.modified) }));
      return print(args, rows, () => table(rows));
    }
    case "tail": {
      if (!b.tail) fail(`tail works with files and command environments; "${env.name}" is ${env.type}.`);
      const r = await b.tail(env, root, { file: args.file, lines: Number(args.lines || 100), vars }, runImpl);
      return print(args, r, (d) => d.lines.join("\n"));
    }
    case "check": {
      const r = await check(env, root, vars, { fetchImpl, runImpl });
      return print(args, r, (d) => `OK ${d.env} (${d.backend}): ${d.detail}`);
    }
    default:
      fail(`Unknown command "${cmd}".\n\n${HELP}`);
  }
}

async function check(env, root, vars, { fetchImpl, runImpl }) {
  const b = backendOf(env);
  if (env.type === "sentry") return b.check(env, vars, fetchImpl);
  return b.check(env, root, runImpl);
}
