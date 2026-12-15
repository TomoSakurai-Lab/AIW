// プロファイル（軽量 = lite）の固定（2026-12-15・docs/design-lite.md の故障注入表と対応する）。
//
// ここで守るもの:
//   - プロファイルを指定しなければ、設定も state も Event Log も今までと同じ形（Test 299）
//   - **今 halt の検査は halt のまま**。`ask` を宣言できるのは ASK_ALLOWED_VALIDATORS だけ（Test 300・301）
//   - lite の流れ: 承認は完了の直前に 1 回・修正は 1 回だけ・上限超過は人の番・完了で前のタスクの成果物が残らない
//
// ⚠️ 実配置を模倣する: 起票は resetForNewTask（`aiw new-task --lite` と同じ関数）、設定は loadConfig（state の profile を当てる）で取り直す。
// makeRoot が返す config（プロファイルなし）を lite のタスクへ渡さない——CLI は毎回 loadConfig を通るので、そちらが本番の形。
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { AUTO_EXIT, deriveAutoBudget, findUnboundedCycle, runAuto } from "../src/engine/auto.js";
import { buildBriefing, formatBriefing } from "../src/engine/briefing.js";
import { EngineError, approve, loadConfig, reject, resetForNewTask, resume, runStep } from "../src/engine/engine.js";
import type { ExecutorResult, StepExecutor } from "../src/engine/executors/types.js";
import { applyProfile, loadWorkflow } from "../src/engine/loader.js";
import { buildObserved, currentTaskWindow, isTaskBoundary, readEventLog } from "../src/engine/observed.js";
import { rootPaths } from "../src/engine/paths.js";
import { assembleStepPrompt } from "../src/engine/promptAssembly.js";
import { BACKLOG_INBOX_FILE, backlogInboxCount, defaultPostActions, type PostActionRegistry } from "../src/engine/postActions.js";
import { readState } from "../src/engine/state.js";
import { ASK_ALLOWED_VALIDATORS, type ValidatorRef, type WorkflowConfig } from "../src/engine/types.js";
import { runValidators } from "../src/engine/validators.js";
import { archivedTaskDirs, archiveOf, makeRoot, setStep, validCodexPrompt, validResult, validTask, validTaskMetadata, writeIn, writeStatus } from "./helpers.js";

// ---- 土台 ----

const git = (repo: string, ...args: string[]): void => {
  execFileSync("git", ["-C", repo, ...args], { windowsHide: true, stdio: "ignore" });
};

const put = (repo: string, rel: string, content: string): void => {
  const file = path.join(repo, rel);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content, "utf8");
};

/** plan が書く current-task.md: 通常の形の末尾に、review が読む 3 節 */
const liteTask = (openDecisions = "なし"): string =>
  `${validTask}
## Open Decisions
${openDecisions}
## Inferred Behavior
- minWidth は 160px（算出根拠: root 幅 200 − input 幅 28 − padding 12・確度: 中）
## Sibling Parity
兄弟なし（確認した識別子: declared）
`;

const pkg = (modify: string[]): string =>
  [
    "# Task Summary",
    "lorem ipsum dolor sit amet ".repeat(150).trim(),
    "# Source Requirements",
    "r",
    "# Constraints",
    "c",
    "# Files",
    "## Read",
    "x",
    "## Modify",
    ...modify.map((m) => `- \`${m}\``),
    "## Reference",
    "z",
    "## Ignore",
    "w",
    "# Acceptance Criteria Matrix",
    "| ID | Expected Behavior | Verification | Evidence Required |",
    "|---|---|---|---|",
    "| AC-01 | a | unit test | test name |",
    "# Test Strategy",
    "ts",
    ""
  ].join("\n");

const review = (modify: string[], backlog = "なし"): string =>
  [
    "# Summary",
    "s",
    "## Specification Coverage Audit",
    "a",
    "## Acceptance Criteria Evidence Audit",
    "a",
    "## Manual Verification Audit",
    "a",
    "## Risk Area Audit",
    "- `current-task.md` の `## Inferred Behavior`: 1 件を検算",
    "## Critical",
    "c",
    "## Major",
    "m",
    "## Minor",
    "mi",
    "## Good",
    "g",
    "## Backlog",
    backlog,
    "## Ready",
    "r",
    "## Verification Data",
    "v",
    "## Fix Scope",
    "### Files To Modify",
    ...modify.map((m) => `- \`${m}\``),
    "### Critical",
    "c",
    "### Major",
    "m",
    "### Acceptance Criteria",
    "a",
    "### Test Required",
    "t",
    ""
  ].join("\n");

type Ctx = { root: string; repoRoot: string; config: WorkflowConfig };

/** 検査対象リポジトリに種を置き、lite で起票する（`aiw new-task --lite` と同じ関数）。設定は state の profile を当てて取り直す */
function startLite(seed: string[] = ["declared.ts", "other.ts"]): Ctx {
  const ctx = makeRoot();
  for (const f of seed) put(ctx.repoRoot, f, "v1\n");
  git(ctx.repoRoot, "add", "-A");
  git(ctx.repoRoot, "commit", "-qm", "seed");
  return newLiteTask(ctx);
}

function newLiteTask(ctx: { root: string; repoRoot: string }): Ctx {
  const r = resetForNewTask(ctx.root, loadConfig(ctx.root), { profile: "lite" });
  assert.deepEqual([r.profile, r.entry], ["lite", "plan"]);
  writeIn(ctx.root, "user-task.md", "declared.ts の表示を直す\n");
  return { root: ctx.root, repoRoot: ctx.repoRoot, config: loadConfig(ctx.root) };
}

function doPlan(ctx: Ctx, modify: string[] = ["declared.ts"], result = "planned", openDecisions = "なし") {
  writeIn(ctx.root, "current-task.md", liteTask(openDecisions));
  writeIn(ctx.root, "context-package.md", pkg(modify));
  writeIn(ctx.root, "codex-prompt.md", validCodexPrompt);
  writeStatus(ctx.root, { step: "plan", result, reason: "x" });
  return runStep(ctx.root, ctx.config, "plan");
}

function doImplementation(ctx: Ctx, change: string[] = ["declared.ts"]) {
  for (const f of change) put(ctx.repoRoot, f, `v2 ${Date.now()}\n`);
  writeIn(ctx.root, "current-result.md", validResult);
  writeStatus(ctx.root, { step: "implementation", result: "implemented", reason: "x" });
  return runStep(ctx.root, ctx.config, "implementation");
}

