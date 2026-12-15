import { copyFileSync, cpSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  createOutputStubsFor,
  processCompletion,
  resume as resumePipeline,
  writeRejectionNote,
  type CompletionOptions,
  type PipelineOutcome
} from "./completion.js";
import { appendEvent } from "./eventLog.js";
import { captureSnapshot, restoreSnapshot } from "./knowledgeSnapshot.js";
import { getExecutor } from "./executors/index.js";
import type { ExecutorRequest, ExecutorResult, StepExecutor } from "./executors/types.js";
import {
  DEFAULT_IDLE_TIMEOUT_MS,
  DEFAULT_TOTAL_TIMEOUT_MS,
  classifyTimeout,
  createWatchdog,
  type TimeoutKind,
  type Watchdog
} from "./watchdog.js";
import { deleteBaseline } from "./gitScope.js";
import { describeUnfilled, unfilledHumanInputs, type UnfilledInput } from "./humanInput.js";
import { applyProfile, getStep, loadWorkflow } from "./loader.js";
import { parseFeaturePhases } from "./postActions.js";
import { ASSETS_DIR, rootPaths } from "./paths.js";
import { readState, updateState, writeState } from "./state.js";
import { readStatus } from "./status.js";
import {
  DEFAULT_ENGINE_STATE,
  type EngineState,
  type HaltedReason,
  type PendingTransition,
  type Status,
  type WorkflowConfig,
  type WorkflowStep
} from "./types.js";
import { versionInfo } from "./versions.js";

// Plain operational error: exits non-zero, mutates NO workflow state (distinct from a halt).
export class EngineError extends Error {}

/**
 * BL-392: 人が書く入力（`humanInput: true`）がまだ書かれていないので、claude / codex のステップを起動しなかった。
 * 拒否であって失敗ではない（state は触らない・executor も呼ばない）。drive はこれを見て、y / n / a を聞き直す
 */
export class UnfilledInputError extends EngineError {
  constructor(
    readonly step: string,
    readonly unfilled: UnfilledInput[]
  ) {
    super(
      `"${step}" を起動しませんでした: 人が書く入力がまだ書かれていません — ${describeUnfilled(unfilled)}。` +
        `依頼を書いてから、もう一度実行してください（state は変えていません）。`
    );
  }
}

export function initRoot(root: string, force = false): void {
  const p = rootPaths(root);
  if (existsSync(p.workflowYaml) && !force) {
    throw new EngineError(`already initialized: ${p.workflowYaml} exists (use --force to overwrite config).`);
  }
  for (const dir of [p.configDir, p.schemasDir, p.promptsDir, p.skillsDir, p.instructionsDir, p.templatesDir, p.attemptsDir, p.archiveDir, p.runsDir, p.researchDir]) {
    mkdirSync(dir, { recursive: true });
  }
  cpSync(path.join(ASSETS_DIR, "config"), p.configDir, { recursive: true });
  cpSync(path.join(ASSETS_DIR, "schemas"), p.schemasDir, { recursive: true });
  cpSync(path.join(ASSETS_DIR, "prompts"), p.promptsDir, { recursive: true });
  // M2: Skill / Instructions。assets に無ければ空のまま（宣言していなければ使われない）。
  // local-environment.md は runtime 専用なので assets には置かない（KI-01 の解消）。
  for (const [src, dest] of [
    ["skills", p.skillsDir],
    ["instructions", p.instructionsDir]
  ] as const) {
    const from = path.join(ASSETS_DIR, src);
    if (existsSync(from)) {
      cpSync(from, dest, { recursive: true });
    }
  }
  cpSync(path.join(ASSETS_DIR, "templates"), p.templatesDir, { recursive: true });
  cpSync(path.join(ASSETS_DIR, "seeds"), p.root, { recursive: true });

  // seed the working current-* files from templates
  for (const f of ["current-task.md", "current-result.md", "current-review.md"]) {
    copyFileSync(path.join(p.templatesDir, f), path.join(p.root, f));
  }
  if (!existsSync(p.eventLog)) {
    writeFileSync(p.eventLog, "", "utf8");
  }
  writeState(root, { ...DEFAULT_ENGINE_STATE });
}

