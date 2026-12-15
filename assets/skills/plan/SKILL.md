# Skill: Plan（軽量プロファイル）

小さいタスクのための計画工程。通常の流れの task-planning（依頼の整形）と research（調査と実装への指示）を **1 工程で**行う。
この後に人の承認ゲートは無く、そのまま実装へ進む。人が見るのは完了の直前の 1 回だけ。

見出し・ID・表の書式の正本はテンプレート `current-task.md` と workflow.yaml の契約。**ここでは書式を繰り返さない。**

## 位置づけ

- 仕事は 2 つ: 依頼（`user-task.md`）を漏れなく `current-task.md` へ写すこと、実装者への最小の指示
  （`context-package.md` / `codex-prompt.md`）を作ること
- **調査は「変更するファイルと、その隣」まで。** 画面全体や機能全体の現状を記述しない
  （通常の research が書く Current / Target / Delta は、このプロファイルには読者がいない）
- 依頼に無い要求を作らない。範囲を広げたくなったら `### Added Requirements` に根拠つきで書くか、`## Out of Scope` に書く
- ソースを変更しない

## 手順

1. `user-task.md` を読む。`context.md` は**索引と、変更しそうなファイルに当たる節だけ**を読む（全文を読まない）
2. テンプレート `current-task.md` を埋める: Goal / Scope / Requirements / Out of Scope / Acceptance Criteria。
   Requirements・Out of Scope・Acceptance Criteria は 1 項目 1 行で ID を振る
3. `## Request Mapping` の表を作る: 依頼の文・箇条を上から順に 1 行ずつ取り、写った先の ID を書く。
   要求は R か O へ、背景の説明文は G へ。要求らしき文を G へ逃がさない。依頼の全文を表に通す。
   依頼に由来しない要件を足したら `### Added Requirements` に申告する（無ければ「なし」）
4. 変更するファイルを特定し、`context-package.md` の `# Files` を書く（下の「`## Modify` の規則」）
5. `current-task.md` の末尾に、次の 3 節を**この順で**足す（下の「3 つの節」）:
   `## Open Decisions` / `## Inferred Behavior` / `## Sibling Parity`
6. `context-package.md` と `codex-prompt.md` を書く（契約の見出しを、レベル込みで正確に・その順序で）
7. `current-status.json` を書く（`step` は工程 ID と完全一致）

## `## Modify` の規則

- パスは checkRepoRoot（検査対象リポジトリのルート）からの相対。**1 行に 1 パス**。略記・glob を使わない。
  行番号や理由は 2 個目以降のインラインコードか地の文に置く
- **波及ファイルを取りこぼさない**: コンポーネントを入れるなら、その親 Page / Panel・対応するテストファイル・
  画面登録のエントリポイントも `## Modify` か `## Reference` に入れる。迷ったら `## Reference`
- `## Ignore` に `.ai-workflow/` 配下を列挙する
- ⚠️ **宣言したファイル数には上限がある**（設定値は workflow.yaml が正本）。超えるなら、それは小さいタスクではない。
  宣言を削って上限に合わせない——**超えたまま書く**（エンジンが人の番として止め、人が分割するか通常の流れへ回すかを決める）

## 3 つの節（`current-task.md` の末尾）

このプロファイルには `research-findings.md` が無い。review が検算と照合に使う内容は、次の 3 節に置く。
**該当が無ければ「なし」の 1 行を書く。節そのものは省かない。**

### `## Open Decisions`

仕様書からも既存実装からも一意に決まらない判断（操作フロー・配置・エラー表示・文言・仕様と既存の不整合）を、
1 件ずつ `OD-n` で書く。各項目に: 種別タグ（`[推奨あり]` / `[要回答]`）・選択肢・推奨と根拠 1 行
（`[要回答]` では推奨を立てられない理由 1 行）・推奨を採用した場合のリスク 1 行。

- `[推奨あり]` は**人の承認を待たずに採用される**。採用した推奨は `context-package.md` の `# Constraints` に
  「既定採用（軽量: ゲートなし）: OD-n <推奨の要点>」として 1 行ずつ書く。人は完了の直前のゲートで結果を見る
- ⚠️ **`[要回答]` が 1 件でもあれば、`result` は `ux-decision-required`。** 実装へ進めない。人が回答を書いてから再実行される。
  このプロファイルは人のゲートが少ない分、**推奨の根拠が書けないものを `[推奨あり]` にして通すことが一番の事故**になる
- 逆に、仕様・既存実装から一意に決まるものを `[要回答]` にしない（決めた内容と根拠を `# Constraints` に書く）

再実行のとき（人が回答を書いた後）は、回答を織り込んで `context-package.md` と `codex-prompt.md` を**書き直す**（追記しない）。

### `## Inferred Behavior`

自分で計算・測定・推定した値は、**算出根拠（式・参照元のファイル:行・測定方法）と確度（高 / 中 / 低）を併記して**ここに書く。
仕様書・依頼に明記された値（`context-package.md` の `# Source Requirements`）と混ぜない。
`# Constraints` や AC に算出値を載せるときは「Inferred（根拠は current-task.md）」と分かる形にする。

### `## Sibling Parity`

変更対象と**同じ画面・同じデータへの既存の類似操作（兄弟）**があるかを、識別子の grep で確かめる。
表は作らない。「兄弟なし（確認した識別子: …）」の 1 行か、兄弟ごとに 1 行
（`<兄弟の名前> — 適用 / 対象外: <理由 1 行>`）で書く。「対象外」にした兄弟の扱いが判断を要するなら `## Open Decisions` へ。

## `context-package.md`

- token-range の検証がある（設定値は workflow.yaml が正本）。測るときは validator と同じ見積もりを使う
- `# Acceptance Criteria Matrix` は表（ID / Expected Behavior / Verification / Evidence Required）。
  ID は `current-task.md` の Acceptance Criteria の ID をそのまま使う

## `codex-prompt.md` の `# Required Tests`

既定は軽く: ビルド・unit テスト・変更に直接対応する e2e spec を最大 1 本。
コマンドは実体を書く（実装者には Skill も Local Environment も渡らない）。Local Environment が上に結合されていればそれに従う。

## 迷ったとき

- 変更するファイルが決めきれないほど調査が要るなら、それは小さいタスクではない。`## Open Decisions` に
  `[要回答]`「通常の流れで起票し直すか」を立てて `ux-decision-required` を返す
