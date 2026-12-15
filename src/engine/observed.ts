// The "Observed" half of `aiw status --summary`: what the ENGINE verified, read back from the
// Event Log.
//
// This is deliberately a separate source from summary.ts, which reads what the AI CLAIMED in its
// artifacts. Merging them would erase the distinction that matters most under unattended
// operation: "every AC says PASS" while "diff-scope reported a violation" is precisely the state a
// human must look at, and it disappears if both collapse into one number.
import { existsSync, readFileSync } from "node:fs";
import { rootPaths } from "./paths.js";
import type { ValidatorStatus } from "./validators.js";

export type ObservedValidator = {
  type: string;
  status: ValidatorStatus;
  target?: string;
  message?: string;
  skipReason?: string;
};

export type Observed = {
  /** validators from the most recent validation phase of each step in the current task */
  validators: ObservedValidator[] | null;
  /** `report` violations that did not stop the pipeline */
  reported: Array<{ validator: string; message: string }> | null;
  fixAttempts: number | null;
  /** how many events the task window covered — 0 means the task has produced no events yet */
  eventsInWindow: number | null;
  /** why the fields above are null, when they are */
  unavailable?: "no-event-log" | "unreadable-event-log";
  /**
   * 現在のタスクの窓で最後に止まった `aiw auto`（M5・設計 課題F）。窓に `auto.stopped` が無ければキーごと無い。
   * 後から来た人間が「auto がどこまで何をして、なぜ止まったか」を同じ画面で読めるように。
   */
  lastAuto?: {
    at: string;
    runId: string;
    stop: string;
    condition: string;
    step: string | null;
    exitCode: number;
    message: string;
    executed: Array<{ step: string; result: string; retries: number }>;
  };
};

type LogRecord = Record<string, unknown>;

/**
 * タスクの境界になる遷移（境界の定義はここ 1 箇所）。
 *  - reflection からの遷移（今までの規則。過去のログもこれで切れる）
 *  - `taskBoundary: true` の印が付いた遷移（2026-12-15・docs/design-lite.md A。reflection を持たないプロファイルが
 *    遷移の postActions でタスクを退避したとき、エンジンが付ける・completion.ts の taskBoundaryField）
 */
export function isTaskBoundary(r: LogRecord): boolean {
  return r.event === "transition" && (r.from === "reflection" || r.taskBoundary === true);
}

/**
 * Event Log を読む。**三値**（レコード列 / missing / unreadable）を保つこと。
 * 「読めなかった」を空配列へ潰すと、記録が無いのか読めなかったのかが区別できなくなる。
 *
 * postActions（archiveCodexRuns）とも共有する。タスク窓の定義を2箇所に持たないため。
 */
export function readEventLog(root: string): LogRecord[] | "missing" | "unreadable" {
  const { eventLog } = rootPaths(root);
  if (!existsSync(eventLog)) {
    return "missing";
  }
  let raw: string;
  try {
    raw = readFileSync(eventLog, "utf8");
  } catch {
    return "unreadable";
  }
  const out: LogRecord[] = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) {
      continue;
    }
    try {
      out.push(JSON.parse(line) as LogRecord);
    } catch {
      // A single corrupt line must not blank the whole section; skip it and keep going.
    }
  }
  return out;
}

// Events belonging to the CURRENT task.
//
// The proper key is `taskRunId`, but state.json has no such field yet (see the v1 plan's "runId は
// session と独立に持つ"). Until it exists the boundary is derived from the log: reflection is the
// only step that ends a task, so everything after the last `transition` out of reflection belongs
// to the task in progress. Swap this for a `taskRunId` equality check once the field lands.
export function currentTaskWindow(records: LogRecord[]): LogRecord[] {
  let start = 0;
  for (let i = records.length - 1; i >= 0; i--) {
    const r = records[i];
    if (r.event === "transition" && r.from === "reflection") {
      start = i + 1;
      break;
    }
  }
  return records.slice(start);
}

