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
 * Hardening (2026-12-13): --resume reconstructs state from journal.jsonl +
 * config.snapshot.json in the workRoot (completed baseline/nodes/grades are
 * never redone; a node killed mid-worker is marked interrupted, its partial
 * worktree/branch discarded, and the worker re-run fresh — partial commits
 * are never silently treated as complete). Workers may run in parallel
 * (workerParallelism, default 1, capped 4) but ALL grading stays strictly
 * sequential. Combine tries several cherry-pick orderings before giving up
 * and emits a coordinator-assembly handoff on total conflict.
 *
 * Usage:
 *   node scripts/rsi/orchestrator.mjs --config task.yaml [--dry-run]
 *                                     [--allow-dirty] [--run-id <id>]
 *                                     [--work-root <dir>]
 *   node scripts/rsi/orchestrator.mjs --resume (--work-root <dir> | --run-id <id> | --config task.yaml)
 * Exit: 0 = run completed (promote or not; see verdict), 2 = config/safety
 * error, 1 = run aborted (wall clock / baseline failure).
 */
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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
const RESUME = flag("--resume");
if (!CONFIG_PATH && !RESUME) {
  console.error("Usage: orchestrator.mjs --config <task.yaml|task.json> [--dry-run] [--allow-dirty] [--run-id <id>] [--work-root <dir>]");
  console.error("       orchestrator.mjs --resume (--work-root <dir> | --run-id <id> | --config <task.yaml>)");
  process.exit(2);
}
if (RESUME && DRY_RUN) {
  console.error("orchestrator: --resume with --dry-run is not supported");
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
// On --resume the config snapshot in the workRoot is authoritative (the
// original config path may be gone, and the run must continue with exactly
// the settings it started with). --config on resume only locates the
// workRoot/runId when --work-root/--run-id are not given.
let cfg = null;
let snapshot = null;
if (CONFIG_PATH) {
  let raw;
  try {
    raw = readFileSync(abs(CONFIG_PATH), "utf8");
  } catch (e) {
    die(`cannot read config ${CONFIG_PATH}: ${e.message}`);
  }
  try {
    cfg = CONFIG_PATH.endsWith(".json") ? JSON.parse(raw) : parseYaml(raw);
  } catch (e) {
    die(`config parse failed: ${e.message}`);
  }
  if (!cfg || typeof cfg !== "object") die("config must be a mapping");
}
let resumeWorkRoot = null;
if (RESUME) {
  const hintRunId = opt("--run-id") || cfg?.runId || null;
  resumeWorkRoot = opt("--work-root")
    ? abs(opt("--work-root"))
    : cfg?.workRoot
      ? abs(cfg.workRoot)
      : hintRunId
        ? join(homedir(), "mockdata-rsi-runs", hintRunId)
        : null;
  if (!resumeWorkRoot) die("--resume needs --work-root, --run-id, or --config to locate the run");
  const snapPath = join(resumeWorkRoot, "config.snapshot.json");
  if (!existsSync(snapPath)) die(`--resume: no config.snapshot.json in ${resumeWorkRoot} (was this run started by a pre-hardening orchestrator?)`);
  try {
    snapshot = JSON.parse(readFileSync(snapPath, "utf8"));
  } catch (e) {
    die(`--resume: config.snapshot.json unparseable: ${e.message}`);
  }
  if (!snapshot?.cfg || !snapshot?.runId || !snapshot?.baseSha) die("--resume: config.snapshot.json missing cfg/runId/baseSha");
  cfg = snapshot.cfg;
}
if (!cfg || typeof cfg !== "object") die("config must be a mapping");

const runId = snapshot?.runId || opt("--run-id") || cfg.runId || `run-${new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19)}`;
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
// Workers may run concurrently (own worktrees); grading NEVER does — it is
// synchronous and sequential by construction. Default 1 = original behavior.
let workerParallelism = cfg.workerParallelism ?? 1;
if (!Number.isInteger(workerParallelism) || workerParallelism < 1) die(`workerParallelism must be an integer >= 1`);
if (workerParallelism > 4) {
  console.error(`orchestrator: workerParallelism ${workerParallelism} capped at 4`);
  workerParallelism = 4;
}
// Bounded cherry-pick orderings tried by conflict-aware combine.
const combineAttempts = cfg.combineAttempts ?? 4;
if (!Number.isInteger(combineAttempts) || combineAttempts < 1) die(`combineAttempts must be an integer >= 1`);
const allowedPaths = cfg.allowedPaths ?? ["packages/core/src/**", "packages/core/test/**"];
const heldoutDir = cfg.heldoutDir ? abs(cfg.heldoutDir) : null;
const workRoot = resumeWorkRoot || abs(opt("--work-root") || cfg.workRoot || join(homedir(), "mockdata-rsi-runs", runId));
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
const baseShaRes = git(ROOT, ["rev-parse", "--verify", `${snapshot?.baseSha || baseRef}^{commit}`]);
if (baseShaRes.code !== 0) die(snapshot ? `--resume: snapshot baseSha no longer resolves: ${snapshot.baseSha}` : `baseRef does not resolve: ${baseRef}`);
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
  console.log(`  workers:         parallelism=${workerParallelism} (grading always sequential), combineAttempts=${combineAttempts} orderings`);
  console.log(`  allowedPaths:    ${allowedPaths.join(", ")}`);
  console.log(`  graderScript:    ${graderScript} (build: ${buildCommands.map((c) => c.join(" ")).join(" && ")})`);
  console.log(`  nodes (${nodes.length}):`);
  for (const n of nodes) {
    console.log(`    - ${n.id}: ${n.hypothesis}`);
    console.log(`        worktree ${join(workRoot, `node-${n.id}`)}  branch rsi/${runId}-${n.id}`);
    console.log(`        command: ${n.workerCommand}`);
  }
  console.log(`  plan: grade baseline -> run workers (parallelism ${workerParallelism}) -> grade sequentially -> select -> combine (${combineLabel}) -> finalist repeat grading x${finalistRepeats} (median, baseline included) -> held-out (baseline+all finalists) -> verdict -> journal.jsonl + RUN-REPORT.md in workRoot`);
  process.exit(0);
}
if (dirty && !ALLOW_DIRTY) die("base checkout is dirty; commit/stash first (or --allow-dirty for orchestrator development)");

