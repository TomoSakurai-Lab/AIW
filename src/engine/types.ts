// Core engine types. WorkflowStep mirrors design rev.5 §7.1 verbatim; EngineState mirrors §6.11.

import type { PreflightCheck } from "./preflight.js";

export type FileRef = {
  path: string;
  optional?: boolean;
  /**
   * 小枠B（2026-10-19）: `optionalOutputs` の項目にだけ意味を持つ。claude のステップへ入るとき、無ければ 0 バイトのスタブを作る。
   * 既定では optionalOutputs はスタブにしない（不在が正常なものに存在を作ると skipped を握り潰す・completion.ts の規律）。
   * 0 バイトが「不在」と同じ意味になると確かめたファイルだけに付ける（例: feature.md は Phase の一覧が無ければ単一タスク扱い）。
   */
  stub?: boolean;
  /**
   * BL-392（2026-11-06）: `inputs` の項目にだけ意味を持つ。**人が書く入力**（例: user-task.md）。
   * 中身が `templates/` の同名ファイルと同じ（= 誰も書いていない）か、ファイルが無いなら、claude / codex のステップを起動しない
   * （`aiw exec` は拒否・`aiw auto` は人の作業待ち A27）。clipboard は人が貼る経路なので見ない（不変条件5）。判定は engine/humanInput.ts
   */
  humanInput?: boolean;
};

export type ValidatorType =
  | "file-exists"
  | "json-schema"
  | "artifact-contract"
  | "diff-scope"
  | "token-range"
  | "verify-local"
  | "command-exit-code"
  | "consumer-presence"
  | "measurement-completeness"
  // 小枠B（2026-10-19）: task-planning の整形契約。依頼の対応表の完全性（src/engine/requestMapping.ts）
  | "request-mapping"
  // 2026-12-15（docs/design-lite.md F）: 変更ファイル数の上限。宣言数（count: declared）か baseline からの実際の変更数（count: changed）
  | "change-limit";

/**
 * `onViolation: ask` を宣言してよい validator の種類（docs/design-lite.md F・不変条件 4）。**ここが唯一の正本。**
 *
 * `ask` は「止めるが、人が承認すれば通る」。既存の `halt` を `ask` に書き換えると安全網が承認 1 つで抜けるので、
 * 表に無い種類へ `ask` を書いた設定はローダーが落とす（プロファイルの上書きでも同じ）。
 * ⚠️ **既存の validator をここへ足さない。** 足してよいのは、追加時点で `ask` として設計したものだけ。
 */
export const ASK_ALLOWED_VALIDATORS: readonly ValidatorType[] = ["change-limit"];

export type ValidatorRef = {
  type: ValidatorType;
  /** `ask`（2026-12-15）: 違反したら halt せず、その工程を人の承認待ちにする。宣言できる種類は ASK_ALLOWED_VALIDATORS だけ */
  onViolation: "report" | "halt" | "ask";
  /** change-limit: 何を数えるか。declared = declaredFilesFrom の宣言数 / changed = baseline からの実際の変更数 */
  count?: "declared" | "changed";
  // type-specific fields
  targets?: string[]; // file-exists
  target?: string; // json-schema / artifact-contract / token-range
  schema?: string; // json-schema
  artifact?: string; // artifact-contract: artifacts 定義のキー
  declaredFilesFrom?: string; // diff-scope
  command?: string; // verify-local: settings.verifyLocal のキー
  min?: number; // token-range
  max?: number;
  manifest?: string;
  result?: string;
  // ⚠️⚠️ **死んでいる宣言（2026-09-01 時点）。この3つを読む関数はもう存在しない。**
  //
  // consumer-presence は ac-manifest.json の `consumerChecks[]` を読む方式へ移行済みで、
  // これらを使っていた `runConsumerPresence` は削除した（同じ root 解決バグを抱えていて、
  // 直したはずのバグが別経路で復活する形になっていたため）。
  //
  // ⚠️ **workflow.yaml にこれらを書いても一切効かない。**
  // 型だけ残してあるのは、削除の影響範囲確認が c-p の root 解決修正という当時の主題から
  // 逸れるため。**次に validator の型を触る作業で削除すること。**
  //
  // コメント無しで残すと `settings.contextPackage` と同じ「宣言はあるが効いていない」に
  // なる（正しい値が入っていると「ここを変えれば効く」と誤解される）。
  // 記録は docs/aiw-known-issues.md の KI-09 一覧。
  consumerRoot?: string;
  apiPattern?: string;
  minConsumers?: number;
};

