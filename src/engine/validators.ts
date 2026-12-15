import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import AjvModule from "ajv";
import { checkMarkdownSections } from "./artifactContract.js";

// Interop shim: under NodeNext, ajv v8's default export can arrive wrapped. Resolve the class.
const Ajv: any = (AjvModule as any).default ?? AjvModule;
import { resolveConfigRef } from "./paths.js";
import { estimateTokens, estimateTokensBySection } from "./tokens.js";
import { parseJsonText } from "./jsonText.js";
import { checkRequestMapping } from "./requestMapping.js";
import { suggestNextPhase } from "./postActions.js";
import { isDeclared, parseDeclaredFiles } from "./declaredFiles.js";
import { compareToBaseline, readBaseline, readRepoState, resolveCheckRepoRoot } from "./gitScope.js";
import { knownFailureHint, runVerifyLocal, scopeNote, type VerifyLocalCommand } from "./verifyLocal.js";
import type { ValidatorRef, WorkflowConfig } from "./types.js";

export type Violation = {
  type: ValidatorRef["type"];
  onViolation: ValidatorRef["onViolation"];
  message: string;
};

// Tri-state on purpose. The previous shape was `passed: boolean` + `skipped?: boolean`, which let
// a validator be recorded as `{ passed: true, skipped: true }` — a not-run check indistinguishable
// from a successful one. Everything downstream then read `passed` and counted it as a success.
// With a single `status` field that combination cannot be expressed.
export type ValidatorStatus = "passed" | "failed" | "skipped";

export type ValidatorResult = {
  type: ValidatorRef["type"];
  target?: string;
  status: ValidatorStatus;
  /** why it did not run (status === "skipped") */
  skipReason?: string;
  message: string;
  /** validator 固有の構造化情報。diff-scope が scope-violation-report.md の材料に使う */
  detail?: Record<string, unknown>;
};

// diff-scope が baseline の capturedFor を照合するのに要る。他の validator は使わない。
export type ValidationContext = {
  stepId: string;
  fixAttempts: number;
};

export type ValidationOutcome = {
  results: ValidatorResult[];
  violations: Violation[];
  halt: boolean; // true if any halting validator failed
};

// Fixed execution order (§7.2): existence → structure → content. Lower runs first.
const ORDER: Record<ValidatorRef["type"], number> = {
  "file-exists": 0,
  "json-schema": 1,
  "artifact-contract": 1,
  "token-range": 2,
  "diff-scope": 3,
  "verify-local": 4,
  "command-exit-code": 4,
  "consumer-presence": 4,
  "measurement-completeness": 4,
  "request-mapping": 2, // 見出しの契約（artifact-contract）の後に、表の完全性
  "change-limit": 3 // 宣言・変更の件数。diff-scope と同じ段（見出しの契約の後）
};

// Validators that are declared in workflow.yaml but deliberately not executed yet. They are NOT
// silently treated as passing: each produces `status: "skipped"` with the reason below, which the
// pipeline records to the Event Log and `aiw status --summary` displays. Emptying this map is the
// goal; whatever stays here must justify itself in docs/aiw-known-issues.md.
const NOT_IMPLEMENTED: Partial<Record<ValidatorRef["type"], string>> = {
  "command-exit-code": "testing step (role: cli) is out of MVP scope"
};

const ajv = new Ajv({ allErrors: true, strict: false });
const schemaCache = new Map<string, ReturnType<typeof ajv.compile>>();

function compileSchema(schemaPath: string) {
  const cached = schemaCache.get(schemaPath);
  if (cached) {
    return cached;
  }
  const schema = parseJsonText(readFileSync(schemaPath, "utf8")).value as object;
  const validate = ajv.compile(schema);
  schemaCache.set(schemaPath, validate);
  return validate;
}

function abs(root: string, rel: string): string {
  return path.join(path.resolve(root), rel);
}

type RunOne = { status: ValidatorStatus; message: string; target?: string; skipReason?: string; detail?: Record<string, unknown> };

const passed = (message: string, target?: string): RunOne => ({ status: "passed", message, target });
const failed = (message: string, target?: string, detail?: Record<string, unknown>): RunOne =>
  ({ status: "failed", message, target, detail });
const skipped = (skipReason: string, message: string): RunOne => ({ status: "skipped", skipReason, message });

/** BL-285: 先頭の BOM を無視して読んだことを、判定を変えずに結果へ残す（黙って直さない。detail.bomIgnored で件数を追う） */
const withBom = (r: RunOne, bom: boolean): RunOne =>
  bom ? { ...r, message: `${r.message}（先頭の BOM を無視した）`, detail: { ...(r.detail ?? {}), bomIgnored: true } } : r;

