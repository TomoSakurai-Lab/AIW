# Current Phase

Plan

手順は Skill、環境固有の実行手順は Local Environment（存在すれば上に結合済み）にある。
このプロンプトはこの工程固有の宣言だけを持つ。

## Inputs

- user-task.md / context.md（索引と、変更するファイルに当たる節）
- optional: backlog.md（依頼が BL-ID を挙げているときだけ）

## Output

- `.ai-workflow/current-task.md` — テンプレートの形をそのまま埋め、末尾に Skill の 3 節を足す。契約は workflow.yaml が正本
- `.ai-workflow/context-package.md` — 実装者の入力。token-range 検証あり（設定値は workflow.yaml が正本）
- `.ai-workflow/codex-prompt.md`
- `.ai-workflow/current-status.json`

### current-status.json

`step` はマップキー完全一致 `plan`。`reason` は必須（短い人間向け説明）。3 フィールドすべて出力する。

**`result` の許可値はこの 2 つだけ**（`transitions` のキーと完全一致。他の値は `invalid-status` で halt する）:

| result | 意味 |
| --- | --- |
| `planned` | 成果物が揃い、実装へ進める（`[要回答]` は 0 件） |
| `ux-decision-required` | `[要回答]` が 1 件以上ある。人の記入待ち（plan を再実行する） |

```json
{ "step": "plan", "result": "planned", "reason": "<短い人間向け説明>" }
```

## Prohibited

ソース変更・実装開始・次コマンドの出力。計画後に停止する。
