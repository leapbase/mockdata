#!/usr/bin/env node
/**
 * Phase 2 orchestrator for the mockdata RSI loop (docs/rsi-loop-design.md).
 *
 * Runs one bounded loop run from a config file: grade baseline, run worker
 * commands in isolated git worktrees, grade nodes SEQUENTIALLY (Phase 1
 * lesson: parallel grading corrupts the performance category), select,
 * combine eligible nodes by cherry-pick, then re-grade finalists (baseline
 * included) repeatedly and rank by MEDIAN total — run 2 showed a single
 * perf-noisy grade can pick the wrong winner. Held-out is graded for every
 * finalist, not just the top node. Emits journal + report outside the repo.
 *
 * Safety: never pushes, never merges, never edits the grader/design/held-out
 * set. Refuses a workRoot (or held-out dir) inside the repo and a dirty base
 * checkout. Workers are arbitrary shell commands from config; this script
 * assumes no specific agent CLI.
 *
 * Usage:
 *   node scripts/rsi/orchestrator.mjs --config task.yaml [--dry-run]
 *                                     [--allow-dirty] [--run-id <id>]
 *                                     [--work-root <dir>]
 * Exit: 0 = run completed (promote or not; see verdict), 2 = config/safety
 * error, 1 = run aborted (wall clock / baseline failure).
 */
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const requireFromInputs = createRequire(join(ROOT, "packages", "inputs", "package.json"));
let parseYaml;
try {
  ({ parse: parseYaml } = requireFromInputs("yaml"));
} catch {
  console.error("Cannot resolve `yaml` via packages/inputs. Run `npm install` first.");
  process.exit(2);
}

// ---------------------------------------------------------------- args
const args = process.argv.slice(2);
const flag = (n) => args.includes(n);
const opt = (n, d = null) => {
  const i = args.indexOf(n);
  return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : d;
};
const CONFIG_PATH = opt("--config");
const DRY_RUN = flag("--dry-run");
const ALLOW_DIRTY = flag("--allow-dirty");
if (!CONFIG_PATH) {
  console.error("Usage: orchestrator.mjs --config <task.yaml|task.json> [--dry-run] [--allow-dirty] [--run-id <id>] [--work-root <dir>]");
  process.exit(2);
}

const die = (msg) => {
  console.error(`orchestrator: ${msg}`);
  process.exit(2);
};
const expandHome = (p) => (p === "~" ? homedir() : p.startsWith("~/") ? join(homedir(), p.slice(2)) : p);
const abs = (p) => resolve(expandHome(p));
const inside = (child, parent) => child === parent || child.startsWith(parent + sep);
const now = () => new Date().toISOString();
const round1 = (x) => Math.round(x * 10) / 10;

// ---------------------------------------------------------------- config
let raw;
try {
  raw = readFileSync(abs(CONFIG_PATH), "utf8");
} catch (e) {
  die(`cannot read config ${CONFIG_PATH}: ${e.message}`);
}
let cfg;
try {
  cfg = CONFIG_PATH.endsWith(".json") ? JSON.parse(raw) : parseYaml(raw);
} catch (e) {
  die(`config parse failed: ${e.message}`);
}
if (!cfg || typeof cfg !== "object") die("config must be a mapping");