// ---------------------------------------------------------------- journal
mkdirSync(join(workRoot, "logs"), { recursive: true });
const journalPath = join(workRoot, "journal.jsonl");
if (!RESUME && existsSync(journalPath)) {
  die(`journal already exists in ${workRoot}; use --resume to continue that run or a fresh runId/workRoot`);
}
// Prior journal events (resume): the state reconstruction source. A torn
// final line (killed mid-append) is ignored.
const priorEvents = [];
if (RESUME && existsSync(journalPath)) {
  for (const line of readFileSync(journalPath, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try { priorEvents.push(JSON.parse(line)); } catch { /* torn line */ }
  }
}
const prior = (event, id = undefined) => priorEvents.filter((e) => e.event === event && (id === undefined || e.id === id));
const priorOne = (event, id = undefined) => prior(event, id).at(-1) ?? null;
let journalSeq = priorEvents.length;
const journal = (event, data = {}) => {
  // Single process + appendFileSync: events stay ordered/parseable even
  // with parallel workers; seq makes the order explicit.
  appendFileSync(journalPath, JSON.stringify({ seq: journalSeq++, ts: now(), event, ...data }) + "\n");
};
if (!RESUME) {
  // Snapshot everything resume needs, before any work happens. Lives in
  // the workRoot (outside the repo, never committed); may contain the
  // held-out path from config — same trust boundary as the config itself.
  writeFileSync(join(workRoot, "config.snapshot.json"), JSON.stringify({ version: 1, runId, baseRef, baseSha, cfg }, null, 2) + "\n");
} else if (priorOne("run_finish")) {
  console.log(`RSI run ${runId} already finished (see ${join(workRoot, "RUN-REPORT.md")}); nothing to resume.`);
  process.exit(0);
}
const startedAt = Date.now();
const wallClockExceeded = () => (Date.now() - startedAt) / 60000 > budgets.wallClockMinutes;

// ---------------------------------------------------------------- worktrees
function makeWorktree(name, branch) {
  const dir = join(workRoot, name);
  const existing = git(ROOT, ["rev-parse", "--verify", `refs/heads/${branch}`]);
  if (existsSync(dir)) {
    // Resume: reuse only if it really is a worktree checked out on branch.
    const head = git(dir, ["symbolic-ref", "--short", "HEAD"]);
    if (RESUME && head.code === 0 && head.stdout.trim() === branch) return dir;
    die(`worktree dir already exists (use a fresh runId/workRoot): ${dir}`);
  }
  if (existing.code === 0) {
    if (!RESUME) die(`branch already exists: ${branch} (use a fresh runId)`);
    // Resume: branch survived, worktree dir did not — re-attach it.
    git(ROOT, ["worktree", "prune"]);
    const r = git(ROOT, ["worktree", "add", dir, branch]);
    if (r.code !== 0) die(`git worktree re-attach failed for ${name}: ${r.stderr.trim()}`);
  } else {
    const r = git(ROOT, ["worktree", "add", "-b", branch, dir, baseSha]);
    if (r.code !== 0) die(`git worktree add failed for ${name}: ${r.stderr.trim()}`);
  }
  // Reuse the base checkout's installed deps; node_modules is gitignored.
  const nm = join(ROOT, "node_modules");
  if (existsSync(nm) && !existsSync(join(dir, "node_modules"))) {
    try { symlinkSync(nm, join(dir, "node_modules"), "junction"); } catch { /* worker/grader will surface it */ }
  }
  return dir;
}

/** Discard a worktree + its branch entirely (interrupted node / combine retry). */
function removeWorktree(name, branch) {
  const dir = join(workRoot, name);
  if (existsSync(dir)) {
    git(ROOT, ["worktree", "remove", "--force", dir]);
    if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
  }
  git(ROOT, ["worktree", "prune"]);
  git(ROOT, ["branch", "-D", branch]);
}

function buildCore(dir) {
  for (const argv of buildCommands) {
    const r = spawnSync(argv[0], argv.slice(1), { cwd: dir, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    if ((r.status ?? 1) !== 0) return { code: r.status ?? 1, stderr: `${argv.join(" ")}: ${(r.stderr ?? "") + (r.stdout ?? "")}` };
  }
  return { code: 0, stderr: "" };
}

/** Grade a worktree. Synchronous by construction: grading can never overlap
 * itself, however parallel the workers are. grade_start/grade_finish journal
 * events make that sequentiality auditable. Returns grader JSON or {error}. */
function grade(dir, { heldout = false, label = "grade" } = {}) {
  journal("grade_start", { label, heldout });
  const finish = (result) => {
    journal("grade_finish", { label, heldout, total: result.total, gateFailures: result.gateFailures });
    return result;
  };
  const build = buildCore(dir);
  if (build.code !== 0) return finish({ error: `build failed: ${build.stderr.slice(-2000)}`, gateFailures: 1, total: 0, categories: {} });
  const gArgs = [join(dir, graderScript), "--json", "--strict", ...graderArgs];
  if (heldout && heldoutDir) gArgs.push("--heldout", heldoutDir);
  const r = spawnSync(process.execPath, gArgs, { cwd: dir, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  try {
    const report = JSON.parse(r.stdout);
    return finish({ ...report, graderExit: r.status ?? 1 });
  } catch {
    return finish({ error: `grader output unparseable (exit ${r.status}): ${(r.stderr || r.stdout || "").slice(-2000)}`, gateFailures: 1, total: 0, categories: {} });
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
journal(RESUME ? "run_resume" : "run_start", { runId, goal, baseRef, baseSha, graderScript, buildCommands, budgets, promotionMargin, regressionBar, performanceRegressionBar, combineTop, combineAttempts, finalistRepeats, workerParallelism, allowedPaths, heldout: !!heldoutDir, nodes: nodes.map((n) => n.id), priorEvents: priorEvents.length });
console.log(`RSI run ${runId}${RESUME ? " (resumed)" : ""}: ${goal}`);
console.log(`base ${baseRef} @ ${baseSha.slice(0, 7)}; workRoot ${workRoot}; workerParallelism ${workerParallelism} (grading sequential)`);

const gradeFromEvent = (e) => e ? { total: e.total, categories: e.categories ?? {}, gateFailures: e.gateFailures ?? 0, error: e.error ?? null } : null;

const baselineDir = makeWorktree("baseline", `rsi/${runId}-baseline`);
let baseline;
const priorBaseline = RESUME ? priorOne("baseline_grade") : null;
if (priorBaseline && !priorBaseline.error && !(priorBaseline.gateFailures > 0)) {
  baseline = gradeFromEvent(priorBaseline);
  console.log(`baseline: total ${baseline.total}, gates ${baseline.gateFailures} (from journal, not re-graded)`);
} else {
  baseline = grade(baselineDir, { label: "baseline" });
  journal("baseline_grade", { total: baseline.total, categories: baseline.categories, gateFailures: baseline.gateFailures, error: baseline.error ?? null });
  console.log(`baseline: total ${baseline.total}, gates ${baseline.gateFailures}`);
}
if (baseline.error || baseline.gateFailures > 0) {
  journal("run_abort", { reason: "baseline gate failure" });
  console.error("Baseline has gate failures; aborting run (fix base first).");
  process.exit(1);
}

// Workers: up to workerParallelism concurrently, each in its own worktree.
// Worktree creation is serialized (git lock); everything else overlaps.
// Results keep config order regardless of completion order.
const results = new Array(nodes.length);
let worktreeChain = Promise.resolve();
const makeWorktreeSerialized = (name, branch) => {
  const p = worktreeChain.then(() => makeWorktree(name, branch));
  worktreeChain = p.catch(() => {});
  return p;
};

async function runNode(node, index) {
  const branch = `rsi/${runId}-${node.id}`;
  // Resume reconstruction: a journaled node_finish means the worker completed
  // in a previous process — never re-run it. node_start without node_finish
  // means killed mid-worker: mark interrupted, discard the partial
  // worktree/branch wholesale, re-run fresh. Partial commits are never
  // silently treated as a completed node.
  const finished = RESUME ? priorOne("node_finish", node.id) : null;
  if (finished) {
    const dir = await makeWorktreeSerialized(`node-${node.id}`, branch);
    const paths = diffPaths(dir);
    results[index] = {
      ...node, branch, dir,
      exitCode: finished.exitCode, timedOut: finished.timedOut, durationMs: finished.durationMs,
      paths, violations: paths.filter((x) => !isAllowed(x)), diffStat: diffStat(dir),
    };
    console.log(`node ${node.id}: worker already finished in prior process (exit ${finished.exitCode}); not re-run`);
    return;
  }
  if (RESUME && priorOne("node_start", node.id)) {
    journal("node_interrupted", { id: node.id, rule: "partial worktree/branch discarded; worker re-run fresh" });
    console.log(`node ${node.id}: interrupted in prior process; discarding partial work and re-running`);
    removeWorktree(`node-${node.id}`, branch);
  }
  if (wallClockExceeded()) {
    journal("node_skipped", { id: node.id, reason: "wall clock budget exceeded" });
    results[index] = { ...node, skipped: true, verdict: "skipped: wall clock" };
    return;
  }
  const dir = await makeWorktreeSerialized(`node-${node.id}`, branch);
  journal("node_start", { id: node.id, hypothesis: node.hypothesis, branch, worktree: dir });
  console.log(`node ${node.id}: ${node.hypothesis}`);
  const run = await runWorker(node, dir, branch);
  const autoCommitted = commitLeftovers(dir, node);
  const paths = diffPaths(dir);
  const violations = paths.filter((x) => !isAllowed(x));
  const headSha = git(dir, ["rev-parse", "HEAD"]).stdout.trim();
  journal("node_finish", { id: node.id, branch, worktree: dir, headSha, exitCode: run.exitCode, timedOut: run.timedOut, durationMs: run.durationMs, autoCommitted, diffPaths: paths, violations, diffStat: diffStat(dir), log: run.logPath });
  console.log(`  worker ${node.id} exit ${run.exitCode}${run.timedOut ? " (timeout)" : ""} in ${Math.round(run.durationMs / 1000)}s; diff ${paths.length} file(s)${violations.length ? `; ALLOWED-PATH VIOLATIONS: ${violations.join(", ")}` : ""}`);
  results[index] = { ...node, branch, dir, ...run, paths, violations, diffStat: diffStat(dir) };
}

{
  let next = 0;
  const pool = Array.from({ length: Math.min(workerParallelism, nodes.length) }, async () => {
    while (next < nodes.length) {
      const index = next++;
      await runNode(nodes[index], index);
    }
  });
  await Promise.all(pool);
}

// Grade sequentially — never in parallel (perf category validity). grade()
// is synchronous, so this loop cannot overlap itself.
for (const r of results) {
  if (r.skipped) continue;
  const priorGrade = RESUME ? priorOne("node_grade", r.id) : null;
  if (priorGrade) {
    r.grade = gradeFromEvent(priorGrade);
    console.log(`  grade ${r.id}: total ${r.grade.total} (from journal, not re-graded)`);
    continue;
  }
  if (wallClockExceeded()) {
    journal("node_grade_skipped", { id: r.id, reason: "wall clock budget exceeded" });
    r.verdict = "not graded: wall clock";
    continue;
  }
  r.grade = grade(r.dir, { label: `node:${r.id}` });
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
// Conflict-aware: try several cherry-pick orderings (score desc, score asc,
// config order, smallest diff first; deduped, bounded by combineAttempts)
// before giving up. Never force-merge; the combine worktree is reset clean
// between attempts and after total failure. On total conflict, emit a
// coordinator-assembly handoff (branches/commits, conflicted files per
// attempt, suggested order = the ordering that applied the most nodes).
let combine = null;
let combineHandoff = null;
if ((combineTop === null || combineTop > 1) && ranked.length >= 2 && !wallClockExceeded()) {
  const top = combineTop === null ? [...ranked] : ranked.slice(0, Math.min(combineTop, ranked.length));
  const branch = `rsi/${runId}-combine`;
  const priorCombineGrade = RESUME ? priorOne("combine_grade") : null;
  const priorCombineConflict = RESUME ? priorOne("combine_conflict") : null;
  if (priorCombineGrade) {
    const dir = makeWorktree("combine", branch);
    combine = {
      id: "combine", hypothesis: `Combine ${(priorCombineGrade.of ?? top.map((r) => r.id)).join("+")}`,
      branch, dir, grade: gradeFromEvent(priorCombineGrade),
      paths: diffPaths(dir), diffStat: diffStat(dir),
    };
    combine.violations = combine.paths.filter((x) => !isAllowed(x));
    const e = eligibility(combine);
    combine.eligible = e.ok;
    combine.verdict = e.ok ? "eligible" : `excluded: ${e.reason}`;
    console.log(`combine: total ${combine.grade.total} (from journal, not re-graded)`);
    results.push(combine);
  } else if (priorCombineConflict?.handoff) {
    combineHandoff = priorCombineConflict.handoff;
    combine = {
      id: "combine", hypothesis: `Combine ${(priorCombineConflict.of ?? top.map((r) => r.id)).join("+")}`,
      branch, dir: join(workRoot, "combine"), violations: [],
      verdict: "combine failed: all orderings conflicted (handoff below; not forced)",
    };
    console.log("combine: conflicted in prior process; handoff restored from journal");
    results.push(combine);
  } else {
    // A leftover combine worktree with no journaled outcome = killed
    // mid-combine; its state is untrusted, discard and retry clean.
    if (RESUME && existsSync(join(workRoot, "combine"))) removeWorktree("combine", branch);
    const dir = makeWorktree("combine", branch);
    const nodeCommits = new Map(top.map((r) => [r.id,
      git(r.dir, ["rev-list", "--reverse", `${baseSha}..HEAD`]).stdout.split("\n").filter(Boolean)]));
    const configOrder = [...top].sort((a, b) => nodes.findIndex((n) => n.id === a.id) - nodes.findIndex((n) => n.id === b.id));
    const byDiffSize = [...top].sort((a, b) => (a.paths?.length ?? 0) - (b.paths?.length ?? 0));
    const orderings = [];
    const seenOrders = new Set();
    for (const [name, list] of [["score-desc", top], ["score-asc", [...top].reverse()], ["config-order", configOrder], ["smallest-diff-first", byDiffSize]]) {
      const key = list.map((r) => r.id).join(",");
      if (seenOrders.has(key) || orderings.length >= combineAttempts) continue;
      seenOrders.add(key);
      orderings.push({ name, list });
    }
    const resetCombine = () => {
      git(dir, ["cherry-pick", "--abort"]);
      git(dir, ["reset", "--hard", baseSha]);
      git(dir, ["clean", "-fd", "-e", "node_modules"]);
    };
    const attempts = [];
    let succeeded = null;
    for (const { name, list } of orderings) {
      resetCombine();
      let applied = 0;
      let failure = null;
      for (const r of list) {
        for (const sha of nodeCommits.get(r.id)) {
          const cp = git(dir, ["-c", "user.name=rsi-orchestrator", "-c", "user.email=rsi-orchestrator@localhost", "cherry-pick", sha]);
          if (cp.code !== 0) {
            failure = {
              node: r.id, sha,
              conflictedFiles: git(dir, ["diff", "--name-only", "--diff-filter=U"]).stdout.split("\n").filter(Boolean),
            };
            break;
          }
        }
        if (failure) break;
        applied++;
      }
      attempts.push({ ordering: name, order: list.map((r) => r.id), appliedNodes: applied, failure });
      journal("combine_attempt", { ordering: name, order: list.map((r) => r.id), appliedNodes: applied, failure });
      if (!failure) { succeeded = { name, list }; break; }
      console.log(`combine attempt ${name} (${list.map((r) => r.id).join("+")}): conflict at node ${failure.node} (${failure.conflictedFiles.join(", ") || "no conflicted files listed"})`);
    }
    combine = { id: "combine", hypothesis: `Combine ${top.map((r) => r.id).join("+")}`, branch, dir, violations: [] };
    if (!succeeded) {
      resetCombine(); // never leave the combine worktree conflicted
      const best = [...attempts].sort((a, b) => b.appliedNodes - a.appliedNodes)[0];
      combineHandoff = {
        suggestedOrder: best.order,
        suggestedOrdering: best.ordering,
        nodes: top.map((r) => ({ id: r.id, branch: r.branch, worktree: r.dir, commits: nodeCommits.get(r.id) })),
        attempts,
        conflictedFiles: [...new Set(attempts.flatMap((a) => a.failure?.conflictedFiles ?? []))],
        instructions: "Coordinator assembly: create a fresh worktree from base, cherry-pick/merge the node branches in suggestedOrder, resolve conflicts preserving each hypothesis, re-grade public + held-out, open PR with disclosure. Orchestrator did not force anything; combine worktree is reset clean at base.",
      };
      combine.verdict = `combine failed: ${attempts.length} ordering(s) conflicted (handoff below; not forced)`;
      journal("combine_conflict", { of: top.map((r) => r.id), attempts, handoff: combineHandoff });
      console.log(`combine: all ${attempts.length} ordering(s) conflicted; coordinator-assembly handoff in report/journal`);
      results.push(combine);
    } else {
      combine.paths = diffPaths(dir);
      combine.violations = combine.paths.filter((x) => !isAllowed(x));
      combine.diffStat = diffStat(dir);
      combine.grade = grade(dir, { label: "combine" });
      const e = eligibility(combine);
      combine.eligible = e.ok;
      combine.verdict = e.ok ? "eligible" : `excluded: ${e.reason}`;
      journal("combine_grade", { of: succeeded.list.map((r) => r.id), ordering: succeeded.name, attempts: attempts.length, branch, worktree: dir, total: combine.grade.total, categories: combine.grade.categories, gateFailures: combine.grade.gateFailures, error: combine.grade.error ?? null, verdict: combine.verdict });
      console.log(`combine (${succeeded.list.map((r) => r.id).join("+")}, ordering ${succeeded.name}): total ${combine.grade.total} (Δ ${round1(combine.grade.total - baseline.total)}), gates ${combine.grade.gateFailures}`);
      results.push(combine);
    }
  }
}

// ------------------------------------------------------- finalist repeats
// Run 2 lesson: a single total including noisy perf picked the wrong winner
// (combine 97.4 in-run vs 98.0/97.8 re-graded) and held-out only saw that
// pick. Finalists = eligible nodes + eligible combine; baseline and every
// finalist are graded finalistRepeats times total (first grade counts),
// round-robin so load drift hits everyone, ranked by median total.
// Resume: repeat grades already in the journal are reused per entity/round;
// only missing rounds are graded.
const finalists = results.filter((r) => r.eligible && r.grade);
let baselineMedian = medianGrade([baseline]);
if (finalists.length && finalistRepeats > 1 && !wallClockExceeded()) {
  const baselineGrades = [baseline];
  if (RESUME) {
    for (const e of prior("baseline_repeat_grade").sort((a, b) => a.round - b.round)) {
      if (e.round >= 2 && e.round <= finalistRepeats && baselineGrades.length < e.round) baselineGrades[e.round - 1] = gradeFromEvent(e);
    }
  }
  for (const r of finalists) {
    r.grades = [r.grade];
    if (RESUME) {
      for (const e of prior("finalist_repeat_grade", r.id).sort((a, b) => a.round - b.round)) {
        if (e.round >= 2 && e.round <= finalistRepeats && r.grades.length < e.round) r.grades[e.round - 1] = gradeFromEvent(e);
      }
    }
  }
  for (let round = 2; round <= finalistRepeats; round++) {
    const missing = !baselineGrades[round - 1] || finalists.some((r) => !r.grades[round - 1]);
    if (!missing) continue;
    if (wallClockExceeded()) {
      journal("finalist_repeat_skipped", { round, reason: "wall clock budget exceeded" });
      break;
    }
    if (!baselineGrades[round - 1]) {
      baselineGrades[round - 1] = grade(baselineDir, { label: `baseline:repeat${round}` });
      const g = baselineGrades[round - 1];
      journal("baseline_repeat_grade", { round, total: g.total, categories: g.categories, gateFailures: g.gateFailures, error: g.error ?? null });
    }
    for (const r of finalists) {
      if (r.grades[round - 1]) continue;
      const g = grade(r.dir, { label: `finalist:${r.id}:repeat${round}` });
      r.grades[round - 1] = g;
      journal("finalist_repeat_grade", { id: r.id, round, total: g.total, categories: g.categories, gateFailures: g.gateFailures, error: g.error ?? null });
      console.log(`  repeat ${round}/${finalistRepeats} ${r.id}: total ${g.total}, gates ${g.gateFailures}`);
    }
  }
  const compact = (xs) => xs.filter(Boolean);
  baselineMedian = medianGrade(compact(baselineGrades));
  for (const r of finalists) {
    r.firstGrade = r.grade;
    r.grades = compact(r.grades);
    r.grade = medianGrade(r.grades);
    const e = eligibility(r, r.grade, baselineMedian);
    r.eligible = e.ok;
    r.verdict = e.ok ? "eligible (finalist, median)" : `excluded (median): ${e.reason}`;
  }
  console.log(`baseline median of ${compact(baselineGrades).length}: ${baselineMedian.total} (repeats ${baselineMedian.repeats.join("/")})`);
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
  // Per-round held-out grades are journaled (heldout_round_grade) so resume
  // reuses them; heldout_grade remains the median summary event.
  const baselineHeldoutGrades = [];
  for (const r of finalRanked) r.heldoutGrades = [];
  if (RESUME) {
    for (const e of prior("heldout_round_grade").sort((a, b) => a.round - b.round)) {
      if (e.round < 1 || e.round > finalistRepeats) continue;
      if (e.id === "baseline") baselineHeldoutGrades[e.round - 1] ??= gradeFromEvent(e);
      else {
        const r = finalRanked.find((x) => x.id === e.id);
        if (r) r.heldoutGrades[e.round - 1] ??= gradeFromEvent(e);
      }
    }
  }
  for (let round = 1; round <= finalistRepeats; round++) {
    if (!baselineHeldoutGrades[round - 1]) {
      const g = grade(baselineDir, { heldout: true, label: `heldout:baseline:round${round}` });
      baselineHeldoutGrades[round - 1] = g;
      journal("heldout_round_grade", { id: "baseline", round, total: g.total, categories: g.categories, gateFailures: g.gateFailures, error: g.error ?? null });
    }
    for (const r of finalRanked) {
      if (r.heldoutGrades[round - 1]) continue;
      const g = grade(r.dir, { heldout: true, label: `heldout:${r.id}:round${round}` });
      r.heldoutGrades[round - 1] = g;
      journal("heldout_round_grade", { id: r.id, round, total: g.total, categories: g.categories, gateFailures: g.gateFailures, error: g.error ?? null });
    }
    if (wallClockExceeded()) break;
  }
  heldoutBaseline = medianGrade(baselineHeldoutGrades.filter(Boolean));
  journal("heldout_grade", { id: "baseline", medianTotal: heldoutBaseline.total, repeats: heldoutBaseline.repeats, gateFailures: heldoutBaseline.gateFailures });
  for (const r of finalRanked) {
    r.heldoutGrade = medianGrade(r.heldoutGrades.filter(Boolean));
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
  `Promotion margin: +${promotionMargin}; regression bar: ${regressionBar} (performance ${performanceRegressionBar}); combineTop: ${combineLabel}; combineAttempts: ${combineAttempts} ordering(s); finalistRepeats: ${finalistRepeats} (median totals; baseline gets the same median treatment); workerParallelism: ${workerParallelism} (grading strictly sequential); held-out: ${heldoutDir ? "yes (external, withheld from workers by env omission — not a sandbox; graded for baseline + every finalist)" : "no"}.`,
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
  ...(combineHandoff ? [
    `## Coordinator assembly handoff (combine conflicted)`,
    ``,
    `All ${combineHandoff.attempts.length} cherry-pick ordering(s) conflicted; nothing was forced and the combine worktree was reset clean at base. Suggested assembly order: **${combineHandoff.suggestedOrder.join(" -> ")}** (${combineHandoff.suggestedOrdering}, applied the most nodes before conflicting).`,
    ``,
    `| node | branch | commits |`,
    `|---|---|---|`,
    ...combineHandoff.nodes.map((n) => `| ${n.id} | ${n.branch} | ${n.commits.map((s) => s.slice(0, 7)).join(", ") || "(none)"} |`),
    ``,
    `| attempt | order | applied nodes | conflict at | conflicted files |`,
    `|---|---|---:|---|---|`,
    ...combineHandoff.attempts.map((a) => `| ${a.ordering} | ${a.order.join(" -> ")} | ${a.appliedNodes} | ${a.failure ? `${a.failure.node} @ ${a.failure.sha.slice(0, 7)}` : "-"} | ${a.failure?.conflictedFiles.join(", ") || "-"} |`),
    ``,
    combineHandoff.instructions,
    ``,
  ] : []),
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