/**
 * 次のタスクへ向けてランタイムを戻す（`aiw new-task` の実体）。
 *
 * **CLI ではなくエンジンに置く。** state と成果物を書き換える操作であり、表示ではないため
 * （CLI は結果を出すだけ、という既存の分離）。テストが CLI を起動せずに固定できる利点もある。
 *
 * ⚠️ `current-status.json` は**テンプレートへ戻すのではなく削除する**（`task-metadata.json` と
 * 同じ扱い・同じ理由）。実測 2026-09-04: 前タスクの宣言が残ったまま新しい依頼を書いて
 * `aiw run task-planning` したところ、**残骸がたまたま `"step": "task-planning"` だったので
 * preflight の一致検査を素通りし、古い計画が承認ゲートまで到達した**。
 * 空テンプレートを置く案も同じ穴を残す（step さえ一致すれば通る）ので、**無い状態**にして
 * 「まだ誰も宣言していない」を表現する。不在なら file-exists がファイル名を挙げて止まる。
 *
 * @returns 戻したファイル（root 相対）と、削除した宣言ファイル名
 */
export function resetForNewTask(
  root: string,
  loaded: WorkflowConfig,
  opts: { profile?: string | null } = {}
): { restored: string[]; discarded: string[]; profile: string | null; entry: string } {
  // 2026-12-15（docs/design-lite.md G）: 次のタスクのプロファイルを決めるのはここだけ。前のタスクのプロファイルは引き継がない
  // （渡された設定が前のタスクのプロファイルで差し替え済みなら、workflow.yaml を読み直して素の設定から当て直す）。
  // 未知のプロファイル・feature の途中は、**何も変える前に**拒否する
  const profile = opts.profile ?? null;
  const base = loaded.activeProfile ? loadWorkflow(root) : loaded;
  let config: WorkflowConfig;
  try {
    config = applyProfile(base, profile);
  } catch (error) {
    throw new EngineError(`${error instanceof Error ? error.message : String(error)}（state は変えていません）`);
  }
  if (profile !== null) {
    const phases = parseFeaturePhases(root);
    if (phases !== null && phases.length > 0) {
      throw new EngineError(
        `プロファイル "${profile}" は単一タスク専用です。feature.md に Phase list があるので起票しませんでした（state は変えていません）。`
      );
    }
  }
  const entry = profile !== null ? config.profiles![profile].entry : DEFAULT_ENGINE_STATE.currentStep;
  const { templatesDir } = rootPaths(root);
  const abs = path.resolve(root);
  const restored: string[] = [];
  for (const f of ["user-task.md", "current-task.md", "current-result.md", "current-review.md"]) {
    const tmpl = path.join(templatesDir, f);
    if (existsSync(tmpl)) {
      copyFileSync(tmpl, path.join(abs, f));
      restored.push(f);
    }
  }
  // 前タスクの baseline と違反レポートが次タスクの検査を汚さないように消す。
  deleteBaseline(root);
  const statusFile = String(config.settings.statusFile ?? "current-status.json");
  const discarded: string[] = [];
  for (const f of ["scope-violation-report.md", statusFile]) {
    const target = path.join(abs, f);
    if (existsSync(target)) {
      discarded.push(f);
    }
    rmSync(target, { force: true });
  }
  const prev = readState(root);
  writeState(root, {
    ...DEFAULT_ENGINE_STATE,
    currentStep: entry,
    cleanReviewStreak: prev.cleanReviewStreak,
    ...(profile !== null ? { profile } : {})
  });
  // 小枠B: task-planning が claude executor なら、遷移で入るときと同じ 0 バイトスタブを作る（Edit は既存ファイルしか書けない）。
  // current-status.json は上で消したので、ここで 0 バイトになる——空の JSON は json-schema が halt するので「まだ誰も宣言していない」は保たれる。
  // clipboard のときは何もしない（createOutputStubsFor が executor を見る）。記録は遷移のときと同じ stub.created
  createOutputStubsFor(root, config, entry, { via: "new-task" });
  // 小枠A: 入るときのスナップショット（task-planning は feature.md をその場で書き換える）。遷移で入るときと同じ
  const entryStep = config.steps[entry];
  if (entryStep) captureSnapshot(root, entryStep, { via: "new-task" });
  return { restored, discarded, profile, entry };
}

