// Backend "sentry": Sentry REST API (sentry.io or self-hosted).
//   { "type": "sentry", "url": "https://sentry.io", "org": "acme", "project": "backend",
//     "environment": "production", "token_env": "SENTRY_AUTH_TOKEN" }
// The token needs the scopes event:read, project:read and org:read.
import { fail, secret, truncate } from "../common.mjs";

const MAX_PAGES = 5;

export function client(env, vars, fetchImpl = globalThis.fetch) {
  for (const k of ["org", "project"]) if (!env[k]) fail(`Logs environment "${env.name}" (sentry) needs "${k}".`);
  const base = String(env.url || "https://sentry.io").replace(/\/+$/, "");
  const token = secret(vars, env.token_env || "SENTRY_AUTH_TOKEN", `Sentry token for logs environment "${env.name}"`);

  async function get(path, params = {}, { allow404 = false } = {}) {
    const url = new URL(base + path);
    for (const [k, v] of Object.entries(params)) {
      if (v === undefined || v === null || v === "") continue;
      for (const one of [].concat(v)) url.searchParams.append(k, one);
    }
    let res;
    try {
      res = await fetchImpl(url, { headers: { Authorization: `Bearer ${token}`, Accept: "application/json" } });
    } catch (e) {
      fail(`Sentry ${base} is not reachable: ${e.cause?.code || e.message}`);
    }
    if (res.status === 404 && allow404) return { data: null, link: null };
    if (res.status === 401) fail(`Sentry refused the token (401). Check ${env.token_env || "SENTRY_AUTH_TOKEN"}.`);
    if (res.status === 403) fail(`The Sentry token has no access to ${path} (403): it needs event:read, project:read and org:read.`);
    if (res.status === 404) fail(`Sentry has no ${path} (404): check org "${env.org}", project "${env.project}" or the issue id.`);
    if (!res.ok) fail(`Sentry answered ${res.status} for ${path}: ${truncate(await res.text(), 300)}`);
    return { data: await res.json(), link: res.headers.get("link") };
  }

  function nextCursor(link) {
    if (!link) return null;
    for (const part of link.split(",")) {
      if (/rel="next"/.test(part) && /results="true"/.test(part)) return part.match(/cursor="([^"]+)"/)?.[1] || null;
    }
    return null;
  }

  return { base, get, nextCursor };
}

function mapIssue(i) {
  return {
    id: i.id, shortId: i.shortId, title: truncate(i.title, 300), culprit: truncate(i.culprit, 200),
    level: i.level, status: i.status, count: Number(i.count), users: i.userCount,
    firstSeen: Date.parse(i.firstSeen), lastSeen: Date.parse(i.lastSeen), url: i.permalink,
  };
}

async function listIssues(api, env, { query, period, sinceMs, limit, sort = "date" }) {
  const out = [];
  let cursor;
  for (let page = 0; page < MAX_PAGES && out.length < limit; page++) {
    const { data, link } = await api.get(`/api/0/projects/${env.org}/${env.project}/issues/`, {
      query: query || "", statsPeriod: period, environment: env.environment, sort,
      limit: Math.min(100, limit - out.length), cursor,
    });
    out.push(...data.map(mapIssue));
    cursor = api.nextCursor(link);
    if (!cursor) break;
  }
  // statsPeriod does not reliably filter by the last occurrence: filter here too.
  return out.filter((i) => !sinceMs || i.lastSeen >= sinceMs).slice(0, limit);
}

export async function search(env, vars, { query, period, sinceMs, limit = 20 }, fetchImpl) {
  const api = client(env, vars, fetchImpl);
  const results = await listIssues(api, env, { query, period, sinceMs, limit });
  return { backend: "sentry", env: env.name, query, results };
}

async function resolveIssue(api, env, issue) {
  if (/^\d+$/.test(String(issue))) return String(issue);
  const { data } = await api.get(`/api/0/organizations/${env.org}/shortids/${encodeURIComponent(issue)}/`);
  return String(data.groupId || data.group?.id);
}

