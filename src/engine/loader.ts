import { readFileSync } from "node:fs";
import { parse as parseYaml } from "yaml";
import { rootPaths } from "./paths.js";
import { resolvePreflight } from "./preflight.js";
import {
  ASK_ALLOWED_VALIDATORS,
  type ProfileDef,
  DEFAULT_EXECUTOR,
  EFFORT_LEVELS,
  EXECUTOR_NAMES,
  EXECUTOR_STEP_KEYS,
  INEFFECTIVE_REASON,
  STEP_KEYS_INEFFECTIVE_ON,
  type EffortLevel,
  type ExecutorName,
  type WorkflowConfig,
  type WorkflowStep
} from "./types.js";

// steps[].executor を検証して返す。未指定は現行動作（clipboard）。
// 未知の値はロード時に落とす — 実行時に初めて気付くより、config を読んだ瞬間に分かるほうがいい。
function resolveExecutor(id: string, value: unknown): ExecutorName {
  if (value === undefined || value === null) {
    return DEFAULT_EXECUTOR;
  }
  if (typeof value !== "string" || !(EXECUTOR_NAMES as readonly string[]).includes(value)) {
    throw new Error(
      `Step "${id}" declares an unknown executor "${String(value)}". Allowed: ${EXECUTOR_NAMES.join(", ")}.`
    );
  }
  return value as ExecutorName;
}

// steps[].effort（M4）。未指定は「渡さない」。未知の値は executor 名と同じくロード時に落とす
// — 実行して CLI に怒られるより、config を読んだ瞬間に分かるほうがいい。
function resolveEffort(id: string, value: unknown): EffortLevel | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value !== "string" || !(EFFORT_LEVELS as readonly string[]).includes(value)) {
    throw new Error(`Step "${id}" declares an unknown effort "${String(value)}". Allowed: ${EFFORT_LEVELS.join(", ")}.`);
  }
  return value as EffortLevel;
}

// steps[].auto（M5）。真偽値だけを受け付ける。`auto: "yes"` のような書き損じを黙って false に潰すと、
// 区間に入れたつもりのステップで auto が止まり、理由が見えなくなる。未知の executor と同じくロード時に落とす。
function resolveAuto(id: string, value: unknown): boolean | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value !== "boolean") {
    throw new Error(`Step "${id}" declares auto: ${JSON.stringify(value)}. Allowed: true or false.`);
  }
  return value;
}

/**
 * BL-392: `humanInput` は inputs の真偽値だけ。書き損じ（"yes" など）や outputs への記述は、効かないまま黙って通すと
 * 「依頼が未記入なら止める」が無言で外れるので、ロード時に落とす
 */
function resolveHumanInput(id: string, step: any): void {
  const inputs: unknown[] = Array.isArray(step.inputs) ? step.inputs : [];
  for (const ref of inputs as any[]) {
    if (ref && ref.humanInput !== undefined && typeof ref.humanInput !== "boolean") {
      throw new Error(`Step "${id}" input "${ref.path}" declares humanInput: ${JSON.stringify(ref.humanInput)}. Allowed: true or false.`);
    }
  }
  for (const key of ["outputs", "optionalOutputs"]) {
    const refs: unknown[] = Array.isArray(step[key]) ? step[key] : [];
    for (const ref of refs as any[]) {
      if (ref && ref.humanInput !== undefined) {
        throw new Error(`Step "${id}" ${key} "${ref.path}" declares humanInput. It only applies to inputs.`);
      }
    }
  }
}

/**
 * 改名した設定キー（2026-09-17・M4.4 の判定で昇格した唯一の共通化）。
 *
 * エンジンは claude のステップでも `codexTimeoutMs` / `codexIdleTimeoutMs` を読んでいた——
 * キーは実質共通なのに名前だけが codex 用だったので、中立名へ揃えた。
 *
 * ⚠️ **旧キーは即削除しない。** 消すと既存 runtime の設定が**黙って既定値に落ちる**
 * （「黙って」が一番悪い形）。1 世代の間は読み替え、読んだら deprecation を残す。
 * ⚠️ **読み替えはここ 1 箇所だけ。** エンジン / executor は新キーしか読まない
 * （旧キーのフォールバックを各所に書くと、同じ規則を複数箇所に持つことになる）。
 */