function runOne(root: string, config: WorkflowConfig, v: ValidatorRef, ctx?: ValidationContext): RunOne {
  switch (v.type) {
    case "file-exists": {
      const missing = (v.targets ?? []).filter((t) => !existsSync(abs(root, t)));
      return missing.length === 0
        ? passed("all required outputs present")
        : failed(`missing output(s): ${missing.join(", ")}`);
    }
    case "json-schema": {
      const target = v.target!;
      const file = abs(root, target);
      if (!existsSync(file)) {
        // optionality の正本は step の optionalOutputs 宣言（BL-113。新しい knob は足さない）。
        // ac-* のような任意成果物は「書かない自由」があるので、不在は違反ではなく未検査。
        // failed にすると書かなかったタスク全部で report が出て、誰も見ない validator になる。
        const optional =
          ctx !== undefined &&
          (config.steps[ctx.stepId]?.optionalOutputs ?? []).some((o) => o.path === target);
        if (optional) {
          return skipped(
            `optional target absent: ${target}`,
            `json-schema skipped: optional target absent (${target})`
          );
        }
        return failed(`${target} does not exist`, target);
      }
      let data: unknown;
      let bom = false;
      const raw = readFileSync(file, "utf8");
      // 小枠A: 0 バイト（遷移で作ったスタブのまま・誰も書いていない）は「壊れた JSON」と区別して言う。判定は同じ failed（null と 0 を混ぜない、のファイル版）
      if (raw.replace(/^﻿/, "").trim() === "") {
        return failed(`${target} is empty (no one wrote it — the entry stub is still 0 bytes)`, target);
      }
      try {
        ({ value: data, bom } = parseJsonText(raw));
      } catch (error) {
        const m = error instanceof Error ? error.message : String(error);
        return failed(`${target} is not valid JSON: ${m}`, target);
      }
      const schemaPath = resolveConfigRef(root, v.schema!);
      if (!existsSync(schemaPath)) {
        // schema 不在（この変更より前に init した環境など）。宣言から挙動を導く（diff-scope と同じ）:
        // report 宣言 → 「検査できなかった」を skipped で可視化 / halt 宣言 → 安全網の構成エラーなので停止。
        // halt を skipped にすると current-status の検証が schema 1 ファイルの欠落で黙って外れる（不変条件4）。
        return v.onViolation === "report"
          ? skipped(
              `schema file not found: ${v.schema}`,
              `json-schema skipped: schema file not found (${v.schema})`
            )
          : failed(`schema file not found: ${v.schema}`, target);
      }
      const validate = compileSchema(schemaPath);
      const ok = validate(data);
      // 2026-10-20: nextPhaseId の書き漏れ（reflection の halt の大半・手貼りの頃から 11 件中 9 件）には、feature.md から正解の候補を添える。
      // 表示だけで判定は変えない（不変条件1・4）。根治の機械導出は BL-239（run の挙動を変えるので設計と承認が要る）
      const missingNext =
        !ok && (validate.errors ?? []).some((e: { params?: unknown }) => (e.params as { missingProperty?: string } | undefined)?.missingProperty === "nextPhaseId");
      const phase = missingNext ? suggestNextPhase(root) : null;
      const hint = phase
        ? `（feature.md の Current phase は ${phase.current}。` +
          (phase.next ? `次の Phase ID は ${phase.next}——current-status.json に "nextPhaseId": "${phase.next}" を足して aiw resume）` : `これが最後の phase なので feature-complete の可能性）`)
        : "";
      return withBom(
        ok
          ? passed(`${target} matches schema`, target)
          : failed(`${target} schema violation: ${ajv.errorsText(validate.errors)}${hint}`, target, phase ? { suggestedNextPhaseId: phase.next } : undefined),
        bom
      );
    }
    case "artifact-contract": {
      const def = config.artifacts[v.artifact!];
      if (!def) {
        return failed(`unknown artifact "${v.artifact}"`);
      }
      const target = def.path;
      const file = abs(root, target);
      if (!existsSync(file)) {
        return failed(`${target} does not exist`, target);
      }
      const content = readFileSync(file, "utf8");
      if (def.contract.type === "markdown-sections") {
        const res = checkMarkdownSections(content, def.contract.sections);
        return res.ok
          ? passed(`${target} has all required sections`, target)
          : failed(`${target} missing section(s): ${res.missing.join(", ")}`, target);
      }
      // json-schema contract
      let data: unknown;
      let bom = false;
      try {
        ({ value: data, bom } = parseJsonText(content));
      } catch (error) {
        const m = error instanceof Error ? error.message : String(error);
        return failed(`${target} is not valid JSON: ${m}`, target);
      }
      const validate = compileSchema(resolveConfigRef(root, def.contract.schema));
      const ok = validate(data);
      return withBom(
        ok
          ? passed(`${target} matches contract schema`, target)
          : failed(`${target} contract violation: ${ajv.errorsText(validate.errors)}`, target),
        bom
      );
    }
    case "token-range": {
      const target = v.target!;
      const file = abs(root, target);
      if (!existsSync(file)) {
        return failed(`${target} does not exist`, target);
      }
      const text = readFileSync(file, "utf8");
      const tokens = estimateTokens(text);
      const min = v.min ?? 0;
      const max = v.max ?? Number.POSITIVE_INFINITY;
      if (tokens >= min && tokens <= max) {
        return passed(`${target} ~${tokens} tokens (in [${min}, ${max}])`, target);
      }
      // BL-210: 違反のときは「どこを削れば（足せば）収まるか」を1回の halt で分かる形にする。
      // ⚠️ 上限・下限は変えない（緩和ではない・不変条件4）。先頭の `~N tokens outside [min, max]` は以前と同じ形のまま
      // （Event Log や既存の記録を同じ文字列で検索できるように）。
      const gap = tokens > max ? `上限を ${tokens - max} 超過` : `下限に ${min - tokens} 不足`;
      const breakdown = estimateTokensBySection(text)
        .map((s) => `${s.heading} ~${s.tokens}`)
        .join(" / ");
      return failed(`${target} ~${tokens} tokens outside [${min}, ${max}]（${gap}。セクション別の見積もり・大きい順: ${breakdown}）`, target);
    }
    case "request-mapping": {
      // 小枠B: task-planning の整形契約。縛るのは表の完全性だけ（内容の妥当性はゲート①で人間）。設計 docs/design-task-planning.md §2
      const def = config.artifacts[v.artifact!];
      if (!def) {
        return failed(`unknown artifact "${v.artifact}"`);
      }
      const target = def.path;
      const file = abs(root, target);
      if (!existsSync(file)) {
        return failed(`${target} does not exist`, target);
      }
      const { problems, rows } = checkRequestMapping(readFileSync(file, "utf8"));
      return problems.length === 0
        ? passed(`${target} request mapping complete (${rows} row(s))`, target)
        : failed(`${target} request mapping: ${problems.join("; ")}`, target, { problems });
    }
    case "diff-scope":
      return runDiffScope(root, config, v, ctx);
    case "change-limit":
      return runChangeLimit(root, config, v, ctx);
    case "verify-local":
      return runVerifyLocalValidator(root, config, v);
    case "consumer-presence":
      return runConsumerPresenceFromManifest(root, config, v);
    case "measurement-completeness":
      return runMeasurementCompleteness(root, v);
    default:
      // Unreachable while NOT_IMPLEMENTED covers every unhandled type. Failing (rather than
      // passing) keeps an unknown validator from becoming a silent success.
      return failed(`validator "${v.type}" has no implementation`);
  }
}

