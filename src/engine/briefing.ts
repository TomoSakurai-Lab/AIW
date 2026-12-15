// 承認ゲートの判断材料（2026-09-06）。
//
// **表示だけ。** 判定・遷移・exit code には一切触らない（不変条件1）。
// エンジンは事実を集めて返し、整形と表示は CLI が行う——既存の分離をそのまま踏襲する。
//
// ## なぜ要るか
//
// clipboard 運用では、成果物を作った対話AIが同じ画面で要点を要約してくれていた。
// executor 化するとファイルだけが残り、承認ゲートは y/n を聞くだけになる。
// **人間が何を見て承認するのかが宙に浮く**ので、ゲートの直前に事実を並べる。
//
// ## 何を並べるか（順序に意味がある）
//
//   1. 判定と理由      — current-status.json の result / reason（AI 自身の言い分）
//   2. 成果物の鮮度    — 依頼（user-task.md）より古い成果物を名指しする
//   3. 契約セクション  — artifacts の宣言どおりの見出しと、その配下の項目数
//
// **2 を 1 より下に置かない。** 実測（2026-09-06）: 前タスクの `current-task.md` が
// 残ったまま承認待ちになり、`file-exists` も `artifact-contract` も通り、
// reject → `aiw run` の再実行でも同じ古いファイルが再検証された。
// 中身の良し悪しを読む前に「そもそも今回の依頼のものか」を見る必要がある。
//
// ## 三値の規律
//
// 件数は `number | null`。**null は「そのセクションが無い」であって 0 件ではない。**
// 鮮度も同じで、依頼ファイルが無ければ `null`（判定不能）。0 や false へ潰さない。
import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import { parseDeclaredFiles } from "./declaredFiles.js";
import { currentTaskWindow, readEventLog } from "./observed.js";
import { countListItems, extractSection } from "./sections.js";
import { declarationSection } from "./validators.js";
import { readStatus } from "./status.js";
import type { ArtifactDef, WorkflowConfig } from "./types.js";

/**
 * 依頼の正本。`aiw new-task` がこの名前を空に戻すので、CLI 側と同じ固定名を使う。
 * ⚠️ 名前を増やすと「片方だけ直して片方が古い名前を見る」形になる（RUNTIME_DIR_NAME と同じ理由）。
 */
export const REQUEST_FILE = "user-task.md";

export type Freshness = {
  /** root 相対 */
  file: string;
  exists: boolean;
  mtimeMs: number | null;
  /** 依頼より古いか。**null は判定不能**（依頼ファイルか成果物が無い） */
  olderThanRequest: boolean | null;
};

export type SectionCount = {
  /** 契約が宣言している見出し（例 "## Scope"） */
  section: string;
  /** 配下の箇条書き件数。**null は見出しが無い**（0 件ではない） */
  items: number | null;
  /**
   * 下位見出しを含む「入れ物」の見出しか。
   *
   * ⚠️ 入れ物の件数は子の合計になるので数字として意味が無い（実測: `# Task` が 35 と出た）。
   * 0 でも null でもない第三の状態なので、**件数へ潰さずフラグで持つ**。
   */
  container: boolean;
};

export type Outline = {
  file: string;
  sections: SectionCount[];
};

export type ApprovalBriefing = {
  step: string;
  /** current-status.json の宣言。無ければ null */
  declared: { result: string; reason: string } | null;
  /** 依頼ファイルの更新時刻。null なら user-task.md が無い */
  requestMtimeMs: number | null;
  /** そのステップの必須成果物の鮮度 */
  freshness: Freshness[];
  /** markdown-sections 契約を持つ成果物の見出し別件数 */
  outlines: Outline[];
  /**
   * 人が見ずに通った工程の要約（2026-12-15・docs/design-lite.md I）。**無ければキーごと無い**——
   * 出すのは `approval.onResults` を持つゲートと、`onViolation: ask` の違反で止まったときだけ（通常のゲートの表示は変えない）
   */
  unattended?: UnattendedSummary;
};

export type UnattendedSummary = {
  profile: string | null;
  /** このタスクで、ここまでに人が承認したゲートが無い（= これが最初の承認） */
  firstApproval: boolean;
  /** 通ってきた工程と結果（Event Log の現在のタスクの窓から）。最後の要素が今のゲートの工程 */
  path: Array<{ step: string; result: string }>;
  /** 修正（retryPolicy を持つ工程）へ入った回数と上限。そういう工程が無ければ null */
  fix: { runs: number; cap: number; scopeFile: string | null; scopeSection: string | null; scopeFiles: string[] | null } | null;
  /** `ask` の違反（承認すると、これを承知して通すことになる） */
  asked: Array<{ type: string; message: string }>;
  /** 通ってきた工程の validator のうち passed でなかったもの（工程ごとに最後の検証） */
  notPassed: Array<{ step: string; type: string; status: string }>;
  /** 却下したときの扱い（工程の宣言。宣言が無ければ rerun） */
  onReject: "rerun" | "halt";
};