export const RENAMED_SETTINGS: ReadonlyArray<{ from: string; to: string }> = [
  { from: "codexTimeoutMs", to: "executorTimeoutMs" },
  { from: "codexIdleTimeoutMs", to: "executorIdleTimeoutMs" }
];

/** 削除した設定キー。書かれていても効果が無いことを知らせる（黙って無視しない）。 */
export const REMOVED_SETTINGS: ReadonlyArray<{ key: string; note: string }> = [
  {
    key: "claudeTimeoutMs",
    note: "2026-09-17 に削除した（エンジン経由では一度も参照されていなかった）。総上限は steps.<id>.timeoutMs か settings.executorTimeoutMs に書く"
  }
];

/** 旧キーを新キーへ読み替え、deprecation を集める。入力は変更しない。 */
export function migrateSettings(raw: Record<string, unknown>): {
  settings: Record<string, unknown>;
  deprecations: string[];
} {
  const settings = { ...raw };
  const deprecations: string[] = [];
  for (const { from, to } of RENAMED_SETTINGS) {
    if (!(from in settings)) {
      continue;
    }
    if (to in settings) {
      deprecations.push(`settings.${from} は旧名で、settings.${to} が優先されたため無視した。旧キーを削除してください`);
    } else {
      settings[to] = settings[from];
      deprecations.push(`settings.${from} は旧名。settings.${to} として読み替えた（読み替えは 1 世代の間だけ）。改名してください`);
    }
    delete settings[from];
  }
  for (const { key, note } of REMOVED_SETTINGS) {
    if (key in settings) {
      deprecations.push(`settings.${key} は効果が無い: ${note}`);
      delete settings[key];
    }
  }
  return { settings, deprecations };
}

/**
 * そのステップの executor が読まない executor 固有キーを列挙する（BL-219・KI-09 系譜 #15）。
 *
 * 例: codex のステップに `model` を書いても codex executor は読まない（読むのは claude だけ）。
 * 以前はローダーが黙って受け入れていた。**エラーにはしない**（理由は types.ts の EXECUTOR_STEP_KEYS）。
 */
export function findIneffectiveStepKeys(steps: Record<string, WorkflowStep>): string[] {
  const out: string[] = [];
  for (const [id, step] of Object.entries(steps)) {
    for (const [owner, keys] of Object.entries(EXECUTOR_STEP_KEYS) as Array<[ExecutorName, readonly string[]]>) {
      if (owner === step.executor) {
        continue;
      }
      for (const key of keys) {
        if ((step as Record<string, unknown>)[key] !== undefined) {
          out.push(
            `steps.${id}.${key} は executor "${step.executor}" では読まれない（読むのは ${owner} だけ）。` +
              `効かない宣言なので削除するか executor を見直す（${owner} から戻した直後なら残してよい・不変条件5）`
          );
        }
      }
    }
    // M5: executor 固有ではないが、特定の executor では効かないキー（types.ts の STEP_KEYS_INEFFECTIVE_ON）
    for (const [key, executors] of Object.entries(STEP_KEYS_INEFFECTIVE_ON)) {
      const value = (step as Record<string, unknown>)[key];
      if (value !== undefined && value !== false && executors.includes(step.executor)) {
        const why = INEFFECTIVE_REASON[key] ?? `aiw auto は ${step.executor} のステップで必ず人の番として止まる`;
        out.push(
          `steps.${id}.${key} は executor "${step.executor}" では効かない（${why}）。` +
            `削除するか executor を見直す（戻した直後なら残してよい・不変条件5）`
        );
      }
    }
  }
  return out;
}