function doReview(ctx: Ctx, result: "ready" | "fix-required", backlog = "なし") {
  writeIn(ctx.root, "current-review.md", review(["declared.ts"], backlog));
  writeStatus(ctx.root, { step: "review", result, reason: "x" });
  return runStep(ctx.root, ctx.config, "review");
}

function doFix(ctx: Ctx) {
  put(ctx.repoRoot, "declared.ts", `v3 ${Date.now()}\n`);
  writeIn(ctx.root, "current-result.md", `${validResult}\n修正後\n`); // 実装の結果と中身が違う（同じ中身は attempts へ二重に退避されない）
  writeStatus(ctx.root, { step: "fix", result: "fixed", reason: "x" });
  return runStep(ctx.root, ctx.config, "fix");
}

function doImproveCheck(ctx: Ctx, result: "ready-for-reflection" | "fix-incomplete") {
  writeStatus(ctx.root, { step: "improve-check", result, reason: "x" });
  return runStep(ctx.root, ctx.config, "improve-check");
}

function events(root: string, type?: string): any[] {
  const log = readEventLog(root);
  assert.ok(Array.isArray(log));
  return type ? (log as any[]).filter((r) => r.event === type) : (log as any[]);
}

const stateText = (root: string): string => readFileSync(rootPaths(root).stateFile, "utf8");
const to = (o: unknown): unknown => (o as any).kind === "transitioned" && (o as any).to;

/** review まで進めて承認待ちにする（修正なしの道） */
function toFinalGate(ctx: Ctx, backlog = "なし"): void {
  assert.equal(to(doPlan(ctx)), "implementation");
  assert.equal(to(doImplementation(ctx)), "review");
  assert.equal(doReview(ctx, "ready", backlog).kind, "awaiting-approval");
}

/** workflow.yaml を書き換えて読み直す（ロード時の拒否を見る） */
function loadWith(patch: (raw: any) => void): WorkflowConfig {
  const { root } = makeRoot();
  const file = rootPaths(root).workflowYaml;
  const raw = parseYaml(readFileSync(file, "utf8"));
  patch(raw);
  writeFileSync(file, stringifyYaml(raw), "utf8");
  return loadWorkflow(root);
}

// ---------------------------------------------------------------------------------------------
// プロファイルを指定しないとき

// Test 299 — プロファイル未指定は今までと同じ形。設定は同じオブジェクト・state に profile のキーが無い・イベントに profile が載らない
test("299: without a profile the config, state.json and Event Log keep their previous shape", () => {
  const { root, config } = makeRoot();
  assert.equal(applyProfile(config, null), config, "差し替えない（同じオブジェクト）");
  assert.equal(applyProfile(config, undefined), config);
  assert.equal(config.activeProfile, undefined);
  assert.deepEqual(Object.keys(config.profiles ?? {}), ["lite"], "出荷する設定は lite を定義している");

  const r = resetForNewTask(root, config);
  assert.deepEqual([r.profile, r.entry], [null, "task-planning"]);
  assert.equal("profile" in JSON.parse(stateText(root)), false, "state.json に profile のキーを書かない");

  writeIn(root, "current-task.md", validTask);
  writeStatus(root, { step: "task-planning", result: "planned", reason: "x" });
  assert.equal(runStep(root, config, "task-planning").kind, "awaiting-approval", "通常の流れのゲート①はそのまま");
  assert.equal(to(approve(root, config)), "research");
  const all = events(root);
  assert.ok(all.length > 0);
  assert.equal(all.some((e) => "profile" in e || "taskBoundary" in e || "asked" in e), false, "イベントの形は変わらない");
});

// ---------------------------------------------------------------------------------------------
// 安全網: halt を ask に落とさない（不変条件 4）

const SHIPPED_HALTS = [
  "task-planning: file-exists current-task.md+current-status.json",
  "task-planning: json-schema current-status.json",
  "task-planning: artifact-contract current-task",
  "task-planning: request-mapping current-task",
  "research: file-exists context-package.md+codex-prompt.md+research-findings.md+current-status.json",
  "research: json-schema current-status.json",
  "research: artifact-contract context-package",
  "research: artifact-contract codex-prompt",
  "research: artifact-contract research-findings",
  "research: token-range context-package.md",
  "implementation: file-exists current-result.md+current-status.json",
  "implementation: json-schema current-status.json",
  "review: file-exists current-review.md+current-status.json",
  "review: json-schema current-status.json",
  "review: artifact-contract current-review",
  "fix: file-exists current-result.md+current-status.json",
  "fix: json-schema current-status.json",
  "fix: diff-scope current-review.md",
  "improve-check: file-exists current-status.json",
  "improve-check: json-schema current-status.json",
  "reflection: file-exists task-metadata.json+current-status.json",
  "reflection: json-schema current-status.json",
  "reflection: json-schema task-metadata.json",
  "review-audit: file-exists audit-report.md+current-status.json",
  "review-audit: json-schema current-status.json"
];

const vKey = (v: ValidatorRef): string =>
  [v.type, (v as any).target ?? (v as any).artifact ?? (v as any).command ?? v.declaredFilesFrom ?? (v as any).manifest ?? ((v as any).targets ?? []).join("+")].join(" ");

const haltsOf = (config: WorkflowConfig): string[] =>
  Object.entries(config.steps).flatMap(([id, s]) => (s.validators ?? []).filter((v) => v.onViolation === "halt").map((v) => `${id}: ${vKey(v)}`));

