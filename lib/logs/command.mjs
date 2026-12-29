// Backend "command": your own shell commands for any other log source (docker logs, journalctl,
// kubectl, Graylog / Loki CLI ...). Placeholders are replaced shell-quoted:
//   { "type": "command",
//     "search": "docker logs app --since {period} 2>&1 | grep -i -- {query}",
//     "tail": "docker logs app --tail {lines} 2>&1",
//     "detail": "my-log-cli show {issue}",
//     "check": "docker inspect --format '{{.State.Status}}' app" }
// {query} {period} {limit} {lines} {issue} {file}. search output = one match per line.
import { spawnSync } from "node:child_process";
import { fail, lineTime, truncate } from "../common.mjs";

const LINE_MAX = 500;

export function shellQuote(v) {
  return `'${String(v).replace(/'/g, `'\\''`)}'`;
}

export function fill(template, values) {
  return template.replace(/\{(query|period|limit|lines|issue|file)\}/g, (_, k) => {
    if (values[k] === undefined || values[k] === null) fail(`The command needs {${k}}: pass --${k}.`);
    return shellQuote(values[k]);
  });
}

function run(env, root, op, values, runImpl = spawnSync) {
  const template = env[op];
  if (!template) fail(`Logs environment "${env.name}" (command) has no "${op}" command.`);
  const cmd = fill(template, values);
  const r = runImpl("/bin/sh", ["-c", cmd], { cwd: root, encoding: "utf8", timeout: (env.timeout || 60) * 1000, maxBuffer: 64 * 1024 * 1024, env: { ...process.env, ...values.vars } });
  if (r.error) fail(`"${op}" command failed: ${r.error.message}`);
  // grep exits 1 when nothing matched: that is an empty result, not an error.
  if (r.status !== 0 && !(r.status === 1 && !r.stderr?.trim())) fail(`"${op}" command exited ${r.status}: ${truncate(r.stderr?.trim() || r.stdout?.trim(), 500)}`);
  return (r.stdout || "").replace(/\n$/, "").split("\n").filter((l) => l !== "");
}

export function search(env, root, { query, period = "7d", limit = 50, vars }, runImpl) {
  if (!query) fail("search needs --query.");
  const lines = run(env, root, "search", { query, period, limit, vars }, runImpl);
  const recent = lines.slice(-limit).reverse(); // newest first, like the other backends
  return { backend: "command", env: env.name, query, more: lines.length > limit, results: recent.map((l) => ({ time: lineTime(l), text: truncate(l, LINE_MAX) })) };
}

export function stats(env, root, { query, period = "7d", issue, vars }, runImpl) {
  if (issue) fail(`Logs environment "${env.name}" (command) has no issues: use --query.`);
  if (!query) fail("stats needs --query.");
  const lines = run(env, root, "search", { query, period, limit: 1000000, vars }, runImpl);
  const times = lines.map(lineTime).filter((t) => t !== null);
  return {
    backend: "command", env: env.name, query, count: lines.length,
    firstSeen: times.length ? Math.min(...times) : null, lastSeen: times.length ? Math.max(...times) : null,
    timeSource: lines.length ? (times.length ? "log lines" : "lines have no timestamp") : null,
  };
}

export function tail(env, root, { file, lines = 100, vars }, runImpl) {
  return { backend: "command", env: env.name, lines: run(env, root, "tail", { lines, file, vars }, runImpl).slice(-lines).map((l) => truncate(l, LINE_MAX)) };
}

export function detail(env, root, { issue, vars }, runImpl) {
  if (!issue) fail("detail needs --issue.");
  return { backend: "command", env: env.name, issue, lines: run(env, root, "detail", { issue, vars }, runImpl).map((l) => truncate(l, 2000)) };
}

export function check(env, root, runImpl) {
  if (!env.check) return { ok: true, backend: "command", env: env.name, detail: 'no "check" command configured, nothing to test' };
  const out = run(env, root, "check", {}, runImpl);
  return { ok: true, backend: "command", env: env.name, detail: truncate(out.join(" | ") || "check command passed", 300) };
}
