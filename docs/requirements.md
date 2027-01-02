# deguboard 要件定義書

今の仕様の正本。利用者（人・エージェント）に約束する振る舞いとデータの形だけを書く。細部（CLI オプション、集計の規則、画面の並びや文言）はヘルプ・コード・テストが正本で、各節から案内する。判断の理由は [ADR 一覧](adr/README.md)から引く。書く範囲は [ADR-001](adr/ADR-001-doc-strategy.md)。

要件の ID（`TK-1` など）はコードとテストから参照する。ID とアンカーの扱いは ADR-001。まだ実装していない項目には「予定（`<Epic の ID>`）」を添える。予定は時期の約束ではない。

要件の ID の接頭辞：`AG`・`CL`・`DT`・`EP`・`EX`・`IT`・`MT`・`NF`・`PL`・`RN`・`ST`・`SY`・`TK`・`UI`・`WF`。節を消しても接頭辞は一覧から消さない。新しい接頭辞はこの一覧に足す。

## 1. 目的

deguboard は、インフラなしで始められるソフトウェアファクトリーで、Agentic-Agile の考え方（[マニフェスト](https://github.com/microsoft/agentic-agile-template/blob/main/MANIFESTO.md)）を土台に、作者の解釈で形にしたものである。

- 人はエージェントのパートナーとして、設計・見直し・承認を担う
- AI エージェント（Claude Code・Codex など）は、仕様（チケットと受け入れ条件）に沿って作業を進める。エージェントは人が動かし、deguboard は起動も監視もしない（[ADR-028](adr/ADR-028-agents-and-state.md)）
- データは Git リポジトリ内のテキストファイルで管理し、外部 SaaS・DB・常駐サーバーを必須としない
- 対象はソフトウェア開発で、チームごとの工程の違いはワークフロー定義で表し、Core に組み込まない

## 2. 想定利用者と前提

- **利用者**：個人、および同じ Git リポジトリを共有する小規模チーム
- **実行環境**：Linux / macOS（Windows は WSL）。`dg` は拡張に同梱し、ターミナルから使うときは「dg コマンドを入れる」で張る。画面は VS Code 1.123 以上（デスクトップ）の拡張だけ。`dg serve` は開発用（配置の確認とスクリーンショット）で、利用者の入口ではない（[ADR-027](adr/ADR-027-screen-vscode-writes-and-asks.md)）
- **必須ツール**：git 2.30 以上。GitHub CLI（`gh`）は、PR を使う形（5.10 の `review.mode`）の `dg pr ready`・`dg pr merge` と、PR の事実を照合に使うときに要る（ST-6・EX-6）
- **リポジトリ**：Git リポジトリ。リモートは任意（なければ同期なしで動く）。作業ブランチの元と「マージ済み」の判定には、チケットが記録した base を使う（TK-15）。`git.base_branch` はその既定になる
- **エージェント**：`dg` を Bash から呼べるものなら何でも。Skill は Claude Code 向けに配る

## 3. 用語

- **カンバン**：1 つのデータのブランチに置くチケットの集まり。1 つのカンバンが 1 つの区切りで、中を分ける単位は持たない（5.3）
- **Ticket**：最小の作業単位。`t12`
- **Epic**：目的ごとにチケットを束ねる単位。Iteration をまたぐ。`e3`
- **Iteration**：期間の計画（スプリント）。`s3`。`sprint` はエイリアス
- **Plan**：チケットをどの順で進めるかと承認の記録。`p7`
- **Workflow**：カンバンに 1 つの、状態の表示名と境目・例外の動き・流れの段階の方針の定義（5.8）
- **Status**：チケットの進捗。全ワークフロー共通の `todo` / `in_progress` / `review` / `done` / `abandoned` の 5 つ
- **Run**：1 回の AI 実行の記録。`step`（工程）を持つ
- **claim**：チケットに着手する操作。push の成功で排他を得る
- **主体の ID**：ユーザ名＋種別の 1 文字列。`eiki`（人）か `eiki/agent`（eiki の AI）。ホスト名は含めない
- **起票者**：チケットの起票を指示・承認したユーザか、人の確認を経ずに起票した AI。`created_by`
- **担当者**：チケットを進めるユーザか AI。`assignee`。claim で付く
- **照合（reconcile）**：作業ブランチの事実からチケットの状態を前進させること
- **deguboard worktree**：orphan ブランチ `deguboard` を checkout した `<git-common-dir>/deguboard/`

## 4. ユースケース

- **ソフトウェア開発**：チケットを claim して作業ブランチと PR で進め、マージされると照合で done になる

## 5. データ要件

項目の全体と型は Zod のスキーマ（`packages/core/src/model/`）が正本。ここには配置、必須の項目、振る舞いに効く項目の意味と項目どうしの決まりだけを書く。

### 5.1 配置

- データは orphan ブランチ `deguboard` に置き、`<git-common-dir>/deguboard/` に専用 worktree として checkout する。読み書きはすべてここで行い、作業ブランチにはデータを置かない（理由は [ADR-034](adr/ADR-034-storage-and-id.md)）
- データを fetch・push するリモートは、既定でコードのリモート（`git.remote`）と同じ。`git.data_remote`（5.10）で、コードとは別のリポジトリのリモートにも、なし（データを手元だけに置く）にもできる。作業ブランチと PR の照合はコードのリモートのままで、手元の置き場所も変わらない（別のリポジトリへ移す手順は [usage.ja.md](usage.ja.md#データを別のリポジトリに置く)）
- データのリモートでのブランチ名は `git.data_branch`（5.10）で変えられ、1 つの専用のリポジトリに、リポジトリごとのブランチで別々のカンバンを置ける。見る権限はリポジトリ単位なので、カンバンごとには分けられない（使い方は [usage.ja.md](usage.ja.md#1-つのリポジトリに複数のカンバンを置く)）
- Git 管理外のもの（ローカルロック、実行中の Run の記録、流れの止まる判定 `flow/`（EX-8）、マージドライバの属性ファイル、個人の設定 `config.yaml`（5.10）、消してよい読みのキャッシュ `store-cache/`（[ADR-033](adr/ADR-033-architecture.md)））は `<git-common-dir>/deguboard-local/` に置く

```
config.yaml
.gitattributes              # マージドライバを当てるパス（SY-4）
tickets/t12.md              # 1 チケット 1 ファイル。ファイル名は ID そのまま
tickets/deleted/t9.md       # 墓標。番号を再利用しない
epics/e3.md
iterations/s3.yaml
plans/p7.yaml
workflow.yaml               # カンバンに 1 つの Workflow（5.8）。なければ既定で動く
labels.yaml                 # ラベルの語彙（名前ごとに軸と説明。ADR-037）。なければ語彙なし。`dg label` が読み書きする（統合は TK-13）
runs/r20261031-041500-3fa2.json  # Run の完了時の集計だけ。ID は開始日時と乱数
reviews/t12.yaml            # 見直しの片付いていない指摘（RN-11）。作業のブランチが続かなくなると消す
```

- DT-1 書き込みは一時ファイルへ書いてから rename する。読み込みは Zod のスキーマで検証し、読めないファイルは止めずに `dg validate` と画面で報告する
- DT-2 スキーマにない項目は読み書きで残す（版の違う `dg` が消さない）。`dg` がやめた項目（Epic の `labels` など）は値に出さず、書くときに消す。ただし人が値を決めた config の項目は、消さずに警告する（5.10）。消す項目は `packages/core/src/` の `model/` と `storage/` の `RETIRED_*_KEYS` が正本（[ADR-009](adr/ADR-009-epic-and-iteration.md)、5.3）

### 5.2 ID と番号

- DT-3 ID は接頭辞＋連番（`t12`・`e3`・`s3`・`p7`）。ファイル名は ID そのままでゼロ埋めしない。番号はリポジトリ全体で一意で、CLI と UI は番号で並べる
- DT-4 採番は「既存（読めないファイルを含む）と墓標の最大 + 1。あるファイルは上書きしない」。作成は fetch → 採番 → commit → push を 1 単位とし、push が拒否されたら採番し直す
- DT-5 チケットの起票は、push 先に届かないときに `provisional: true`（仮番号）を付けてローカルに commit し、push が済んだ `dg sync` で外す（ほかの作成は SY-3）。仮番号のチケットは claim できない。仮番号がリモートの番号と衝突したら、`dg sync` が次の空き番号に振り直して push する（範囲は `packages/core/src/git/renumber.ts`）。ほかの競合は報告する（SY-4）
- DT-6 CLI と UI は `t12` でも `12` でも受け付ける

### 5.3 カンバンの区切り

1 つのカンバンが 1 つの区切りで、カンバンの中を分ける単位（Project）は持たない。チケットは Epic・Iteration・ラベルで束ね、別の区切りが要るときはカンバンを分ける（5.1。理由は [ADR-034](adr/ADR-034-storage-and-id.md)）。

前の版が書いた `project` の項目は読めて、書くときに消える（DT-2）。

### 5.4 Ticket（`tickets/t12.md`）

```markdown
---
id: t12
title: ログイン画面のバリデーション
status: in_progress
depends_on: [t9]
created_at: 2026-10-31T04:00:00Z
updated_at: 2026-10-31T05:10:00Z
---

## Summary

…

## Acceptance criteria

- [ ] …
```

- TK-1 必須は `id`・`title`・`status`・`created_at`・`updated_at`。Workflow はチケットごとに選ばない（カンバンに 1 つ。5.8）
- TK-2 `depends_on` は同じリポジトリのチケットの ID。循環は作成・更新時に拒否する
- TK-3 本文は Markdown。`## Summary` と `## Acceptance criteria`（`- [ ]` のチェックリスト）を推奨し、`create` / `import` が雛形を作り、受け入れ条件は `ticket check` が番号で印を付ける。空か空白だけの本文は拒む。節の欠け、状態の食い違い、Run の抜け（RN-5・RN-6）、ラベルと語彙のずれ、References の今ないパスは `dg lint` が指摘する（`dg lint --help`）
- TK-4 チケットの項目はスキーマが決めたものだけで、利用者が定義する任意フィールドは持たない。前の版の任意フィールドの値は、スキーマにない項目として残る（DT-2）
- TK-5 受け入れ条件のチェックは、作業した人かエージェントが確認できたときに付ける。deguboard は自動で付けず、照合で done にしたチケットに未チェックが残れば `sync` が警告する（遷移は止めない。理由は [ADR-003](adr/ADR-003-status-and-workflow.md)）
- TK-6 `epic` は Epic の ID。閉じた Epic には付けられない
- TK-7 `created_by`（起票者）と `assignee`（担当者）は主体の ID。`created_by` の既定は操作した主体で、エージェントが人の指示・承認で起票するときはユーザ本人を指定する。`assignee` は `claim` と `update` で付ける。旧名 `claimed_by` は `assignee` と読む
- TK-8 `priority` は `low`・`medium`（既定）・`high`。値ごとの判断基準は Core が既定を持ち、`config.yaml`（5.10）で書き換えられる
- TK-9 `gate`（品質ゲートの段）は `high`（既定）・`low`・`free` で、`create`・`import`・`update` で付ける。付いた段を下げられるのは人だけ（WF-7）。`dg gate` が判定する条件は段で変わる（EX-6。条件は `dg gate --help`、理由は [ADR-026](adr/ADR-026-guard-pr-and-data.md)）
- TK-10 `branch_base` は claim が作業ブランチを切った起点のコミットの SHA で、照合が作業のないブランチを見分けるのに使う（ST-4）。`branch` を変えるか消すと消え、古いチケットにはない
- TK-11 `lines`（`additions`・`deletions`）はマージされた `pr` の追加・削除の行数で、照合と `dg metrics lines` が記録する（MT-6）。`pr` を消すか変えると消え、PR の要らない作業とマージ前のチケットにはない
- TK-12 不具合を直すチケットは、`origin`（不具合を生んだ変更のチケット ID の配列）と `origin_cause`（見直しの指摘と同じ原因の種類）を持てる。`create`・`import`・`update` で付け、ないチケットと自身の ID、`origin` のない `origin_cause` は拒む（細部は `dg ticket update --help`、理由は [ADR-036](adr/ADR-036-rework-causes-and-origin.md)）
- TK-13 `labels` は文字列の配列。`dg label merge` はラベルを統合先にまとめ、元の名前のチケットも 1 回の書き込みで書き換える。`create`・`import`・`update` が書くときと `ticket list --label` と画面で絞るときは、名前を小文字にそろえ、統合済みの名前を統合先へ読み替えて警告する（細部は `dg label merge --help`、理由は [ADR-037](adr/ADR-037-label-axes.md)）
- TK-14 `merged` は `dg merge`（EX-12）が手元でマージした記録で、squash のコミット・マージした先端・時刻・主体と、あれば承認者・承認で越えた条件を持つ。照合は、このコミットが base にあればマージ済みとして done に進める（ST-4）。`branch` を変えるか消すと消える（項目は `packages/core/src/model/ticket.ts`、理由は [ADR-038](adr/ADR-038-review-mode.md)）
- TK-15 `base` はチケットの base。claim が、指定（`--base`）＞Epic＞Iteration＞feature モード（5.10）＞既定の順で決めて `base_from` と記録し、後で設定を変えても動かない（前の版の label も読む）。todo に戻すと指定だけが残る。作業ブランチの元と判定はこの base を使う（細部は `dg ticket claim --help`、理由は [ADR-039](adr/ADR-039-branching.md)）
- TK-16 統合チケットは、ブランチどうしを統合する作業で、起票のときに `promote`（`from`・`to`）を付ける。claim は `branch` に from、`base` に to を記録し、worktree を作らない。from を消すのは dg が作った記録のあるものだけ。扱いは `promote` の有無だけで決まる。勧めは EX-13（細部は `ticket claim --help`、理由は [ADR-040](adr/ADR-040-promote.md)）
- TK-17 `backport_of`（元のチケット）と `backport_to`（入れ先のブランチ）は、前の版が backport チケットとその元のチケットに記録した欄。dg は書かず、起票も勧めないが、記録のあるチケットは読め、ほかの書き込みで欄を失わない。`origin`（TK-12）と別で手戻りに数えない（理由は [ADR-040](adr/ADR-040-promote.md)）
- TK-18 `full_check`（`seconds`・`commit`・`at`）は、品質ゲート（EX-6・EX-12）が ready・マージの場面の検証（WF-11。軽い検査は除く）を実際に回して通った最後の 1 回の秒数・コミット・時刻。落ちた回、覚えた結果を使った回、ほかの検査は記録を変えない（意味と測れないものは `dg ticket show --help`）

### 5.5 Epic（`epics/e3.md`）

目的ごとにチケットを束ねる単位。Iteration（期間）・Plan（実行順）とは別の軸で、Iteration をまたぐ。Ticket と同じく frontmatter と Markdown の本文を持ち、`status` は `open` / `closed`。

- EP-1 必須は `id`・`title`・`status`・`created_at`・`updated_at`。閉じたときに `closed_at` を書く。本文は Markdown で、`## Summary` を推奨する（日本語の `## 概要` も読む）
- EP-2 所属はチケットの `epic` で表し、Epic 側にチケットの一覧とラベルは持たない（ラベルはチケットだけが持つ）。Epic は入れ子にしない
- EP-3 進捗は保存しない。done の件数と abandoned を除く件数をチケットから都度求める。`epic show` と `iteration show` は同じ形の `progress` を返す
- EP-4 閉じる・再開するのは Workflow の `governance.epic` で判定する（WF-7）。done・abandoned 以外のチケットが残るときは強制の指定がなければ閉じず、dg が作った base に `git.base_branch` にない変更が残る間は強制でも閉じない（細部は `epic close --help`）
- EP-5 Epic の状態はチケットの遷移を縛らない。Epic に削除はない（閉じて残す）
- EP-6 `base` は中のチケットの base のブランチ名で、`epic update --base` で付け外す。claim が使い（TK-15）、リモートになければ作って `base_created` に記録し、作れなければ拒む。feature モードでは claim が `<ID>-<値>` を書く（5.10）。dg が作った base を外す・変えるのは、エージェントなら人の承認が要り、残りうるブランチを警告する。記録済みのチケットの base は変えない（細部は各ヘルプ）

### 5.6 Iteration（`iterations/s3.yaml`）

- IT-1 `status` は `planned` / `active` / `closed` で、予定の期間は持たず、実績として `started_at`・`closed_at`・完了と持ち越しの件数を書く。関所を通った記録は `checkpoints` に消さずに足す（EX-8）。閉じる・再開は `flow.release` で判定する（WF-9）。active はカンバンに 1 つに保つ（細部は `iteration start / close / reopen --help`）
- IT-2 所属はチケットの `iteration` で表し、Iteration 側にチケットの一覧は持たない。閉じた Iteration には入れられない。閉じるときに done・abandoned 以外のチケットの `iteration` を外し、閉じた後に todo に戻したチケットも外す。進捗は都度求める（EP-3）
- IT-3 `iteration show` は次の操作 `next` と中のチケットを含む Plan `plans` を返し、画面はこれを読む（形は `packages/core/src/commands/iteration.ts`、並びは `commands/helpers.ts` の `ticketsInIteration`）
- IT-4 作業中（`in_progress`・`review`）のチケットの Iteration は active に限る（未所属は対象外）。着手は `lint.require_iteration` なら未所属を入れ（入れ先が決まらなければ警告して進む）、planned を開始し、active にできなければ拒む。作業中のものの他への追加は拒み、照合は進めず警告し、lint が指摘し、`dg next` は拒まれる着手を人に問う。`--override` で越えられない（細部は各ヘルプ）
- IT-5 `base` は中のチケットの base のブランチ名で、`iteration update --base` で付け外しする。claim が使い（優先順は TK-15）、リモートにない base の作成と記録、feature モードで単位が iteration のときに claim が `<ID>-<値>` を書くこと、dg が作った base を外す・変えるときの人の承認と警告は Epic と同じ（EP-6）。記録済みのチケットの base は変えない
- IT-6 dg が作った base に `git.base_branch` にない変更が残る間は、Iteration を閉じない。判定は Epic と同じ（EP-4）で、拒むときは統合チケット（TK-16）で統合する手順を返す（細部は `iteration close --help`、理由は [ADR-040](adr/ADR-040-promote.md)）

### 5.7 Plan（`plans/p7.yaml`）

- PL-1 入れるチケット `tickets`、計画内だけの待ち `after`（チケットの依存とは別）、チケットごとの範囲・方針・難しさの段階 `details.<ticket>.{scope, approach, tier}` を持つ。`tier` は `light` / `standard` / `heavy` で、モデル名は書かない（対応は 5.10 の `models.*`）
- PL-2 進捗は Plan に書かない。チケットの状態から都度求める。Plan を書くのは作成・承認・終了のときだけ
- PL-3 1 つのチケットは同時に 1 つの開いた Plan にしか入らず、done・abandoned・存在しないチケットは入れられない。`after` と `details` は Plan のチケットだけを指す。`after` を含む循環は、Plan の作成と `depends_on` の書き込みで拒否する。そのほかの後からできた循環は lint が指摘する（`wait-cycle.ts`）
- PL-4 `plan create` は承認待ち（`pending_approval: true`）で作る。`plan approve` は `approved_by`・`approved_at` を書いて `pending_approval` を外す。`plan close` は `closed_at` を書き、終わっていないチケットが残れば警告する。閉じた Plan は承認も閉じ直しもできない。承認は Workflow の `flow.plan` で判定し（WF-9）、終了は誰でも行える
- PL-5 Plan の状態は保存せず、`pending_approval` と `closed_at` から求める（pending・approved・closed）。`plan list` と `plan show` は `status` に返し、画面はこれを読む。承認待ちの Plan のチケットは、`dg next` が承認を待つ段を返し、`claim` は警告する
- PL-6 `plan list` と `plan show` は着手できるかを求めて返す。`waiting` はチケットごとの待ちの相手（終わっていない `after` と `depends_on`）、`ready` は todo で待ちのないもの、`next` は次に進めるもの。画面と手順はこれを読み、求め直さない（求め方は `packages/core/src/commands/plan.ts`）
- PL-7 `plan show <p> --reserve` と `next <ticket> --reserve` は、進め始めるセッションが Plan（そのチケット）を `deguboard-local/` に予約する。付けない呼び出しは予約しない。別のセッションが予約したチケットは、agent の claim を拒み、`dg next` は進める手を返さない（`--take-over` で越える。条件は SY-5 と同じで、細部は `dg next --help`）

### 5.8 Workflow（`workflow.yaml`）

Workflow はカンバンに 1 つで、チケットごとには選ばない。項目は状態 `states`・境目 `boundaries`・例外の動き `exceptions`・列の上限 `wip`・流れの段階 `flow`・カンバンの管理 `governance`・場面ごとの検証 `verify` の 7 つ。どの項目も省け、省いた項目は Core の既定になる（ファイルがなくても同じ）。今の値は `dg workflow show`、項目と形は `packages/core/src/model/workflow.ts`、既定は `packages/core/src/workflow/resolve.ts` が正本（理由は [ADR-003](adr/ADR-003-status-and-workflow.md)）。

- WF-1 Status は 5 つ（3. 用語）で、増やせず、変えられるのは `states` の表示名 `label` だけ。前進の順は todo → in_progress → review → done で、`abandoned` は前進の軸の外の終端。境目は前へ進む隣どうしの 3 つ。権限の値は `human_only`・`always_ask`・`ask_unless_auto`・`anyone`・`agent_only` の 5 つ（判定は ST-2）
- WF-2 境目の `requires`（越える条件の AND。満たしても自動では進めない）に書けるのは組み込みの事実（`deps_done`・`branch_exists`・`branch_pushed`・`branch_merged`・`pr_open`・`pr_draft`・`pr_merged`）とその否定だけで、スクリプトは実行しない。`deps_done` は `depends_on` がすべて done か abandoned のとき真。照合のきっかけは書けない（ST-4）
- WF-3 増やした Status・3 つでない境目・未知の値と条件と段階・重複などの誤りは、読み込み時と `dg workflow validate` で指摘し、誤りのある Workflow は使わない。未知の項目は警告にとどめる（検査の項目は `packages/core/src/workflow/validate.ts`）
- WF-4 同梱するのは既定の `workflow.yaml` を 1 つだけで、`dg init` が置く（既にあれば書き換えない）。進め方の違いは値を書き換えて表す
- WF-5 Run の step の語彙（investigate・implement・review・fix・merge）と Run を開く操作（RN-5）は Core が持ち、`run start` は語彙にない step を拒否する。手続きは YAML に書かず、既定の手続きは Core が（EX-3）、各手のやり方は `dg guide` が持つ
- WF-6 `dg workflow set` は `workflow.yaml` を作るか置き換え、WF-3 の誤りがあれば何も書かず、前と後を返す。エージェントにはいつも人の承認（`--approved-by`）を求め、承認者をコミットに残す（WF-7。細部は `dg workflow set --help`）。前の版の `workflows/` は読まず、`workflow.yaml` がないのに残っていれば警告する
- WF-7 チケットを消す・チームの設定変更・ほかのユーザの担当と claim を替える・Epic の開閉・起票・ラベルの語彙を書くのは `governance` で ST-2 と同じく判定する。フックと dg を外す・段を下げる・`workflow set`・品質ゲートを越えるマージ・dg が作った base を外すのは Core の固定で緩められない（値は `dg workflow show`、理由は [ADR-026](adr/ADR-026-guard-pr-and-data.md)）
- WF-8 `wip` は列ごとのチケットの数の上限で、config の `work.parallel`（同時に動かすサブエージェントの数）とは別のもの。上限を超える列があると `dg next` と `dg flow next` は警告し、着手の手の前に先の列を進める手を返すが、着手は拒否しない（細部は `dg next --help`）
- WF-9 Iteration・Epic への出し入れは `flow.assign`、Plan の承認は `flow.plan`、Iteration の開閉は `flow.release` の値で、ST-2 と同じく判定する。コマンドのない判断と段階に入ること（`enter`）は、関所 `dg checkpoint` が判定する（EX-8。既定は `dg workflow show`、理由は [ADR-030](adr/ADR-030-flow-and-guide-in-core.md)）
- WF-10 `flow` に独自の段階を `decide`・`after`・`guide` で足せ、`dg flow next` が `after` のあとに返す。段階は値 1 つか `enter`・`decide` で書き、`enter`（WF-9）は plan と work に書けない（`dg flow next --help`・`dg workflow show --help`、[ADR-030](adr/ADR-030-flow-and-guide-in-core.md)）
- WF-11 `verify` は、場面（見直しの前 `pre_review`・`ready`・マージ `merge`）に config の `verify` の名前を割り当て、品質ゲートがその名前のコマンドを回す。コマンドは書けず、書かない場面は `actions.*` に従う。config にない名前は `dg validate` が示す（`dg gate --help`、[ADR-003](adr/ADR-003-status-and-workflow.md)）

### 5.9 Run（`runs/`）

- RN-1 1 Run 1 ファイル。チケット・step・エージェント・モデル・時刻・結果（RN-6）・使用量・ツールの回数・待ち・検査とテストの秒数・やり直しの理由・セッション ID と、見直しの Run は見直しの結果を持つ（保留からの記録だけ `capture: none`。RN-9）。会話記録のパスは Adapter の置き場所の下だけ受ける（RN-3）。項目は `packages/core/src/model/run.ts`、値の決め方は `dg run start --help`
- RN-2 取れなかった値は `null`。推定した値は `estimated: true` を付ける。費用は持たない（[ADR-029](adr/ADR-029-work-metrics.md)）
- RN-3 Run のうち Git に入れるのは完了時の集計だけで、チケットには書き足さない。実行中の記録・会話記録のパス・見直しの回と Run の結び付き・保留の見直しの結果とやり直しの理由・フックの入力の有無は、このマシンの `deguboard-local/` に置く（`packages/core/src/run/record.ts`）。会話記録のパスは終了から 30 日残し、`dg sync` と `dg run prune-transcripts` が消す
- RN-4 閉じた Run で書き換えるのは、`run refresh`（MT-5）が取り直す値、結果のない閉じた見直しの Run（チケットの最新の Run のとき）に 1 回だけ書く見直しの結果（記録がなく `failure` だった Run は `success` に直す）、前景の見直し役の戻りにフックが引き取る記録（`capture: none` を外して数え直す）だけ。細部は `dg run review-result --help` と `dg hook --help`
- RN-5 フックが届くセッション（AG-9）で Run を持つのは印で頼んだサブエージェントだけ（RN-7）。agent の claim は Run を開かずに警告し、agent の `run start` は拒む。届かないセッションでは agent の claim が実装の Run を、もう一度の claim（ST-9）が手直しの Run を開く（開けなくても成功）。人の claim・`--no-run` は開かない。細部は両コマンドの `--help`
- RN-6 実装の Run は PR の記録（照合を含む）と PR なしで終えた作業の前進で、手直しの Run は次の開始・前進・チケットの終了で `success`。落ちたサブエージェントの残りは、次の開始が記録の最後の更新の時刻で `interrupted`。`unclaim`・`abandoned` の Run と、照合で戻った・取られたチケットの実装の Run は `failure`。照合は残りも閉じる。先に閉じられた Run は警告だけで止めない。細部は各 `--help` とテスト
- RN-7 印 `deguboard: ticket=<id> step=<step>` で頼んだサブエージェントの Run は、フック（AG-9）が起動で開き、step を終えた事実で閉じ、なければ止まって待っている印を付け、セッションの終わりに残りを閉じる。動く間は `run finish` が中断でしか閉じない。`dg next` は落ちた残りを待たない。細部は `dg hook --help`、理由は [ADR-025](adr/ADR-025-runs-by-hooks.md)
- RN-8 `dg run retry-reason` は、実行中の手直しの Run の `retry_reasons` に直した指摘を書き足し、回数を理由の数にする。書く先がなければ保留し、手直しの Run を閉じるときに結び付ける（細部は `dg run retry-reason --help`）
- RN-9 `dg run review-result` は指摘の一覧を検証し、重い・軽い指摘の数と原因ごとの数、通ったかを見直しの Run に書き、一覧は RN-11 のとおり置く（細部は `dg run review-result --help`）。フックが結び付けない保留の結果は `dg next`・`dg gate` が見直しに数え、`dg sync`・`dg pr ready` が Run に書く（[ADR-025](adr/ADR-025-runs-by-hooks.md)）
- RN-10 見直しの Run と保留の見直しの結果は、見直した作業ブランチのローカルの先端の SHA を記録し、`dg next`・`dg gate` はそれがリモートの先端（コードのリモートがなければローカルの先端）と同じかで見直しの新しさを判定する。先端が、見直した SHA に base を自動でマージしただけのマージコミットなら、取り込みが 2 回以上続いても、前の見直しを数える（rebase は数えない。細部は `dg gate --help`）
- RN-11 見直しの片付いていない指摘は、データのブランチの `reviews/<ticket>.yaml` に置いて共有し、担当を引き継いだ別のマシンの手直しの文・`ticket show`・PR の本文にも出す。チケットの todo・done・abandoned への移動（`unclaim` を含む）と削除で消し、担当の付け替えでは残す。指摘の文に秘密を書かない（[ADR-036](adr/ADR-036-rework-causes-and-origin.md)）

### 5.10 設定（`config.yaml`）

項目と意味・値・既定値・範囲（scope）はスキーマ（`packages/core/src/model/config.ts`）、`config.set` の値の扱いは `dg config set --help` が正本。設定は VS Code の settings.json には置かず、設定画面（UI-14）もこの値を読み書きする。会話記録から使用量を読む `metrics.read_transcripts` は既定で `true` で、止めるにはチームが `false` と書く（MT-2）。

- チームの `config.yaml` はデータのブランチ（既定は `deguboard`）で全員が共有し、人ごとに違ってよい項目（scope が `local`）だけは Git に入らない `deguboard-local/config.yaml`（5.1）で上書きできる（`dg config set --local`。コミットも push もしない）
- 値は「個人 > チーム > 既定」の順に読み、どの入口も Core 経由で同じ値を使う。個人のファイルの無効な項目と値は無視して `dg validate` が警告する（細部は `dg config set --help`、理由は [ADR-027](adr/ADR-027-screen-vscode-writes-and-asks.md)）
- dg がなくした項目がチームの `config.yaml` に値を持って残っていれば（空の一覧と null は除く）、誤りにはせず、`dg validate` と `dg config show` が項目の名前と消すコマンドを警告で示す。値を今の項目へ移せるものは移し方も示す（対象の項目は `dg validate --help`）
- 項目の説明と変更はエージェントに頼める（`/dgconfig`。AG-2）。エージェントは、項目ごとの前と後の差とチームか個人かを見せて人の承認を得てから `dg config set` で書く（手順は `dg guide config`）
- チームの `config.yaml` を変える操作は Workflow の `governance.config` で判定し、個人の設定は判定しない（WF-7）。誰がどの操作をしてよいか、`--auto` で聞かずに進めてよい場面、流れから外す段階は config に書かず、Workflow（5.8）に書く

- `git.data_remote`：データを fetch・push するリモートの名前か、データのリポジトリの URL（省けば `git.remote`。5.1）。URL は、同じリポジトリを指す手元のリモートに結び、なければ dg がリモートを足す。認証情報を含む URL は拒む（結び方は [ADR-034](adr/ADR-034-storage-and-id.md)）
- `git.data_remote` で名指ししたリモートがクローンで使えないときは、push する操作は止まって次の手を示し、ほかの操作は警告して続く。push する操作が自分で取り込んだ config でこの値が変わったときは push せずに止まり、画面の自動の取り込みが先に取り込んだときは止まらずに新しいリモートを使う（エラーと戻し方は `dg guide overview`）
- `git.data_remote` を `none` にすると、データのリモートをなしにして、データを手元だけに置く（SY-6）。データのブランチがデータのリモートにあるボードでは、チームの値を `none` にする変更を拒み、個人の設定だけ通して警告する。空か、リモートの名前か URL に戻して同期すると、それまでの履歴を push する。画面は `none` の間、カンバンの上の印で知らせる（使い方は [usage.ja.md](usage.ja.md#データを手元だけに置く)）
- `git.data_branch`：データのリモートでのデータのブランチ名（省けば `deguboard`。5.1）。このブランチだけを取り込み・push する。取り込んだ config でこの値が変わったときは `git.data_remote` と同じく扱い、別のカンバンのブランチを指したときは取り込まずに止まる（エラーと戻し方は `dg guide overview`）
- `git.base_branch`：チケットの base の既定（TK-15）。変える `config set`・`config unset` は、base の記録がない in_progress・review のチケットに、前の値を同じ書き込みで記録する（細部は `dg config set --help`、理由は [ADR-039](adr/ADR-039-branching.md)）
- `review.mode`：見直し・品質ゲート・マージを GitHub の PR で進める `pr`（既定）か、PR を使わない `local`（SY-6）。チームだけが持つ。`local` では dg は gh を呼ばず、`dg pr ready`・`dg pr merge`（EX-6）は `REJECTED` で拒む。gh が失敗しても形は変わらない（条件は `dg gate --help`、理由は [ADR-038](adr/ADR-038-review-mode.md)）
- `merge.method`：`--method` を省いた `dg pr merge` のマージの方法。統合チケット（TK-16）だけは、この値に関わらずマージコミットで入れる。`dg merge`（EX-12）はいつも squash で、この値を見ない（細部は `dg pr merge --help`、理由は [ADR-039](adr/ADR-039-branching.md)）
- `git.branching.mode`：ブランチ戦略のモード。`github-flow`（既定）か、Epic か Iteration（`git.branching.unit`）ごとのブランチ（`<ID>-<値>`）にチケットを集める `feature`（EP-6・IT-5）。チームだけが持つ。claim が書いた base は、モードを戻しても残る（細部は `dg ticket claim --help`、理由は [ADR-039](adr/ADR-039-branching.md)）
- 新しいボードの `dg init --branching` は、選んだモード（github-flow か feature。feature は `--unit` で単位）の値を config に書く。省けば github-flow。base は main で、main がなくリモートの既定のブランチがわかれば、データのブランチでない限りそれを書く（`dg init --help`、理由は [ADR-039](adr/ADR-039-branching.md)）
- `dg config branching` は、config の今の値から読み取ったブランチ戦略のモードと中の値と、git のグラフのデータ（レーン・分かれ目・合流とその方法。Epic・Iteration の base を含む）を、何も書かずに返す（結果の形は `dg config branching --help`）
- `dg config branching set <mode>` は、選んだモードと中の値（base と、feature の単位）を、チームの config に 1 回で書く。始めた作業の base は動かさず、権限と base の記録は `config set` と同じで、`--dry-run` は書かずに前後とグラフを返す（細部は `dg config branching set --help`）
- `merge.update_base`：`dg pr merge` の後と、照合がチケットを done にしたとき（ST-4）に、ローカルの base を取り込んだリモートの base の先端へ早送りする（既定は `true`。個人でも上書きできる）。早送りにならなければ何も変えずに警告し、マージと照合は成功のまま（細部は `dg pr merge --help`）
- `verify`：検証の名前とコマンド（引数の配列）。チームだけが持ち、Workflow の `verify`（WF-11）が指した名前だけを品質ゲートが回す。指されている名前は消せない。`verify` を読めない版の `dg` は黙って `actions.*` に従うので、書く前に全員が `dg` を更新する（`dg config set --help`・[usage.ja.md](usage.ja.md#品質ゲートで回す検証を決める)）
- `metrics.check_commands`：検査とテストに数えるコマンド（MT-1）に足すコマンド。`verify` のコマンド・`actions.test`・`actions.light_test`・`actions.pre_review_test`・`dg gate --only verify` は足さなくても数える（見分け方は `packages/core/src/agents/check-commands.test.ts`）
- `actions.pre_review_test`：Workflow の `verify` が見直しの前の場面を決めていないとき、`dg gate --only verify`（見直しの前と手直しの後）が `actions.test` の代わりに回す検査。通っても ready と merge のコマンドの検査（EX-6・EX-12）には数えず、省けば `actions.test` を回す（選び方は `dg gate --help`）
- `models.*`：Plan の段階（PL-1）に対応するモデル名。`dg next` が implement・fix の手の `model` に返す（EX-5）
- `retro.perspectives`：振り返りの観点（MT-7）。観点ごとに名前・問い・承認した指標の定義（数え方の文と出どころ、任意で評価の基準）の入れ子で、チームだけが持つ。`config set` では書かず、`dg retro` のコマンドが検査し、`governance.config` の判定で書く。設定画面は読むだけで出す（UI-14。細部は `dg retro --help`、理由は [ADR-035](adr/ADR-035-retro-perspectives.md)）
- `labels.axes`：ラベルの軸（名前と説明の一覧）で、チームだけが持つ。書いていない（まだ決めていない。既定）・`[]`（使わない）・一覧の 3 つの状態を読み分ける。`dg label axis` のコマンドが `governance.config` の判定で書き、設定画面は読むだけで出す（UI-14。候補と細部は `dg label axis list --help`、理由は [ADR-037](adr/ADR-037-label-axes.md)）

## 6. 機能要件

### 6.1 `dg` CLI

- CL-1 すべてのコマンドに `--json` があり、エージェントはそれを読む。成功は `{ ok: true, data, warnings, write }`、失敗は `{ ok: false, error: { code, message, detail } }`。終了コードは 0（成功）/ 1（失敗。`validate`・`lint` は指摘があるとき）/ 2（使い方の誤り）。`error.code` の語彙は `packages/core/src/errors.ts` が正本
- CL-2 コマンドの一覧とオプションは `dg --help`（各コマンドは `dg <コマンド> --help`）が正本
- CL-3 書き込むコマンドは `commit.mode` に従ってコミットする。作成・claim など採番と排他の操作（SY-3）、`--approved-by` の承認者・強制の理由・`--auto` を記録する操作（PR に記録する `dg pr ready`・`dg pr merge` を除く）、関所・Workflow・`dg merge` の記録、データの置き場所の変更は、設定によらず即座にコミットし、ためた変更も一緒に push する（正本は各コマンドの `immediate`）
- CL-4 `ticket import` は下書きの配列を 1 コミットで取り込み、取り込めない下書きがあれば起票せずに拒む（形と条件は `guide import`）
- CL-5 `dg guide <topic>` は、各手のやり方を `config.yaml` の値で埋めて出す。`guide.notes.<topic>` の文書は題名の直後（節なら見出しの直後）に差し込み、読めなければ警告を出す。`--section <節>` は節だけを出し（重ねると順につなぐ）、ない節は使い方の誤りとして一覧を添えて失敗する。段階・次の手は Core が返す（EX-3。[ADR-030](adr/ADR-030-flow-and-guide-in-core.md)）
- CL-6 CLI はロジックを持たず、Core のコマンド定義（`packages/core/src/commands/`）を写す
- CL-7 `history` は deguboard ブランチの git の履歴から、チケット・Epic・Iteration の起票と属性（Status・所属・担当者・PR）の変化と Iteration が通った関所を古い順に返す。データの形は変えず、差分から読む。浅い clone では欠けたことを返して失敗しない（返す項目は `packages/core/src/commands/history.ts`）
- CL-8 `dg` の出力（ヘルプ・MCP のツールの説明・エラー・警告・次の手の理由・定型の文・`dg` が書くコミットの題）は英語で出し、既定の値（`config.yaml` の既定など）も英語で持つ。チケットの中身と `config.yaml` に書いた値（日本語で書いた古い既定の写しも含む）は書いたまま出す。理由は [ADR-001](adr/ADR-001-doc-strategy.md)
- CL-9 `dg setup check` は導入の項目（git の版・Git リポジトリ・ボード・Skill と hooks・`.claude/.gitignore`）を上から確かめ、満たすか・状態・必須か推奨か・直すコマンドを返す。必須を満たさなければ後の項目は確かめない。git がなくても init の前でも動き、何も書かない（細部は `dg setup check --help`）
- CL-10 `dg uninstall` はこのクローンから dg のフック・Skill・データの worktree と手元のブランチ・個人の設定を順に消す。リモートと共有のものは残して消し方を返し、手元にしかないものがあれば消さずに止まる（`--force` で越える）。実行は人だけで（WF-7）、`--dry-run` は誰でも通る（細部は `dg uninstall --help`）

### 6.2 状態遷移と照合

- ST-1 `status` はチケットに保存する。変えるのは `ticket move`・`claim`・`unclaim`、UI の操作、照合だけ
- ST-2 Status を変える操作は Workflow で判定する。前へ進む操作は越える境目すべての `requires` と `decide`、ほかの動きは `exceptions` に従う。エージェントは値により人の承認（`--approved-by`）が要るか拒否され、人は `agent_only` と満たさない `requires` を `--override` の理由で越える。同じ Status への move は拒否する（細部は `dg ticket move --help`）
- ST-3 `claim` は todo のチケットの `assignee` を自分にし、`branch` を記録して in_progress に進める。ブランチ名の先頭は `<id>`。Iteration への追加と worktree の失敗は警告にし、active にできなければ拒む（IT-4）。todo 以外と使えないブランチ名も拒み、別のユーザの担当は上書きして警告する（統合チケットは TK-16、細部は `ticket claim --help`）
- ST-4 照合は `dg sync` と画面の同期で、`branch` のあるチケットを固定のきっかけで進める。越える境目の `requires` と `decide` はエージェント側で判定する（PR がないか読めないチケットに `pr_*` は当てず、終端には触れない）。先端が起点（TK-10）のままのブランチはマージ済みにしない。done にしたら `merge.*`（5.10）に従い、worktree とブランチを消し（作業が残れば警告する）、ローカルの base を早送りする
- ST-5 後退を指す事実（消えたブランチ・マージされずに閉じた PR）は書き換えず警告する。取れなかった事実は不明とし、前進の判定では偽と読む。結果（`reconciled`）には根拠の条件（`when`）を含める。細部は `packages/core/src/git/facts.ts`・`workflow/reconcile.ts`、理由は [ADR-028](adr/ADR-028-agents-and-state.md)
- ST-6 PR の事実は、PR を使う形（5.10 の `review.mode`）で `gh` が使えるときだけ取る（なくても照合は Git の事実で成り立つ）。ブランチ名で見つけた PR の番号を `pr` に記録し（記録済みは書き換えない）、実装の Run を閉じる（RN-6）。`branch_at` より前に作られた、開いていない（マージ済みか閉じた）PR は前の作業のものとして使わず警告する（細部は `packages/core/src/git/facts-judge.ts`）
- ST-7 `unclaim` は in_progress のチケットの、自分（同じユーザの人と AI）の claim か記録のない claim だけを外して todo に戻し、`assignee`・`branch`・`branch_at`・`branch_base`・`merged`・`pr` と、決まりから記録した base を消す（base の指定は残す。TK-15。実装・手直しの Run は RN-6）。ほかの claim は強制の指定で外す（判定は WF-7）。生存監視はしない
- ST-8 `abandoned` にすると claim を外し、Iteration の完了件数と Epic の進捗には数えない。todo に戻すときも claim と `pr` と、claim が決まりから記録した base を外す（TK-15。`abandoned` は `pr` と base を残す）。誰が行えるかは Workflow の `exceptions` の値で決まる（ST-2）
- ST-9 自分（同じユーザの人と AI）が claim 済みで `pr` のある in_progress・review のチケットのもう一度の claim は手直しの開始とみなし、チケットを変えずに、フックが届かないセッションの AI の手直しの Run だけ開く（人と、フックが届くセッションの AI は開かず、後者には印で頼む方法を警告する。RN-5、細部は `ticket claim --help`）
- ST-10 ブランチなしで着手したチケット（`claim --without-branch`）には、境目の `requires` のうちブランチと PR の事実の条件を当てない。PR の要らない作業は `decide` の値だけで done に進む（ST-2、細部は `dg ticket move --help`）
- ST-11 照合は、done になったチケットの作業ブランチを base（TK-15）にしているチケットの base を前の base に書き換え、PR の向き先を変えて、新しい base を作業ブランチへ merge で取り込む。前の作業ブランチは、マージでも照合でも付け替えるまで消さない。競合したら取り込まずに警告する（細部は `dg sync --help`・`dg pr merge --help`、理由は [ADR-039](adr/ADR-039-branching.md)）

### 6.3 Git 同期と排他

- SY-1 `dg init` は deguboard ブランチを作るか取り込み、専用 worktree を用意し、config と既定の Workflow を置く。データのリモートに届かなければ止める（`--new-board` は手元に先に作り、届いたら push する）。`--no-data-remote` は届くかを見ず、push しないボードを作る（SY-6）。データを別のリポジトリに置くとき（5.1）は、取り込む先とデータのブランチを渡す（細部は `dg init --help`）
- SY-2 書き込みの単位は「取り込み → 変更 → 検証 → コミット →（`push.mode: auto` か即時の操作なら）push」。push が拒否されたら取り込み直して再送する。送れなければコミットを残し、次の同期で再送する。取り込み直しがエラーで止まるときは、そのコマンドのコミットを残さない（競合は SY-4）
- SY-3 claim・作成・`iteration start / reopen`・Iteration に入れるか開始する `ticket move` は push の成功をもって取得とする。拒否されたらローカルのコミットを捨てて取り込み直し、判定し直す。届かなければ（fetch・push の時間切れを含む）コミットを捨てて失敗する（チケットの起票だけは DT-5 の仮番号で残す）
- SY-4 同期は rebase で取り込み、チケット等の属性はマージドライバがフィールド単位で解く（規則は `git/merge.ts`）。同じ状態で時刻だけ違えば早い方を採り警告に出す。解けない競合は rebase を中止してコミットを残し、競合したフィールドと両側の値を報告して、解くまで push・照合と採番・排他の操作（SY-3）を止める。人が選べば `dg sync --resolve` が競合したフィールドだけその側で揃える（戻し方は `dg guide overview`）
- SY-5 同一マシンの書き込みは `deguboard-local/locks/` のロックで直列にし、同じチケットと step の Run の二重起動も防ぐ。チーム間の排他には使わない。agent の claim は呼んだセッションを `deguboard-local/` に記録し、それが生きている間、別のセッションの agent のもう一度の claim・`unclaim` を拒む（`--take-over` で越える。細部は `dg ticket claim --help`）
- SY-6 リモートがなくても、同期と GitHub の PR を使う操作（`dg pr ready`・`dg pr merge`・品質ゲートの PR の条件）のほかは動く。PR を使わない形（`review.mode: local`。5.10）は gh を呼ばず、品質ゲートは作業ブランチの先端で判定する。`git.data_remote: none` はデータだけを fetch・push せず、作業ブランチと PR の照合はコードのリモートで動く
- SY-7 データのリポジトリの dg の外の変更（dg を通さない未コミットの変更・dg の印のないコミット・dg のコミットを捨てた・書き換えた履歴）を、dg がコマンドのたびに見つける。書くコマンドはデータに書かずに `OUTSIDE_CHANGES` で止め（sync は取り込み後なら照合を飛ばして警告）、読むだけのコマンドは警告し、どのファイル（とコミット）かと戻し方・取り込み方を示す（理由は [ADR-026](adr/ADR-026-guard-pr-and-data.md)）
- SY-8 dg が作るコミットは印を持ち、dg 自身のまとめ待ちの変更、同じマシンで並べて動く dg の書きかけ、リモートから取り込んだコミットは外の変更（SY-7）とみなさない。外の変更は `dg adopt` が `dg validate` と同じ検査を通して取り込み、捨てるのは人が行う（細部は `packages/core/src/git/outside.test.ts`、戻し方は `OUTSIDE_CHANGES` の文と `dg adopt --help`）
- SY-9 取り込みの rebase は、時間切れや例外で終わっても中止してから失敗する。途中の rebase が残っていれば、書くコマンドは書く前に dg の残したものを取り消し、人が始めたものは書かずに `SYNC_CONFLICT` で止める。どちらも外の変更（SY-7）とは報告しない（細部は `packages/core/src/git/rebase.ts`）
- SY-10 コミットしていない変更（`commit.mode: manual`）が残る間、`dg sync` はリモートの新しい変更を取り込まず、何も変えずに `UNCOMMITTED_CHANGES` で止まる（先に `dg commit`）。解いていない競合がデータに残る間、dg は push せず `SYNC_CONFLICT` で止まる（細部は `packages/core/src/git/unresolved-judge.ts`、戻し方は `dg guide overview`）

### 6.4 画面（VS Code 拡張）

画面は VS Code 拡張だけで、`dg serve` は同じ画面を配信する開発用で、利用者は使わない（理由は [ADR-027](adr/ADR-027-screen-vscode-writes-and-asks.md)）。

- UI-2 カンバン：planned・active の Iteration 1 つ（既定は active）か「すべて」のチケットを Status 別に出し、Epic・担当・ラベル（候補に語彙の説明）で絞れる。スクロール中も見出しを残して範囲と絞り込みを選ぶ。行は番号の下に PR へのリンク、題の下にラベル（押すと絞る。軸の色、語彙外は印、手順のラベルは淡く）、In Progress・Review・Done の右端に Run の丸（Done は回数も）を出す。「表示」でラベルの出し方と順序を選ぶ
- UI-3 バックログ：done・abandoned 以外のチケットを Iteration ごとの区画に出し、検索と絞り込みができる。スクロールしても検索の行と区画の見出しを残す。行の PR へのリンクとラベル、ラベルの絞り込みの候補は UI-2 と同じ。「表示」のラベルの出し方はカンバンと同じ設定を使う。区画の中の行は「表示」で選んだ基準と向きで並べ替えられ、並び順はタブごとに残る（基準は `packages/web/src/components/row-sort.ts`）
- UI-4 チケット詳細：本文・属性・依存・作業ブランチと worktree・PR・Run・経過（CL-7）と、記録があれば base・統合・backport の元（TK-15〜17）を読むだけで出す。属性と本文を編集でき（ラベルは軸ごとに語彙から説明を見て選べる）、受け入れ条件の印を本文のチェックボックスで付け外しできる。編集を保存するとき、読んだ後に本文が書き換わっていれば上書きせず知らせる。細部は `dg ticket show --help`
- UI-5 Iteration：詳細の画面で実績の期間（`started_at`〜`closed_at`。記録のない開始は不明と出す）・目標・記録があれば base（IT-5）・進捗（EP-3）と中のチケット、状態に応じた次の操作（IT-3 の `next`）、中のチケットを含む Plan を出す。閉じた Iteration・Epic と終わったチケットは履歴の画面で見る（行の PR へのリンクは UI-2 と同じ）。履歴はスクロールしても検索の行と見方ごとの見出しを残す
- UI-6 未 push と未取り込みのコミットを印で知らせ（間を空けて fetch し、届かなくても出し続ける）、未取り込みは fast-forward で済めば自動で取り込んで読み直す（条件は `packages/core/src/git/sync.ts` の `fastForwardIfClean`）。ほかは同期のボタン（人の同期が要る間は点を付ける）で `dg sync` と同じ同期をして読み直す。競合で止まったら、通知のボタンで remote か local を選べる（SY-4）
- UI-7 画面から書き込むのはチケット詳細と設定画面と同期だけで（導入のチェックリストのボタン（UI-12）だけは例外）、ほかの変更は UI-15 で頼む。書き込みは Core の同じコマンドと検査を通り、拒否されたら理由を出して戻す（コミットは CL-3）
- UI-8 `dg serve` は既定で `127.0.0.1` にバインドし、ループバックの外に開くと警告する。認証は持たず、別オリジンとほかのホスト名からの要求と、ほかのサイトの枠への画面の埋め込みを断る（細部は `dg serve --help`）
- UI-10 Epic：open の Epic を番号の札で出し、題と進み（EP-3）はツールチップで読める。Epic で絞れる。カンバンとバックログでは、札に触れるとその Epic の行が分かる。絞っている間は選んでいる Epic の見出しを出し、そこから頼める（UI-15）。詳細の画面で、記録があれば base（EP-6）と、中のチケットを出す
- UI-11 VS Code 拡張は `core` と CLI を同梱して `dg` なしで動き、起動ファイルで外に出す。コマンドで `~/.local/bin/dg` に張り、外せる。PATH の `dg` の有無と版は UI-12 で示す。文言は表示言語で出す（画面の操作への core のエラー・警告と既定のままの値も訳し、チケットの中身・人の値・指示は除く）。細部と未訳の例外は `vscode/src/{launcher,l10n}.ts`・`web/src/l10n*.ts`・テスト
- UI-12 VS Code 拡張は左パネルを主画面にし、エディタのパネルには詳細だけを出す。ID から要約と詳細を開け、コマンドで ID か題から探せる。CLI やエージェントの書き込みを自動で映し、承認待ちの Plan と review のチケットを知らせる。導入はタイトル行のアイコンで開くチェックリストで進め（項目が欠けている間はアイコンに点を付ける）、必須を満たすと一覧に変え、推奨は帯で示す。末尾から確かめて外せる（CL-10）。細部は `packages/vscode/`
- UI-13 実行計画：カンバンの上に、選んだ範囲のチケットを含む Plan の進捗と次（PL-6）・依存グラフを出し、Plan の番号から Plan 詳細を開く。表示だけで書き込まない（出す項目は `plan show` と `packages/web/src/pages/plans.tsx`）
- UI-14 設定画面：欄は効く値で、チーム（5.10）か外せる個人の上書きの効く方に書く。影響の大きい項目は先に確かめ、リモートは URL も出す。ブランチ戦略は、選んだモードのグラフと前後を見て書く。観点・ラベルの軸と、図で出す Workflow（5.8）は読むだけ。行から頼める（UI-15。細部は `web/src/pages/config*.test.tsx`、理由は [ADR-027](adr/ADR-027-screen-vscode-writes-and-asks.md)）
- UI-15 エージェントに頼む：行・見出しから `dg ask` の依頼文を作って頼め、データに書き込まない。対象なしなら設定の説明と変更（5.10）も頼める。設定画面の行から項目の説明・変更か観点の振り返り（MT-7）を頼める。VS Code では開いているターミナルにも送れる。選んだ行の ID は形を選びコピーできる。細部は `packages/web/src/components/ask-menu.tsx`・`packages/vscode/src/terminals.ts` のテスト
- UI-16 VS Code 拡張は、制限モードと仮想ワークスペースでは動かない（理由は `packages/vscode/package.json` の `capabilities`）

画面の並び・文言・印などの細部は `packages/web/src/`・`packages/vscode/src/` のコードとテストが正本。

### 6.5 エージェント連携

- AG-1 エージェントは `dg` を Bash から `--json` で呼び、データを直接編集しない。主体はフック（AG-9）が agent にし、フックがなければ `--actor agent` か `DEGUBOARD_ACTOR` で申告する（既定は human）。guide の手順は agent を名乗る（`skill.test.ts`。ID は TK-7 と `dg --help`、理由は [ADR-028](adr/ADR-028-agents-and-state.md)）
- AG-2 `dg skill install` は `dg guide <topic>` を読む英語の薄い Skill を配り、`dg skill uninstall` はそれだけを外す。任意で、スクリプトも許可も持たず、各自が入れる（`.claude/.gitignore` で無視）。古い Skill は dg が警告し、VS Code 拡張が起動時に更新する（新しい版は戻さず、手を加えたものは残す）。足りない Skill は拡張が案内する。細部は `skill-files.ts`
- AG-3 チケット化（`ticket import`）と、分解・Epic への束ね・依存・Iteration への割り当ては、エージェントが提案して人の承認を得てから行う（手順は `dg guide import`）。起票・着手・マージは人が頼んだ段階までにする（決まりは `dg guide overview`）
- AG-4 MCP サーバー（`dg mcp`。stdio）は Bash のないクライアントの入口で、ツールを Core のコマンド定義から生成する。CLI と同じ操作ができ（`init` と CLI だけの `guide`・`skill`・`hooks`・`setup`・`uninstall`・`serve`・`open` を除く）、結果は `--json` と同じ形（CL-1）で、主体は常に agent。細部は `packages/cli/src/mcp.ts` とそのテスト
- AG-5 AI 製品ごとの差（使用量の取得・dg を呼んだエージェントの判定・フックの入力と設定）は Agent Adapter が吸収し、実装は Core の `agents/adapters/` に閉じる。Adapter は Claude Code だけで、ほかのエージェントは `--agent` で名乗り、その Run の使用量は取り込まない（MT-1）。エージェントの起動と権限は扱わない（EX-1、[ADR-033](adr/ADR-033-architecture.md)）
- AG-8 `ask` は対象（複数可）・頼むこと・指示・形式から、エージェントに貼る依頼文を返す読み取りだけのコマンドで、人に限られた操作なら人が打つ `dg` のコマンドを返す。`ask-menu` は画面の場所ごとの候補を返す。候補・おすすめ・文の形は `dg ask --help` と `packages/core/src/commands/ask.ts`・そのテストが正本
- AG-9 `dg hooks install` は追跡しない設定に `dg hook` を呼ぶフックを書き（`.gitignore` に足す）、`uninstall` は外す。届かないフック（SubagentStop だけも）と中の失敗は `check` と印で頼む操作が警告する。届かないと使用量・時間は残らない（RN-9）。主体は agent（RN-7）。細部は `dg hook --help`、理由は [ADR-025](adr/ADR-025-runs-by-hooks.md)
- AG-10 フック（AG-9）は、データの直接の書き換えと dg を経由しない PR の ready・マージを、字句を読まずに語の有無で粗く拒み、dg の読み書きのコマンドと `dg pr ready`・`dg pr merge`（EX-6）へ案内する。応答の終わりに dg の外の変更（SY-7）があれば、止まらずに続けさせて伝える。細部は `dg hook --help` とそのテスト、理由は [ADR-026](adr/ADR-026-guard-pr-and-data.md)
- AG-11 Node 24 より古い node で dg を動かすと、PreToolUse のフック（AG-9）は、CL-1 の終了コード 2（使い方の誤り）の例外として終了コード 2 でツールを止め、守りを黙って外さない。ほかのコマンドは終了コード 1 で止まる（細部は `packages/cli/bin/node-version.mjs` とそのテスト）

### 6.6 作業の実績

- MT-1 Run の使用量・ツールの回数（失敗した呼び出しの数を含む）・親の依頼を待った秒数・検査とテストを前景で回した秒数は Adapter が会話記録から取り込み、自己申告の数字は書かない。数えられない Run（Adapter のない agent の Run を含む）の値は null（RN-2）。Run の時刻は待ちを含む経過のまま残し、作業時間は表示と集計のたびに経過時間から待ちを引いて出す（数え方は `packages/core/src/agents/agents.test.ts`）
- MT-2 `metrics.read_transcripts` が true（既定）なら、Run を閉じる操作が Adapter で会話記録から MT-1 の値を補う。Run の記録のパスかセッションの記録がこのマシンになければ、推測に落とさず null で残して警告する。`DEGUBOARD_NO_TRANSCRIPTS` が空でも `0` でもないマシンでは読まない（探し方は `packages/core/src/agents/agents.test.ts`）
- MT-3 `metrics show` は Run を絞り込んで集計する（軸は `dg metrics show --help`）。null は足さず欠けた数を出す。時間は経過・作業・待ちと、検査とテストの時間と作業時間に対する割合を出す。絞り込みに合う done のうち、エージェントが作業ブランチで着手し実装の Run が 1 件もないチケットは ID を示す。`capture: none` の見直しの記録は見直しの回にだけ数え、使用量・時間とその欠けた数には入れない。集計値は保存しない
- MT-4 Adapter が会話記録から Run に写すのは数とモデル名だけで、会話の中身・ツールの結果・コマンドの文字列・ファイルのパスは写さない（Git に入るのは RN-1 のセッション ID まで）。`error` と `retry_reasons` は渡した文をそのまま記録するので、`error` には秘密を、`retry_reasons` には秘密・コマンドの文字列・パスを書かない
- MT-5 `run refresh` は閉じた Run のモデル名と使用量と待った秒数を、finish と同じ方法と MT-2 の許可で会話記録から取り直し（待ちは同じ記録なら何度数えても同じ値）、取れた値だけを書き換えて、取れなかった値は残して警告する。実行中の Run は拒み、RN-3 の期間を過ぎた Run は読まずに今の値を残して警告する（細部は `dg run refresh --help`）
- MT-6 `metrics show` の集計は、Run のチケットの変更行数（TK-11）と、output と input+cache に分けた 1 行あたりのトークンを含む。行数のないチケットと統合チケット（TK-16）は計算から外し、それぞれ件数を出す。照合はマージを見たときに行数を記録し、`metrics lines` は行数のない done のチケットに後から記録する（細部は `dg metrics show --help`・`dg metrics lines --help`）
- MT-7 振り返り（`dg guide retro`）は、チームの観点（5.10 の `retro.perspectives`）ごとに、承認した定義で対象と直近の回の指標を計算して傾向と A / B / C の評価を出す。定義のない観点には dg の推薦の指標を、採用した指標には外すか差し替える案を出し、人が承認したものだけを反映する。dg は指標を決め打ちせず、計算した値は保存しない（[ADR-035](adr/ADR-035-retro-perspectives.md)）
- MT-8 `metrics sources` は振り返りの指標の元のデータをチケットごとに返す（マージされた PR（PR を使わない形は `merged` のコミット。TK-14）が変えたファイル、題と本文に書かれたほかのチケットの ID、記録した `origin`・`origin_cause`（TK-12）・`backport_of`（TK-17））。取れないファイルは理由を付けて null にし、推測で埋めず、何も書かない（細部は `dg metrics sources --help`）

### 6.7 ワークフロー実行

- EX-1 deguboard はエージェントを起動しない。エージェントが `dg` を呼んで進める
- EX-2 終了していない Run は一覧で見え、`interrupted` として閉じられる
- EX-3 段階に進める既定の手続きは Core が持つ。チケットは `dg next`・`dg gate`・`dg brief`、Iteration の流れは `dg flow next` が返す（EX-8）。段階は保存せず都度求め、`ticket show` の `stage` も同じ。ゲートは他条件が未達で検査を省いたとき `not_run: true` を返す（理由は ADR-011 と [ADR-030](adr/ADR-030-flow-and-guide-in-core.md)）
- EX-4 Workflow が人に限った（`human_only`）Status の動きは、エージェントからは行えない。人の承認が要る動きは、エージェントが承認者を `--approved-by` で渡して行い、承認者は履歴に残る（ST-2）
- EX-5 `dg next` はデータを書かず、次の 1 手・開く step・呼ぶコマンド・人に聞くことを返す。委ねる手は頼む文（brief）を、implement・fix は `model` も返す。low・free の段（TK-9）は見直しを飛ばし、人の判断は人を待つ。ready の前に base を取り込む手も返す（EX-11）。PR を使わない形（5.10）は実装の Run の終わりで見直しに進む。着手順は PL-6 と `ticket list --ready` に従う（EX-3）
- EX-6 `dg pr ready`・`dg pr merge` は段（TK-9）の条件を満たすときだけ gh を呼び、ほかは `GATE_FAILED` で返す。ready はチケットの base（TK-15）へ向かない PR を拒み、残した軽い指摘を本文に足す。PR のない形は EX-12。通すコミットは EX-11、条件の外は EX-10 と人（細部は `dg gate --help`、理由は [ADR-026](adr/ADR-026-guard-pr-and-data.md)）
- EX-7 `--auto` は、Workflow の値が `ask_unless_auto` の場面だけを聞かずに進める。操作のコマンドが `--auto` を受け、その場面でだけ通して承認者に agent を記録し、ほかの場面の `--auto` は拒否する。`always_ask`・`human_only`・Core の固定は越えない（細部は `dg guide all`、理由は [ADR-030](adr/ADR-030-flow-and-guide-in-core.md)）
- EX-8 `dg flow next` は流れの段階と手のやり方の節・呼ぶコマンド・関所・承認の要否を返す。`enter` が `anyone` でない段階は入る関所を通るまでそれだけを返す。段階を終えたかは、`dg checkpoint` が段階の値で判定して Iteration に足した記録と根拠で決め、根拠が変わった記録と再開より前の記録は数えない。`skip` の段階は返さず、同じ段階が事実も変わらず続けば止まる手を返す（規則は `dg flow next --help`、EX-3）
- EX-9 品質ゲートの条件 `verify` は、場面に割り当てた検証（WF-11）を回す。`dg gate <id> --only verify`（`check` は別名）は、worktree の HEAD（push の前も）で見直しの前の場面の検証を回す。ready と merge（EX-6・EX-12）は、同じコミットの結果が自分の場面のコマンドのものであるときだけ、回し直さずに使う（細部は `dg gate --help`）
- EX-10 品質ゲートを満たさない PR は、人が承認したときだけ、承認者を渡した `dg pr merge` がマージし、越えた条件と承認者を PR に残す。この承認は `--auto` でも設定でも省けない（WF-7）。PR の状態・衝突・判定した先端・base の取り込みは承認があっても越えられない（細部は `dg pr merge --help`、理由は [ADR-026](adr/ADR-026-guard-pr-and-data.md)）
- EX-11 `dg pr merge` は判定したコミットに固定してマージし、gh が失敗してもマージ済みなら成功。段が high・low なら、そのコミットが base の今の先端を含むことも条件にし（統合チケットの例外は [ADR-040](adr/ADR-040-promote.md)）、マージの後の検査はしない（細部は `dg gate --help`、理由は [ADR-026](adr/ADR-026-guard-pr-and-data.md)）
- EX-12 PR のない形（5.10）は、同じ条件と承認（EX-10・EX-11。衝突は手元で判定する）を満たすときだけ、`dg ready` が review に進め、`dg merge` が判定したコミットを手元で base に squash し、記録（TK-14）を残して base を push する。push を拒まれてもマージと記録は残る（細部は `dg merge --help`、理由は [ADR-038](adr/ADR-038-review-mode.md)）
- EX-13 `dg next` は、done のチケットで、チケットがすべて done の Epic・Iteration の dg が作った base に `git.base_branch` にない変更があれば、統合チケット（TK-16）の起票を勧め、起票は人の承認で行う。統合の PR が競合したら、from を base にしたチケットで直す手順を返す（条件は `dg next --help`、理由は [ADR-040](adr/ADR-040-promote.md)）

## 7. 非機能要件

機能要件と重なる項は 6 章に置く（オフライン SY-6、Core の共有 CL-6、原子的な書き込み DT-1、競合 SY-4、Status の変更の判定 ST-2、Run の復旧 EX-2、バインド UI-8、コマンドの実行 WF-2）。消した番号は再利用しない。

- NF-3 データ形式は人と AI の両方が読める（Markdown・YAML・JSON）
- NF-10 Git 管理するログと実績に秘密情報を含めない
- NF-11 `core` は VS Code API・HTTP・React に依存しない。依存の向きは [ADR-033](adr/ADR-033-architecture.md)

## 8. 対象外

次のものは範囲に含めない。必要になったら判断を ADR で決めてから本書に足す。

- deguboard がエージェントを起動・監視すること、ツール側のスケジューラ
- Milestone（Iteration で表す）
- Epic の入れ子と、チケットの親子関係（サブタスク）
- 推定費用の記録
- Workflow の条件に利用者のスクリプトを使うこと
- 複数 PC 間の排他（claim の push で足りる）
- Webhook によるリアルタイム同期、外部への通知
- 権限管理などのチーム運用の機能
- 1 つのカンバンで複数のリポジトリを扱うこと（カンバンはリポジトリごとに分け、番号・依存・Iteration・Epic はまたがない）
- ネイティブの Windows（Windows では WSL の中で使う）