// Test 300 — **今 halt の検査は halt のまま。** 出荷する設定の halt 宣言を一覧で固定する（減ったら・ask / report へ落ちたらここで落ちる）。
// lite を当てても、通常から引いた工程の halt は 1 つも減らず、ask は ASK_ALLOWED_VALIDATORS の種類にしか付いていない。
// ⚠️ この一覧を縮める変更は、安全網を弱める変更。テストの側を合わせて直さない（CLAUDE.md 不変条件 4）
test("300: every shipped halt stays halt, with or without the lite profile; ask appears only on allowed validators", () => {
  const { root } = makeRoot();
  const base = loadWorkflow(root);
  assert.deepEqual(haltsOf(base), SHIPPED_HALTS);
  assert.deepEqual(ASK_ALLOWED_VALIDATORS, ["change-limit"], "ask を宣言できる種類の正本");

  const lite = applyProfile(base, "lite");
  const liteHalts = haltsOf(lite);
  for (const id of ["implementation", "review", "fix", "improve-check", "review-audit"]) {
    const want = SHIPPED_HALTS.filter((h) => h.startsWith(`${id}: `));
    assert.deepEqual(liteHalts.filter((h) => h.startsWith(`${id}: `)), want, `${id}: 通常の halt をそのまま持つ`);
  }
  // plan は task-planning と research の halt を、research-findings.md に関するものを除いて持つ（findings は書かない）
  assert.deepEqual(
    liteHalts.filter((h) => h.startsWith("plan: ")),
    [
      "plan: file-exists current-task.md+context-package.md+codex-prompt.md+current-status.json",
      "plan: json-schema current-status.json",
      "plan: artifact-contract plan-task",
      "plan: request-mapping plan-task",
      "plan: artifact-contract context-package",
      "plan: artifact-contract codex-prompt",
      "plan: token-range context-package.md"
    ]
  );
  const tr = (c: WorkflowConfig, id: string) => c.steps[id].validators!.find((v) => v.type === "token-range")!;
  assert.deepEqual([tr(lite, "plan").min, tr(lite, "plan").max], [tr(base, "research").min, tr(base, "research").max], "token-range は通常と同じ値");
  // 非対称性: implementation は report、fix は halt（lite でも）
  const ds = (id: string) => lite.steps[id].validators!.find((v) => v.type === "diff-scope")!.onViolation;
  assert.deepEqual([ds("implementation"), ds("fix")], ["report", "halt"]);
  // ask は許可された種類だけ。通常の工程（steps）には 1 つも無い
  const asks = (c: WorkflowConfig) => Object.values(c.steps).flatMap((s) => (s.validators ?? []).filter((v) => v.onViolation === "ask").map((v) => v.type));
  assert.deepEqual(asks(base), []);
  assert.deepEqual([...new Set(asks(lite))], ["change-limit"]);
  // 修正の上限は下げるだけ
  assert.equal(base.steps.fix.retryPolicy!.maxRetries, 2);
  assert.equal(lite.steps.fix.retryPolicy!.maxRetries, 0);
});

// Test 301 — 安全網を抜ける設定はロードで落ちる: 許可されていない種類への ask（通常の工程でもプロファイルの上書きでも）・
// from と validators の同時指定（引いた検査が落ちる）・maxRetries の引き上げ・retryPolicy の削除・通常の工程へ出ていく遷移・未知の from / entry
test("301: configs that would weaken the safety net are rejected at load time", () => {
  const askOn = (raw: any, step: any, type: string): void => {
    step.validators.find((v: any) => v.type === type).onViolation = "ask";
  };
  assert.throws(() => loadWith((raw) => askOn(raw, raw.steps.fix, "diff-scope")), /ask/, "通常の工程の halt を ask へ");
  assert.throws(() => loadWith((raw) => askOn(raw, raw.steps.research, "token-range")), /ask/);
  assert.throws(() => loadWith((raw) => askOn(raw, raw.profiles.lite.steps.plan, "token-range")), /ask/, "プロファイルの工程でも同じ");
  assert.throws(
    () => loadWith((raw) => (raw.profiles.lite.steps.fix.validators = [{ type: "file-exists", onViolation: "halt", targets: ["current-status.json"] }])),
    /validators/,
    "from と validators は同時に書けない（diff-scope の halt が落ちる）"
  );
  assert.throws(() => loadWith((raw) => (raw.profiles.lite.steps.fix.retryPolicy.maxRetries = 3)), /maxRetries/, "上限は上げられない");
  assert.throws(() => loadWith((raw) => (raw.profiles.lite.steps.fix.retryPolicy = null)), /retryPolicy/, "上限そのものを外せない");
  assert.throws(() => loadWith((raw) => (raw.profiles.lite.steps.review.transitions.ready.next = "reflection")), /reflection/, "プロファイルに無い工程へ出ていけない");
  assert.throws(() => loadWith((raw) => (raw.profiles.lite.steps.review.from = "no-such-step")), /no-such-step/);
  assert.throws(() => loadWith((raw) => (raw.profiles.lite.entry = "task-planning")), /entry/);
  assert.throws(() => loadWith((raw) => (raw.profiles.lite.limits.maxChangedFiles = 0)), /maxChangedFiles/);
  // 上限を下げるのは可
  assert.equal(loadWith((raw) => (raw.profiles.lite.limits.maxChangedFiles = 3)).profiles!.lite.limits!.maxChangedFiles, 3);
});

// ---------------------------------------------------------------------------------------------
// 起票と拒否

// Test 302 — 起票: state に profile が入り、入口の工程から始まる。未知の名前・feature の途中は **state を変えずに** 拒否。
// lite の途中で通常の工程名を run すると、理由が分かる形で拒否する（state は変えない）。次の起票は前のプロファイルを引き継がない
test("302: new-task --profile starts at the profile entry; unknown profiles and out-of-profile steps are refused without touching state", () => {
  const ctx = makeRoot();
  const before = stateText(ctx.root);
  assert.throws(() => resetForNewTask(ctx.root, ctx.config, { profile: "nope" }), (e: unknown) => e instanceof EngineError && /nope/.test(e.message) && /lite/.test(e.message));
  assert.equal(stateText(ctx.root), before, "未知のプロファイル: state は変わらない");

  writeIn(ctx.root, "feature.md", "# Feature\n\n## Phase list\n- P1\n- P2\n\nCurrent phase: P1\n");
  assert.throws(() => resetForNewTask(ctx.root, ctx.config, { profile: "lite" }), /単一タスク専用/);
  assert.equal(stateText(ctx.root), before, "feature の途中: state は変わらない");
  writeIn(ctx.root, "feature.md", "");

  const lite = newLiteTask(ctx);
  assert.deepEqual([readState(lite.root).profile, readState(lite.root).currentStep], ["lite", "plan"]);
  assert.equal(lite.config.activeProfile, "lite");
  assert.deepEqual(Object.keys(lite.config.steps), ["plan", "implementation", "review", "fix", "improve-check", "review-audit"]);

  const mid = stateText(lite.root);
  for (const step of ["task-planning", "research", "reflection"]) {
    assert.throws(
      () => runStep(lite.root, lite.config, step),
      (e: unknown) => e instanceof EngineError && e.message.includes(`"${step}"`) && e.message.includes('"lite"') && e.message.includes('"plan"'),
      `${step}: どのプロファイルの工程でないか・今の工程は何かを言う`
    );
  }
  assert.equal(stateText(lite.root), mid, "拒否しても state は変わらない");

  // 次の起票（プロファイルなし）は通常の流れへ戻る。lite の設定を渡しても引き継がない
  const next = resetForNewTask(lite.root, lite.config);
  assert.deepEqual([next.profile, next.entry], [null, "task-planning"]);
  assert.equal("profile" in JSON.parse(stateText(lite.root)), false);
  assert.equal(loadConfig(lite.root).activeProfile, undefined);
});