function jsonFile(root: string, rel: string): unknown | null {
  const file = abs(root, rel);
  if (!existsSync(file)) return null;
  try { return parseJsonText(readFileSync(file, "utf8")).value; } catch { return null; } // BOM の記録は同じファイルの json-schema が持つ
}

function filesUnder(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    if (["node_modules", ".git", "bin", "obj", "dist"].includes(name)) continue;
    const file = path.join(dir, name);
    if (statSync(file).isDirectory()) out.push(...filesUnder(file));
    else out.push(file);
  }
  return out;
}

/**
 * `ac-manifest.json` の `consumerChecks[].root` を解決する基準（2026-09-01 修正）。
 *
 * ⚠️ **manifest に書かれるパスは checkRepoRoot からの相対**。runtimeRoot ではない。
 * 書き手（implementation Skill）は `Sample.App.Web.Front/ClientApp/src` のような
 * リポジトリ相対で書くのに、検査側が runtimeRoot（`.ai-workflow2/`）起点で解決していたため、
 * **実在するパスが「存在しない」と判定され続けていた**。
 *
 * 実測（ソーク窓 7.5 日 / 20 本）: consumer-presence の failed 8 件が**全件この偽陽性**。
 * review が言及したのは 1 件だけで、「常に違反を出す validator は誰も見なくなる」の実例。
 *
 * 解決は diff-scope と同じ `resolveCheckRepoRoot` を使い、**基準を 2 箇所に持たない**。
 */
function resolveConsumerBase(root: string, config: WorkflowConfig): { ok: true; base: string } | { ok: false; reason: string } {
  const resolved = resolveCheckRepoRoot(root, config);
  return resolved.ok ? { ok: true, base: resolved.repoRoot } : { ok: false, reason: resolved.reason };
}

