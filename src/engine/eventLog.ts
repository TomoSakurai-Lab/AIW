import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { parseJsonText } from "./jsonText.js";
import { rootPaths } from "./paths.js";

export type EventType =
  | "step.started"
  | "step.completed"
  | "step.failed"
  | "exec.started"
  | "exec.completed"
  | "exec.failed"
  // BL-392: 人が書く入力（inputs の humanInput: true）がテンプレートのままなので、executor を呼ばずに断った。unfilled（path と reason）
  | "exec.refused"
  // One per validation phase, carrying every validator's status (passed/failed/skipped). This is
  // the only place a *skipped* validator is recorded — `validation.failed` covers violations only,
  // so without this a declared-but-unexecuted safety net leaves no trace anywhere.
  | "baseline.captured"
  | "baseline.capture-failed"
  | "validation.completed"
  | "validation.failed"
  | "approval.granted"
  | "approval.rejected"
  | "transition"
  | "workflow.halted"
  | "workflow.resumed"
  | "audit.suggested"
  // 遷移確定時に作った 0 バイトスタブ（M4 段階1-3）。**黙って作らない**ための記録。
  | "stub.created"
  // 小枠A（2026-10-19）: その場で書き換えるファイルのスナップショット（入るとき）/ 差分サマリ（run）/ 却下での戻し（退避 → 戻し）
  | "snapshot.captured"
  | "knowledge.diff"
  | "knowledge.restored"
  // aiw auto（M5・docs/design-auto.md）。起動 / 再試行 / 停止 / 起動拒否。
  // ⚠️ auto は判定に関与しないので、ここに判定の結果は無い（判定の記録は run の既存イベント）。
  | "auto.started"
  | "auto.retry"
  // D2（BL-238 段階2）: pin のモデルでの再試行を使い切り、別のモデルで試す直前。from / to / transientCause
  | "auto.fallback"
  // BL-286: 起動前チェック（steps.<id>.preflight）が通らず、人の番（A26）で止まった。command / exitCode / reason / message
  | "auto.preflight"
  // BL-392: 人が書く入力がテンプレートのままで、人の作業待ち（A27）で止まった。unfilled
  | "auto.awaiting-input"
  | "auto.stopped"
  | "auto.refused"
  // aiw pr（2026-10-20・docs/design-pr.md §F-2）。**PAT と説明文の本文は載せない。** state には触らない（判定の記録ではない）
  | "pr.checked"
  | "pr.created"
  | "pr.updated"
  | "pr.skipped"
  | "pr.attachment-failed"
  // 画像のコメント（2026-10-23・docs/design-pr.md §A-6c）。action: created / updated / unchanged / skipped
  | "pr.screens"
  // 指摘への対応（第 n 回）のコメント（2026-10-23・§I）。action: created / updated / unchanged / skipped・round・taskDir
  | "pr.reply"
  // 指摘の取り込み（2026-10-23・§I-2）。user-task.md へ書いたスレッド ID と mode（new / append）。本文は載せない
  | "pr.feedback-imported"
  | "pr.failed";

export type EventRecord = {
  timestamp: string;
  event: EventType;
  featureId?: string | null;
  taskId?: string | null;
  step?: string;
  [key: string]: unknown;
};

// Append-only JSONL (§9). Token/cache fields are allowed to be null in Phase 1.
//
// ⚠️⚠️ **トークン欄を集計するスクリプト・レポートを書く人へ（2026-09-17・M4.4 で実測）:**
// `inputTokens` の意味は **executor ごとに違う。executor をまたいで合算・比較してはいけない。**
//   - codex:  `inputTokens` は**キャッシュ込み**（`cacheReadTokens` ⊂ `inputTokens`。実測 90/90 本で cacheRead ≤ input）。
//             課金対象の非キャッシュ入力 = inputTokens − cacheReadTokens。キャッシュ率 = cacheReadTokens / inputTokens
//   - claude: `inputTokens` は**キャッシュ別**（非キャッシュ入力だけ。実測 68/68 本で cacheRead > input。例 118 vs 4,291,144）。
//             総入力 = inputTokens + cacheReadTokens + cacheWriteTokens。キャッシュ率 = cacheReadTokens / 総入力
// 集計は必ず `executor` 列で分けてから、上の定義で揃えること。M7 レポートの「cacheRead / input」（93.9%）は codex の定義。
export function appendEvent(root: string, event: EventType, fields: Record<string, unknown> = {}): void {
  const { runsDir, eventLog } = rootPaths(root);
  mkdirSync(runsDir, { recursive: true });
  const record: EventRecord = {
    timestamp: new Date().toISOString(),
    event,
    inputTokens: null,
    outputTokens: null,
    cacheReadTokens: null,
    ...fields,
    ...profileField(root)
  };
  appendFileSync(eventLog, `${JSON.stringify(record)}\n`, "utf8");
}

/**
 * 進行中のタスクのプロファイル名（docs/design-lite.md G・確定判断 9）。**全イベントへ足す**ので、集計で通常と分けられる。
 * プロファイル未指定のときはキーを足さない（既存イベントの形は不変・「キーなし = 通常」）。
 * state.json が読めないときも足さない——記録の付加情報のために、イベントの追記そのものを落とさない
 */
function profileField(root: string): { profile?: string } {
  try {
    const { stateFile } = rootPaths(root);
    if (!existsSync(stateFile)) {
      return {};
    }
    const profile = (parseJsonText(readFileSync(stateFile, "utf8")).value as { profile?: unknown }).profile;
    return typeof profile === "string" && profile ? { profile } : {};
  } catch {
    return {};
  }
}

export function eventLogPath(root: string): string {
  return path.join(path.resolve(root), "runs", "execution-log.jsonl");
}