/**
 * 設定を読み、進行中のタスクのプロファイル（state.json の `profile`）を当てて返す（docs/design-lite.md A・G）。
 * プロファイル未指定なら workflow.yaml の `steps` そのまま（applyProfile は null を素通しする）。
 * run / exec / auto / drive / next / status / resume はここで差し替えた設定を受け取るだけで、プロファイルの分岐を持たない
 */
export function loadConfig(root: string): WorkflowConfig {
  const config = loadWorkflow(root);
  let profile: string | null | undefined;
  try {
    profile = readState(root).profile;
  } catch {
    profile = undefined; // state.json が壊れているときの報告は、state を読む各コマンドの仕事
  }
  try {
    return applyProfile(config, profile);
  } catch (error) {
    throw new EngineError(error instanceof Error ? error.message : String(error));
  }
}

// Preconditions shared by `aiw run` and `aiw exec`: the workflow must be live, unblocked, and
// pointing at the step being asked for. Reads state; never mutates it.
function assertStepRunnable(state: EngineState, config: WorkflowConfig, stepId: string): WorkflowStep {
  if (state.status === "halted") {
    throw new EngineError(`workflow is halted (${state.haltedReason}). Use "aiw resume" or "aiw status".`);
  }
  if (state.pendingApproval) {
    throw new EngineError(`awaiting approval for "${state.pendingApproval}". Use "aiw approve" or "aiw reject <reason>".`);
  }
  // プロファイルのタスク中に、そのプロファイルに無い工程名を打った（docs/design-lite.md G）。state は変えない
  if (config.activeProfile && !config.steps[stepId]) {
    const own = Object.values(config.steps).filter((s) => !s.standalone).map((s) => s.id);
    throw new EngineError(
      `"${stepId}" はプロファイル "${config.activeProfile}" の工程ではありません（${own.join(" / ")}）。` +
        `現在の工程は "${state.currentStep}" です（state は変えていません）。`
    );
  }
  const step = getStep(config, stepId); // throws Engine-style on unknown; wrap:
  if (stepId !== state.currentStep) {
    throw new EngineError(`current step is "${state.currentStep}", not "${stepId}".`);
  }
  return step;
}

// Pre-flight for a common Phase-1 timing slip, shared by `aiw run` and `aiw next`: running a step
// right after `approve` transitioned here, while current-status.json still holds the *previous*
// step's declaration. That would hit the §7.7 step-match check and halt (invalid-status). Detect
// only this benign case (status.step == the just-completed step) and return the stale step id;
// any other mismatch returns null and still falls through to the halt.
//
// Detection ONLY — the wording stays with each caller (`run` throws an imperative EngineError,
// `next` returns a suggestion). Having the predicate in two places is what let their orderings
// drift apart, so it lives here now.
//
// NOTE for M4 (`aiw auto`): on detection `run` throws an EngineError, NOT a halt — state.json is
// left untouched and status stays "ready". If `aiw auto` treats this error as retryable it will
// spin forever: run → EngineError → state unchanged → run. The auto loop must treat "an error that
// ended without advancing state" as its own stop condition.
// → M5 で実装済み: auto はこの関数を **exec の後・run の前にだけ**呼び、当たれば A17（無進行・終了コード 5）で止まる
//   （engine/auto.ts）。exec の前に呼ぶと、遷移の直後は毎回当たるので全ステップの手前で止まる（設計 課題E の初版の誤り）。
export function staleStatusStep(
  root: string,
  config: WorkflowConfig,
  state: EngineState,
  stepId: string
): string | null {
  let st: Status | null = null;
  try {
    st = readStatus(root, config.settings.statusFile);
  } catch {
    st = null; // malformed JSON: let the json-schema validator handle it in the pipeline
  }
  return st && st.step !== stepId && st.step === state.lastCompletedStep ? st.step : null;
}

export type ExecOptions = {
  executor?: StepExecutor; // test seam: bypass the registry (keeps tests off the OS clipboard)
  /** 進行の逐次通知（M3・課題I）。エンジンは中継するだけで、整形と表示は CLI の責務 */
  onProgress?: ExecutorRequest["onProgress"];
  /** 中断シグナル。無人運転で外から止めるための口 */
  signal?: AbortSignal;
};