/**
 * consumer-presence が `consumerChecks[].root` の解決を**実装済み**の pathBase の集合（BL-113）。
 *
 * 許容値そのものの契約は `schemas/ac-manifest.schema.json` の enum が正本で、違反は
 * json-schema validator の report として書き手に見える。ここは「解決コードを持っている基準」の
 * 宣言であり、未知の基準は下の guard が検査せず skipped にする。**同じ列挙が 2 箇所にあるのは
 * 複製ではなく別の故障モード（書き手向け契約 / 実行時安全網）を塞ぐため**で、ドリフトは
 * テストが schema の enum とこの定数を機械照合して防ぐ（test 88 と同じ発想）。
 * 新しい基準を足すときは、解決の実装・この定数・schema の enum を同時に変えないとテストが落ちる。
 */
export const KNOWN_PATH_BASES: readonly string[] = ["checkRepoRoot"];

function runConsumerPresenceFromManifest(root: string, config: WorkflowConfig, v: ValidatorRef): RunOne {
  if (!v.manifest) return skipped("no manifest configured", "consumer-presence skipped: no manifest configured");
  const manifest = jsonFile(root, v.manifest) as {
    acceptanceCriteria?: { id: string; implementationStatus?: string }[];
    consumerChecks?: { id: string; root: string; pattern: string; minConsumers?: number }[];
    pathBase?: string;
  } | null;
  if (!manifest) return skipped("manifest is absent or invalid", "consumer-presence skipped: manifest is absent or invalid");

  const misreport = findMisreportedUnimplemented(root, v, manifest);
  const checks = manifest.consumerChecks ?? [];

  // 検査対象リポジトリを特定できないなら**検査していない**。skipped で返す。
  // ⚠️ report 宣言の validator がここで failed を返すと、「検査できなかった」を
  // 「違反があった」と偽ることになる（verify-local のタイムアウトで確立した論理と同じ）。
  // manifest 自身が宣言するパス基準。省略は現行規約（checkRepoRoot 相対）とみなす。
  // ⚠️ **知らない値なら検査せず skipped。** 別の基準で書かれた root を checkRepoRoot 起点で
  // 解決すると、存在しないパスを見て「consumer 0 件」と報告する——それは今回直した偽陽性
  // そのものなので、基準が変わったときは黙って走らずに止まる側へ倒す。
  if (manifest.pathBase !== undefined && !KNOWN_PATH_BASES.includes(manifest.pathBase)) {
    return skipped(
      `unknown pathBase: ${manifest.pathBase}`,
      `consumer-presence skipped: unknown pathBase (${manifest.pathBase})`
    );
  }

  const base = checks.length > 0 ? resolveConsumerBase(root, config) : null;
  if (base && !base.ok) {
    return skipped(
      `checkRepoRoot unresolved: ${base.reason}`,
      `consumer-presence skipped: checkRepoRoot unresolved (${base.reason})`
    );
  }

  const failures: string[] = [];
  const observations: string[] = [];
  for (const check of checks) {
    // ⚠️ runtimeRoot ではなく checkRepoRoot 起点（上のコメント参照）
    const dir = path.resolve((base as { base: string }).base, check.root);
    if (!existsSync(dir)) {
      failures.push(check.id + ": consumer root does not exist: " + check.root);
      continue;
    }
    // BL-282: root はディレクトリを指す（manifest の意味論）。ファイルを渡されたら走査で ENOTDIR の例外になり、
    // 稼働中の auto を止めていた。ファイル単体の検査には広げず、理由付きの failed で書き手へ返す。
    if (!statSync(dir).isDirectory()) {
      failures.push(check.id + ": consumer root must be a directory, not a file: " + check.root);
      continue;
    }
    let pattern: RegExp;
    try { pattern = new RegExp(check.pattern, "m"); } catch {
      failures.push(check.id + ": invalid consumer pattern");
      continue;
    }
    const count = filesUnder(dir).filter((file) => pattern.test(readFileSync(file, "utf8"))).length;
    const minimum = check.minConsumers ?? 1;
    observations.push(check.id + "=" + count);
    if (count < minimum) failures.push(check.id + ": found " + count + " consumer(s), expected at least " + minimum);
  }
  if (misreport.length > 0) failures.push("unimplemented AC reported as NOT VERIFIED: " + misreport.join(", "));
  if (failures.length > 0) return failed("consumer-presence " + failures.join("; "));
  if (checks.length === 0) {
    return misreport.length > 0
      ? failed("consumer-presence unimplemented AC reported as NOT VERIFIED: " + misreport.join(", "))
      : skipped("manifest has no consumer checks", "consumer-presence skipped: manifest has no consumer checks");
  }
  return passed("consumer-presence checks passed (" + observations.join(", ") + ")");
}