// ---------------------------------------------------------------------------------------------
// lite の流れ

// Test 303 — 修正なしの道: plan → implementation → review(ready) で**初めて**承認待ち。承認 1 回で完了し、
// archive ができ、作業ファイルは白紙へ戻り、attempts/ は消える。全イベントに profile が載り、完了の遷移がタスクの境界になる
test("303: lite runs plan → implementation → review with exactly one approval, then archives and cleans up", () => {
  const ctx = startLite();
  assert.equal(to(doPlan(ctx)), "implementation", "plan の後に承認ゲートは無い");
  assert.equal(to(doImplementation(ctx)), "review");
  const gate = doReview(ctx, "ready", "- 一覧の並び順が未定義（Minor）");
  assert.equal(gate.kind, "awaiting-approval");
  assert.equal(events(ctx.root, "approval.granted").length, 0, "ここまで人の承認は 0 回");

  // 最後の承認画面: 人が見ずに通った工程が分かる
  const b = buildBriefing(ctx.root, ctx.config, "review");
  assert.ok(b.unattended);
  assert.equal(b.unattended!.firstApproval, true);
  assert.deepEqual(b.unattended!.path.map((p) => p.step), ["plan", "implementation", "review"]);
  assert.deepEqual([b.unattended!.fix!.runs, b.unattended!.fix!.cap], [0, 1]);
  assert.match(formatBriefing(b), /人が見ずに通った工程（プロファイル lite） — このタスクで最初の承認です/);
  assert.match(formatBriefing(b), /修正: 走っていない（上限 1）/);

  const done = approve(ctx.root, ctx.config);
  assert.equal(to(done), "complete");
  assert.equal(events(ctx.root, "approval.granted").length, 1, "承認は 1 回");
  const st = readState(ctx.root);
  assert.deepEqual([st.currentStep, st.status, st.fixAttempts, st.pendingTransition], ["complete", "ready", 0, null]);

  // archive: このタスクの成果物と、エンジンが書いた task-metadata
  const dirs = archivedTaskDirs(ctx.root);
  assert.equal(dirs.length, 1);
  const dest = path.join(archiveOf(ctx.root), dirs[0]);
  for (const f of ["user-task.md", "current-task.md", "context-package.md", "current-result.md", "current-review.md", "task-metadata.json"]) {
    assert.ok(existsSync(path.join(dest, f)), `archive に ${f}`);
  }
  assert.equal(existsSync(path.join(dest, "research-findings.md")), false, "lite は findings を書かない");
  const meta = JSON.parse(readFileSync(path.join(dest, "task-metadata.json"), "utf8"));
  assert.deepEqual([meta.profile, meta.writtenBy, meta.summary, meta.taskName], ["lite", "engine", null, "Task ID: TASK-001"]);
  assert.deepEqual(meta.metrics, {
    acceptanceCriteria: { pass: 1, fail: 0, notVerified: 1, unrecognized: 0 },
    fixAttempts: 0,
    declaredFiles: 1,
    changedFiles: 1
  });
  assert.ok(existsSync(path.join(dest, "attempts", "result-1.md")));

  // 掃除: 作業ファイルは白紙・記録は消える・attempts/ は残らない
  const { templatesDir, attemptsDir } = rootPaths(ctx.root);
  for (const f of ["current-task.md", "current-result.md", "current-review.md"]) {
    assert.equal(readFileSync(path.join(ctx.root, f), "utf8"), readFileSync(path.join(templatesDir, f), "utf8"), `${f} は白紙へ戻る`);
  }
  assert.equal(existsSync(path.join(ctx.root, "task-metadata.json")), false);
  assert.equal(existsSync(attemptsDir), false, "attempts/ は archive の後で消える");

  // review の Backlog は inbox へ（通常の振り返りが取り込む）
  assert.equal(backlogInboxCount(ctx.root), 1);
  assert.match(readFileSync(path.join(ctx.root, BACKLOG_INBOX_FILE), "utf8"), /一覧の並び順が未定義/);

  // 記録: 全イベントに profile・完了の遷移は境界・次のタスクの窓は空から始まる
  const all = events(ctx.root).filter((e) => e.event !== "stub.created" || e.via !== "new-task");
  const ours = all.slice(all.findIndex((e) => e.step === "plan"));
  assert.ok(ours.length > 5);
  assert.deepEqual([...new Set(ours.map((e) => e.profile))], ["lite"], "各イベントにプロファイル名");
  const last = events(ctx.root, "transition").pop();
  assert.deepEqual([last.from, last.to, last.taskBoundary], ["review", "complete", true]);
  assert.equal(isTaskBoundary(last), true);
  assert.equal(events(ctx.root, "transition").filter((e) => e.taskBoundary).length, 1, "境界の印は完了の遷移だけ");
  assert.deepEqual(currentTaskWindow(events(ctx.root)), []);
  assert.equal(events(ctx.root, "step.completed").find((e) => e.step === "plan").promptVersion ?? events(ctx.root).find((e) => e.versions?.prompt !== undefined)?.versions.prompt, 1);
});