// Loads workflow.yaml and injects `id` into each step from its map key (§7.1).
export function loadWorkflow(root: string): WorkflowConfig {
  const { workflowYaml } = rootPaths(root);
  let raw: string;
  try {
    raw = readFileSync(workflowYaml, "utf8");
  } catch {
    throw new Error(
      `workflow.yaml not found at ${workflowYaml}. Run "aiw init ${root}" first.`
    );
  }

  let parsed: any;
  try {
    parsed = parseYaml(raw);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`workflow.yaml is not valid YAML: ${message}`);
  }

  if (!parsed || typeof parsed !== "object") {
    throw new Error("workflow.yaml did not parse to an object.");
  }
  if (!parsed.steps || typeof parsed.steps !== "object") {
    throw new Error("workflow.yaml is missing a `steps` map.");
  }

  const steps: Record<string, WorkflowStep> = {};
  for (const [id, step] of Object.entries<any>(parsed.steps)) {
    steps[id] = resolveStep(id, step);
  }
  const profiles = resolveProfiles(parsed.profiles, parsed.steps, steps);

  const { settings, deprecations } = migrateSettings(parsed.settings ?? {});
  // BL-289: executor の effort の既定も、ステップの effort と同じ値の集合で読み込み時に検査する（実行して初めて弾かれるより早く分かる）
  for (const key of ["claudeEffort", "codexEffort"] as const) {
    resolveEffort(`settings.${key}`, (settings as Record<string, unknown>)[key]);
  }
  const ineffectiveStepKeys = findIneffectiveStepKeys(steps);
  return {
    version: parsed.version,
    settings: settings as WorkflowConfig["settings"],
    ...(deprecations.length > 0 ? { deprecations } : {}),
    ...(ineffectiveStepKeys.length > 0 ? { ineffectiveStepKeys } : {}),
    defaults: parsed.defaults,
    versions: parsed.versions,
    artifacts: parsed.artifacts ?? {},
    steps,
    ...(profiles ? { profiles } : {}),
    auditPolicy: parsed.auditPolicy
  };
}

/** 1 工程の読み込み（検査と既定値の注入）。`steps` とプロファイルの工程の両方がここを通る */
function resolveStep(id: string, step: any): WorkflowStep {
  if (!step || typeof step !== "object") {
    throw new Error(`Step "${id}" is not an object.`);
  }
  if (step.id !== undefined && step.id !== id) {
    throw new Error(
      `Step "${id}" declares a conflicting id "${step.id}" in its body. Remove it; id is injected from the map key.`
    );
  }
  const effort = resolveEffort(id, step.effort);
  resolveAuto(id, step.auto);
  resolveHumanInput(id, step);
  resolveAsk(id, step);
  const preflight = resolvePreflight(id, step.preflight); // BL-286: 書き損じはロード時に落とす
  return {
    id,
    ...step,
    ...(preflight ? { preflight } : {}),
    executor: resolveExecutor(id, step.executor),
    // 未指定は「キーごと落とす」。undefined を残すと `?? settings` の解決に影響しないが、
    // JSON 化した config の差分に空欄が並ぶので、宣言が無いことをそのまま形で表す。
    ...(effort ? { effort } : {})
  } as WorkflowStep;
}

/**
 * `onViolation: ask` を宣言できるのは ASK_ALLOWED_VALIDATORS の種類だけ（不変条件 4: 既存の halt を ask に落とさない）。
 * 効かないまま黙って通すのではなく、ロード時に落とす（プロファイルの工程も resolveStep を通るので同じ）
 */
function resolveAsk(id: string, step: any): void {
  const validators: unknown[] = Array.isArray(step.validators) ? step.validators : [];
  for (const v of validators as any[]) {
    if (v && v.onViolation === "ask" && !(ASK_ALLOWED_VALIDATORS as readonly string[]).includes(v.type)) {
      throw new Error(
        `Step "${id}" validator "${v.type}" declares onViolation: ask. ` +
          `ask を宣言できるのは ${ASK_ALLOWED_VALIDATORS.join(", ")} だけ（既存の halt を ask に落とさない・不変条件 4）。`
      );
    }
  }
}

/**
 * プロファイル（docs/design-lite.md A）。`profiles.<name>.steps.<id>` は全文を書くか、`from: <通常の工程 ID>` で通常の定義を引く。
 *
 * - `from` は**キー単位の置き換え**（浅い上書き）。深いマージはしない——「どの validator が効いているか」を定義を読むだけで言えるように
 * - `extraValidators` は引いた `validators` の**末尾へ足す**。`validators` を書いて丸ごと置き換えると既存の検査が落ちるので、
 *   足すだけの口を別に持つ（`from` と一緒に `validators` を書くことは拒否する）
 * - `retryPolicy.maxRetries` は引いた値より**上げられない**（不変条件 4: fixAttempts の有界化）
 */
