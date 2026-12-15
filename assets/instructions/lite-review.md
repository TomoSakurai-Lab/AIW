# 軽量プロファイルでのレビュー（読み替え）

このタスクは軽量プロファイルで流れている。**`research-findings.md` は作られていない。**
Skill が `research-findings.md` の節を指している箇所は、`current-task.md` の同名の節で読む。

| Skill が指す場所 | このタスクで読む場所 |
| --- | --- |
| `research-findings.md` の `# Inferred Behavior` | `current-task.md` の `## Inferred Behavior` |
| `research-findings.md` の `# Open Decisions` | `current-task.md` の `## Open Decisions` |
| `research-findings.md` の `## Sibling Parity` | `current-task.md` の `## Sibling Parity` |

- 監査の中身は Skill のとおりで、省略しない（算出根拠の検算・無断確定の確認・パリティ監査）。
  節が「なし」なら、**なしであることが妥当か**を差分と突き合わせて確かめる
- **どの節を読んで何を確かめたかを、`## Risk Area Audit` に 1 行ずつ残す**（例: 「`current-task.md` の `## Inferred Behavior`: 2 件を検算」）。
  読み替えが行われたことを、後から記録で確かめられるようにするため
- このプロファイルでは `[推奨あり]` の推奨は**人の承認を待たずに採用されている**（`context-package.md` の `# Constraints` に
  「既定採用（軽量: ゲートなし）」として載る）。Skill の「既定採用（ゲート②承認）」はこの表記で読む。
  推奨の根拠が書かれていない既定採用は、通常より重く見る（人が事前に見ていない）
- 分類語彙（`research起因（…）` など）は Skill のまま使う。plan 工程に起因するものも `research起因` に分類する
- 修正は 1 回しか走らない。`## Fix Scope` は、その 1 回で直しきれる範囲に絞る