export type RetryPolicy = {
  counter: string; // state.json 側のカウンタ名
  maxRetries: number;
  retryOn: string[]; // リトライとみなす差し戻し元 result(§7.6: カウント条件ではない)
  onExhausted: "escalate";
};

export type ApprovalPolicy = {
  required: true;
  actor: "human";
  timing: "before" | "after";
  autoApprove?: boolean;
  timeoutHours?: number;
  onTimeout?: "pause";
  onReject: "rerun" | "halt";
  /**
   * 2026-12-15（docs/design-lite.md H・I）: この結果のときだけ承認待ちにする。**書かなければ今までどおり（全結果でゲート）**。
   * 例: 完了へ向かう結果でだけ人が見る / 人の判断が要る結果でだけ止まる
   */
  onResults?: string[];
};

export type Transition = {
  next: string;
  /**
   * 2026-12-15（docs/design-lite.md E）: この遷移のときだけ走らせる postActions。工程の postActions の後に続けて走る。
   * チェックポイント（pendingTransition）と resume は工程の postActions と同じ仕組みに乗る
   */
  postActions?: string[];
};

/**
 * プロファイル（2026-12-15・docs/design-lite.md A）。工程の並びを差し替える名前つきの定義。
 * **エンジンは名前を持たない**: `state.json` の `profile` が指す定義を読み、`steps` を差し替えるだけ（loader.ts の applyProfile）。
 */
export type ProfileDef = {
  /** `aiw new-task --profile <name>` が始める工程 */
  entry: string;
  limits?: { maxChangedFiles?: number };
  /** `from:` と `extraValidators:` を解決済みの工程 */
  steps: Record<string, WorkflowStep>;
};

// 成果物の作り手(§M0.4)。role が「誰の仕事か」なのに対し、executor は「どう起動するか」。
export const EXECUTOR_NAMES = ["clipboard", "codex", "claude"] as const;
export type ExecutorName = (typeof EXECUTOR_NAMES)[number];
export const DEFAULT_EXECUTOR: ExecutorName = "clipboard";

// claude の `--effort`（2.1.251 実測）。未知の値はロード時に落とす——executor 名と同じ規律で、
// 実行して初めて「そんな effort は無い」と言われるより config を読んだ瞬間に分かるほうがいい。
export const EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;
export type EffortLevel = (typeof EFFORT_LEVELS)[number];

/**
 * **executor 固有のステップ設定キーの表**（BL-219・2026-09-17）。ここが唯一の正本。
 *
 * ここに載っているキーは**その executor だけが実行時に読む**。他の executor のステップに書いても効かないので、
 * ローダーが `config.ineffectiveStepKeys` に集め、CLI が表示する（KI-09 系譜 #15「宣言はあるが効いていない」）。
 * 表に載っていないステップ設定キー（skill / outputs / validators / timeoutMs …）はエンジンが読む共通のキー。
 *
 * ⚠️ executor にキーを読ませる実装を足したら、同じコミットでここへ足すこと（足さないと「効くのに効かないと表示される」）。
 * ⚠️ **ロード時エラーにしない。** 不変条件5 は「executor を clipboard に戻せば現行動作へ復帰できる」。
 * エラーにすると、claude のステップを 1 行で戻した瞬間に effort / bashAllow が残っていてロードが落ちる。
 */