/**
 * executor の meta から Event Log のトークン欄を取り出す（M3・B-4）。
 *
 * appendEvent は既定で inputTokens / outputTokens / cacheReadTokens を null で埋める。
 *
 * ⚠️ **欄の名前は共通でも意味は executor ごとに違う**（codex の inputTokens はキャッシュ込み、claude はキャッシュ別）。
 * ここは写すだけで意味を揃えない——揃えると「測った値」が加工値になる。合算・比較の禁止と差引の定義は eventLog.ts の appendEvent のコメント。
 * ここで値が取れたときだけ上書きする。**取れなければ null のまま**にすること。
 */
function tokenFields(result: ExecutorResult): Record<string, unknown> {
  const usage = (result.meta as { usage?: Record<string, number | null> } | undefined)?.usage;
  if (!usage) {
    return {};
  }
  return {
    inputTokens: usage.inputTokens ?? null,
    outputTokens: usage.outputTokens ?? null,
    cacheReadTokens: usage.cacheReadTokens ?? null,
    cacheWriteTokens: usage.cacheWriteTokens ?? null,
    reasoningTokens: usage.reasoningTokens ?? null
  };
}

/** 設定値が数値として使えるときだけ返す。文字列や NaN は「未指定」と同じ扱いにする。 */
function numberSetting(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : undefined;
}

/** exec.failed（例外経路）でも、どちらの見張りが撃ったかを残す。 */
function timeoutMeta(watchdog: Watchdog, startedAt: number, totalTimeoutMs: number): Record<string, unknown> {
  const kind = classifyTimeout(watchdog.firedKind(), Date.now() - startedAt, totalTimeoutMs);
  return { ...idleMeta(watchdog), ...(kind ? { timeoutKind: kind } : {}) };
}

/**
 * 沈黙の実測を Event Log へ落とす（**成功した実行でも**）。
 *
 * ⚠️ 失敗時だけ記録すると、**分布の本体が取れない**。「働いている実行はどこまで
 * 黙るのか」を知りたいのだから、記録すべきは成功した実行の方である。
 * これが無いと、次に閾値を見直すときも代理指標（コマンドの所要時間）に戻ることになる
 * ——それを恒久化しないための1フィールド。
 */
function idleMeta(watchdog: Watchdog): Record<string, unknown> {
  const o = watchdog.observe();
  return { maxIdleMs: o.maxIdleMs, progressEvents: o.progressEvents, topIdleMs: o.topIdleMs };
}

/**
 * executor の結果へタイムアウトの種別を書き足す。
 *
 * ⚠️ **executor の判定を覆さない。** ok / failureKind はそのまま。足すのは種別と、
 * 人間が読む理由文字列だけ。executor は「タイムアウトした」までは正しく言えている。
 * エンジンが知っているのは「総上限か、無進行か」の一段だけ細かい情報。
 */
function decorateTimeout(
  result: ExecutorResult,
  kind: TimeoutKind,
  totalTimeoutMs: number,
  idleTimeoutMs: number
): ExecutorResult {
  const limitS = Math.round((kind === "idle" ? idleTimeoutMs : totalTimeoutMs) / 1000);
  const reason =
    kind === "idle"
      ? `無進行タイムアウト: 進行イベントが ${limitS}s 途絶えたため中断した`
      : `総上限タイムアウト: ${limitS}s を超えたため中断した`;
  return {
    ...result,
    error: result.error ? `${reason}（executor: ${result.error}）` : reason,
    meta: { ...(result.meta ?? {}), timeoutKind: kind, totalTimeoutMs, idleTimeoutMs }
  };
}