// Test 304 — 修正ありの道: review(fix-required) は**人を待たずに** fix へ入る。fix → improve-check(ready) で完了の直前のゲート。
// 承認画面に修正の回数と修正範囲が出る。却下すると止まって人に渡る（やり直す工程が無い）。state は壊れない
test("304: fix runs once unattended; the final gate shows the fix scope, and rejecting it halts for a human", () => {
  const ctx = startLite();
  doPlan(ctx);
  doImplementation(ctx);
  assert.equal(to(doReview(ctx, "fix-required")), "fix", "修正範囲の承認ゲートは無い");
  assert.equal(readState(ctx.root).fixAttempts, 1);
  assert.equal(to(doFix(ctx)), "improve-check");
  const gate = doImproveCheck(ctx, "ready-for-reflection");
  assert.equal(gate.kind, "awaiting-approval", "完了の直前で止まる");
  assert.equal(events(ctx.root, "approval.granted").length, 0);

  const b = buildBriefing(ctx.root, ctx.config, "improve-check");
  assert.deepEqual(b.unattended!.path.map((p) => `${p.step}:${p.result}`), [
    "plan:planned",
    "implementation:implemented",
    "review:fix-required",
    "fix:fixed",
    "improve-check:ready-for-reflection"
  ]);
  assert.deepEqual([b.unattended!.fix!.runs, b.unattended!.fix!.cap, b.unattended!.fix!.scopeFiles], [1, 1, ["declared.ts"]]);
  assert.equal(b.unattended!.onReject, "halt");
  const text = formatBriefing(b);
  assert.match(text, /修正: 1 回走った（上限 1）— 修正範囲を人は承認していません/);
  assert.match(text, /修正範囲（current-review\.md の ### Files To Modify）: 1 件/);
  assert.match(text, /却下すると、ここで止まり人に渡ります/);

  const rej = reject(ctx.root, ctx.config, "修正の方向が違う");
  assert.equal(rej.kind, "halted");
  const st = readState(ctx.root);
  assert.deepEqual([st.currentStep, st.status, st.haltedReason, st.pendingApproval, st.profile], ["improve-check", "halted", "approval-rejected", null, "lite"]);
  assert.equal(archivedTaskDirs(ctx.root).length, 0, "却下では後始末を走らせない");
  assert.ok(existsSync(path.join(ctx.root, "current-review.md")));
});

// Test 305 — 修正は 1 回だけ: improve-check が fix-incomplete を返すと、2 回目の fix へ**入る前に** escalation で止まる。
// resume しても同じ場所で止まる（回数は増えない・fix へ入らない）
test("305: a second fix is never entered — improve-check escalates, and resume escalates again", () => {
  const ctx = startLite();
  doPlan(ctx);
  doImplementation(ctx);
  doReview(ctx, "fix-required");
  doFix(ctx);
  const o = doImproveCheck(ctx, "fix-incomplete");
  assert.equal(o.kind, "halted");
  assert.equal(o.kind === "halted" && o.reason, "escalation");
  const st = readState(ctx.root);
  assert.deepEqual([st.currentStep, st.status, st.haltedReason, st.fixAttempts], ["improve-check", "halted", "escalation", 1]);
  assert.equal(events(ctx.root, "transition").filter((e) => e.to === "fix").length, 1, "fix へ入ったのは 1 回");

  const again = resume(ctx.root, ctx.config);
  assert.equal(again.kind === "halted" && again.reason, "escalation");
  assert.deepEqual([readState(ctx.root).currentStep, readState(ctx.root).fixAttempts], ["improve-check", 1]);
  assert.equal(events(ctx.root, "transition").filter((e) => e.to === "fix").length, 1);
});

// Test 306 — 変更ファイル数の上限（宣言）: 超えたら halt せず**承認待ち**で止まる（state は壊れない）。
// 承認すれば進み、却下すれば plan をやり直す。上限ちょうどは止まらない
test("306: declaring more files than the limit stops for a human (not a halt); approve continues, reject reruns", () => {
  const six = ["a.ts", "b.ts", "c.ts", "d.ts", "e.ts", "f.ts"];
  const ctx = startLite(six);
  assert.equal(ctx.config.profiles!.lite.limits!.maxChangedFiles, 5);
  const o = doPlan(ctx, six);
  assert.equal(o.kind, "awaiting-approval");
  assert.equal(o.kind === "awaiting-approval" && o.asked?.[0].type, "change-limit");
  assert.match((o as any).asked[0].message, /上限超過: 宣言 6 件 > 上限 5/);
  const st = readState(ctx.root);
  assert.deepEqual([st.currentStep, st.status, st.pendingApproval, st.haltedReason], ["plan", "awaiting-approval", "plan", null]);
  assert.equal(events(ctx.root, "workflow.halted").length, 0, "halt ではない");
  assert.match(formatBriefing(buildBriefing(ctx.root, ctx.config, "plan")), /⚠ 確認が要る違反 \[change-limit\]: 上限超過: 宣言 6 件/);

  assert.equal(reject(ctx.root, ctx.config, "分割する").kind, "rerun");
  assert.deepEqual([readState(ctx.root).currentStep, readState(ctx.root).status], ["plan", "ready"]);

  // やり直して上限ちょうど → 止まらない
  assert.equal(to(doPlan(ctx, six.slice(0, 5))), "implementation");

  // 別のタスク: 超えたまま承認すれば進む（人が承知して通した）
  const ctx2 = startLite(six);
  assert.equal(doPlan(ctx2, six).kind, "awaiting-approval");
  assert.equal(to(approve(ctx2.root, ctx2.config)), "implementation");
  assert.equal(events(ctx2.root, "approval.granted").length, 1);
});

// Test 307 — 変更ファイル数の上限（実際）: 宣言は上限内でも、実際に変えた数が超えたら implementation で承認待ち。
// 数え方は diff-scope と同じ baseline（開始前から汚れていたファイルは数えない）。承認すれば review へ進む
test("307: changing more files than the limit stops implementation for a human; pre-existing dirt is not counted", () => {
  const six = ["a.ts", "b.ts", "c.ts", "d.ts", "e.ts", "f.ts"];
  const ctx = startLite([...six, "dirty1.ts", "dirty2.ts"]);
  put(ctx.repoRoot, "dirty1.ts", "開始前から未コミット\n");
  put(ctx.repoRoot, "dirty2.ts", "開始前から未コミット\n");
  assert.equal(to(doPlan(ctx, six.slice(0, 5))), "implementation"); // baseline はここで取られる
  const o = doImplementation(ctx, six);
  assert.equal(o.kind, "awaiting-approval");
  assert.match((o as any).asked[0].message, /上限超過: 変更 6 件 > 上限 5/);
  assert.doesNotMatch((o as any).asked[0].message, /dirty/);
  assert.deepEqual([readState(ctx.root).currentStep, readState(ctx.root).status], ["implementation", "awaiting-approval"]);
  // diff-scope（report）は今までどおり別に報告する（宣言外の f.ts）
  const results = events(ctx.root, "validation.completed").pop().results;
  assert.equal(results.find((r: any) => r.type === "diff-scope").status, "failed");
  assert.equal(to(approve(ctx.root, ctx.config)), "review");

  // 上限内なら止まらない（汚れは数えない）
  const ok = startLite([...six, "dirty1.ts"]);
  put(ok.repoRoot, "dirty1.ts", "開始前から未コミット\n");
  doPlan(ok, six.slice(0, 5));
  assert.equal(to(doImplementation(ok, six.slice(0, 5))), "review");
});

// Test 308 — change-limit 単体: 上限が設定されていなければ skipped（「上限内だった」と同じ表示にしない）。
// 宣言節が無ければ failed。ディレクトリ宣言は 1 件と数え、その旨を残す
test("308: change-limit is skipped (not passed) when no limit is configured, and fails when the declaration is unreadable", () => {
  const { root, config } = makeRoot();
  const v: ValidatorRef = { type: "change-limit", onViolation: "ask", count: "declared", declaredFilesFrom: "context-package.md" } as ValidatorRef;
  writeIn(root, "context-package.md", pkg(["a.ts", "src/dir/"]));
  const none = runValidators(root, config, [v], { stepId: "implementation", fixAttempts: 0 });
  assert.equal(none.results[0].status, "skipped", "プロファイルなし・max なし");
  assert.equal(none.violations.length, 0);

  const withMax = runValidators(root, config, [{ ...v, max: 1 } as ValidatorRef], { stepId: "implementation", fixAttempts: 0 });
  assert.equal(withMax.results[0].status, "failed");
  assert.match(withMax.results[0].message, /宣言 2 件 > 上限 1.*ディレクトリ宣言 1 件は 1 件と数えた/);
  assert.equal(withMax.halt, false, "ask は halt ではない");
  assert.equal(withMax.violations[0].onViolation, "ask");

  writeIn(root, "context-package.md", "# Files\n(節が無い)\n");
  const broken = runValidators(root, config, [{ ...v, max: 9 } as ValidatorRef], { stepId: "implementation", fixAttempts: 0 });
  assert.equal(broken.results[0].status, "failed", "数えられないことを上限内と扱わない");

  const changed = runValidators(root, config, [{ ...v, count: "changed", max: 9 } as ValidatorRef], { stepId: "implementation", fixAttempts: 0 });
  assert.equal(changed.results[0].status, "skipped", "この工程の baseline が無ければ数えられない");
});

// Test 309 — 人の判断が要るときは plan で止まる（設計 H）: ux-decision-required は承認待ち。承認すると plan をやり直す
test("309: plan stops for a human on ux-decision-required and reruns after approval", () => {
  const ctx = startLite();
  const o = doPlan(ctx, ["declared.ts"], "ux-decision-required", "- OD-1 [要回答] 空状態の文言（推奨を立てられない: 業務判断）");
  assert.equal(o.kind, "awaiting-approval");
  assert.equal((o as any).asked, undefined, "上限の違反ではなく、結果による停止");
  const next = approve(ctx.root, ctx.config);
  assert.equal(to(next), "plan");
  assert.equal(readState(ctx.root).currentStep, "plan");
  assert.equal(to(doPlan(ctx)), "implementation", "回答を織り込んだ再実行は止まらずに進む");
});

// Test 310 — plan の契約: review が読む 3 節が無ければ halt（読み替え先が無いまま進まない）
test("310: plan halts when the three review sections are missing from current-task.md", () => {
  const ctx = startLite();
  writeIn(ctx.root, "current-task.md", validTask); // 通常の形のまま（3 節なし）
  writeIn(ctx.root, "context-package.md", pkg(["declared.ts"]));
  writeIn(ctx.root, "codex-prompt.md", validCodexPrompt);
  writeStatus(ctx.root, { step: "plan", result: "planned", reason: "x" });
  const o = runStep(ctx.root, ctx.config, "plan");
  assert.equal(o.kind, "halted");
  assert.match((o as any).message, /Open Decisions/);
});

// Test 311 — 途中で落ちても同じ工程からやり直せる: 承認後・state の確定前に落ちる → resume が後始末を冪等に完了させる
// （archive は 1 つ・inbox の塊は 1 つ）。工程の途中（成果物を書く前）で落ちた場合は state がそのままなので、同じ run が同じ工程を見る
test("311: a crash before the final commit resumes the same step and completes postActions idempotently", () => {
  const ctx = startLite();
  toFinalGate(ctx, "- 持ち越し A");
  // 後始末の途中（archive と inbox への持ち越しの後）で 1 回だけ落ちる
  let failOnce = true;
  const reg: PostActionRegistry = {
    ...defaultPostActions,
    discardAttempts: (c) => {
      if (failOnce) {
        failOnce = false;
        throw new Error("injected: disk error");
      }
      defaultPostActions.discardAttempts(c);
    }
  };
  const crashed = approve(ctx.root, ctx.config, { postActions: reg });
  assert.equal(crashed.kind === "halted" && crashed.reason, "post-action-failed");
  const st = readState(ctx.root);
  assert.equal(st.currentStep, "review", "確定していない");
  assert.deepEqual(st.pendingTransition?.completedPostActions, ["writeTaskMetadata", "archiveArtifacts", "carryBacklog"], "1 件ごとのチェックポイント");
  const done = resume(ctx.root, loadConfig(ctx.root), { postActions: reg });
  assert.equal(to(done), "complete");
  assert.equal(archivedTaskDirs(ctx.root).length, 1, "archive は 1 つ");
  assert.equal(backlogInboxCount(ctx.root), 1, "inbox へ二重に積まない");
  assert.equal(events(ctx.root, "transition").pop().taskBoundary, true, "resume で確定した遷移にも境界の印");

  // 工程の途中で止まった場合: state は plan のまま。もう一度 run しても同じ工程
  const ctx2 = startLite();
  const before = stateText(ctx2.root);
  writeStatus(ctx2.root, { step: "plan", result: "planned", reason: "x" }); // 成果物を書き終える前に落ちた
  assert.equal(runStep(ctx2.root, ctx2.config, "plan").kind, "halted");
  assert.equal(readState(ctx2.root).currentStep, "plan");
  assert.equal(resume(ctx2.root, ctx2.config).kind, "halted", "入力が揃うまで同じ場所");
  assert.equal(JSON.parse(before).currentStep, readState(ctx2.root).currentStep);
  assert.equal(to(doPlanAfterHalt(ctx2)), "implementation");
});

function doPlanAfterHalt(ctx: Ctx) {
  writeIn(ctx.root, "current-task.md", liteTask());
  writeIn(ctx.root, "context-package.md", pkg(["declared.ts"]));
  writeIn(ctx.root, "codex-prompt.md", validCodexPrompt);
  writeStatus(ctx.root, { step: "plan", result: "planned", reason: "x" });
  return resume(ctx.root, ctx.config);
}

// Test 312 — 2 タスク連続（new-artifact-checklist の 2 周目）: それぞれの archive に自分の成果物だけが残り、
// 2 本目の archive に 1 本目の attempts が入らない。inbox は 2 本分が別々の塊で積まれる
test("312: two lite tasks in a row keep separate archives; the second carries nothing from the first", async () => {
  const ctx = startLite();
  toFinalGate(ctx, "- 持ち越し A");
  approve(ctx.root, ctx.config);
  for (const f of ["task-metadata.json", "ac-manifest.json", "ac-result.json", "scope-violation-report.md"]) {
    assert.equal(existsSync(path.join(ctx.root, f)), false, `${f} が次のタスクへ残らない`);
  }

  await new Promise((r) => setTimeout(r, 1100)); // archive の置き場は秒単位の日付時刻
  const second = newLiteTask(ctx);
  assert.equal(readFileSync(path.join(second.root, "current-task.md"), "utf8"), readFileSync(path.join(rootPaths(second.root).templatesDir, "current-task.md"), "utf8"));
  assert.equal(to(doPlan(second)), "implementation");
  assert.equal(to(doImplementation(second)), "review");
  assert.equal(to(doReview(second, "fix-required", "- 持ち越し B")), "fix");
  assert.equal(to(doFix(second)), "improve-check");
  assert.equal(doImproveCheck(second, "ready-for-reflection").kind, "awaiting-approval");
  assert.equal(to(approve(second.root, second.config)), "complete");

  const dirs = archivedTaskDirs(ctx.root);
  assert.equal(dirs.length, 2, "2 本が別々に残る");
  const [newer, older] = dirs.map((d) => path.join(archiveOf(ctx.root), d));
  assert.deepEqual(readdirSync(path.join(older, "attempts")).sort(), ["result-1.md"]);
  assert.deepEqual(readdirSync(path.join(newer, "attempts")).sort(), ["result-1.md", "result-2.md"], "2 本目の実装と修正の分だけ（1 本目の分は入らない）");
  assert.equal(JSON.parse(readFileSync(path.join(newer, "task-metadata.json"), "utf8")).metrics.fixAttempts, 1);
  assert.equal(JSON.parse(readFileSync(path.join(older, "task-metadata.json"), "utf8")).metrics.fixAttempts, 0);
  assert.equal(readState(ctx.root).fixAttempts, 0, "回数は次のタスクへ持ち越さない");

  const inbox = readFileSync(path.join(ctx.root, BACKLOG_INBOX_FILE), "utf8");
  assert.equal(backlogInboxCount(ctx.root), 2);
  assert.ok(inbox.indexOf("持ち越し A") < inbox.indexOf("持ち越し B"));
  // 2 本目の窓は 2 本目の記録だけ
  const boundaries = events(ctx.root, "transition").filter((e) => e.taskBoundary);
  assert.deepEqual(boundaries.map((e) => e.from), ["review", "improve-check"]);
});

// Test 313 — inbox を空にするのは通常タスクの振り返り。**却下では消えない**（backlog.md はスナップショットへ戻るので、消すと持ち越しが失われる）。
// 承認で消え、写しはそのタスクの archive に残る
test("313: the normal reflection consumes backlog-inbox.md only on approval; a rejection leaves it for the rerun", () => {
  const ctx = startLite();
  toFinalGate(ctx, "- 持ち越し A");
  approve(ctx.root, ctx.config);
  assert.equal(backlogInboxCount(ctx.root), 1);

  // 次は通常のタスク。振り返りまで進んだところから
  resetForNewTask(ctx.root, loadConfig(ctx.root));
  const config = loadConfig(ctx.root);
  assert.ok(config.steps.reflection.inputs!.some((i) => i.path === BACKLOG_INBOX_FILE && i.optional), "振り返りの入力に宣言されている");
  assert.ok(config.steps.reflection.postActions!.indexOf("clearBacklogInbox") > config.steps.reflection.postActions!.indexOf("archiveArtifacts"));
  setStep(ctx.root, "improve-check", { fixAttempts: 1 });
  writeStatus(ctx.root, { step: "improve-check", result: "ready-for-reflection", reason: "x" });
  assert.equal(to(runStep(ctx.root, config, "improve-check")), "reflection");

  const backlogBefore = readFileSync(path.join(ctx.root, "backlog.md"), "utf8");
  const reflect = (): void => {
    writeIn(ctx.root, "backlog.md", readFileSync(path.join(ctx.root, "backlog.md"), "utf8") + "\n## BL-901\n- 持ち越し A（inbox から）\n");
    writeIn(ctx.root, "task-metadata.json", validTaskMetadata);
    writeStatus(ctx.root, { step: "reflection", result: "feature-complete", reason: "x" });
  };
  reflect();
  assert.equal(runStep(ctx.root, config, "reflection").kind, "awaiting-approval");
  assert.equal(reject(ctx.root, config, "書式を直す").kind, "rerun");
  assert.equal(readFileSync(path.join(ctx.root, "backlog.md"), "utf8"), backlogBefore, "backlog.md は戻る");
  assert.equal(backlogInboxCount(ctx.root), 1, "inbox は残る（再実行でもう一度取り込める）");

  reflect();
  runStep(ctx.root, config, "reflection");
  assert.equal(approve(ctx.root, config).kind, "transitioned");
  assert.equal(existsSync(path.join(ctx.root, BACKLOG_INBOX_FILE)), false, "承認で消える");
  assert.equal((readFileSync(path.join(ctx.root, "backlog.md"), "utf8").match(/## BL-901/g) ?? []).length, 1, "二重に転記されない");
  const newest = path.join(archiveOf(ctx.root), archivedTaskDirs(ctx.root)[0]);
  assert.match(readFileSync(path.join(newest, BACKLOG_INBOX_FILE), "utf8"), /持ち越し A/, "写しがタスクの記録に残る");
});

// ---------------------------------------------------------------------------------------------
// auto: 同じ判定器・同じ停止条件

const AUTO_RESULT: Record<string, string> = {
  plan: "planned",
  implementation: "implemented",
  review: "ready",
  fix: "fixed",
  "improve-check": "ready-for-reflection"
};

/** runtime と同じ宣言の足し方: lite の全工程に executor と auto: true（雛形は clipboard のまま） */
function zonedLite(config: WorkflowConfig): WorkflowConfig {
  const steps = { ...config.steps };
  for (const id of Object.keys(AUTO_RESULT)) {
    steps[id] = { ...steps[id], executor: id === "implementation" || id === "fix" ? "codex" : "claude", auto: true };
  }
  return { ...config, steps };
}

function fakeExecutor(ctx: Ctx, results: Partial<Record<string, string>> = {}, modify: string[] = ["declared.ts"]): { executor: StepExecutor; calls: string[] } {
  const calls: string[] = [];
  const executor: StepExecutor = {
    name: "codex",
    async execute(req): Promise<ExecutorResult> {
      const id = req.step.id;
      calls.push(id);
      const result = results[id] ?? AUTO_RESULT[id];
      if (id === "plan") {
        writeIn(ctx.root, "current-task.md", liteTask());
        writeIn(ctx.root, "context-package.md", pkg(modify));
        writeIn(ctx.root, "codex-prompt.md", validCodexPrompt);
      }
      if (id === "implementation" || id === "fix") {
        put(ctx.repoRoot, "declared.ts", `auto ${calls.length}\n`);
        writeIn(ctx.root, "current-result.md", validResult);
      }
      if (id === "review") writeIn(ctx.root, "current-review.md", review(["declared.ts"]));
      writeStatus(ctx.root, { step: id, result, reason: "fake executor" });
      return { ok: true, outputs: ["current-status.json"] };
    }
  };
  return { executor, calls };
}

// Test 314 — auto は lite でも同じ判定器。起票から最後のゲートまで無人で進み、人の番（終了コード 0）で止まる。
// 区間の構造検査（retryPolicy を通らない循環が無い）と予算の導出は、onResults のゲートを「止まる結果だけ切れる」として見る
test("314: auto drives a lite task from plan to the final gate and stops there as the human's turn", async () => {
  const ctx = startLite();
  const cfg = zonedLite(ctx.config);
  assert.equal(findUnboundedCycle(cfg), null, "plan の再実行（ux-decision-required）は承認で切れる。fix の循環は retryPolicy を通る");
  // plan → implementation → review →(fix-required は無人)→ fix → improve-check まで 1 回の起動でたどれる
  assert.ok(deriveAutoBudget(cfg).total >= 5, `予算が無人でたどる辺を見落としていない: ${deriveAutoBudget(cfg).total}`);

  const a = fakeExecutor(ctx);
  const r = await runAuto(ctx.root, cfg, { executor: a.executor });
  assert.deepEqual(a.calls, ["plan", "implementation", "review"]);
  assert.deepEqual([r.stop, r.condition, r.exitCode, r.step], ["gate", "A1", AUTO_EXIT.humanTurn, "review"]);
  assert.equal(events(ctx.root, "approval.granted").length, 0);
  assert.equal(to(approve(ctx.root, ctx.config)), "complete");
  assert.equal(events(ctx.root, "approval.granted").length, 1, "起票から完了まで承認は 1 回");

  // 修正ありの道: fix を 1 回走らせ、完了の直前のゲートで止まる
  const ctx2 = startLite();
  const b = fakeExecutor(ctx2, { review: "fix-required" });
  const r2 = await runAuto(ctx2.root, zonedLite(ctx2.config), { executor: b.executor });
  assert.deepEqual(b.calls, ["plan", "implementation", "review", "fix", "improve-check"]);
  assert.deepEqual([r2.stop, r2.condition, r2.step], ["gate", "A1", "improve-check"]);

  // 修正が直しきれない: 2 回目の fix を実行せずに止まる（A5 = escalation・人に渡す）
  const ctx3 = startLite();
  const c = fakeExecutor(ctx3, { review: "fix-required", "improve-check": "fix-incomplete" });
  const r3 = await runAuto(ctx3.root, zonedLite(ctx3.config), { executor: c.executor });
  assert.deepEqual(c.calls, ["plan", "implementation", "review", "fix", "improve-check"], "fix は 1 回だけ");
  assert.equal(r3.condition, "A5");
  assert.equal(readState(ctx3.root).haltedReason, "escalation");

  // 上限超過: plan の直後に人の番として止まる（halt ではない・終了コード 0）
  const six = ["a.ts", "b.ts", "c.ts", "d.ts", "e.ts", "f.ts"];
  const ctx4 = startLite(six);
  const d = fakeExecutor(ctx4, {}, six);
  const r4 = await runAuto(ctx4.root, zonedLite(ctx4.config), { executor: d.executor });
  assert.deepEqual(d.calls, ["plan"]);
  assert.deepEqual([r4.stop, r4.condition, r4.exitCode], ["gate", "A1", AUTO_EXIT.humanTurn]);
  assert.deepEqual([readState(ctx4.root).status, readState(ctx4.root).haltedReason], ["awaiting-approval", null]);
});

// Test 315 — 集計（aiw status --summary の実測）は、lite のタスクでも今のタスクの窓だけを見る
test("315: observed stats see only the current task after a lite task completes", () => {
  const ctx = startLite();
  toFinalGate(ctx);
  approve(ctx.root, ctx.config);
  const after = buildObserved(ctx.root);
  assert.equal(JSON.stringify(after).includes('"plan"'), false, "完了したタスクの工程が、次のタスクの集計に混ざらない");
});

// Test 316 — プロファイルの工程が宣言した Skill / Instructions / プロンプトが出荷物に実在し、versions にも載っている（Test 88 のプロファイル版）。
// review は通常の Skill をそのまま使い、読み替えの指示（lite-review）だけが足される。通常の review には入らない
test("316: every skill/instruction/prompt declared by the lite profile resolves and is versioned", () => {
  const { root, config } = makeRoot();
  const lite = applyProfile(config, "lite");
  const versions = (lite.versions ?? {}) as any;
  for (const step of Object.values(lite.steps)) {
    const a = assembleStepPrompt(root, step.id, step);
    if (step.skill) {
      assert.ok(a.parts.some((p) => p.kind === "skill"), `${step.id}: skills/${step.skill}/SKILL.md が assets に無い`);
      assert.equal(typeof versions.skills?.[step.skill], "number", `versions.skills.${step.skill} が無い`);
    }
    for (const name of step.instructions ?? []) {
      assert.ok(a.parts.some((p) => p.kind === "instructions" && p.name === name), `${step.id}: instructions/${name}.md が assets に無い`);
      assert.equal(typeof versions.instructions?.[name], "number", `versions.instructions.${name} が無い`);
    }
  }
  assert.equal(lite.steps.plan.skill, "plan");
  assert.equal(typeof versions.prompts?.plan, "number", "versions.prompts.plan が無い");
  assert.equal(lite.steps.review.skill, config.steps.review.skill, "review の Skill は通常と同じ");
  assert.deepEqual(lite.steps.review.instructions, [...(config.steps.review.instructions ?? []), "lite-review"]);
  assert.equal((config.steps.review.instructions ?? []).includes("lite-review"), false, "通常の review には読み替えを足さない");
  assert.equal(lite.steps.review.inputs!.some((i) => i.path === "research-findings.md"), false, "lite の review は findings を入力に持たない");
  assert.equal(lite.steps["improve-check"].inputs!.some((i) => i.path === "research-findings.md"), false);
});