const runId = opt("--run-id") || cfg.runId || `run-${new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19)}`;
if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(runId)) die(`invalid runId: ${runId}`);
const goal = cfg.goal || "(no goal stated)";
const baseRef = cfg.baseRef || "HEAD";
const budgets = {
  maxNodes: cfg.budgets?.maxNodes ?? 12,
  workerTimeoutMinutes: cfg.budgets?.workerTimeoutMinutes ?? 45,
  wallClockMinutes: cfg.budgets?.wallClockMinutes ?? 240,
  // Recorded only: a generic worker command's spend cannot be enforced here.
  usdCap: cfg.budgets?.usdCap ?? null,
};
const promotionMargin = cfg.promotionMargin ?? 2.0;
const regressionBar = cfg.regressionBar ?? 1.0;
// Performance is load-sensitive (identical code swung >3 category points in
// e2e testing); it gets a wider regression bar, and the promotion margin on
// total still guards against a real perf loss.
const performanceRegressionBar = cfg.performanceRegressionBar ?? 5.0;
// combineTop semantics: absent/null = combine ALL eligible nodes (run 2
// lesson: capping at 3 excluded an eligible node); 0 or 1 = combine off;
// N >= 2 = combine at most the top N eligible nodes by first grade.
const combineTop = cfg.combineTop === undefined ? null : cfg.combineTop;
if (combineTop !== null && (!Number.isInteger(combineTop) || combineTop < 0)) die(`combineTop must be null (all eligible), 0/1 (off), or an integer >= 2`);
const combineLabel = combineTop === null ? "all eligible" : combineTop > 1 ? `top ${combineTop}` : "off";
// Finalists (eligible nodes + combine) and the baseline are graded this many
// times in total (first grade counts) and ranked by median total.
const finalistRepeats = cfg.finalistRepeats ?? 3;
if (!Number.isInteger(finalistRepeats) || finalistRepeats < 1) die(`finalistRepeats must be an integer >= 1`);
const allowedPaths = cfg.allowedPaths ?? ["packages/core/src/**", "packages/core/test/**"];
const heldoutDir = cfg.heldoutDir ? abs(cfg.heldoutDir) : null;
const workRoot = abs(opt("--work-root") || cfg.workRoot || join(homedir(), "mockdata-rsi-runs", runId));
const graderArgs = cfg.graderArgs ?? []; // e.g. ["--seeds", "5"]
// Which grader to run (relative to each worktree) and how to build before
// grading. Defaults preserve the Phase 0-3 core loop; the infer loop sets
// graderScript: scripts/rsi/infer-grader.mjs and builds core+inputs.
const graderScript = cfg.graderScript ?? "scripts/rsi/grader.mjs";
if (typeof graderScript !== "string" || graderScript.startsWith("/") || graderScript.split("/").includes("..")) die(`graderScript must be a repo-relative path`);
const buildCommands = cfg.buildCommands ?? [["npx", "tsc", "-p", "packages/core"]];
if (!Array.isArray(buildCommands) || buildCommands.some((c) => !Array.isArray(c) || !c.length || c.some((x) => typeof x !== "string"))) die(`buildCommands must be an array of argv arrays`);

const nodes = (cfg.nodes ?? []).map((n, i) => {
  if (!n?.id || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(n.id)) die(`nodes[${i}].id missing/invalid`);
  const workerCommand = n.workerCommand || cfg.workerCommand;
  if (!workerCommand) die(`nodes[${i}] (${n.id}): no workerCommand (node or top-level)`);
  return { id: n.id, hypothesis: n.hypothesis || "", workerCommand };
});
if (!nodes.length) die("config has no nodes");
if (new Set(nodes.map((n) => n.id)).size !== nodes.length) die("duplicate node ids");
if (nodes.length > budgets.maxNodes) die(`${nodes.length} nodes exceeds budgets.maxNodes=${budgets.maxNodes}`);
if (inside(workRoot, ROOT)) die(`workRoot must be outside the repo: ${workRoot}`);
if (heldoutDir && inside(heldoutDir, ROOT)) die(`heldoutDir must be outside the repo (never committed): ${heldoutDir}`);
if (heldoutDir && !existsSync(heldoutDir)) die(`heldoutDir not found: ${heldoutDir}`);

// ---------------------------------------------------------------- git helpers
const git = (cwd, gitArgs, opts = {}) => {
  const r = spawnSync("git", gitArgs, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, ...opts });
  return { code: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
};
const baseShaRes = git(ROOT, ["rev-parse", "--verify", `${baseRef}^{commit}`]);
if (baseShaRes.code !== 0) die(`baseRef does not resolve: ${baseRef}`);
const baseSha = baseShaRes.stdout.trim();
const dirty = git(ROOT, ["status", "--porcelain"]).stdout.trim();

