import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setWriter } from "../lib/common.mjs";

/** A temporary project with .sdlc/tools.json (and optional .sdlc/.env). Returns its root. */
export function project(config, envFile) {
  const root = mkdtempSync(join(tmpdir(), "sdlc-tools-"));
  mkdirSync(join(root, ".sdlc"));
  writeFileSync(join(root, ".sdlc", "tools.json"), JSON.stringify(config));
  if (envFile) writeFileSync(join(root, ".sdlc", ".env"), envFile);
  return root;
}

/** Run a CLI main and capture what it prints. */
export async function capture(main, argv, opts) {
  const out = [];
  const prev = setWriter((s) => out.push(String(s)));
  const prevExit = process.exitCode;
  let error;
  try { await main(argv, opts); } catch (x) { error = x; } finally { setWriter(prev); }
  const exitCode = process.exitCode;
  process.exitCode = prevExit;
  return { out: out.join(""), error, exitCode };
}