// `aiw exec <step>`: resolve the step's executor and call it. Produces artifacts only —
// NO validation, NO transition, NO state.json write (§設計原則1). `aiw run` still owns all of that.
export async function execStep(
  root: string,
  config: WorkflowConfig,
  stepId: string,
  opts: ExecOptions = {}
): Promise<ExecutorResult> {
  const state = readState(root);
  const step = assertStepRunnable(state, config, stepId);
  // Note: `run`'s current-status.json pre-flight is deliberately NOT reused here. Before exec,
  // current-status.json legitimately still declares the previous step — that is the normal state,
  // not the timing slip that check exists to catch.
  const executor = opts.executor ?? getExecutor(step.executor);
  const logBase = {
    featureId: state.featureId,
    taskId: state.taskId,
    step: stepId,
    executor: executor.name,
    ...versionInfo(root, config, stepId)
  };
  // BL-392: 人が書く入力がテンプレートのままなら起動しない（スタブも作らない・state も触らない）。
  // clipboard は人が貼る経路なので見ない（不変条件5: clipboard へ戻せば今までどおり）。判定は宣言の executor で行う（偽の executor を渡すテストでも同じ規則）
  if (step.executor !== "clipboard") {
    const unfilled = unfilledHumanInputs(root, step);
    if (unfilled.length > 0) {
      appendEvent(root, "exec.refused", { ...logBase, reason: "unfilled-human-input", unfilled });
      throw new UnfilledInputError(stepId, unfilled);
    }
  }
  // 総上限と無進行の二段構え（engine/watchdog.ts）。**executor の外に置く**ので、
  // codex でも claude でも同じ機構が効く。executor 側は signal を見るだけでよい。
  const totalTimeoutMs =
    numberSetting(step.timeoutMs) ?? numberSetting(config.settings.executorTimeoutMs) ?? DEFAULT_TOTAL_TIMEOUT_MS;
  // ⚠️ 旧キー（codexTimeoutMs / codexIdleTimeoutMs）はここで読まない。読み替えはローダーの migrateSettings だけ。
  const idleTimeoutMs = numberSetting(config.settings.executorIdleTimeoutMs) ?? DEFAULT_IDLE_TIMEOUT_MS;
  // 遷移・new-task を経ずにこのステップへ来たときも、Edit の存在要求を満たしてから起動する（既存は上書きしない・clipboard では何もしない）。
  // 実測 2026-10-27: `aiw init`（assets の task-planning は clipboard）の後に runtime の設定（claude）へ差し替えた環境で、
  // current-status.json が無いまま task-planning を起動し、書けずに終わって file-exists で halt した。
  // 成果物の側を整えるだけで state.json は触らない（設計不変条件1）。記録は遷移のときと同じ stub.created
  createOutputStubsFor(root, config, stepId, { ...logBase, via: "exec" });
  const watchdog = createWatchdog({ totalTimeoutMs, idleTimeoutMs, externalSignal: opts.signal });

  appendEvent(root, "exec.started", { ...logBase, meta: { totalTimeoutMs, idleTimeoutMs } });
  const startedAt = Date.now();
  let result: ExecutorResult;
  try {
    result = await executor.execute({
      root,
      config,
      step,
      // 進行イベントは無進行タイマーの餌でもある。**中継の前に notify する**
      // （表示側が例外を投げても見張りが止まらないように）。
      onProgress: (e) => {
        watchdog.notify();
        opts.onProgress?.(e);
      },
      signal: watchdog.signal,
      timeoutMs: totalTimeoutMs
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    appendEvent(root, "exec.failed", { ...logBase, message, meta: timeoutMeta(watchdog, startedAt, totalTimeoutMs) });
    throw error;
  } finally {
    watchdog.dispose();
  }
  // M3: executor が測ったトークンを Event Log の既存フィールドへ写す。
  // これが「token 系が全件 null」の解消点。executor が測れなかった場合は null のまま
  // （0 に丸めない。「測れなかった」と「0 だった」を混ぜない）。
  // ⚠️ **どちらの見張りが撃ったかを潰さない。** executor 側は「タイムアウトした」しか
  // 言えない（abort されると SIGTERM で終わるので総上限と区別が付かない）。
  // 理由を知っているのはエンジンだけなので、ここで meta と error に書き分ける。
  const timeoutKind = classifyTimeout(watchdog.firedKind(), Date.now() - startedAt, totalTimeoutMs);
  const decorated = timeoutKind ? decorateTimeout(result, timeoutKind, totalTimeoutMs, idleTimeoutMs) : result;

  appendEvent(root, decorated.ok ? "exec.completed" : "exec.failed", {
    ...logBase,
    ...tokenFields(decorated),
    outputs: decorated.outputs,
    failureKind: decorated.failureKind ?? null,
    // BL-238: transient の内訳（executor が生のイベントから分類したもの）。無いときは null（中断・成功・permanent）
    transientCause: decorated.transientCause ?? null,
    message: decorated.error ?? null,
    meta: { ...(decorated.meta ?? {}), ...idleMeta(watchdog) }
  });
  return decorated;
}

export function runStep(root: string, config: WorkflowConfig, stepId: string, opts: CompletionOptions = {}): PipelineOutcome {
  const state = readState(root);
  const step = assertStepRunnable(state, config, stepId);
  const stale = staleStatusStep(root, config, state, stepId);
  if (stale) {
    throw new EngineError(
      `current-status.json still declares the previous step "${stale}". ` +
        `Produce "${stepId}" outputs and write current-status.json as { "step": "${stepId}", ... }, ` +
        `then re-run "aiw run ${stepId}". (No state changed; no "aiw resume" needed.)`
    );
  }
  appendEvent(root, "step.started", { featureId: state.featureId, taskId: state.taskId, step: stepId, ...versionInfo(root, config, stepId) });
  return processCompletion(root, config, state, stepId, opts);
}

export function resume(root: string, config: WorkflowConfig, opts: CompletionOptions = {}): PipelineOutcome {
  return resumePipeline(root, config, opts);
}

export function approve(root: string, config: WorkflowConfig, opts: CompletionOptions = {}): PipelineOutcome {
  const state = readState(root);
  if (!state.pendingApproval) {
    throw new EngineError("no pending approval to grant.");
  }
  const stepId = state.pendingApproval;
  appendEvent(root, "approval.granted", { step: stepId, actor: "human" });
  const cleared = updateState(root, { pendingApproval: null, status: "ready" });
  return processCompletion(root, config, cleared, stepId, { ...opts, approvalGranted: true });
}

export function reject(root: string, config: WorkflowConfig, reason: string): PipelineOutcome {
  const state = readState(root);
  if (!state.pendingApproval) {
    throw new EngineError("no pending approval to reject.");
  }
  const stepId = state.pendingApproval;
  const step = getStep(config, stepId);
  appendEvent(root, "approval.rejected", { step: stepId, actor: "human", reason });
  if (step.approval?.onReject === "halt") {
    writeState(root, { ...state, status: "halted", haltedReason: "approval-rejected", pendingApproval: null });
    appendEvent(root, "workflow.halted", { step: stepId, haltedReason: "approval-rejected", reason });
    return { kind: "halted", step: stepId, reason: "approval-rejected", message: `approval rejected: ${reason}` };
  }
  // rerun: pass the rejection reason as an added input; re-run the same step.
  writeRejectionNote(root, reason);
  // 小枠A: その場で書き換えるステップ（reflection の知識ファイル等）は、今の状態を退避してからスナップショットへ戻す。
  // 戻さずに再実行すると前回の追記の上にもう一度追記して重複する（不変条件2・3）。スナップショットの無いステップは何もしない
  restoreSnapshot(root, stepId, { featureId: state.featureId, taskId: state.taskId, step: stepId });
  updateState(root, { pendingApproval: null, status: "ready" });
  return { kind: "rerun", step: stepId };
}

export type StatusView = {
  root: string;
  currentStep: string;
  status: string;
  haltedReason: string | null;
  pendingApproval: string | null;
  fixAttempts: number;
  cleanReviewStreak: number;
  lastCompletedStep: string | null;
  role?: string;
  transitions?: string[];
  profile?: string;
};

export function statusView(root: string, config: WorkflowConfig): StatusView {
  const state = readState(root);
  const step = config.steps[state.currentStep];
  return {
    root: rootPaths(root).root,
    currentStep: state.currentStep,
    status: state.status,
    haltedReason: state.haltedReason,
    pendingApproval: state.pendingApproval,
    fixAttempts: state.fixAttempts,
    cleanReviewStreak: state.cleanReviewStreak,
    lastCompletedStep: state.lastCompletedStep,
    role: step?.role,
    transitions: step ? Object.keys(step.transitions) : undefined,
    // 表示用。プロファイル未指定のときはキーごと無い（既存の出力と同じ形）
    ...(state.profile ? { profile: state.profile } : {})
  };
}

// A state id that no step defines but some transition points at — i.e. a terminal state.
function isTerminalState(config: WorkflowConfig, id: string): boolean {
  if (config.steps[id]) {
    return false;
  }
  return Object.values(config.steps).some((s) => Object.values(s.transitions).some((t) => t.next === id));
}

/**
 * 状態の判定（M5 段階1）。`aiw next` / `aiw drive` / `aiw auto` が**同じこの関数**で状況を決める。
 *
 * **優先順位の正本は docs/design-auto.md 課題E の「判定の優先順位」表。** 複数の条件が同時に成り立つとき
 * どれを人間に見せるかは、この関数の if の並びで決まる。以前は next と drive が別々に並べていて、
 * 未定義のステップと halt が同時に立つと答えが食い違っていた（Test 190）。
 *
 *   1 halted > 2 awaiting-approval > 3 checkpoint > 4 terminal > 5 unknown > 6 runnable
 *
 * ⚠️ 条件を足すときは、設計文書の表と Test 194 の表にも**同じ行を足す**。どれか1つだけを変えない。
 *
 * ⚠️ **state だけで決まる状況しか返さない。** stale status（current-status.json が前ステップの宣言のまま）は
 * ここに入れない——遷移の直後は毎回成立する正常な状態で、意味を持つのは exec の後・run の前だけ
 * （設計文書 課題E「初版の誤り」）。clipboard か・auto の区間内か も呼び出し側の方針であってここでは見ない。
 *
 * 純関数（ファイルを読まない）。呼び出し側が readState した state を渡す。
 */
export type Situation =
  | { kind: "halted"; step: string; reason: HaltedReason | null }
  | { kind: "awaiting-approval"; step: string }
  | { kind: "checkpoint"; pending: PendingTransition }
  | { kind: "terminal"; state: string }
  | { kind: "unknown"; state: string }
  | { kind: "runnable"; step: WorkflowStep };

export function classifySituation(state: EngineState, config: WorkflowConfig): Situation {
  if (state.status === "halted") {
    return { kind: "halted", step: state.currentStep, reason: state.haltedReason };
  }
  if (state.pendingApproval) {
    return { kind: "awaiting-approval", step: state.pendingApproval };
  }
  if (state.pendingTransition) {
    return { kind: "checkpoint", pending: state.pendingTransition };
  }
  const step = config.steps[state.currentStep];
  if (!step) {
    // Terminal states (e.g. "complete") are transition destinations with no step definition.
    // Derived from the config rather than hardcoded, so a renamed terminal keeps working.
    return isTerminalState(config, state.currentStep)
      ? { kind: "terminal", state: state.currentStep }
      : { kind: "unknown", state: state.currentStep };
  }
  return { kind: "runnable", step };
}

// `aiw next`: suggest the action for the current state (does not auto-run claude/codex work).
export function nextSuggestion(root: string, config: WorkflowConfig): { action: string; reason: string } {
  const state = readState(root);
  const situation = classifySituation(state, config);
  switch (situation.kind) {
    case "halted":
      return { action: "aiw resume", reason: `halted (${situation.reason}); fix inputs then resume, or escalate to a human.` };
    case "awaiting-approval":
      return { action: "aiw approve | aiw reject <reason>", reason: `step "${situation.step}" is awaiting human approval.` };
    case "checkpoint":
      return { action: "aiw resume", reason: "a post-action checkpoint is pending; resume to finish the transition." };
    case "terminal":
      return { action: "aiw new-task", reason: `workflow reached the terminal state "${situation.state}"; reset for the next task.` };
    case "unknown":
      return { action: "aiw status", reason: `current step "${situation.state}" is unknown.` };
    case "runnable": {
      const step = situation.step;
      // stale は状況ではなく、runnable の提案文を細かくするためだけに使う（上の classifySituation のコメント）。
      const stale = staleStatusStep(root, config, state, state.currentStep);
      if (stale) {
        return {
          action: `regenerate current-status.json for "${state.currentStep}", then aiw run ${state.currentStep}`,
          reason: `current-status.json still declares the previous step "${stale}"; produce ${step.role} outputs + a fresh current-status.json for "${state.currentStep}" first.`
        };
      }
      return {
        action: `aiw run ${state.currentStep}`,
        reason: `produce ${step.role} outputs + current-status.json for "${state.currentStep}", then run to process completion.`
      };
    }
  }
}