if (DRY_RUN) {
  console.log(`RSI orchestrator dry-run — nothing created, nothing graded`);
  console.log(`  goal:            ${goal}`);
  console.log(`  runId:           ${runId}`);
  console.log(`  base:            ${baseRef} @ ${baseSha.slice(0, 7)}${dirty ? "  (WARNING: base checkout dirty)" : ""}`);
  console.log(`  workRoot:        ${workRoot} (outside repo: ok)`);
  console.log(`  heldoutDir:      ${heldoutDir ?? "(none)"}`);
  console.log(`  budgets:         maxNodes=${budgets.maxNodes} workerTimeout=${budgets.workerTimeoutMinutes}m wallClock=${budgets.wallClockMinutes}m usdCap=${budgets.usdCap ?? "(none, recorded only)"}`);
  console.log(`  promotion:       margin >= +${promotionMargin}, category regression bar ${regressionBar} (performance ${performanceRegressionBar}), combineTop=${combineLabel}, finalistRepeats=${finalistRepeats} (median)`);
  console.log(`  allowedPaths:    ${allowedPaths.join(", ")}`);
  console.log(`  graderScript:    ${graderScript} (build: ${buildCommands.map((c) => c.join(" ")).join(" && ")})`);
  console.log(`  nodes (${nodes.length}):`);
  for (const n of nodes) {
    console.log(`    - ${n.id}: ${n.hypothesis}`);
    console.log(`        worktree ${join(workRoot, `node-${n.id}`)}  branch rsi/${runId}-${n.id}`);
    console.log(`        command: ${n.workerCommand}`);
  }
  console.log(`  plan: grade baseline -> run workers -> grade sequentially -> select -> combine (${combineLabel}) -> finalist repeat grading x${finalistRepeats} (median, baseline included) -> held-out (baseline+all finalists) -> verdict -> journal.jsonl + RUN-REPORT.md in workRoot`);
  process.exit(0);
}
if (dirty && !ALLOW_DIRTY) die("base checkout is dirty; commit/stash first (or --allow-dirty for orchestrator development)");

// ---------------------------------------------------------------- journal
mkdirSync(join(workRoot, "logs"), { recursive: true });
const journalPath = join(workRoot, "journal.jsonl");
const journal = (event, data = {}) => {
  appendFileSync(journalPath, JSON.stringify({ ts: now(), event, ...data }) + "\n");
};
const startedAt = Date.now();
const wallClockExceeded = () => (Date.now() - startedAt) / 60000 > budgets.wallClockMinutes;

// ---------------------------------------------------------------- worktrees
function makeWorktree(name, branch) {
  const dir = join(workRoot, name);
  if (existsSync(dir)) die(`worktree dir already exists (use a fresh runId/workRoot): ${dir}`);
  const existing = git(ROOT, ["rev-parse", "--verify", `refs/heads/${branch}`]);
  if (existing.code === 0) die(`branch already exists: ${branch} (use a fresh runId)`);
  const r = git(ROOT, ["worktree", "add", "-b", branch, dir, baseSha]);
  if (r.code !== 0) die(`git worktree add failed for ${name}: ${r.stderr.trim()}`);
  // Reuse the base checkout's installed deps; node_modules is gitignored.
  const nm = join(ROOT, "node_modules");
  if (existsSync(nm) && !existsSync(join(dir, "node_modules"))) {
    try { symlinkSync(nm, join(dir, "node_modules"), "junction"); } catch { /* worker/grader will surface it */ }
  }
  return dir;
}