async function getIssue(api, env, id) {
  const { data } = await api.get(`/api/0/organizations/${env.org}/issues/${id}/`, {}, { allow404: true });
  return data || (await api.get(`/api/0/issues/${id}/`)).data; // older self-hosted versions
}

async function latestEvent(api, env, id) {
  const { data } = await api.get(`/api/0/organizations/${env.org}/issues/${id}/events/latest/`, {}, { allow404: true });
  return data || (await api.get(`/api/0/issues/${id}/events/latest/`)).data;
}

/** The parts of an event that tell what failed and for which records. No personal data beyond user id. */
export function summarizeEvent(ev) {
  if (!ev) return null;
  const entries = ev.entries || [];
  const exc = entries.find((e) => e.type === "exception")?.data?.values || [];
  const req = entries.find((e) => e.type === "request")?.data;
  const exceptions = exc.map((x) => {
    const frames = x.stacktrace?.frames || [];
    const inApp = frames.filter((f) => f.inApp);
    return {
      type: x.type, value: truncate(x.value, 1000),
      frames: (inApp.length ? inApp : frames).slice(-15).reverse().map((f) => ({
        file: f.filename || f.absPath || f.module, line: f.lineNo, function: f.function,
        code: f.context?.find((c) => c[0] === f.lineNo)?.[1]?.trim(),
      })),
    };
  });
  const user = ev.user ? Object.fromEntries(Object.entries({ id: ev.user.id, username: ev.user.username }).filter(([, v]) => v)) : null;
  return {
    eventId: ev.eventID || ev.id, time: Date.parse(ev.dateCreated || ev.dateReceived),
    message: truncate(ev.message || ev.title, 2000), exceptions,
    tags: Object.fromEntries((ev.tags || []).map((t) => [t.key, t.value])),
    user: user && Object.keys(user).length ? user : null,
    request: req ? { method: req.method, url: req.url } : null,
  };
}

export async function detail(env, vars, { issue }, fetchImpl) {
  if (!issue) fail("detail needs --issue (numeric id or short id like PROJ-12).");
  const api = client(env, vars, fetchImpl);
  const id = await resolveIssue(api, env, issue);
  const [i, ev] = await Promise.all([getIssue(api, env, id), latestEvent(api, env, id)]);
  return { backend: "sentry", env: env.name, issue: mapIssue(i), latestEvent: summarizeEvent(ev) };
}

export async function stats(env, vars, { issue, query, period, sinceMs }, fetchImpl) {
  const api = client(env, vars, fetchImpl);
  if (issue) {
    const i = mapIssue(await getIssue(api, env, await resolveIssue(api, env, issue)));
    return { backend: "sentry", env: env.name, issue: i.shortId, count: i.count, users: i.users, firstSeen: i.firstSeen, lastSeen: i.lastSeen, status: i.status };
  }
  if (!query) fail("stats needs --issue or --query.");
  const issues = await listIssues(api, env, { query, period, sinceMs, limit: MAX_PAGES * 100 });
  return {
    backend: "sentry", env: env.name, query, issues: issues.length,
    count: issues.reduce((s, i) => s + i.count, 0),
    firstSeen: issues.length ? Math.min(...issues.map((i) => i.firstSeen)) : null,
    lastSeen: issues.length ? Math.max(...issues.map((i) => i.lastSeen)) : null,
    byIssue: issues.map((i) => ({ shortId: i.shortId, count: i.count, lastSeen: i.lastSeen, title: i.title })),
  };
}

export async function check(env, vars, fetchImpl) {
  const api = client(env, vars, fetchImpl);
  const { data } = await api.get(`/api/0/projects/${env.org}/${env.project}/`);
  return { ok: true, backend: "sentry", env: env.name, detail: `project ${data.slug || env.project} in ${env.org} at ${api.base}` };
}
