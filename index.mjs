// MinuteTab drop-in step (C13, C14). Zero dependencies: Node 24 built-ins only.
// select: computes changed paths with git, asks MinuteTab which tests to run, writes outputs `skip` and `targets`.
// report: reads JUnit XML, sends test outcomes, fails the job only for failures that aren't quarantined.
// MinuteTab is never in the way: any error or a reply slower than 10 s falls back to "run all" / "fail on any failure".
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const input = (name, def = "") => process.env[`INPUT_${name.replace(/ /g, "_").toUpperCase()}`]?.trim() || def;
const out = (k, v) => process.env.GITHUB_OUTPUT && appendFileSync(process.env.GITHUB_OUTPUT, `${k}=${v}\n`);
const env = (k, v) => process.env.GITHUB_ENV && appendFileSync(process.env.GITHUB_ENV, `${k}=${v}\n`);
const summary = (md) => process.env.GITHUB_STEP_SUMMARY && appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${md}\n`);
const log = (m) => console.log(`[minutetab] ${m}`);
const git = (...args) => execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();

export function parseMapping(text) {
  // Tiny YAML subset: "map:" then "- paths: <globs>" and "tests: <targets>" pairs.
  const rules = [];
  let cur = null;
  for (const raw of text.split("\n")) {
    const line = raw.replace(/#.*$/, "").trimEnd();
    const m = /^\s*-?\s*(paths|tests):\s*(.+)$/.exec(line);
    if (!m) continue;
    const [, k, v] = m;
    if (/^\s*-/.test(line) || !cur) {
      cur = {};
      rules.push(cur);
    }
    cur[k] = v.replace(/^["']|["']$/g, "").trim();
  }
  return rules.filter((r) => r.paths && r.tests);
}

export function parseJUnit(xml) {
  const tests = [];
  const re = /<testcase\b([^>]*?)(\/>|>([\s\S]*?)<\/testcase>)/g;
  for (let m = re.exec(xml); m; m = re.exec(xml)) {
    const attrs = m[1];
    const name = /\bname="([^"]*)"/.exec(attrs)?.[1] ?? "";
    const cls = /\bclassname="([^"]*)"/.exec(attrs)?.[1] ?? /\bfile="([^"]*)"/.exec(attrs)?.[1] ?? "";
    const body = m[3] ?? "";
    if (/<skipped\b/.test(body)) continue;
    const failed = /<(failure|error)\b/.test(body);
    tests.push({ key: cls ? `${cls}::${name}` : name, passed: !failed });
  }
  return tests;
}

// Glob to RegExp: a double star followed by a slash matches zero or more folders; a double star matches anything; a single star matches anything but a slash.
export function globToRegExp(pattern) {
  let re = "";
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === "*" && pattern[i + 1] === "*") {
      if (pattern[i + 2] === "/") {
        re += "(?:.*/)?";
        i += 2;
      } else {
        re += ".*";
        i += 1;
      }
    } else if (ch === "*") re += "[^/]*";
    else if (ch === "?") re += "[^/]";
    else re += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}

function findFiles(pattern, dir = process.cwd()) {
  const re = globToRegExp(pattern);
  const outFiles = [];
  const walk = (d, depth) => {
    if (depth > 8) return;
    for (const e of readdirSync(d)) {
      if (e === "node_modules" || e === ".git") continue;
      const p = join(d, e);
      const st = statSync(p);
      if (st.isDirectory()) walk(p, depth + 1);
      else if (re.test(relative(dir, p))) outFiles.push(p);
    }
  };
  walk(dir, 0);
  return outFiles;
}

async function oidcToken(audience) {
  const url = process.env.ACTIONS_ID_TOKEN_REQUEST_URL;
  const tok = process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
  if (!url || !tok) throw new Error("No OIDC token: add `permissions: id-token: write` to this job.");
  const r = await fetch(`${url}&audience=${encodeURIComponent(audience)}`, { headers: { authorization: `Bearer ${tok}` } });
  if (!r.ok) throw new Error(`OIDC token request failed (${r.status})`);
  return (await r.json()).value;
}

async function call(path, body) {
  const api = input("api-url", "https://minutetab.app");
  const token = await oidcToken(api);
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), 10_000);
  try {
    const r = await fetch(`${api}${path}`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify(body), signal: ctl.signal });
    if (!r.ok) throw new Error(`MinuteTab answered ${r.status}`);
    return await r.json();
  } finally {
    clearTimeout(t);
  }
}

function changedPaths() {
  const event = process.env.GITHUB_EVENT_PATH && existsSync(process.env.GITHUB_EVENT_PATH) ? JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8")) : {};
  let base = "";
  if (process.env.GITHUB_BASE_REF) base = `origin/${process.env.GITHUB_BASE_REF}`;
  else if (event.before && !/^0+$/.test(event.before)) base = event.before;
  else base = `origin/${event.repository?.default_branch ?? "main"}`;
  try {
    return git("diff", "--name-only", `${base}...HEAD`).split("\n").filter(Boolean);
  } catch {
    try {
      return git("diff", "--name-only", "HEAD~1", "HEAD").split("\n").filter(Boolean);
    } catch {
      return [];
    }
  }
}

async function select() {
  env("AGENTTAB_SELECT_AT", String(Date.now()));
  // .github/minutetab.yml; the pre-rename .github/agenttab.yml still works (ADR 006).
  const mapFile = input("mapping", "") || (existsSync(".github/minutetab.yml") ? ".github/minutetab.yml" : ".github/agenttab.yml");
  const mapping = existsSync(mapFile) ? parseMapping(readFileSync(mapFile, "utf8")) : [];
  const paths = changedPaths();
  try {
    const r = await call("/api/action/select", { changedPaths: paths, mapping, job: process.env.GITHUB_JOB ?? "" });
    out("skip", r.skip ? "true" : "false");
    out("targets", r.targets || "all");
    log(`${r.skip ? "Skipping tests" : `Targets: ${r.targets}`} (${r.reason}).`);
    summary(`**MinuteTab:** ${r.skip ? "tests skipped" : `running ${r.targets === "all" ? "all tests" : r.targets}`} (${r.reason}).`);
  } catch (e) {
    out("skip", "false");
    out("targets", "all");
    log(`Running all tests: ${e.message}`);
  }
}

async function report() {
  const files = findFiles(input("junit", "**/junit*.xml"));
  const tests = files.flatMap((f) => parseJUnit(readFileSync(f, "utf8")));
  const startedAt = Number(process.env.AGENTTAB_SELECT_AT || 0);
  const failedLocally = tests.filter((t) => !t.passed).map((t) => t.key);
  const outcome = input("outcome", "");
  let treeId = "";
  try {
    treeId = git("rev-parse", "HEAD^{tree}");
  } catch {}
  if (!tests.length) {
    log(`No JUnit results found for ${input("junit")}.`);
    if (outcome === "failure") process.exitCode = 1;
    return;
  }
  try {
    const r = await call("/api/action/report", { treeId: treeId || "unknown", job: process.env.GITHUB_JOB ?? "", durationMs: startedAt ? Date.now() - startedAt : undefined, tests });
    const lines = [`### MinuteTab test report`, `${tests.length} tests ran. ${failedLocally.length} failed${r.quarantinedFailures.length ? `, ${r.quarantinedFailures.length} of them quarantined` : ""}.`];
    for (const q of r.quarantinedFailures) lines.push(`- quarantined: \`${q}\``);
    for (const f of r.failed) lines.push(`- failed: \`${f}\``);
    summary(lines.join("\n"));
    if (!r.pass) {
      log(`${r.failed.length} test(s) failed.`);
      process.exitCode = 1;
    } else if (failedLocally.length) log("Only quarantined tests failed: the build passes.");
  } catch (e) {
    log(`MinuteTab unreachable (${e.message}): failing on any test failure.`);
    if (failedLocally.length || outcome === "failure") process.exitCode = 1;
  }
}

const mode = input("mode");
if (import.meta.url === `file://${process.argv[1]}`) {
  if (mode === "select") await select();
  else if (mode === "report") await report();
  else {
    console.error("[minutetab] mode must be select or report");
    process.exitCode = 1;
  }
}