function buildCore(dir) {
  for (const argv of buildCommands) {
    const r = spawnSync(argv[0], argv.slice(1), { cwd: dir, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    if ((r.status ?? 1) !== 0) return { code: r.status ?? 1, stderr: `${argv.join(" ")}: ${(r.stderr ?? "") + (r.stdout ?? "")}` };
  }
  return { code: 0, stderr: "" };
}

/** Grade a worktree sequentially. Returns parsed grader JSON or {error}. */
function grade(dir, { heldout = false } = {}) {
  const build = buildCore(dir);
  if (build.code !== 0) return { error: `build failed: ${build.stderr.slice(-2000)}`, gateFailures: 1, total: 0, categories: {} };
  const gArgs = [join(dir, graderScript), "--json", "--strict", ...graderArgs];
  if (heldout && heldoutDir) gArgs.push("--heldout", heldoutDir);
  const r = spawnSync(process.execPath, gArgs, { cwd: dir, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  try {
    const report = JSON.parse(r.stdout);
    return { ...report, graderExit: r.status ?? 1 };
  } catch {
    return { error: `grader output unparseable (exit ${r.status}): ${(r.stderr || r.stdout || "").slice(-2000)}`, gateFailures: 1, total: 0, categories: {} };
  }
}

// Glob match for allowedPaths: ** = any depth, * = within a segment.
const globToRegExp = (glob) =>
  new RegExp("^" + glob.split("**").map((part) =>
    part.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*"),
  ).join(".*") + "$");
const allowedRes = allowedPaths.map(globToRegExp);
const isAllowed = (p) => allowedRes.some((re) => re.test(p));

function diffPaths(dir) {
  const committed = git(dir, ["diff", "--name-only", `${baseSha}...HEAD`]).stdout.split("\n").filter(Boolean);
  const untracked = git(dir, ["status", "--porcelain"]).stdout.split("\n").filter(Boolean)
    .map((l) => l.slice(3).trim())
    .filter((p) => p && p !== "node_modules" && !p.startsWith("node_modules/"));
  return [...new Set([...committed, ...untracked])];
}
function diffStat(dir) {
  const r = git(dir, ["diff", "--shortstat", `${baseSha}...HEAD`]);
  return r.stdout.trim() || "(no committed diff)";
}

// ---------------------------------------------------------------- worker
const shellQuote = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
function runWorker(node, dir, branch) {
  const cmd = node.workerCommand
    .replaceAll("{id}", shellQuote(node.id))
    .replaceAll("{hypothesis}", shellQuote(node.hypothesis))
    .replaceAll("{worktree}", shellQuote(dir))
    .replaceAll("{baseRef}", shellQuote(baseRef))
    .replaceAll("{branch}", shellQuote(branch));
  const logPath = join(workRoot, "logs", `${node.id}.log`);
  return new Promise((resolvePromise) => {
    const t0 = Date.now();
    const child = spawn("sh", ["-c", cmd], {
      cwd: dir,
      detached: true, // own process group so timeout kills the whole tree
      env: {
        ...process.env,
        RSI_NODE_ID: node.id,
        RSI_HYPOTHESIS: node.hypothesis,
        RSI_WORKTREE: dir,
        RSI_BASE_REF: baseRef,
        RSI_BASE_SHA: baseSha,
        RSI_BRANCH: branch,
        RSI_RUN_ID: runId,
        RSI_GOAL: goal,
        // Held-out location is deliberately NOT passed to workers.
      },
    });
    let out = "";
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { out += d; });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try { process.kill(-child.pid, "SIGTERM"); } catch { /* already gone */ }
      setTimeout(() => { try { process.kill(-child.pid, "SIGKILL"); } catch { /* already gone */ } }, 10000).unref();
    }, budgets.workerTimeoutMinutes * 60000);
    child.on("error", (e) => {
      clearTimeout(timer);
      writeFileSync(logPath, out + `\n[orchestrator] spawn error: ${e.message}\n`);
      resolvePromise({ exitCode: 1, timedOut, durationMs: Date.now() - t0, logPath });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      writeFileSync(logPath, out);
      resolvePromise({ exitCode: timedOut ? 124 : (code ?? 1), timedOut, durationMs: Date.now() - t0, logPath });
    });
  });
}

/** Commit any worker changes left uncommitted (excluding node_modules). */
function commitLeftovers(dir, node) {
  const status = git(dir, ["status", "--porcelain"]).stdout.split("\n").filter(Boolean)
    .filter((l) => !l.slice(3).trim().startsWith("node_modules"));
  if (!status.length) return false;
  git(dir, ["add", "-A", "--", ".", ":(exclude)node_modules"]);
  const r = git(dir, ["-c", "user.name=rsi-orchestrator", "-c", "user.email=rsi-orchestrator@localhost",
    "commit", "-m", `rsi node ${node.id}: ${node.hypothesis || "worker changes"}`]);
  return r.code === 0;
}

// ---------------------------------------------------------------- run
journal("run_start", { runId, goal, baseRef, baseSha, graderScript, buildCommands, budgets, promotionMargin, regressionBar, performanceRegressionBar, combineTop, finalistRepeats, allowedPaths, heldout: !!heldoutDir, nodes: nodes.map((n) => n.id) });
console.log(`RSI run ${runId}: ${goal}`);
console.log(`base ${baseRef} @ ${baseSha.slice(0, 7)}; workRoot ${workRoot}`);

const baselineDir = makeWorktree("baseline", `rsi/${runId}-baseline`);
const baseline = grade(baselineDir);
journal("baseline_grade", { total: baseline.total, categories: baseline.categories, gateFailures: baseline.gateFailures, error: baseline.error ?? null });
console.log(`baseline: total ${baseline.total}, gates ${baseline.gateFailures}`);
if (baseline.error || baseline.gateFailures > 0) {
  journal("run_abort", { reason: "baseline gate failure" });
  console.error("Baseline has gate failures; aborting run (fix base first).");
  process.exit(1);
}

const results = [];
for (const node of nodes) {
  if (wallClockExceeded()) {
    journal("node_skipped", { id: node.id, reason: "wall clock budget exceeded" });
    results.push({ ...node, skipped: true, verdict: "skipped: wall clock" });
    continue;
  }
  const branch = `rsi/${runId}-${node.id}`;
  const dir = makeWorktree(`node-${node.id}`, branch);
  journal("node_start", { id: node.id, hypothesis: node.hypothesis, branch, worktree: dir });
  console.log(`node ${node.id}: ${node.hypothesis}`);
  const run = await runWorker(node, dir, branch);
  const autoCommitted = commitLeftovers(dir, node);
  const paths = diffPaths(dir);
  const violations = paths.filter((p) => !isAllowed(p));
  journal("node_finish", { id: node.id, exitCode: run.exitCode, timedOut: run.timedOut, durationMs: run.durationMs, autoCommitted, diffPaths: paths, violations, log: run.logPath });
  console.log(`  worker exit ${run.exitCode}${run.timedOut ? " (timeout)" : ""} in ${Math.round(run.durationMs / 1000)}s; diff ${paths.length} file(s)${violations.length ? `; ALLOWED-PATH VIOLATIONS: ${violations.join(", ")}` : ""}`);
  results.push({ ...node, branch, dir, ...run, paths, violations, diffStat: diffStat(dir) });
}

// Grade sequentially — never in parallel (perf category validity).
for (const r of results) {
  if (r.skipped) continue;
  if (wallClockExceeded()) {
    journal("node_grade_skipped", { id: r.id, reason: "wall clock budget exceeded" });
    r.verdict = "not graded: wall clock";
    continue;
  }
  r.grade = grade(r.dir);
  journal("node_grade", { id: r.id, total: r.grade.total, categories: r.grade.categories, gateFailures: r.grade.gateFailures, error: r.grade.error ?? null });
  console.log(`  grade ${r.id}: total ${r.grade.total} (Δ ${round1(r.grade.total - baseline.total)}), gates ${r.grade.gateFailures}`);
}

// ---------------------------------------------------------------- selection
const CATEGORIES = Object.keys(baseline.categories);
const median = (xs) => {
  const sorted = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};
/** Collapse repeat grades into a median grade; any gate failure/error sticks. */
function medianGrade(grades) {
  const categories = {};
  for (const c of CATEGORIES) categories[c] = round1(median(grades.map((g) => g.categories?.[c] ?? 0)));
  return {
    total: round1(median(grades.map((g) => g.total))),
    categories,
    gateFailures: grades.reduce((sum, g) => sum + (g.gateFailures ?? 0), 0),
    error: grades.find((g) => g.error)?.error ?? null,
    repeats: grades.map((g) => g.total),
  };
}
function eligibility(r, gradeObj = r.grade, baselineGrade = baseline) {
  if (r.skipped || !gradeObj) return { ok: false, reason: r.verdict || "not graded" };
  if (gradeObj.error) return { ok: false, reason: `grade error: ${String(gradeObj.error).slice(0, 120)}` };
  if (gradeObj.gateFailures > 0) return { ok: false, reason: `${gradeObj.gateFailures} gate failure(s)` };
  if (r.violations?.length) return { ok: false, reason: `allowed-path violations: ${r.violations.join(", ")}` };
  const regressed = CATEGORIES.filter((c) => (gradeObj.categories[c] ?? 0) < (baselineGrade.categories[c] ?? 0) - (c === "performance" ? performanceRegressionBar : regressionBar));
  if (regressed.length) return { ok: false, reason: `category regression >${regressionBar}: ${regressed.join(", ")}` };
  return { ok: true };
}
for (const r of results) {
  const e = eligibility(r);
  r.eligible = e.ok;
  if (!r.verdict) r.verdict = e.ok ? "eligible" : `excluded: ${e.reason}`;
}
const ranked = results.filter((r) => r.eligible).sort((a, b) => b.grade.total - a.grade.total);
journal("selection", { ranked: ranked.map((r) => ({ id: r.id, total: r.grade.total })), excluded: results.filter((r) => !r.eligible).map((r) => ({ id: r.id, verdict: r.verdict })) });

// ---------------------------------------------------------------- combine
let combine = null;
if ((combineTop === null || combineTop > 1) && ranked.length >= 2 && !wallClockExceeded()) {
  const top = combineTop === null ? [...ranked] : ranked.slice(0, Math.min(combineTop, ranked.length));
  const branch = `rsi/${runId}-combine`;
  const dir = makeWorktree("combine", branch);
  let conflict = null;
  for (const r of top) {
    const commits = git(r.dir, ["rev-list", "--reverse", `${baseSha}..HEAD`]).stdout.split("\n").filter(Boolean);
    for (const sha of commits) {
      const cp = git(dir, ["-c", "user.name=rsi-orchestrator", "-c", "user.email=rsi-orchestrator@localhost", "cherry-pick", sha]);
      if (cp.code !== 0) {
        conflict = `cherry-pick ${sha.slice(0, 7)} from node ${r.id} conflicted`;
        git(dir, ["cherry-pick", "--abort"]);
        break;
      }
    }
    if (conflict) break;
  }
  combine = { id: "combine", hypothesis: `Combine ${top.map((r) => r.id).join("+")}`, branch, dir, violations: [] };
  if (conflict) {
    combine.verdict = `combine failed: ${conflict} (not forced)`;
    journal("combine_conflict", { of: top.map((r) => r.id), conflict });
    console.log(`combine: ${conflict}; not forced`);
  } else {
    combine.paths = diffPaths(dir);
    combine.violations = combine.paths.filter((p) => !isAllowed(p));
    combine.diffStat = diffStat(dir);
    combine.grade = grade(dir);
    const e = eligibility(combine);
    combine.eligible = e.ok;
    combine.verdict = e.ok ? "eligible" : `excluded: ${e.reason}`;
    journal("combine_grade", { of: top.map((r) => r.id), total: combine.grade.total, categories: combine.grade.categories, gateFailures: combine.grade.gateFailures, verdict: combine.verdict });
    console.log(`combine (${top.map((r) => r.id).join("+")}): total ${combine.grade.total} (Δ ${round1(combine.grade.total - baseline.total)}), gates ${combine.grade.gateFailures}`);
    results.push(combine);
  }
}

// ------------------------------------------------------- finalist repeats
// Run 2 lesson: a single total including noisy perf picked the wrong winner
// (combine 97.4 in-run vs 98.0/97.8 re-graded) and held-out only saw that
// pick. Finalists = eligible nodes + eligible combine; baseline and every
// finalist are graded finalistRepeats times total (first grade counts),
// round-robin so load drift hits everyone, ranked by median total.
const finalists = results.filter((r) => r.eligible && r.grade);
let baselineMedian = medianGrade([baseline]);
if (finalists.length && finalistRepeats > 1 && !wallClockExceeded()) {
  const baselineGrades = [baseline];
  for (const r of finalists) r.grades = [r.grade];
  for (let round = 2; round <= finalistRepeats; round++) {
    if (wallClockExceeded()) {
      journal("finalist_repeat_skipped", { round, reason: "wall clock budget exceeded" });
      break;
    }
    baselineGrades.push(grade(baselineDir));
    journal("baseline_repeat_grade", { round, total: baselineGrades.at(-1).total, gateFailures: baselineGrades.at(-1).gateFailures });
    for (const r of finalists) {
      const g = grade(r.dir);
      r.grades.push(g);
      journal("finalist_repeat_grade", { id: r.id, round, total: g.total, categories: g.categories, gateFailures: g.gateFailures, error: g.error ?? null });
      console.log(`  repeat ${round}/${finalistRepeats} ${r.id}: total ${g.total}, gates ${g.gateFailures}`);
    }
  }
  baselineMedian = medianGrade(baselineGrades);
  for (const r of finalists) {
    r.firstGrade = r.grade;
    r.grade = medianGrade(r.grades);
    const e = eligibility(r, r.grade, baselineMedian);
    r.eligible = e.ok;
    r.verdict = e.ok ? "eligible (finalist, median)" : `excluded (median): ${e.reason}`;
  }
  console.log(`baseline median of ${baselineGrades.length}: ${baselineMedian.total} (repeats ${baselineMedian.repeats.join("/")})`);
  for (const r of finalists) console.log(`  median ${r.id}: ${r.grade.total} (repeats ${r.grade.repeats.join("/")}) — ${r.verdict}`);
} else {
  for (const r of finalists) { r.grades = [r.grade]; r.grade = medianGrade(r.grades); }
}
const finalRanked = finalists.filter((r) => r.eligible).sort((a, b) => b.grade.total - a.grade.total);
journal("finalist_selection", {
  finalistRepeats,
  baselineMedian: baselineMedian.total, baselineRepeats: baselineMedian.repeats,
  ranked: finalRanked.map((r) => ({ id: r.id, medianTotal: r.grade.total, repeats: r.grade.repeats })),
  excluded: finalists.filter((r) => !r.eligible).map((r) => ({ id: r.id, verdict: r.verdict })),
});

// ---------------------------------------------------------------- verdict
const topCandidate = finalRanked[0] ?? null;
let heldoutBaseline = null;
if (heldoutDir && finalRanked.length && !wallClockExceeded()) {
  const baselineHeldoutGrades = [];
  for (let round = 1; round <= finalistRepeats; round++) {
    baselineHeldoutGrades.push(grade(baselineDir, { heldout: true }));
    for (const r of finalRanked) {
      (r.heldoutGrades ??= []).push(grade(r.dir, { heldout: true }));
    }
    if (wallClockExceeded()) break;
  }
  heldoutBaseline = medianGrade(baselineHeldoutGrades);
  journal("heldout_grade", { id: "baseline", medianTotal: heldoutBaseline.total, repeats: heldoutBaseline.repeats, gateFailures: heldoutBaseline.gateFailures });
  for (const r of finalRanked) {
    r.heldoutGrade = medianGrade(r.heldoutGrades);
    journal("heldout_grade", { id: r.id, medianTotal: r.heldoutGrade.total, repeats: r.heldoutGrade.repeats, gateFailures: r.heldoutGrade.gateFailures, delta: round1(r.heldoutGrade.total - heldoutBaseline.total) });
    console.log(`held-out median ${r.id}: ${r.heldoutGrade.total} (repeats ${r.heldoutGrade.repeats.join("/")}, Δ ${round1(r.heldoutGrade.total - heldoutBaseline.total)})`);
  }
  console.log(`held-out baseline median: ${heldoutBaseline.total} (repeats ${heldoutBaseline.repeats.join("/")})`);
}
const heldoutTop = topCandidate?.heldoutGrade ?? null;
const publicDelta = topCandidate ? round1(topCandidate.grade.total - baselineMedian.total) : null;
const heldoutDelta = heldoutTop && heldoutBaseline ? round1(heldoutTop.total - heldoutBaseline.total) : null;
const promote = !!topCandidate && publicDelta >= promotionMargin &&
  (!heldoutDir || (heldoutDelta !== null && heldoutDelta >= promotionMargin && heldoutTop.gateFailures === 0));
const signed = (x) => (x >= 0 ? `+${x}` : `${x}`);
const verdict = !topCandidate
  ? "NO PROMOTION: no eligible finalist"
  : promote
    ? `PROMOTE: ${topCandidate.id} ${signed(publicDelta)} public median${heldoutDelta !== null ? `, ${signed(heldoutDelta)} held-out median` : ""} (margin ${promotionMargin}); branch ${topCandidate.branch} ready for human PR review — orchestrator does not push/merge`
    : `NO PROMOTION: best ${topCandidate.id} ${signed(publicDelta)} public median${heldoutDelta !== null ? `, ${signed(heldoutDelta)} held-out median` : heldoutDir ? ", held-out not graded" : ""} vs margin ${promotionMargin}`;
journal("verdict", { promote, topId: topCandidate?.id ?? null, publicDelta, heldoutDelta, verdict });
console.log(verdict);

// ---------------------------------------------------------------- report
const catCells = (g) => CATEGORIES.map((c) => (g?.categories?.[c] !== undefined ? round1(g.categories[c]) : "-")).join(" | ");
const report = [
  `# mockdata RSI run ${runId}`,
  ``,
  `Date: ${now()}. Goal: ${goal}`,
  `Base: ${baseRef} @ ${baseSha.slice(0, 7)}. Budgets: maxNodes=${budgets.maxNodes}, workerTimeout=${budgets.workerTimeoutMinutes}m, wallClock=${budgets.wallClockMinutes}m, usdCap=${budgets.usdCap ?? "(none)"} (recorded only).`,
  `Promotion margin: +${promotionMargin}; regression bar: ${regressionBar} (performance ${performanceRegressionBar}); combineTop: ${combineLabel}; finalistRepeats: ${finalistRepeats} (median totals; baseline gets the same median treatment); held-out: ${heldoutDir ? "yes (external, withheld from workers by env omission — not a sandbox; graded for baseline + every finalist)" : "no"}.`,
  ``,
  `## Baseline`,
  ``,
  `Public median total **${baselineMedian.total}** (repeats ${baselineMedian.repeats.join("/")}; ${CATEGORIES.map((c) => `${c} ${round1(baselineMedian.categories[c])}`).join(", ")}), gates ${baselineMedian.gateFailures}.` +
    (heldoutBaseline ? ` Held-out median total **${heldoutBaseline.total}** (repeats ${heldoutBaseline.repeats.join("/")}), gates ${heldoutBaseline.gateFailures}.` : ""),
  ``,
  `## Nodes (graded sequentially; finalist totals are medians of repeats)`,
  ``,
  `| id | hypothesis | median total | repeats | Δ vs baseline median | held-out median (Δ) | ${CATEGORIES.join(" | ")} | gates | diff | verdict |`,
  `|---|---|---:|---|---:|---|${CATEGORIES.map(() => "---:").join("|")}|---:|---|---|`,
  ...results.map((r) => `| ${r.id} | ${String(r.hypothesis).replace(/\|/g, "\\|")} | ${r.grade ? r.grade.total : "-"} | ${r.grade?.repeats ? r.grade.repeats.join("/") : "-"} | ${r.grade ? round1(r.grade.total - baselineMedian.total) : "-"} | ${r.heldoutGrade ? `${r.heldoutGrade.total} (${round1(r.heldoutGrade.total - heldoutBaseline.total)})` : "-"} | ${catCells(r.grade)} | ${r.grade ? r.grade.gateFailures : "-"} | ${r.diffStat ?? "-"} | ${r.verdict ?? ""} |`),
  ``,
  `## Verdict`,
  ``,
  `**${verdict}**`,
  ``,
  `Journal: journal.jsonl beside this report. Worker logs: logs/. Worktrees and branches rsi/${runId}-* are left in place for inspection; nothing was pushed or merged.`,
  ``,
].join("\n");
writeFileSync(join(workRoot, "RUN-REPORT.md"), report);
journal("run_finish", { durationMs: Date.now() - startedAt, report: join(workRoot, "RUN-REPORT.md") });
console.log(`report: ${join(workRoot, "RUN-REPORT.md")}`);
console.log(`journal: ${journalPath}`);