export const EXECUTOR_STEP_KEYS: Record<ExecutorName, readonly string[]> = {
  clipboard: [],
  codex: [],
  // 2026-10-20（BL-289）: effort は codex も読むようになったので、ここ（「その executor だけが読む」）から STEP_KEYS_INEFFECTIVE_ON へ移した
  claude: ["model", "bashAllow"]
};

/**
 * **executor 固有ではないが、特定の executor のステップでは効かない**ステップ設定キー（M5・BL-219 の表の続き）。
 *
 * `auto` は `aiw auto` が読む（区間の宣言。docs/design-auto.md 課題A の A3）。clipboard のステップでは
 * auto は区間の判定より先に A2（人の番）で必ず止まるので、`auto: true` を書いても効かない。
 * EXECUTOR_STEP_KEYS（「その executor だけが読む」）に載せると codex と claude の両方が持ち主になり、
 * 互いに「効かない」と誤表示するので、別の表にしている。表示の経路は同じ（config.ineffectiveStepKeys）。
 *
 * ⚠️ ロード時エラーにしない理由も同じ（不変条件5: executor の 1 行を clipboard へ戻しても読めること）。
 */
export const STEP_KEYS_INEFFECTIVE_ON: Readonly<Record<string, readonly ExecutorName[]>> = {
  auto: ["clipboard"],
  // BL-286: preflight も aiw auto が読む。clipboard のステップでは auto が A2 で先に止まるので効かない
  preflight: ["clipboard"],
  // BL-289（2026-10-20）: effort は claude（--effort）と codex（-c model_reasoning_effort=…）の両方が読む。clipboard では効かない
  effort: ["clipboard"]
};

/** STEP_KEYS_INEFFECTIVE_ON の各キーが「なぜ効かないか」（表示の文言）。無いキーは auto の説明を使う */
export const INEFFECTIVE_REASON: Readonly<Record<string, string>> = {
  effort: "人が貼る実行には effort を渡す口が無い"
};

export type WorkflowStep = {
  id: string; // ローダーが steps マップキーから注入(§7.1)
  // `cli` は testing ステップ専用だったが、testing ごと削除した（2026-08-07）。
  // テストの検証は verify-local validator が担う。再導入するなら role を足すだけでなく、
  // 「実行手段のない role」を弾く分岐も一緒に戻すこと（無いと runStep が role を無視して
  // 完了処理へ進み、袋小路になる）。経緯は docs/aiw-known-issues.md KI-09。
  role: "claude" | "codex" | "human";
  executor: ExecutorName; // YAML では省略可。ローダーが未指定時 DEFAULT_EXECUTOR を注入
  session?: "feature" | "fresh";
  command?: string;
  inputs: FileRef[];
  outputs: FileRef[];
  optionalOutputs?: FileRef[];
  /** M2: skills/<name>/SKILL.md。宣言があってファイルが無ければエラー（静かに省略しない） */
  skill?: string;
  /** M2: instructions/<name>.md。必須。宣言があってファイルが無ければエラー */
  instructions?: string[];
  /** M2: 環境固有の instructions/<name>.md。不在は正常だが、省略は出力に明記する */
  optionalInstructions?: string[];
  /** このステップの総上限（ミリ秒）。未指定なら settings.executorTimeoutMs → 既定 1 時間。
   *  ⚠️ **エンジンが解決して ExecutorRequest.timeoutMs へ渡す。** executor は
   *  workflow.yaml を読み直さない（executor ごとに解決規則が分岐するのを防ぐ）。
   *  fix は実測の中央値 6 分なので、既定より短い値を置く用途を想定している。 */
  timeoutMs?: number;
  /** M4: このステップで使うモデル。未指定なら settings.claudeModel。
   *  ⚠️ **claude executor が実行時に読む。** 型だけ足して誰も参照しない形にしない（KI-05）。 */
  model?: string;
  /** M4: このステップの effort。未指定なら settings.claudeEffort。
   *  clipboard 時代の「人間が難易度で low / high を使い分ける」を静的宣言へ置き換えたもの。 */
  effort?: EffortLevel;
  /** M4: このステップで許す Bash コマンドのパターン（`Bash(<pattern>)` の中身）。
   *  ⚠️ **宣言が無ければ Bash はツール集合ごと渡らない**（設計 課題B の表を宣言から導く）。
   *  未許可のコマンドは dontAsk が自動拒否し、result.permission_denials に残る。 */
  bashAllow?: string[];
  /** M5: `aiw auto` の無人区間に入れるか（docs/design-auto.md 課題A の A3）。**既定 false**
   *  （新しいステップが黙って無人区間に入らない）。clipboard のステップでは効かない（STEP_KEYS_INEFFECTIVE_ON）。
   *  ⚠️ auto は判定に関与しない。この宣言が変えるのは「auto が人を呼ばずに exec → run を叩くか」だけ。 */
  auto?: boolean;
  /** BL-286: `aiw auto` が exec の直前に実行する起動前チェック（src/engine/preflight.ts）。0 以外なら人の番（A26）で止まる。
   *  clipboard のステップでは効かない（STEP_KEYS_INEFFECTIVE_ON）。環境固有のコマンドは runtime の値にだけ書く（不変条件7） */
  preflight?: PreflightCheck[];
  validators?: ValidatorRef[];
  retryPolicy?: RetryPolicy;
  postActions?: string[];
  approval?: ApprovalPolicy;
  transitions: Record<string, Transition>;
  standalone?: boolean;
};