function findMisreportedUnimplemented(
  root: string,
  v: ValidatorRef,
  manifest: { acceptanceCriteria?: { id: string; implementationStatus?: string }[] }
): string[] {
  if (!v.result) return [];
  const result = jsonFile(root, v.result) as { results?: { id: string; status: string }[] } | null;
  if (!result) return [];
  const statuses = new Map((result.results ?? []).map((item) => [item.id, item.status.toLowerCase().replace(/\s+/g, "-")]));
  return (manifest.acceptanceCriteria ?? [])
    .filter((item) => item.implementationStatus === "not-implemented" && statuses.get(item.id) === "not-verified")
    .map((item) => item.id);
}

function runMeasurementCompleteness(root: string, v: ValidatorRef): RunOne {
  const manifest = v.manifest ? jsonFile(root, v.manifest) : null;
  const result = v.result ? jsonFile(root, v.result) : null;
  if (manifest === null || result === null) return skipped("manifest or result is absent", "measurement-completeness skipped: optional inputs are absent");
  const expected = (manifest as { acceptanceCriteria?: { id: string; notApplicable?: boolean }[] }).acceptanceCriteria ?? [];
  const actual = (result as { results?: { id: string; status: string }[] }).results ?? [];
  const ids = actual.map((item) => item.id);
  const duplicates = ids.filter((id, index) => ids.indexOf(id) !== index);
  const expectedIds = expected.filter((item) => !item.notApplicable).map((item) => item.id);
  const missing = expectedIds.filter((id) => !ids.includes(id));
  if (duplicates.length > 0 || missing.length > 0) {
    return failed(`measurement-completeness missing: ${missing.join(", ") || "none"}; duplicate: ${duplicates.join(", ") || "none"}`);
  }
  const invalid = actual.filter((item) => !["passed", "failed", "skipped"].includes(item.status));
  if (invalid.length > 0) return failed(`measurement-completeness has invalid status for ${invalid.map((x) => x.id).join(", ")}`);
  return passed(`measurement-completeness recorded ${actual.length} result(s)`);
}

// Runs a step's validators in fixed order. A failing `halt` validator stops the pipeline;
// failing `report` validators are collected but do not halt.
export function runValidators(
  root: string,
  config: WorkflowConfig,
  validators: ValidatorRef[] = [],
  ctx?: ValidationContext
): ValidationOutcome {
  const ordered = [...validators].sort((a, b) => ORDER[a.type] - ORDER[b.type]);
  const outcome: ValidationOutcome = { results: [], violations: [], halt: false };

  for (const v of ordered) {
    const skipReason = NOT_IMPLEMENTED[v.type];
    if (skipReason !== undefined) {
      outcome.results.push({
        type: v.type,
        status: "skipped",
        skipReason,
        message: `${v.type} was declared (onViolation: ${v.onViolation}) but did not run: ${skipReason}`
      });
      continue;
    }
    const r = runOne(root, config, v, ctx);
    outcome.results.push({
      type: v.type,
      target: r.target,
      status: r.status,
      skipReason: r.skipReason,
      message: r.message,
      detail: r.detail
    });
    if (r.status === "failed") {
      outcome.violations.push({ type: v.type, onViolation: v.onViolation, message: r.message });
      if (v.onViolation === "halt") {
        outcome.halt = true;
        break; // early-stop: don't run later (content) validators once a halting check fails
      }
    }
  }
  return outcome;
}

// ---------------------------------------------------------------------------
// diff-scope — 宣言されたファイル以外が変更されていないか（設計 docs/design-diff-scope.md）
// ---------------------------------------------------------------------------
//
// 層の分離: gitScope.compareToBaseline は「何が変わったか」という**事実**を返し、
// ここは「それが許されるか」という**判断**を行う。
//   violations = changed − declared − exclude
//
// 検査範囲は違反の有無にかかわらず必ずメッセージへ入れる。v1 は1タスク1リポジトリで、
// ネストしたリポジトリ（tools/aiw）と ignore 済みパスは検査対象外。これを書かないと
// 「検査した結果、問題なし」と「そもそも検査していない」が区別できない。
function scopeSuffix(repoRoot: string | null): string {
  return `checked ${repoRoot ?? "(unresolved)"} (nested repos and ignored paths not checked)`;
}

// 欠損時の倒し方は onViolation で決まる（設計課題4）。
//   report 宣言(implementation) → skipped: 検査できなかったことを「違反あり」と偽らない
//   halt 宣言(fix)              → failed:  halt 宣言の validator が skipped で素通りするのは
//                                          KI-04 で潰したバグクラスの再発
function unavailable(v: ValidatorRef, reason: string, repoRoot: string | null): RunOne {
  const message = `${reason}; ${scopeSuffix(repoRoot)}`;
  return v.onViolation === "halt" ? failed(message) : skipped(reason, message);
}

