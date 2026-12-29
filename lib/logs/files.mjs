// Backend "files": log files on disk.
//   { "type": "files", "path": "var/log", "pattern": "*.log", "recursive": false }
import { closeSync, existsSync, openSync, readSync, readdirSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { fail, lineTime, truncate } from "../common.mjs";

const MAX_READ = 64 * 1024 * 1024; // only the last 64 MiB of a huge file are searched
const LINE_MAX = 500;

export function globToRegExp(glob) {
  const re = glob.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
  return new RegExp(`^${re}$`);
}

function dirOf(env, root) {
  if (!env.path) fail(`Logs environment "${env.name}" (files) needs "path".`);
  return isAbsolute(env.path) ? env.path : resolve(root, env.path);
}

export function listFiles(env, root) {
  const dir = dirOf(env, root);
  if (!existsSync(dir)) fail(`Log folder ${dir} does not exist (logs environment "${env.name}").`);
  const re = globToRegExp(env.pattern || "*.log");
  const out = [];
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) { if (env.recursive) walk(p); continue; }
      if (!e.isFile() || !re.test(e.name)) continue;
      const st = statSync(p);
      out.push({ file: relative(dir, p), path: p, size: st.size, modified: st.mtimeMs });
    }
  };
  walk(dir);
  return out.sort((a, b) => b.modified - a.modified);
}

function readTail(path, size) {
  const len = Math.min(size, MAX_READ);
  const buf = Buffer.alloc(len);
  const fd = openSync(path, "r");
  try { readSync(fd, buf, 0, len, size - len); } finally { closeSync(fd); }
  let text = buf.toString("utf8");
  if (len < size) text = text.slice(text.indexOf("\n") + 1); // drop the cut first line
  return text;
}

function matcher(query, regex) {
  if (!query) fail("search needs --query.");
  if (regex) {
    try { const re = new RegExp(query, "i"); return (l) => re.test(l); } catch (e) { fail(`Bad --regex: ${e.message}`); }
  }
  const q = String(query).toLowerCase();
  return (l) => l.toLowerCase().includes(q);
}

/** Matching lines, newest file first and from the end of each file. */
function scan(env, root, { query, regex, sinceMs, limit = Infinity }) {
  const test = matcher(query, regex);
  const hits = [];
  let scanned = 0;
  for (const f of listFiles(env, root)) {
    if (sinceMs && f.modified < sinceMs) continue;
    scanned++;
    const lines = readTail(f.path, f.size).split("\n");
    for (let i = lines.length - 1; i >= 0; i--) {
      if (!lines[i] || !test(lines[i])) continue;
      const t = lineTime(lines[i]);
      if (sinceMs && t !== null && t < sinceMs) continue;
      hits.push({ file: f.file, line: i + 1, time: t, text: lines[i], fileModified: f.modified });
      if (hits.length >= limit) return { hits, scanned, more: true };
    }
  }
  return { hits, scanned, more: false };
}

export function search(env, root, { query, regex, sinceMs, limit }) {
  const { hits, scanned, more } = scan(env, root, { query, regex, sinceMs, limit });
  return {
    backend: "files", env: env.name, query, filesSearched: scanned, more,
    results: hits.map((h) => ({ file: h.file, line: h.line, time: h.time, text: truncate(h.text, LINE_MAX) })),
  };
}

export function stats(env, root, { query, regex, sinceMs, issue }) {
  if (issue) fail(`Logs environment "${env.name}" (files) has no issues: use --query.`);
  const { hits, scanned } = scan(env, root, { query, regex, sinceMs });
  const times = hits.map((h) => h.time).filter((t) => t !== null);
  const fromLines = times.length > 0;
  const pool = fromLines ? times : hits.map((h) => h.fileModified);
  return {
    backend: "files", env: env.name, query, count: hits.length, filesSearched: scanned,
    firstSeen: pool.length ? Math.min(...pool) : null,
    lastSeen: pool.length ? Math.max(...pool) : null,
    timeSource: hits.length ? (fromLines ? "log lines" : "file modification time (lines have no timestamp)") : null,
  };
}

export function tail(env, root, { file, lines = 100 }) {
  if (!file) fail("tail needs --file (see the files command).");
  const dir = dirOf(env, root);
  const path = resolve(dir, file);
  if (path !== dir && !path.startsWith(dir + sep)) fail(`--file must be inside ${dir}.`);
  if (!existsSync(path)) fail(`${file} does not exist in ${dir}.`);
  const all = readTail(path, statSync(path).size).replace(/\n$/, "").split("\n");
  return { backend: "files", env: env.name, file, lines: all.slice(-Number(lines)).map((l) => truncate(l, LINE_MAX)) };
}

export function check(env, root) {
  const files = listFiles(env, root);
  return { ok: true, backend: "files", env: env.name, detail: `${files.length} log file(s) in ${dirOf(env, root)}` };
}