function mtimeOf(file: string): number | null {
  try {
    return statSync(file).mtimeMs;
  } catch {
    return null;
  }
}

/** artifacts 定義から、その path を持つ契約を引く。**見出し一覧を手書きしないため。** */
function contractFor(config: WorkflowConfig, relPath: string): ArtifactDef | null {
  for (const def of Object.values(config.artifacts ?? {})) {
    if (def.path === relPath) {
      return def;
    }
  }
  return null;
}

export function buildBriefing(root: string, config: WorkflowConfig, stepId: string): ApprovalBriefing {
  const abs = path.resolve(root);
  const step = config.steps[stepId];
  const requestMtimeMs = mtimeOf(path.join(abs, REQUEST_FILE));

  let declared: ApprovalBriefing["declared"] = null;
  try {
    const status = readStatus(root, String(config.settings.statusFile ?? "current-status.json"));
    if (status && typeof status.result === "string") {
      declared = { result: status.result, reason: String(status.reason ?? "") };
    }
  } catch {
    // 壊れた JSON は json-schema validator の担当。ここで判定はしない（表示だけの責務）
    declared = null;
  }

  const freshness: Freshness[] = [];
  const outlines: Outline[] = [];
  for (const output of step?.outputs ?? []) {
    const file = path.join(abs, output.path);
    const mtimeMs = mtimeOf(file);
    freshness.push({
      file: output.path,
      exists: mtimeMs !== null,
      mtimeMs,
      olderThanRequest: mtimeMs === null || requestMtimeMs === null ? null : mtimeMs < requestMtimeMs
    });

    const def = contractFor(config, output.path);
    if (!def || def.contract.type !== "markdown-sections" || mtimeMs === null) {
      continue;
    }
    let body: string;
    try {
      body = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    outlines.push({
      file: output.path,
      // ⚠️ 見出しは**契約の宣言そのもの**。ここで別の一覧を持たない（契約の二重管理を作らない）。
      // `### ` は畳んで表示側で捨てる（review の 19 見出しをそのまま並べると読めない）。
      sections: def.contract.sections
        .filter((s) => !s.startsWith("### "))
        .map((section) => {
          const sectionBody = extractSection(body, section);
          return {
            section,
            items: sectionBody === null ? null : countListItems(sectionBody),
            container: sectionBody !== null && /^#{1,6}\s/m.test(sectionBody)
          };
        })
    });
  }

  const unattended = buildUnattended(root, config, stepId, declared?.result ?? null);
  return { step: stepId, declared, requestMtimeMs, freshness, outlines, ...(unattended ? { unattended } : {}) };
}

/** 表示だけ。Event Log と宣言から事実を集める（判定には使わない）。出す条件に当たらなければ null */
function buildUnattended(root: string, config: WorkflowConfig, stepId: string, result: string | null): UnattendedSummary | null {
  const step = config.steps[stepId];
  const records = readEventLog(root);
  const window = Array.isArray(records) ? currentTaskWindow(records) : [];
  // この工程の、最後の「承認待ちで止まった」記録に ask の違反が載っている
  let asked: UnattendedSummary["asked"] = [];
  for (let i = window.length - 1; i >= 0; i--) {
    const r = window[i];
    if (r.event === "step.completed" && r.step === stepId && r.awaitingApproval === true) {
      asked = Array.isArray(r.asked) ? (r.asked as UnattendedSummary["asked"]) : [];
      break;
    }
  }
  if (!step || (step.approval?.onResults === undefined && asked.length === 0)) {
    return null;
  }
  const transitions = window.filter((r) => r.event === "transition");
  const trail: UnattendedSummary["path"] = [
    ...transitions.map((r) => ({ step: String(r.from ?? ""), result: String(r.result ?? "") })),
    { step: stepId, result: result ?? "?" }
  ];
  const retryStep = Object.values(config.steps).find((s) => s.retryPolicy);
  let fix: UnattendedSummary["fix"] = null;
  if (retryStep) {
    const runs = transitions.filter((r) => r.to === retryStep.id).length;
    const scopeFile = retryStep.validators?.find((v) => v.type === "diff-scope")?.declaredFilesFrom ?? null;
    let scopeSection: string | null = null;
    let scopeFiles: string[] | null = null;
    if (runs > 0 && scopeFile) {
      scopeSection = declarationSection(scopeFile);
      try {
        const declared = parseDeclaredFiles(readFileSync(path0(root, scopeFile), "utf8"), scopeSection);
        scopeFiles = declared.ok ? [...declared.files, ...declared.dirPrefixes, ...declared.unresolved] : null;
      } catch {
        scopeFiles = null; // 読めないことは件数 0 と区別する（表示は「読めない」）
      }
    }
    fix = { runs, cap: retryStep.retryPolicy!.maxRetries + 1, scopeFile, scopeSection, scopeFiles };
  }
  const lastValidation = new Map<string, Array<{ type?: string; status?: string }>>();
  for (const r of window) {
    if (r.event === "validation.completed" && Array.isArray(r.results)) {
      lastValidation.set(String(r.step ?? ""), r.results as Array<{ type?: string; status?: string }>);
    }
  }
  const notPassed: UnattendedSummary["notPassed"] = [];
  for (const [s, results] of lastValidation) {
    for (const v of results) {
      if (v.status !== "passed") notPassed.push({ step: s, type: String(v.type ?? "?"), status: String(v.status ?? "?") });
    }
  }
  return {
    profile: config.activeProfile ?? null,
    firstApproval: !window.some((r) => r.event === "approval.granted"),
    path: trail,
    fix,
    asked,
    notPassed,
    onReject: step.approval?.onReject ?? "rerun"
  };
}

function path0(root: string, rel: string): string {
  return path.join(path.resolve(root), rel);
}

function formatUnattended(u: UnattendedSummary): string[] {
  const lines: string[] = [];
  lines.push(
    `人が見ずに通った工程${u.profile ? `（プロファイル ${u.profile}）` : ""}${u.firstApproval ? " — このタスクで最初の承認です" : ""}`
  );
  lines.push(`  ${u.path.map((p) => `${p.step}(${p.result})`).join(" → ")}`);
  for (const a of u.asked) {
    lines.push(`  ⚠ 確認が要る違反 [${a.type}]: ${a.message}`);
  }
  if (u.fix) {
    if (u.fix.runs === 0) {
      lines.push(`  修正: 走っていない（上限 ${u.fix.cap}）`);
    } else {
      lines.push(`  修正: ${u.fix.runs} 回走った（上限 ${u.fix.cap}）— 修正範囲を人は承認していません`);
      if (u.fix.scopeFiles === null) {
        lines.push(`  修正範囲（${u.fix.scopeFile ?? "?"} の ${u.fix.scopeSection ?? "?"}）: 読めない`);
      } else {
        lines.push(`  修正範囲（${u.fix.scopeFile} の ${u.fix.scopeSection}）: ${u.fix.scopeFiles.length} 件`);
        for (const f of u.fix.scopeFiles) lines.push(`    - ${f}`);
      }
    }
  }
  lines.push(
    u.notPassed.length === 0
      ? `  検証: 通ってきた工程の validator はすべて passed`
      : `  検証で passed でなかったもの: ${u.notPassed.map((v) => `${v.step}/${v.type}=${v.status}`).join(", ")}`
  );
  lines.push(
    u.onReject === "halt"
      ? `  却下すると、ここで止まり人に渡ります（やり直す工程はありません）`
      : `  却下すると、この工程をやり直します`
  );
  return lines;
}

function stamp(mtimeMs: number | null): string {
  if (mtimeMs === null) {
    return "（未作成）";
  }
  const d = new Date(mtimeMs);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

export function formatBriefing(b: ApprovalBriefing): string {
  const lines: string[] = [`承認ゲート "${b.step}" の判断材料`, ""];
  // 人が見ずに通った工程は、宣言より先に出す（何を承認することになるのかを、成果物を読む前に知る）
  if (b.unattended) {
    lines.push(...formatUnattended(b.unattended), "");
  }

  if (b.declared) {
    lines.push(`宣言 (current-status.json)`);
    lines.push(`  result: ${b.declared.result}`);
    lines.push(`  reason: ${b.declared.reason || "（空）"}`);
  } else {
    lines.push(`宣言 (current-status.json)  — 読めない / 未作成`);
  }
  lines.push("");

  lines.push(`成果物の鮮度  （依頼 ${REQUEST_FILE}: ${stamp(b.requestMtimeMs)}）`);
  for (const f of b.freshness) {
    const flag =
      f.olderThanRequest === null
        ? "  ? 依頼と比較できない"
        : f.olderThanRequest
          ? "  ⚠ 依頼より古い（前タスクの残骸かもしれない）"
          : "";
    lines.push(`  ${f.file}  ${stamp(f.mtimeMs)}${flag}`);
  }
  if (b.freshness.some((f) => f.olderThanRequest === true)) {
    // ⚠️ **これは validator が見ていない。** file-exists はファイルが在れば通り、
    // artifact-contract は見出しが在れば通る。古い成果物は両方を素通りする。
    lines.push("  ※ 内容を読む前に、その成果物が今回の依頼のものか確かめること。");
  }

  for (const outline of b.outlines) {
    lines.push("");
    lines.push(`${outline.file} の中身（契約の見出し / 箇条書き件数）`);
    for (const s of outline.sections) {
      const value = s.items === null ? "-" : s.container ? "…" : String(s.items);
      lines.push(`  ${s.section.padEnd(34)} ${value}`);
    }
    if (outline.sections.some((s) => s.items === null)) {
      lines.push('  ※ "-" は見出しが無い（0 件ではない）。');
    }
    if (outline.sections.some((s) => s.container)) {
      lines.push('  ※ "…" は下位見出しを含む入れ物（件数は子の合計になるので出さない）。');
    }
  }
  return lines.join("\n");
}