/** 宣言源のファイルから、変更してよいファイルを宣言している節を決める（diff-scope / change-limit / 承認画面の要約が共有する） */
export function declarationSection(source: string | undefined): string {
  return source === "current-review.md" ? "### Files To Modify" : "## Modify";
}

/**
 * change-limit（2026-12-15・docs/design-lite.md F）: 変更ファイル数の上限。
 *
 * - 上限は validator の `max`、無ければ進行中のプロファイルの `limits.maxChangedFiles`。**どちらも無ければ skipped**
 *   （上限が設定されていないことを「上限内だった」と同じ表示にしない）
 * - `count: declared` — `declaredFilesFrom` の宣言節の件数（ファイル + ディレクトリ宣言 + 解決できなかった宣言）
 * - `count: changed`  — baseline からの実際の変更数。**数え方は diff-scope と同じ**（同じ baseline・同じ除外）。
 *   baseline がこの工程のものでなければ数えられないので skipped（diff-scope の report 宣言と同じ倒し方）
 * - 違反は `onViolation: ask` で宣言する想定（人の番として止める）。この関数は数えるだけで、止め方は宣言が決める
 */
function runChangeLimit(root: string, config: WorkflowConfig, v: ValidatorRef, ctx?: ValidationContext): RunOne {
  const profileMax = config.activeProfile ? config.profiles?.[config.activeProfile]?.limits?.maxChangedFiles : undefined;
  const max = typeof v.max === "number" ? v.max : profileMax;
  if (typeof max !== "number") {
    return skipped("no limit configured", "change-limit skipped: 上限（max / プロファイルの limits.maxChangedFiles）が設定されていない");
  }
  const mode = v.count ?? "declared";
  if (mode === "declared") {
    const source = v.declaredFilesFrom ?? "context-package.md";
    const section = declarationSection(source);
    const file = abs(root, source);
    if (!existsSync(file)) {
      return failed(`change-limit: 宣言源 ${source} が無いので件数を数えられない`, source);
    }
    const declared = parseDeclaredFiles(readFileSync(file, "utf8"), section);
    if (!declared.ok) {
      return failed(`change-limit: ${source} に "${section}" が無いので件数を数えられない`, source);
    }
    const n = declared.files.length + declared.dirPrefixes.length + declared.unresolved.length;
    const dirNote = declared.dirPrefixes.length > 0 ? `（うちディレクトリ宣言 ${declared.dirPrefixes.length} 件は 1 件と数えた）` : "";
    const detail = { count: n, max, mode, source };
    return n <= max
      ? { status: "passed", message: `宣言 ${n} 件 <= 上限 ${max}（${source} の ${section}）${dirNote}`, target: source, detail }
      : failed(`上限超過: 宣言 ${n} 件 > 上限 ${max}（${source} の ${section}）${dirNote}`, source, detail);
  }
  // changed
  if (!ctx) {
    return skipped("no validation context", "change-limit skipped: パイプラインの外から呼ばれたので baseline と照合できない");
  }
  const resolved = resolveCheckRepoRoot(root, config);
  if (!resolved.ok) {
    return skipped("checkRepoRoot unresolved", `change-limit skipped: checkRepoRoot を解決できない（${resolved.reason}）`);
  }
  const baseline = readBaseline(root);
  if (!baseline || baseline.capturedFor.step !== ctx.stepId || baseline.capturedFor.fixAttempts !== ctx.fixAttempts) {
    return skipped("no baseline for this step", "change-limit skipped: この工程の baseline が無いので実際の変更数を数えられない");
  }
  let current;
  try {
    current = readRepoState(resolved.repoRoot);
  } catch (error) {
    return skipped("git failed", `change-limit skipped: git failed: ${(error as Error).message}`);
  }
  const exclude = config.settings.diffScope?.exclude ?? [];
  const changed = compareToBaseline(baseline, current).changed.filter((c) => !isExcluded(c.path, exclude));
  const detail = { count: changed.length, max, mode, files: changed.map((c) => c.path) };
  return changed.length <= max
    ? { status: "passed", message: `変更 ${changed.length} 件 <= 上限 ${max}; ${scopeSuffix(resolved.repoRoot)}`, detail }
    : failed(
        `上限超過: 変更 ${changed.length} 件 > 上限 ${max}（${changed.map((c) => c.path).join(", ")}）; ${scopeSuffix(resolved.repoRoot)}`,
        undefined,
        detail
      );
}

