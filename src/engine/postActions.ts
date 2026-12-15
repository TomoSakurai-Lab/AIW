import { copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { currentTaskWindow, readEventLog } from "./observed.js";
import { rootPaths } from "./paths.js";
import { parseJsonText } from "./jsonText.js";
import { archiveSnapshots, discardSnapshots } from "./knowledgeSnapshot.js";
import { countTriStatusAny, extractSection, stripHtmlComments } from "./sections.js";
import type { EngineState, Status, WorkflowConfig, WorkflowStep } from "./types.js";

export type PostActionContext = {
  root: string;
  config: WorkflowConfig;
  step: WorkflowStep;
  status: Status;
  result: string;
  nextPhaseId?: string | null;
  draft: EngineState; // mutable; committed at pipeline step 9
};

export type PostActionFn = (ctx: PostActionContext) => void;
export type PostActionRegistry = Record<string, PostActionFn>;

function abs(root: string, rel: string): string {
  return path.join(path.resolve(root), rel);
}

// Parse the Phase list from feature.md (§6.3): the bullet items under a heading whose text
// starts with "Phase list". Each item's leading token (backticks stripped, up to whitespace
// or ':') is the phase ID. Returns null if feature.md is absent. Single source of feature.md
// phase parsing — reused by the M1 nextPhaseId validation (§5.8).
/**
 * 2026-10-20: feature.md の「Current phase」と、Phase list でその次の ID（表示用）。どちらかが読めなければ null。
 * reflection が feature-continue で nextPhaseId を書き漏らしたとき、halt の文言に正解の候補を出すために使う（判定には使わない・不変条件1）
 */
export function suggestNextPhase(root: string): { current: string; next: string | null } | null {
  const file = abs(root, "feature.md");
  const phases = parseFeaturePhases(root);
  if (!phases || phases.length === 0 || !existsSync(file)) return null;
  const current = readFileSync(file, "utf8").match(/^Current phase:\s*(\S+)/m)?.[1];
  if (!current) return null;
  const i = phases.indexOf(current);
  return { current, next: i >= 0 && i + 1 < phases.length ? phases[i + 1] : null };
}

export function parseFeaturePhases(root: string): string[] | null {
  const file = abs(root, "feature.md");
  if (!existsSync(file)) {
    return null;
  }
  const phases: string[] = [];
  let inList = false;
  for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
    const heading = line.match(/^(#{1,6})\s+(.*)$/);
    if (heading) {
      inList = heading[2].trim().toLowerCase().startsWith("phase list");
      continue;
    }
    if (!inList) {
      continue;
    }
    const bullet = line.match(/^\s*[-*]\s+(.+?)\s*$/);
    if (bullet) {
      const id = bullet[1].replace(/`/g, "").trim().split(/[\s:]/)[0];
      if (id) {
        phases.push(id);
      }
    }
  }
  return phases;
}

// current-result.md -> attempts/result-<n>.md. Idempotent: skip if latest snapshot is identical.
const snapshotResult: PostActionFn = ({ root }) => {
  const { attemptsDir } = rootPaths(root);
  const src = abs(root, "current-result.md");
  if (!existsSync(src)) {
    throw new Error("snapshotResult: current-result.md does not exist");
  }
  mkdirSync(attemptsDir, { recursive: true });
  const content = readFileSync(src, "utf8");
  const existing = readdirSync(attemptsDir)
    .map((f) => f.match(/^result-(\d+)\.md$/))
    .filter((m): m is RegExpMatchArray => Boolean(m))
    .map((m) => Number(m[1]))
    .sort((a, b) => a - b);
  const latest = existing.at(-1);
  if (latest !== undefined && readFileSync(path.join(attemptsDir, `result-${latest}.md`), "utf8") === content) {
    return; // already snapshotted this exact content
  }
  const nextIndex = (latest ?? 0) + 1;
  writeFileSync(path.join(attemptsDir, `result-${nextIndex}.md`), content, "utf8");
};

// Timestamp component for the archive path: 20260804T163000 (UTC, filename-safe).
function archiveStamp(now = new Date()): string {
  return now.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "");
}

/**
 * feature の archive の置き場（2026-10-20・BL-293）。単一タスクは `archive/single/`。
 * feature は `archive/<日付時刻>-<featureId>/`（日付時刻は最初にその feature を archive したとき・UTC・タスクの退避先と同じ書式）。
 * **同じ feature の2本目以降のフェーズは同じフォルダへ入れる**（既にある `<日付時刻>-<featureId>` を探して使う）。
 * 以前からある `archive/<featureId>/`（日付なし）も同じ feature のものとして使い続ける（進行中の feature を2つのフォルダに割らない）。
 * タスクの退避（archiveArtifacts）と feature.md の退避（archiveFeature）は、どちらもここで決める（置き場を2箇所に持たない）。
 */
export function featureArchiveDir(root: string, featureId: string | null): string {
  const { archiveDir } = rootPaths(root);
  if (!featureId) return path.join(archiveDir, "single");
  if (existsSync(archiveDir)) {
    const escaped = featureId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const stamped = new RegExp(`^\\d{8}T\\d{6}-${escaped}$`);
    const names = readdirSync(archiveDir);
    const hit = names.filter((n) => stamped.test(n)).sort().pop() ?? (names.includes(featureId) ? featureId : undefined);
    if (hit) return path.join(archiveDir, hit);
  }
  return path.join(archiveDir, `${archiveStamp()}-${featureId}`);
}

// Copy attempts/ + current-* into archive/<feature>/<timestamp>-<task>/.
//
// The timestamp is what makes the destination unique. Before it, the path was
// archive/<featureId ?? "single">/<taskId ?? "task">, and featureId/taskId are null in practice,
// so every task resolved to archive/single/task — where an `existsSync(dest)` early return then
// skipped the copy silently. Measured on the live root: 31 completed reflections, 2 archive
// directories, the newest file from the first day. ~30 tasks' artifacts were never written and
// are not recoverable.
//
// Re-running for the same task creates a second directory rather than overwriting one; that is a
// deliberate trade. Idempotency across a resume is already guaranteed by
// pendingTransition.completedPostActions, so this action does not need its own guard — and a
// guard that silently returns success is exactly how the data was lost.
// The feature a task belongs to, for archive/<feature>/.
//
// draft.featureId is null in practice — nothing on the engine side sets it — so every phase of a
// multi-phase feature used to land in archive/single/ next to unrelated one-off tasks. The AI does
// declare the feature, in task-metadata.json (reflection's own output, validated by json-schema),
// so that is the source to read. Resolved once here and written back to the state draft, because
// archiveFeature runs after discardTaskMetadata has deleted the file.
function resolveFeatureId(root: string, draft: EngineState): string | null {
  if (draft.featureId) {
    return draft.featureId;
  }
  const file = abs(root, "task-metadata.json");
  if (!existsSync(file)) {
    return null;
  }
  try {
    const parsed: unknown = parseJsonText(readFileSync(file, "utf8")).value; // BL-285: 読む口を1つに
    const id = (parsed as { featureId?: unknown }).featureId;
    return typeof id === "string" && id.trim() ? id.trim() : null;
  } catch {
    return null; // a malformed metadata file is the json-schema validator's business, not ours
  }
}

const archiveArtifacts: PostActionFn = ({ root, draft }) => {
  const { attemptsDir } = rootPaths(root);
  draft.featureId = resolveFeatureId(root, draft);
  const task = draft.taskId ?? "task";
  const dest = path.join(featureArchiveDir(root, draft.featureId), `${archiveStamp()}-${task}`);
  mkdirSync(dest, { recursive: true });
  for (const f of [
    "user-task.md",
    "current-task.md",
    "research-findings.md", // M1: current-review.md の監査が参照した findings を残す
    // 2026-10-20（aiw pr・docs/design-pr.md Q3）: 実装へ渡した宣言（## Modify）を残す。restore 対象ではない
    // （次の research が上書きする）ので、退避しないと「どのファイルを変える宣言だったか」が記録から消える
    "context-package.md",
    "current-result.md",
    "current-review.md",
    "current-status.json",
    "task-metadata.json",
    // KI-09 系譜 #10（BL-101）: ac-* はタスクごとの計画・計測記録。**作業中の器ではないので restore ではなく
    // archive 後に削除する**（task-metadata と同じライフサイクル）。
    // ソーク窓の実測: archive 直近3件の ac-* は 0 件——退避されず、次タスクへ持ち越されていた。
    "ac-manifest.json",
    "ac-result.json",
    // 2026-12-15: この振り返りが取り込んだ未転記の backlog の写し（clearBacklogInbox が消す前の記録）。無ければ何もしない
    BACKLOG_INBOX_FILE
  ]) {
    const src = abs(root, f);
    if (existsSync(src)) {
      copyFileSync(src, path.join(dest, f));
    }
  }
  if (existsSync(attemptsDir)) {
    cpSync(attemptsDir, path.join(dest, "attempts"), { recursive: true });
  }
  archiveCodexRuns(root, dest);
  // 小枠A: 差分サマリ（knowledge-diff-<step>.md）と、却下で退避した状態（knowledge-<step>-rejected-*/）をタスクの記録として随伴させる。
  // runs/snapshots/ を消すのは discardSnapshots（archive より後で宣言・new-artifact-checklist の「記録は archive 後に削除」）
  archiveSnapshots(root, dest);
};

/** 小枠A: runs/snapshots/ を消す（archiveArtifacts が記録を退避した後）。次のステップへ入るときに撮り直す */
const discardSnapshotsAction: PostActionFn = ({ root }) => {
  discardSnapshots(root);
};

/**
 * このタスクで走った codex の JSONL を archive へ随伴させる（M3・B2）。
 *
 * 目的は M7 の追跡（「一回の失敗を後から追える」）。成果物だけが archive にあっても、
 * **その実装が何をしたか**は JSONL にしか無い。タスクの記録が2箇所に分かれていると、
 * 半年後に照合できない。
 *
 * ⚠️ **copy であって move ではない。** `runs/codex/` は残す:
 *   - `aiw log` は runs/ だけを見る（移すと直近の実行が読めなくなる）
 *   - 退避中に落ちてもディスク上の一次資料が消えない
 * 保持方針は「全保存」なので、二重に持つコストは受け入れる（1 実行あたり最大 441 KB の実測）。
 *
 * どれがこのタスクの分かは **Event Log のタスク窓**（最後の reflection 遷移以降）から決める。
 * mtime やファイル名の推測に頼らない。窓の定義は observed.ts と同じものを使う。
 */
function archiveCodexRuns(root: string, dest: string): void {
  const log = readEventLog(root);
  if (log === "missing" || log === "unreadable") {
    return; // Event Log が読めないなら何が今回の分か決められない。黙って何もしない方が安全
  }
  const files = new Set<string>();
  for (const r of currentTaskWindow(log)) {
    const rel = (r as { meta?: { jsonl?: unknown; lastMessage?: unknown } }).meta;
    for (const key of ["jsonl", "lastMessage"] as const) {
      const value = rel?.[key];
      if (typeof value === "string" && value !== "") {
        files.add(value);
      }
    }
  }
  if (files.size === 0) {
    return; // clipboard だけで回したタスクには JSONL が無い（欠落ではなく正常）
  }
  const runsDest = path.join(dest, "runs");
  mkdirSync(runsDest, { recursive: true });
  for (const rel of files) {
    const src = abs(root, rel);
    if (existsSync(src)) {
      copyFileSync(src, path.join(runsDest, path.basename(src)));
    }
  }
}

// Restore working docs from templates/. Idempotent by overwrite. current-task/result/review and
// research-findings are reset every reflection; user-task.md (the human input) is reset ONLY on
// feature-complete — on feature-continue the overall request must persist for the next phase's
// Task Planning. Runs AFTER archiveArtifacts (workflow.yaml postActions order), so every file
// blanked here has already been copied into archive/<feature>/<task>/.
//
// task-metadata.json is deliberately NOT here — see discardTaskMetadata below.
const restoreTemplates: PostActionFn = ({ root, result }) => {
  const { templatesDir } = rootPaths(root);
  const files = [
    "current-task.md",
    "research-findings.md", // M1: 次タスクの research が上書きする前に必ず退避されている
    "current-result.md",
    "current-review.md"
  ];
  if (result === "feature-complete") {
    files.push("user-task.md");
  }
  for (const f of files) {
    const tmpl = path.join(templatesDir, f);
    if (!existsSync(tmpl)) {
      throw new Error(`restoreTemplates: template ${f} not found`);
    }
    copyFileSync(tmpl, abs(root, f));
  }
};

// Delete task-metadata.json after it has been archived. Idempotent (no-op when already gone).
//
// task-metadata.json has a different lifecycle from the current-*.md working docs. Those are
// "the container you work in", so restoring a blank template makes sense. This one is "the record
// OF that task" — the next task inherits nothing from it. Leaving a blank template behind would
// satisfy reflection's file-exists validator without anyone writing the metrics, which is exactly
// the silent gap the validator was added to close (M1 レビュー A-7). Deleting it instead forces
// every reflection to produce a fresh file.
const discardTaskMetadata: PostActionFn = ({ root }) => {
  rmSync(abs(root, "task-metadata.json"), { force: true });
};

/**
 * ac-manifest.json / ac-result.json を archive 後に削除する（KI-09 系譜 #10 / BL-101 の恒久対応）。
 *
 * **正本は archive 側**。runtime に残すと次タスクが前タスクの計画を引き継いだように見え、
 * 実測では sol が「証跡を消してよいか」と停止した（入力側の誤解）。
 *
 * ⚠️ restoreTemplates ではなく削除にする理由: この 2 つは**タスクの記録**であって
 * **作業中の器ではない**。空テンプレを置くと file-exists / json-schema が素通りする
 * （task-metadata で踏んだ形）。次タスクの implementation が必ず新規作成する。
 */
const discardAcArtifacts: PostActionFn = ({ root }) => {
  for (const f of ["ac-manifest.json", "ac-result.json"]) {
    rmSync(abs(root, f), { force: true });
  }
};

// Reset the shared Fix budget on the committed state draft.
const resetFixAttempts: PostActionFn = ({ draft }) => {
  draft.fixAttempts = 0;
};

// Local date component for the feature archive filename: 20260916.
//
// Deliberately local time, not UTC like archiveStamp(): this name is read by a human scanning
// archive/, and a feature completed on the evening of the 16th JST must not file itself under
// the 15th. Date only (no time) was the explicit choice — a second feature completing on the
// same day gets a "-2" suffix below rather than a longer name for everyone.
function featureArchiveDate(now = new Date()): string {
  const p = (n: number): string => String(n).padStart(2, "0");
  return `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}`;
}

// feature-complete only: move feature.md into archive/<feature>/<date>-feature-<featureId>.md.
//
// feature.md has no template to restore (unlike the current-*.md working docs), and nothing else
// clears it — so before this action a completed feature.md stayed in the runtime root, where the
// next task's Task Planning would read a finished Phase list as if it were live. Archiving it is
// what makes "complete" observable, and the date is what makes several completed features
// distinguishable in one directory.
//
// Copy-then-remove, not rename: the copy is verified to exist before the original goes away, so a
// failure between the two leaves feature.md in place rather than losing it.
//
// Idempotent across a crash at any point before the checkpoint (2026-09-17: the first version was
// not — see the two resume tests in feature-archive.test.ts):
//   - crash after the copy, before the remove → the resume finds an identical copy already filed
//     and only removes the original (it does not file a "-2" duplicate)
//   - crash after the remove, before the checkpoint → feature.md is gone, but the featureId reset
//     below still runs; an early return here used to skip it, leaving state.featureId set so the
//     next single task filed itself under the finished feature
const archiveFeature: PostActionFn = ({ root, result, draft }) => {
  if (result !== "feature-complete") {
    return;
  }
  fileFeatureMd(root, draft.featureId);
  // The feature is over: clear it so the next task's archiveArtifacts resolves afresh (and a
  // single task that follows does not file itself under the finished feature). ⚠️ On EVERY
  // feature-complete path, including the ones where there was nothing (left) to file.
  draft.featureId = null;
};

function fileFeatureMd(root: string, featureId: string | null): void {
  const src = abs(root, "feature.md");
  if (!existsSync(src)) {
    return;
  }
  // A single task leaves the seeded feature.md (a comment, no Phase list) untouched in the root.
  // Filing that would put an empty file in archive/single/ after every single-task reflection and
  // then delete the seed, so the next feature would start without its template. Only a feature.md
  // that actually declares phases is a feature worth archiving.
  if ((parseFeaturePhases(root) ?? []).length === 0) {
    return;
  }
  const dir = featureArchiveDir(root, featureId); // BL-293: タスクの退避と同じフォルダ（日付時刻つき）
  mkdirSync(dir, { recursive: true });
  const content = readFileSync(src);
  const filed = readdirSync(dir).some(
    (name) => /-feature(-.+)?\.md$/.test(name) && readFileSync(path.join(dir, name)).equals(content)
  );
  if (!filed) {
    const base = `${featureArchiveDate()}-feature${featureId ? `-${featureId}` : ""}`;
    let dest = path.join(dir, `${base}.md`);
    for (let n = 2; existsSync(dest); n += 1) {
      dest = path.join(dir, `${base}-${n}.md`);
    }
    copyFileSync(src, dest);
    if (!existsSync(dest)) {
      throw new Error(`archiveFeature: copy to ${dest} did not land`);
    }
  }
  rmSync(src, { force: true });
}

// feature-continue only: update "Current phase" in feature.md. Idempotent.
const advancePhase: PostActionFn = ({ root, result, nextPhaseId, draft }) => {
  if (result !== "feature-continue" || !nextPhaseId) {
    return;
  }
  const file = abs(root, "feature.md");
  const line = `Current phase: ${nextPhaseId}`;
  let content = existsSync(file) ? readFileSync(file, "utf8") : "# Feature\n";
  if (/^Current phase:.*$/m.test(content)) {
    content = content.replace(/^Current phase:.*$/m, line);
  } else {
    content = `${content.trimEnd()}\n\n${line}\n`;
  }
  writeFileSync(file, content, "utf8");
  draft.phase = nextPhaseId;
};

// ---------------------------------------------------------------------------
// reflection を持たないプロファイルの後始末（2026-12-15・docs/design-lite.md E）
// ---------------------------------------------------------------------------

/** 未転記の backlog の置き場。書くのは carryBacklog、空にするのは通常タスクの reflection（Skill の手順） */
export const BACKLOG_INBOX_FILE = "backlog-inbox.md";

/**
 * task-metadata.json を**エンジンが**書く。機械的に埋まる項目だけ——要約やタグを AI に書かせる工程（reflection）が無いので、
 * 書けないものは null のまま残す（埋めたふりをしない）。archiveArtifacts の前に置く（退避されるのはこのファイル）。
 * 冪等: 同じ入力から同じ内容で上書きする
 */
const writeTaskMetadata: PostActionFn = ({ root, config, draft }) => {
  const read = (f: string): string | null => (existsSync(abs(root, f)) ? readFileSync(abs(root, f), "utf8") : null);
  const task = read("current-task.md");
  // `# Task` の見出しに続く最初の本文行（見出しだけの `# Task` と `# Task: 名前` の両方を受ける）
  let taskName: string | null = null;
  if (task) {
    const lines = task.split(/\r?\n/);
    const i = lines.findIndex((l) => /^#\s+Task\b/.test(l));
    if (i >= 0) {
      const inline = lines[i].replace(/^#\s+Task\s*[:：]?\s*/, "").trim();
      taskName = inline || lines.slice(i + 1).find((l) => l.trim() && !l.startsWith("#"))?.trim() || null;
    }
  }
  // 受け入れ条件の三値は current-result.md の宣言節から数える（表でも箇条書きでも・sections.ts）。節が無ければ null（0 件ではない）
  const result = read("current-result.md");
  const tri = result ? countTriStatusAny(result, "## Acceptance Criteria Verification") : null;
  const acceptanceCriteria = tri ? { pass: tri.pass, fail: tri.fail, notVerified: tri.notVerified, unrecognized: tri.unrecognized } : null;
  const window = (() => {
    const records = readEventLog(root);
    return Array.isArray(records) ? currentTaskWindow(records) : [];
  })();
  // 件数は change-limit の記録から写す（数え直さない）。無ければ null
  const limitCount = (mode: string): number | null => {
    for (let i = window.length - 1; i >= 0; i--) {
      const r = window[i];
      if (r.event !== "validation.completed" || !Array.isArray(r.results)) continue;
      const hit = (r.results as Array<{ type?: string; detail?: { mode?: string; count?: number } }>).find(
        (x) => x.type === "change-limit" && x.detail?.mode === mode && typeof x.detail?.count === "number"
      );
      if (hit) return hit.detail!.count!;
    }
    return null;
  };
  const metadata = {
    featureId: null,
    featureName: null,
    phaseId: null,
    phaseName: null,
    taskName,
    summary: null,
    tags: [],
    profile: config.activeProfile ?? null,
    writtenBy: "engine",
    metrics: {
      acceptanceCriteria,
      fixAttempts: draft.fixAttempts,
      declaredFiles: limitCount("declared"),
      changedFiles: limitCount("changed")
    }
  };
  writeFileSync(abs(root, "task-metadata.json"), `${JSON.stringify(metadata, null, 2)}\n`, "utf8");
};

/**
 * review の `## Backlog` を backlog-inbox.md へ**そのまま**追記する（採番も整形もしない——それは backlog-rules に従う reflection の仕事）。
 * 節が空・「なし」だけなら何もしない。restoreTemplates（current-review.md を白紙へ戻す）より前に置く。
 * 冪等: 同じ見出し（タスクの開始時刻）の塊が既にあれば足さない（resume で二重に積まない）
 */
const carryBacklog: PostActionFn = ({ root, config }) => {
  const reviewFile = abs(root, "current-review.md");
  if (!existsSync(reviewFile)) return;
  const body = extractSection(stripHtmlComments(readFileSync(reviewFile, "utf8")), "## Backlog");
  if (body === null) return;
  const text = body.trim();
  if (!text || /^(なし|無し|none|n\/a|-)[。.]?$/i.test(text)) return;
  const records = readEventLog(root);
  const window = Array.isArray(records) ? currentTaskWindow(records) : [];
  const startedAt = String(window[0]?.timestamp ?? "unknown");
  const heading = `## ${startedAt} 開始のタスク（${config.activeProfile ?? "profile なし"}・review の Backlog）`;
  const inbox = abs(root, BACKLOG_INBOX_FILE);
  const current = existsSync(inbox) ? readFileSync(inbox, "utf8") : "";
  if (current.includes(heading)) return;
  const head = current.trim()
    ? current.replace(/\s*$/, "\n\n")
    : "# Backlog Inbox\n\n未転記の backlog。通常タスクの reflection が backlog.md へ転記し、転記した塊をここから消す。\n\n";
  writeFileSync(inbox, `${head}${heading}\n\n${text}\n`, "utf8");
};

/** backlog-inbox.md の未転記の塊の数（表示用）。ファイルが無ければ 0 */
export function backlogInboxCount(root: string): number {
  const inbox = abs(root, BACKLOG_INBOX_FILE);
  if (!existsSync(inbox)) return 0;
  return readFileSync(inbox, "utf8").split(/\r?\n/).filter((l) => /^##\s/.test(l)).length;
}

/**
 * attempts/ を消す（archiveArtifacts が複製した後）。消さないと次のタスクの archive に前のタスクの result-N.md が入り続ける
 * （実測 2026-12-15: archive 内の result-N.md が 347 本まで単調増加）。冪等（無ければ何もしない）。
 * ⚠️ 通常プロファイルの postActions には足していない（別件として起票・docs/design-lite.md 決定ログ 7）
 */
const discardAttempts: PostActionFn = ({ root }) => {
  rmSync(rootPaths(root).attemptsDir, { recursive: true, force: true });
};

/**
 * 取り込み済みの backlog-inbox.md を消す（通常の振り返りの承認後）。写しは archiveArtifacts がタスクの記録へ残している。
 * 却下されたときは走らないので inbox は残り、再実行でもう一度取り込める（backlog.md はスナップショットへ戻る）。冪等
 */
const clearBacklogInbox: PostActionFn = ({ root }) => {
  rmSync(abs(root, BACKLOG_INBOX_FILE), { force: true });
};

export const defaultPostActions: PostActionRegistry = {
  clearBacklogInbox,
  writeTaskMetadata,
  carryBacklog,
  discardAttempts,
  snapshotResult,
  discardTaskMetadata,
  discardAcArtifacts,
  archiveArtifacts,
  restoreTemplates,
  resetFixAttempts,
  archiveFeature,
  advancePhase,
  discardSnapshots: discardSnapshotsAction // 小枠A
};
