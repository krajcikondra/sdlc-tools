import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../lib/logs/cli.mjs";
import { fill } from "../lib/logs/command.mjs";
import { lineTime, describeSecrets, parseEnvFile } from "../lib/common.mjs";
import { capture, project } from "./helpers.mjs";

const now = new Date();
const today = now.toISOString().slice(0, 10);

function filesProject() {
  const root = project({ logs: { envs: { local: { type: "files", path: "var/log" } } } });
  mkdirSync(join(root, "var/log"), { recursive: true });
  writeFileSync(join(root, "var/log/app.log"), [
    `[${today}T08:00:00+00:00] app.ERROR: Portfolio not found #12`,
    `[${today}T09:00:00+00:00] app.INFO: user logged in`,
    `[${today}T10:00:00+00:00] app.ERROR: Portfolio not found #13`,
  ].join("\n") + "\n");
  writeFileSync(join(root, "var/log/old.log"), "2020-01-01 10:00:00 Portfolio not found #1\n");
  const old = new Date("2020-01-02");
  utimesSync(join(root, "var/log/old.log"), old, old);
  writeFileSync(join(root, "var/log/notes.txt"), "Portfolio not found\n");
  return root;
}

test("files: search newest first, period by file time and line time", async () => {
  const root = filesProject();
  const r = await capture(main, ["search", "--query", "portfolio NOT found", "--json", "--project", root]);
  const data = JSON.parse(r.out);
  assert.equal(data.results.length, 2);
  assert.match(data.results[0].text, /#13/);
  assert.equal(data.results[0].file, "app.log");
  assert.equal(data.results[0].line, 3);
  const all = JSON.parse((await capture(main, ["search", "--query", "portfolio", "--period", "5000d", "--json", "--project", root])).out);
  assert.equal(all.results.length, 3, "the .txt file does not match *.log");
});

test("files: stats, files, tail, check", async () => {
  const root = filesProject();
  const s = JSON.parse((await capture(main, ["stats", "--query", "Portfolio not found", "--json", "--project", root])).out);
  assert.equal(s.count, 2);
  assert.equal(new Date(s.lastSeen).toISOString(), `${today}T10:00:00.000Z`);
  assert.equal(s.timeSource, "log lines");
  const f = JSON.parse((await capture(main, ["files", "--json", "--project", root])).out);
  assert.deepEqual(f.map((x) => x.file), ["app.log", "old.log"]);
  const t = JSON.parse((await capture(main, ["tail", "--file", "app.log", "--lines", "1", "--json", "--project", root])).out);
  assert.deepEqual(t.lines.length, 1);
  const bad = await capture(main, ["tail", "--file", "../../etc/passwd", "--project", root]);
  assert.match(bad.error.message, /must be inside/);
  const c = await capture(main, ["check", "--project", root]);
  assert.match(c.out, /OK local \(files\): 2 log file/);
});

test("command: placeholders are shell quoted, grep without match is empty", async () => {
  assert.equal(fill("grep -i -- {query} x", { query: "it's; rm -rf /" }), `grep -i -- 'it'\\''s; rm -rf /' x`);
  const root = project({ logs: { envs: { app: { type: "command", search: "printf '2026-12-29 10:00:00 boom one\\n2026-12-29 11:00:00 boom two\\nok\\n' | grep -i -- {query}" } } } });
  const r = JSON.parse((await capture(main, ["search", "--query", "BOOM", "--json", "--project", root])).out);
  assert.deepEqual(r.results.map((x) => x.text), ["2026-12-29 11:00:00 boom two", "2026-12-29 10:00:00 boom one"]);
  const none = JSON.parse((await capture(main, ["search", "--query", "nothing", "--json", "--project", root])).out);
  assert.equal(none.results.length, 0);
  const s = JSON.parse((await capture(main, ["stats", "--query", "boom", "--json", "--project", root])).out);
  assert.equal(s.count, 2);
  const noTail = await capture(main, ["tail", "--project", root]);
  assert.match(noTail.error.message, /no "tail" command/);
});

function sentryServer(handler) {
  return new Promise((resolve) => {
    const seen = [];
    const server = createServer((req, res) => {
      seen.push({ url: req.url, auth: req.headers.authorization });
      const r = handler(new URL(req.url, "http://x"));
      res.writeHead(r.status || 200, { "content-type": "application/json", ...(r.headers || {}) });
      res.end(JSON.stringify(r.body));
    });
    server.listen(0, "127.0.0.1", () => resolve({ server, seen, url: `http://127.0.0.1:${server.address().port}` }));
  });
}

const issue = (id, shortId, lastSeen, count = "5") => ({
  id, shortId, title: "RuntimeException: Portfolio not found", culprit: "PortfolioController", level: "error",
  status: "unresolved", count, userCount: 2, firstSeen: "2026-12-01T10:00:00Z", lastSeen, permalink: `https://s/issues/${id}/`,
});

test("sentry: search, stats, detail over real HTTP with a fake server", async () => {
  const recent = new Date(Date.now() - 3600e3).toISOString();
  const { server, seen, url } = await sentryServer((u) => {
    if (u.pathname === "/api/0/projects/acme/backend/issues/") {
      if (!u.searchParams.get("cursor")) {
        return { body: [issue("11", "BACKEND-1", recent), issue("12", "BACKEND-2", "2026-01-01T00:00:00Z")],
          headers: { link: `<${url}${u.pathname}?cursor=c2>; rel="next"; results="true"; cursor="c2"` } };
      }
      return { body: [issue("13", "BACKEND-3", recent, "7")], headers: { link: `<x>; rel="next"; results="false"; cursor="c3"` } };
    }
    if (u.pathname === "/api/0/organizations/acme/shortids/BACKEND-1/") return { body: { groupId: "11" } };
    if (u.pathname === "/api/0/organizations/acme/issues/11/") return { status: 404, body: {} };
    if (u.pathname === "/api/0/issues/11/") return { body: issue("11", "BACKEND-1", recent) };
    if (u.pathname === "/api/0/organizations/acme/issues/11/events/latest/") {
      return { body: { eventID: "e1", dateCreated: recent, message: "Portfolio not found for uid 77",
        user: { id: "77", email: "secret@example.com", ip_address: "1.2.3.4" },
        tags: [{ key: "environment", value: "production" }],
        entries: [
          { type: "exception", data: { values: [{ type: "RuntimeException", value: "Portfolio not found", stacktrace: { frames: [
            { filename: "vendor/lib.php", lineNo: 1, inApp: false },
            { filename: "src/PortfolioController.php", lineNo: 42, function: "show", inApp: true, context: [[42, "    throw new RuntimeException();"]] },
          ] } }] } },
          { type: "request", data: { method: "GET", url: "https://app/portfolio/77" } },
        ] } };
    }
    if (u.pathname === "/api/0/projects/acme/backend/") return { body: { slug: "backend" } };
    return { status: 404, body: {} };
  });
  try {
    const root = project({ logs: { default_env: "production", envs: { production: { type: "sentry", url, org: "acme", project: "backend", environment: "production" } } } }, "SENTRY_AUTH_TOKEN=tok123\n");
    const s = JSON.parse((await capture(main, ["search", "--query", "Portfolio", "--json", "--project", root])).out);
    assert.deepEqual(s.results.map((i) => i.shortId), ["BACKEND-1", "BACKEND-3"], "old issue filtered out by lastSeen, second page followed");
    assert.equal(seen[0].auth, "Bearer tok123");
    assert.match(seen[0].url, /environment=production/);
    assert.match(seen[0].url, /statsPeriod=7d/);

    const st = JSON.parse((await capture(main, ["stats", "--query", "Portfolio", "--json", "--project", root])).out);
    assert.equal(st.count, 12);
    assert.equal(st.issues, 2);

    const d = JSON.parse((await capture(main, ["detail", "--issue", "BACKEND-1", "--json", "--project", root])).out);
    assert.equal(d.issue.shortId, "BACKEND-1", "fell back to the old issue endpoint");
    assert.deepEqual(d.latestEvent.user, { id: "77" }, "no e-mail or IP");
    assert.equal(d.latestEvent.exceptions[0].frames.length, 1, "only in-app frames");
    assert.equal(d.latestEvent.exceptions[0].frames[0].code, "throw new RuntimeException();");
    const text = (await capture(main, ["detail", "--issue", "BACKEND-1", "--project", root])).out;
    assert.match(text, /at src\/PortfolioController.php:42 show/);
    assert.doesNotMatch(text, /secret@example.com/);

    const c = await capture(main, ["check", "--project", root]);
    assert.match(c.out, /OK production \(sentry\): project backend/);
  } finally {
    server.close();
  }
});

test("sentry: missing token and refused token have clear messages", async () => {
  const root = project({ logs: { envs: { p: { type: "sentry", org: "a", project: "b", token_env: "MY_SENTRY" } } } });
  const r = await capture(main, ["search", "--query", "x", "--project", root]);
  assert.match(r.error.message, /MY_SENTRY/);
  const { server, url } = await sentryServer(() => ({ status: 401, body: {} }));
  try {
    const root2 = project({ logs: { envs: { p: { type: "sentry", url, org: "a", project: "b" } } } }, "SENTRY_AUTH_TOKEN=bad\n");
    const r2 = await capture(main, ["search", "--query", "x", "--project", root2]);
    assert.match(r2.error.message, /refused the token \(401\)/);
    assert.doesNotMatch(r2.error.message, /bad/);
  } finally { server.close(); }
});

test("config hides secrets, env file parsing, line times", async () => {
  const root = project({ logs: { envs: { p: { type: "sentry", org: "a", project: "b", token: "oops" } } } }, "SENTRY_AUTH_TOKEN='x'\n");
  const out = (await capture(main, ["config", "--project", root])).out;
  assert.doesNotMatch(out, /oops/);
  assert.deepEqual(describeSecrets({ token_env: "A" }, { A: "1" }), { token_env: "A (set)" });
  assert.deepEqual(parseEnvFile("# c\nexport A=1\nB=\"two words\"\n"), { A: "1", B: "two words" });
  assert.equal(lineTime("[2026-12-29T10:00:00+01:00] x"), Date.parse("2026-12-29T09:00:00Z"));
  assert.equal(lineTime("2026-12-29 10:00:00,123 ERROR x") !== null, true);
  assert.equal(lineTime("[29-Dec-2026 10:00:00 Europe/Prague] PHP Fatal error") !== null, true);
  assert.equal(lineTime("no time here"), null);
});

test("unknown env and several envs without default", async () => {
  const root = project({ logs: { envs: { a: { type: "files", path: "." }, b: { type: "files", path: "." } } } });
  assert.match((await capture(main, ["search", "--query", "x", "--project", root])).error.message, /choose one with --env/);
  assert.match((await capture(main, ["search", "--query", "x", "--env", "c", "--project", root])).error.message, /Unknown logs environment "c"/);
});