function isExcluded(target: string, patterns: string[]): boolean {
  return patterns.some((raw) => {
    const p = raw.split("\\").join("/");
    if (p.endsWith("*")) {
      return target.startsWith(p.slice(0, -1));
    }
    return target === p || target.startsWith(p.endsWith("/") ? p : `${p}/`);
  });
}

function runDiffScope(root: string, config: WorkflowConfig, v: ValidatorRef, ctx?: ValidationContext): RunOne {
  const resolved = resolveCheckRepoRoot(root, config);
  const repoRoot = resolved.ok ? resolved.repoRoot : null;

  if (!ctx) {
    // パイプライン外からの呼び出し。baseline の照合キーが無いので検査できない。
    return unavailable(v, "no validation context (called outside the pipeline)", repoRoot);
  }
  if (!resolved.ok) {
    return unavailable(v, `checkRepoRoot could not be resolved: ${resolved.reason}`, null);
  }

  const baseline = readBaseline(root);
  if (!baseline) {
    return unavailable(v, "no baseline.json (task baseline was never captured)", repoRoot);
  }
  if (baseline.capturedFor.step !== ctx.stepId || baseline.capturedFor.fixAttempts !== ctx.fixAttempts) {
    return unavailable(
      v,
      `baseline is for ${baseline.capturedFor.step}#${baseline.capturedFor.fixAttempts}, not ${ctx.stepId}#${ctx.fixAttempts}`,
      repoRoot
    );
  }

  const source = v.declaredFilesFrom;
  const section = declarationSection(source);
  const sourceFile = abs(root, source ?? "context-package.md");
  if (!existsSync(sourceFile)) {
    return unavailable(v, `declaration source ${source} does not exist`, repoRoot);
  }
  const declared = parseDeclaredFiles(readFileSync(sourceFile, "utf8"), section);
  if (!declared.ok) {
    // 契約(artifact-contract)が保証しているはずの見出しが無い。「検査できなかった」ではなく
    // 契約違反なので failed。onViolation の宣言どおり implementation は report / fix は halt。
    return failed(`${source} has no "${section}" section; ${scopeSuffix(repoRoot)}`);
  }

  let current;
  try {
    current = readRepoState(resolved.repoRoot);
  } catch (error) {
    return unavailable(v, `git failed: ${(error as Error).message}`, repoRoot);
  }

  const cmp = compareToBaseline(baseline, current);
  // 未解決宣言は report 専用。宣言集合や violations の計算には混ぜない。
  const unresolvedDeclarations = [
    ...declared.unresolved,
    ...declared.files.filter((p) => !existsSync(path.resolve(resolved.repoRoot, p))),
    ...declared.dirPrefixes.filter((p) => !existsSync(path.resolve(resolved.repoRoot, p)))
  ].filter((p, index, all) => all.indexOf(p) === index);
  const exclude = config.settings.diffScope?.exclude ?? [];
  const violations = cmp.changed.filter(
    (c) => !isDeclared(c.path, declared, cmp.ignoreCase) && !isExcluded(c.path, exclude)
  );

  const headNote = cmp.headMoved
    ? ` HEAD moved since baseline (${short(cmp.headMoved.baselineSha)} -> ${short(cmp.headMoved.currentSha)}); commits during the task are not violations.`
    : "";
  const ageNote = ` baseline captured ${baseline.capturedAt}.`;

  // 「検査対象に何も変更が無かった」を「検査して問題なかった」と同じ表示にしない。
  //
  // 宣言があるのに変更が 0 件なのは正常系ではまず起きない。起きるとすれば
  // repoRoot が違う / Codex が何もしなかった / 検査対象外の場所に書いた のいずれかで、
  // どれも人間が知るべき状態。無人運転では誰もメッセージを読まないので、
  // 「違反なし」と文面を分けておくことが唯一の手がかりになる。
  // 第1部で skipped を成功に見せなかったのと同じ論理。
  const nothingObserved = cmp.changed.length === 0 && (declared.files.length > 0 || declared.dirPrefixes.length > 0);
  if (nothingObserved) {
    return passed(
      `no changes observed in the checked repository — verify repoRoot if unexpected; ` +
        `${scopeSuffix(repoRoot)}.${headNote}`
    );
  }

  if (violations.length === 0) {
    return passed(`no changes outside the declaration; ${scopeSuffix(repoRoot)}.${headNote}`);
  }

  // シナリオ7: baseline 時点で既に dirty だったファイルは、誰の変更か原理的に判別できない。
  const uncertain = violations.filter((c) => c.kind === "modified-since").map((c) => c.path);
  const uncertainNote =
    uncertain.length > 0
      ? ` ${uncertain.length} of these were already modified at baseline time (${uncertain.join(", ")}) — may be a human edit.`
      : "";

  return failed(
    `${violations.length} file(s) changed outside the declaration in ${source}: ` +
      `${violations.map((c) => c.path).join(", ")}; ${scopeSuffix(repoRoot)}.` +
      `${unresolvedDeclarations.length > 0 ? ` ${unresolvedDeclarations.length} declared path(s) could not be resolved (${unresolvedDeclarations.join(", ")}).` : ""}` +
      `${uncertainNote}${headNote}${ageNote}`,
    undefined,
    {
      checkRepoRoot: repoRoot,
      declarationSource: source,
      declarationSection: section,
      capturedAt: baseline.capturedAt,
      capturedFor: baseline.capturedFor,
      headMoved: cmp.headMoved,
      ignoreCase: cmp.ignoreCase,
      declaredCount: declared.files.length + declared.dirPrefixes.length,
      unresolvedDeclarations,
      violations: violations.map((c) => ({ path: c.path, kind: c.kind, state: c.state }))
    }
  );
}