/**
 * aiw pr（2026-10-20・docs/design-pr.md §A-2）: **終わったタスク**の窓。
 *
 * `currentTaskWindow` と同じ境界（reflection からの transition）を、終端つきにしたもの。
 * 終端 = `endAt`（archive の日付時刻 = archiveArtifacts が付けた UTC）以降で最初の reflection からの transition、
 * 始端 = それより前で直近の同じ transition の次。終端が見つからなければ null（どのタスクの記録か決められない）。
 * 境界の定義を2箇所に持たないため、ここに置く。
 */
export function completedTaskWindow(records: LogRecord[], endAt: Date): LogRecord[] | null {
  const isBoundary = (r: LogRecord): boolean => r.event === "transition" && r.from === "reflection";
  const end = records.findIndex((r) => isBoundary(r) && Date.parse(String(r.timestamp ?? "")) >= endAt.getTime());
  if (end < 0) {
    return null;
  }
  let start = 0;
  for (let i = end - 1; i >= 0; i--) {
    if (isBoundary(records[i])) {
      start = i + 1;
      break;
    }
  }
  return records.slice(start, end + 1);
}

export function buildObserved(root: string): Observed {
  const log = readEventLog(root);
  if (log === "missing" || log === "unreadable") {
    return {
      validators: null,
      reported: null,
      fixAttempts: null,
      eventsInWindow: null,
      unavailable: log === "missing" ? "no-event-log" : "unreadable-event-log"
    };
  }

  const window = currentTaskWindow(log);

  // Keep the LAST validation.completed per step: a step re-run after a fix should report its
  // latest verdict, not its first.
  const byStep = new Map<string, ObservedValidator[]>();
  for (const r of window) {
    if (r.event !== "validation.completed" || !Array.isArray(r.results)) {
      continue;
    }
    byStep.set(String(r.step ?? ""), r.results as ObservedValidator[]);
  }

  const reported = window
    .filter((r) => r.event === "validation.failed" && r.onViolation === "report")
    .map((r) => ({ validator: String(r.validator ?? "?"), message: String(r.message ?? "") }));

  const fixAttempts = window.reduce<number | null>(
    (max, r) => (typeof r.fixAttempts === "number" ? Math.max(max ?? 0, r.fixAttempts) : max),
    null
  );

  const lastStopped = [...window].reverse().find((r) => r.event === "auto.stopped");
  const lastAuto: Observed["lastAuto"] = lastStopped
    ? {
        at: String(lastStopped.timestamp ?? ""),
        runId: String(lastStopped.runId ?? ""),
        stop: String(lastStopped.stop ?? ""),
        condition: String(lastStopped.condition ?? ""),
        step: typeof lastStopped.step === "string" ? lastStopped.step : null,
        exitCode: typeof lastStopped.exitCode === "number" ? lastStopped.exitCode : -1,
        message: String(lastStopped.message ?? ""),
        executed: Array.isArray(lastStopped.executed)
          ? (lastStopped.executed as Array<Record<string, unknown>>).map((e) => ({
              step: String(e.step ?? "?"),
              result: String(e.result ?? "?"),
              retries: typeof e.retries === "number" ? e.retries : 0
            }))
          : []
      }
    : undefined;

  return {
    validators: [...byStep.values()].flat(),
    reported,
    fixAttempts,
    // aiw pr の記録（pr.*）は reflection の後に書かれるので次のタスクの窓に入るが、タスクの進行ではない。
    // 数えると「このタスクはまだイベントを出していない」の表示が aiw pr 1 回で消えるので除く（表示だけ・不変条件1）
    eventsInWindow: window.filter((r) => !String(r.event ?? "").startsWith("pr.")).length,
    ...(lastAuto ? { lastAuto } : {})
  };
}

export function countByStatus(validators: ObservedValidator[]): Record<ValidatorStatus, number> {
  const counts: Record<ValidatorStatus, number> = { passed: 0, failed: 0, skipped: 0 };
  for (const v of validators) {
    if (v.status === "passed" || v.status === "failed" || v.status === "skipped") {
      counts[v.status]++;
    }
  }
  return counts;
}