export type ArtifactContract =
  | {
      type: "markdown-sections";
      sections: string[];
    }
  | {
      type: "json-schema";
      schema: string;
    };

export type ArtifactDef = {
  path: string;
  contract: ArtifactContract;
};

export type WorkflowConfig = {
  version: number;
  settings: {
    statusFile: string;
    singleActiveFeature?: boolean;
    /** diff-scope の検査対象リポジトリ。絶対パス、または runtimeRoot からの相対。
     *  未指定なら runtimeRoot の親から `git rev-parse --show-toplevel` で自動解決する。
     *  runtimeRoot(.ai-workflow2 の場所)とは別概念なので混同しないこと。 */
    repoRoot?: string;
    diffScope?: { exclude?: string[] };
    /** verify-local のコマンド定義。キーは validator の `command` が参照する */
    verifyLocal?: Record<
      string,
      {
        cwd?: string;
        command: string[];
        countFilesExcluding?: string[];
        timeoutMs?: number;
        notChecked?: string;
      }
    >;
    knownFailurePatternsFile?: string;
    testCommand?: string;
    /** codex executor（M3）。runtimeRoot からの相対、または絶対パス。
     *  ⚠️ 隔離した CODEX_HOME を指す。デスクトップアプリの ~/.codex とは別物にすること。
     *  共有すると (1) アプリの config.toml が実行のたびに汚れる（実測）
     *  (2) アプリ側の設定変更が実行へ混入する。詳細は docs/design-codex-executor.md 課題 A-3 */
    codexHome?: string;
    /** 総上限（ミリ秒）。**executor を問わず**全ステップのフォールバック。未指定なら DEFAULT_TOTAL_TIMEOUT_MS。
     *  steps.<id>.timeoutMs が指定されていればそちらが優先される。
     *  2026-09-17（M4.4 の判定）に `codexTimeoutMs` から改名した——エンジンは claude のステップでも
     *  この値を読んでいたので、キーは実質共通なのに名前だけが codex 用だった。 */
    executorTimeoutMs?: number;
    /** 無進行タイムアウト（ミリ秒）。進行イベントがこの時間途絶えたら中断する。
     *  未指定なら DEFAULT_IDLE_TIMEOUT_MS。**総上限とは別の見張り**で、
     *  総上限を延ばしても stall の発見が遅れないようにするためのもの。
     *  閾値の根拠は engine/watchdog.ts の冒頭コメント（実測から出している）。
     *  2026-09-17 に `codexIdleTimeoutMs` から改名。 */
    executorIdleTimeoutMs?: number;
    /** @deprecated 旧名。ローダーが executorTimeoutMs へ読み替えて deprecation を残す（1 世代の間だけ）。
     *  ⚠️ エンジン / executor はこのキーを読まない。読み替えはローダーの 1 箇所だけ（`migrateSettings`）。 */
    codexTimeoutMs?: number;
    /** @deprecated 旧名。ローダーが executorIdleTimeoutMs へ読み替える（同上）。 */
    codexIdleTimeoutMs?: number;
    /** codex exec に渡すモデル（`-m`）。未指定なら渡さず、codex の既定に委ねる。
     *  ⚠️ 委ねた場合、**どのモデルで走ったかはどこにも記録されない**
     *  （JSONL にモデル名は無く、`codex doctor` の表示も `<default>` のまま）。
     *  計測を世代間で比較するなら明示すること。詳細は docs/design-codex-executor.md の決定ログ。 */
    codexModel?: string;
    /** D2（BL-238 段階2）: aiw auto が pin のモデルでの transient 再試行を使い切り、内訳が容量不足 / rate limit のときに
     *  先頭から各1回・即時に試すモデル（順序付き）。範囲はその exec だけ（sticky にしない）。既定は空 = 発動しない。
     *  ⚠️ 入れる前に、そのモデルが pin した CLI で呼べることを確かめる（2026-10-07: 古い CLI では新モデルが 400 になった） */
    codexModelFallbacks?: string[];
    /** BL-289（2026-10-20）: codex のステップの effort の既定（`-c model_reasoning_effort=<値>`）。steps.<id>.effort が優先される。
     *  未指定なら渡さず、モデルの既定（gpt-6.1-sol は medium・models_cache の default_reasoning_level）に委ねる。
     *  ⚠️ 実行時の値は出力に出ない（claude と同じ）。記録は effortRequested（指定値）のみ */
    codexEffort?: EffortLevel;
    /** D2: claude のステップ用。起点は steps.<id>.model ?? claudeModel。それ以外は codexModelFallbacks と同じ */
    claudeModelFallbacks?: string[];
    /** claude executor（M4）。runtimeRoot からの相対、または絶対パス。
     *  ⚠️ 隔離した CLAUDE_CONFIG_DIR を指す。デスクトップアプリの ~/.claude とは別物にすること。
     *  隔離しないと (1) ユーザーの設定・skills・hooks・CLAUDE.md が実行へ混入し
     *  (2) プロジェクト登録簿（~/.claude.json）が実行のたびに汚れる。
     *  詳細は docs/design-claude-executor.md 課題 A-2 */
    claudeHome?: string;
    /** claude に渡すモデル（`--model`）。未指定なら渡さず CLI の既定に委ねる。
     *  ⚠️ codex と違い**実際に使われたモデルは記録できる**（result.modelUsage）。
     *  それでも指定値は指定値として残す（modelRequested / modelObserved の対）。
     *  変更したら docs/baseline.md へ日付と理由を記録すること。 */
    claudeModel?: string;
    /** claude に渡す effort（`--effort`）の既定。steps.<id>.effort が優先される。
     *  ⚠️ **実行時の値は観測できない**（出力のどこにも出ない・設計 §8 実測）うえ、
     *  モデルによる silent downgrade がありうる。記録は effortRequested（指定値）のみ。 */
    claudeEffort?: string;
    // `claudeTimeoutMs` は 2026-09-17（M4.4）に削除した。エンジン経由では一度も参照されない
    // 死んだ宣言だった。書かれていればローダーが「効果なし」の deprecation を出す（黙って無視しない）。
    /** aiw pr（2026-10-20・docs/design-pr.md §2）。**runtime にだけ書く**（値は環境固有・assets はコメントの雛形のみ）。
     *  ⚠️ **PAT のキーは無い。** PAT は env `AZURE_DEVOPS_PAT` からのみ読む（書ける場所を作らない）。 */
    pr?: PrSettings;
    [key: string]: unknown;
  };
  defaults?: Record<string, unknown>;
  versions?: Record<string, unknown>;
  artifacts: Record<string, ArtifactDef>;
  steps: Record<string, WorkflowStep>;
  /** 定義されたプロファイル。無ければキーごと無い */
  profiles?: Record<string, ProfileDef>;
  /** applyProfile が差し替えた設定にだけ付く。付いていない設定は workflow.yaml の `steps` そのまま */
  activeProfile?: string;
  auditPolicy?: Record<string, unknown>;
  /** ローダーが集めた設定の deprecation（旧キーの読み替え・削除済みキー）。CLI が表示する。
   *  無ければキーごと無い。 */
  deprecations?: string[];
  /** そのステップの executor が読まない設定キー（BL-219。表は EXECUTOR_STEP_KEYS）。deprecations と同じ経路で CLI が表示する。
   *  無ければキーごと無い。 */
  ineffectiveStepKeys?: string[];
};