function short(sha: string | null): string {
  return sha ? sha.slice(0, 8) : "(none)";
}

// ---------------------------------------------------------------------------
// verify-local — ローカルで決定論的に実行できる検証（設計 M1.5 第3部）
// ---------------------------------------------------------------------------
//
// 検査範囲（何件見たか / 何を見ていないか）を **違反の有無にかかわらず** メッセージへ出す。
// `tsc --noEmit` は対象0件でも exit 0 を返すので、これが無いと
// 「コマンドは走ったが実は何も見ていない」と「検査して問題なし」が区別できない。
// diff-scope の `checked <repoRoot>` と同じ論理。
function runVerifyLocalValidator(root: string, config: WorkflowConfig, v: ValidatorRef): RunOne {
  const key = v.command;
  const spec = key ? (config.settings.verifyLocal?.[key] as VerifyLocalCommand | undefined) : undefined;
  if (!key) {
    return unavailableLocal(v, "validator has no `command` key");
  }
  if (!spec) {
    return unavailableLocal(v, `settings.verifyLocal."${key}" is not defined`);
  }

  const resolved = resolveCheckRepoRoot(root, config);
  if (!resolved.ok) {
    return unavailableLocal(v, `checkRepoRoot could not be resolved: ${resolved.reason}`);
  }

  const patterns = loadKnownFailurePatterns(root, config.settings.knownFailurePatternsFile);
  const outcome = runVerifyLocal(resolved.repoRoot, {
    ...spec,
    knownFailurePatterns: [...(spec.knownFailurePatterns ?? []), ...patterns]
  });
  if (outcome.kind === "skipped") {
    // タイムアウト・起動失敗・0件はすべてここ。**failed にしない。**
    // 「型エラーがあった」ではなく「検査が完了しなかった」なので、
    // report 宣言の validator が failed を返すと意味的に偽ることになる（設計課題4と同じ）。
    const note = scopeNote(spec, outcome.fileCount ?? null, outcome.durationMs);
    return skipped(`${key}: ${outcome.reason}`, `${key} did not complete: ${outcome.reason}; ${note}`);
  }

  const note = scopeNote(spec, outcome.fileCount, outcome.durationMs);
  if (outcome.kind === "passed") {
    return passed(`${key} passed — ${note}`);
  }
  const hint = knownFailureHint(outcome.output, [...(spec.knownFailurePatterns ?? []), ...patterns]);
  return failed(`${key} failed (exit ${outcome.exitCode ?? "?"}) — ${note}${hint ? `; ${hint}` : ""}`, undefined, {
    command: key,
    cwd: spec.cwd ?? ".",
    exitCode: outcome.exitCode,
    fileCount: outcome.fileCount,
    durationMs: outcome.durationMs,
    notChecked: spec.notChecked ?? null,
    output: outcome.output,
    knownFailureHint: hint
  });
}

function loadKnownFailurePatterns(root: string, file?: string): { pattern: string; guidance: string }[] {
  if (!file) return [];
  const absolute = abs(root, file);
  if (!existsSync(absolute)) return [];
  const patterns: { pattern: string; guidance: string }[] = [];
  for (const line of readFileSync(absolute, "utf8").split(/\r?\n/)) {
    const match = line.match(/aiw-known-failure:\s*pattern=([^|]+)\|\s*guidance=(.+?)\s*-->/i);
    if (match) patterns.push({ pattern: match[1].trim(), guidance: match[2].trim() });
  }
  return patterns;
}

function unavailableLocal(v: ValidatorRef, reason: string): RunOne {
  return v.onViolation === "halt" ? failed(reason) : skipped(reason, reason);
}