function resolveProfiles(
  raw: unknown,
  rawSteps: Record<string, any>,
  baseSteps: Record<string, WorkflowStep>
): Record<string, ProfileDef> | undefined {
  if (raw === undefined || raw === null) {
    return undefined;
  }
  if (typeof raw !== "object") {
    throw new Error("workflow.yaml `profiles` is not a map.");
  }
  const out: Record<string, ProfileDef> = {};
  for (const [name, def] of Object.entries<any>(raw as Record<string, any>)) {
    if (!def || typeof def !== "object" || !def.steps || typeof def.steps !== "object") {
      throw new Error(`Profile "${name}" is missing a \`steps\` map.`);
    }
    const steps: Record<string, WorkflowStep> = {};
    for (const [id, body] of Object.entries<any>(def.steps)) {
      const where = `profiles.${name}.steps.${id}`;
      if (!body || typeof body !== "object") {
        throw new Error(`${where} is not an object.`);
      }
      const { from, extraValidators, ...own } = body;
      let merged: any = own;
      if (from !== undefined) {
        const base = rawSteps[from];
        if (typeof from !== "string" || !base) {
          throw new Error(`${where} declares from: ${JSON.stringify(from)}, which is not a step in \`steps\`.`);
        }
        if (own.validators !== undefined) {
          throw new Error(
            `${where} は from と validators を同時に書いている。置き換えると引いた検査が落ちるので拒否する。足すなら extraValidators を使う。`
          );
        }
        const baseMax = base.retryPolicy?.maxRetries;
        const ownMax = own.retryPolicy?.maxRetries;
        if (typeof baseMax === "number" && typeof ownMax === "number" && ownMax > baseMax) {
          throw new Error(`${where} は retryPolicy.maxRetries を ${baseMax} から ${ownMax} へ上げている。下げることしかできない（不変条件 4）。`);
        }
        if (base.retryPolicy && own.retryPolicy === null) {
          throw new Error(`${where} は retryPolicy を消している。上限は外せない（不変条件 4）。`);
        }
        merged = { ...base, ...own };
      }
      if (extraValidators !== undefined) {
        if (!Array.isArray(extraValidators)) {
          throw new Error(`${where}.extraValidators is not a list.`);
        }
        merged = { ...merged, validators: [...(Array.isArray(merged.validators) ? merged.validators : []), ...extraValidators] };
      }
      steps[id] = resolveStep(id, merged);
    }
    if (typeof def.entry !== "string" || !steps[def.entry]) {
      throw new Error(`Profile "${name}" entry ${JSON.stringify(def.entry)} is not one of its steps.`);
    }
    // 遷移先は、そのプロファイルの工程か終端（どの工程でもない名前）。通常の工程へ出ていく遷移は書き損じとして落とす
    for (const [id, step] of Object.entries(steps)) {
      for (const [result, t] of Object.entries(step.transitions ?? {})) {
        if (!steps[t.next] && baseSteps[t.next]) {
          throw new Error(
            `profiles.${name}.steps.${id}.transitions.${result} は "${t.next}" へ遷移するが、それはこのプロファイルの工程ではない。`
          );
        }
      }
    }
    const max = def.limits?.maxChangedFiles;
    if (max !== undefined && (typeof max !== "number" || !Number.isInteger(max) || max <= 0)) {
      throw new Error(`Profile "${name}" limits.maxChangedFiles must be a positive integer.`);
    }
    out[name] = { entry: def.entry, ...(def.limits ? { limits: def.limits } : {}), steps };
  }
  return out;
}

/**
 * プロファイルを当てた設定を返す（docs/design-lite.md A）。**`steps` を差し替えるだけ。**
 *
 * - `name` が null / undefined → **渡された設定をそのまま返す**（同じオブジェクト）。プロファイル未指定の流れは別経路を通らない
 * - `standalone: true` の工程（通常フロー外）は残す
 * - 未知の名前は落とす（黙って通常として動かさない）
 */
export function applyProfile(config: WorkflowConfig, name: string | null | undefined): WorkflowConfig {
  if (name === null || name === undefined) {
    return config;
  }
  const profile = config.profiles?.[name];
  if (!profile) {
    const known = Object.keys(config.profiles ?? {});
    throw new Error(
      `Unknown profile "${name}". workflow.yaml の profiles に定義がありません（定義済み: ${known.join(", ") || "なし"}）。`
    );
  }
  const standalone = Object.fromEntries(Object.entries(config.steps).filter(([id, s]) => s.standalone && !profile.steps[id]));
  return { ...config, steps: { ...profile.steps, ...standalone }, activeProfile: name };
}

export function getStep(config: WorkflowConfig, id: string): WorkflowStep {
  const step = config.steps[id];
  if (!step) {
    throw new Error(`Unknown step "${id}".`);
  }
  return step;
}