/** settings.pr（aiw pr）。 */
export type PrSettings = {
  /** Services: `https://dev.azure.com/<org>` / `https://<org>.visualstudio.com`。Server: `https://<host>/<collection>` */
  organizationUrl?: string;
  project?: string;
  repository?: string;
  /** 省略時はリポジトリの defaultBranch */
  targetBranch?: string;
  /** Services は省略可（7.1）。**Server は必須**（推測しない） */
  apiVersion?: string;
};

// current-status.json — the AI/CLI declaration that drives branching (§6.1)
export type Status = {
  step: string;
  result: string;
  reason: string;
  nextPhaseId?: string | null;
};

export type HaltedReason =
  | "escalation"
  | "invalid-status"
  | "validation-failed"
  | "approval-rejected"
  | "post-action-failed";

// Progress marker used to make Reflection-style postAction chains resumable & idempotent.
export type PendingTransition = {
  from: string; // step that produced the status
  to: string; // committed destination once postActions succeed
  result: string;
  isRetry: boolean;
  completedPostActions: string[]; // postActions already done (idempotency/resume)
  nextPhaseId?: string | null;
};

// state.json (§6.11) + resume bookkeeping.
export type EngineState = {
  featureId: string | null;
  taskId: string | null;
  mode: "single" | "multi" | string;
  currentStep: string;
  phase: string | null;
  status: "ready" | "halted" | "awaiting-approval" | "running" | string;
  fixAttempts: number;
  cleanReviewStreak: number;
  haltedReason: HaltedReason | null;
  pendingApproval: string | null;
  lastCompletedStep: string | null;
  updatedAt: string | null;
  // resume bookkeeping (non-§6.11, engine-internal)
  pendingTransition: PendingTransition | null;
  /**
   * 2026-12-15（docs/design-lite.md G）: このタスクのプロファイル。書くのは `aiw new-task --profile <name>` だけ。
   * ⚠️ **DEFAULT_ENGINE_STATE には入れない / null のときは state.json にキーを書かない**（state.ts）。
   * プロファイル未指定の state.json を、今までとバイト単位で同じ形に保つため
   */
  profile?: string | null;
};

export const DEFAULT_ENGINE_STATE: EngineState = {
  featureId: null,
  taskId: null,
  mode: "single",
  currentStep: "task-planning",
  phase: null,
  status: "ready",
  fixAttempts: 0,
  cleanReviewStreak: 0,
  haltedReason: null,
  pendingApproval: null,
  lastCompletedStep: null,
  updatedAt: null,
  pendingTransition: null
};
