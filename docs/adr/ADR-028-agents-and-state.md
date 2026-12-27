# ADR-028 ツールはエージェントを動かさず、状態はブランチの事実で進め、排他は claim の push で決める

- ステータス：承認

## 要約

ツールはエージェントを起動も監視もせず、エージェントが `dg` を呼んでチケットを読み書きする。状態はチケットのブランチの事実で前進させ、排他は claim の push で決める。同じユーザの別のセッションの重なりは、マシンの中のセッションの記録と予約で止める。主体は `<ユーザ>`・`<ユーザ>/agent` の ID で、起票者と担当者を分けて記録する。

## 背景

AI エージェント（Claude Code・Codex など）がチケットを処理する。ツール側がエージェントを起動・監視して状態を進める設計と、エージェントが自分で CLI を呼んで状態を記録する設計がある。先行プロジェクトは前者（ヘッドレス起動と統合ターミナル起動）を作ったが、起動・worktree の準備・監視のどこかで失敗するたびに壊れた実行が残り、安定せずに削除した。実務は「人が動かすエージェントが CLI でチケットを操作する」形に落ち着いていた。

## 決定

### ツールはエージェントを起動も監視もしない

- `dg`・サーバー・VS Code 拡張は、チケットの作業のためにエージェントを起動しない。実行中のプロセスも監視しない（EX-1）。harness のフックの扱いは [ADR-025](ADR-025-runs-by-hooks.md)・[ADR-026](ADR-026-guard-pr-and-data.md)
- エージェントは Bash から `dg` を呼んでチケットを読み書きし、手順は `dg guide <topic>` が出す（AG-1）。Claude Code 向けには guide を読む薄い Skill を配り（AG-2）、ほかのエージェントは同じ手順に従う。特定の AI 製品に依存する処理は Adapter（[ADR-033](ADR-033-architecture.md)）に閉じ、Adapter は Claude Code だけに置く（ほかのエージェントは `--agent` で名乗り、使用量は取り込まない。[ADR-029](ADR-029-work-metrics.md)）
- 主体（human / agent）は Adapter のフックが環境に入れて決め、フックのない製品では申告（`--actor` か `DEGUBOARD_ACTOR`）に従う。申告がなければ human で、その製品では guide の手順が必ず agent を名乗る。こうして Workflow が人に限った遷移をエージェントから遠ざける
- 権限管理や偽装の防止はしない（同じリポジトリに書ける人を信頼する）

### 状態はチケットのブランチの事実で前進させる

- 成果をリポジトリに残すチケットは `branch` を持ち、照合がそのブランチの事実から、Core が固定で持つきっかけで状態を前進させる（ST-4。きっかけと境目の判定は [ADR-003](ADR-003-status-and-workflow.md)）
- 事実は Git だけで取れるもの（ブランチの有無・push・base へのマージ）を基本にし（WF-2）、PR の事実は `gh` があるときだけ任意で使う。チケットに `pr` がなければブランチ名で引いて記録する（エージェントが記録し忘れても残る）
- 後退を指す事実は書き換えずに警告し、取れなかった事実は前進の判定で偽と読む。結果に根拠のきっかけの条件を残し、誤判定の原因を後から追えるようにする（ST-5）
- グラフや名前だけでは前の作業と見分けられない形（commit のないブランチ・使い回したブランチ名と、その名前の古い PR）は、前進させない側に倒す（ST-3・ST-5・ST-6）
- commit のないブランチは、claim がブランチを切った起点の SHA をチケットに記録し（`branch_base`。TK-10）、先端がそれと同じかで見分ける。起点のない前からのチケットと、claim の後に別の起点から切り直したブランチは、base の祖先かだけで判定する（ST-4）
- PR の要らない作業（データの整備・確認）は `branch` を記録せず照合から外し、エージェントが受け入れ条件を確かめて done にする（境目の `decide` が人の承認を求めるときは `--approved-by human` で記録する。手順は `dg guide work`）

### 排他は claim の push で決める

- 着手は `dg ticket claim` で行い、そのコミットを push できたときに取得とする（SY-3）
- 同一マシンの二重起動は Git 管理外のローカルロックで拒み、チーム間の排他には使わない（SY-5）
- 同じユーザの別のセッションの重なりは、agent の claim のセッションの記録と、Plan・チケットの予約を Git 管理外の `deguboard-local/` に置いて止める。記録したセッションが生きている間、別のセッションの agent の claim・`unclaim`・`dg next` の進める手を拒む（SY-5・PL-7）
- 応答のない claim は人が確かめてから強制の指定で外す。生存監視はしない（ST-7）

### 主体の ID はユーザ名と種別で、起票者と担当者を分けて記録する

- 主体の ID は `<ユーザ>`（人）か `<ユーザ>/agent`（そのユーザの AI）の 1 文字列で、ホスト名は含めない（ユーザ名の決め方は `dg --help` の `--user`）
- チケットは起票者（`created_by`）と担当者（`assignee`）を分けて持つ（TK-7）
- AI の作業はそれを動かした人に帰属し、同じユーザの人と AI は互いの claim を外せる（ST-7）

### Run はチケットの状態を決めない

- Git に入れるのは Run の完了時の集計だけ（RN-3）。ツールが Run を見失っても、チケットの状態はブランチの事実で進む
- Run の開け閉めは [ADR-025](ADR-025-runs-by-hooks.md)、記録するものは [ADR-029](ADR-029-work-metrics.md)

### Plan を第一級のエンティティにする

- どのチケットをどの順で進めるかと承認・範囲・方針を Plan に持つ（requirements の 5.7）
- 進捗は Plan に書かず、チケットの状態から都度求める（PL-2）。Plan は残ったチケットがあっても閉じられる（立て直しで閉じるため。PL-4）
- チケットの難しさの段階（`tier`）を Plan に、段階からモデル名への対応を `config.yaml` の `models.*` に置く。対応は全体の 1 つ（`models.<tier>`）だけを持つ。そのモデルで起動するのは手順
- Plan を進める手続き（並列実行・修正ループ・自動マージ）は [ADR-011](ADR-011-procedure-in-code.md)
- Plan の中の待ち（`after`）はチケットの `depends_on` と別に Plan に持つ。`after` は Plan の中だけの順で、Plan を閉じれば待ちをやめる（PL-1・PL-3）

### 細部の正本

事実の集め方・前進させない形の判定・使い回したブランチ名の拒否・ユーザ名の決め方・ロックの奪い方は、次のコードとテストが正本で、「なぜ」はそのコメントとテスト名にある。

- `packages/core/src/git/facts.ts`（`collectBranchFacts`・`findMergedLeftover`）・`packages/core/src/git/facts-judge.ts`（branch_merged と前の作業の PR の判定。組み合わせは `facts-judge.test.ts`）・`packages/core/src/workflow/reconcile.ts`・`packages/core/src/commands/setup.ts`（照合。事実を集めて、決めた列を行う）・`packages/core/src/commands/reconcile-judge.ts`（照合が対象のチケットごとに行うことと、その後も開いたままの Run の閉じ方の決定。組み合わせは `reconcile-judge.test.ts`）・`packages/core/src/commands/ticket.ts`（`requireBranchAvailable`・claim・unclaim）
- `packages/core/src/model/actor.ts`・`packages/core/src/git/repo.ts`（ユーザ名）・`packages/core/src/git/lock.ts`
- `packages/core/src/commands/claim-sessions.ts`（claim のセッションの記録）・`packages/core/src/commands/reservations.ts`（予約）・`packages/core/src/commands/claim-judge.ts`（記録が効くか・拒むかの判定）
- `packages/core/src/model/plan.ts`・`packages/core/src/commands/plan.ts`・`packages/core/src/model/config.ts`（`models.*`）・`packages/core/src/commands/next.ts`（`modelOf`）
- `packages/core/src/commands/commands-flow-reconcile.test.ts`・`commands-flow-ticket.test.ts`・`commands-plan.test.ts`

## 理由

- 起動と監視を持たないと、ツールはエージェントの有無や実行の状態に左右されず、保守するコードが減る。排他と状態を Git の事実だけで決められる
- ブランチの事実は作業の結果として必ず残り、取り逃しがない。PR に依存しなければ、PR の要らない作業（データの整備・確認）でも同じ仕組みで動く
- 前の作業と見分けられない形を前進させない側に倒すのは、claim 直後のチケットが誤って done になったため（commit のないブランチと、同じ名前の古い PR の両方で起きた）。起点を記録するのは、commit のないまま push したブランチが base が進むだけでマージ済みに見え、review を飛ばして done になったため。拾えない形（push せずにローカルで ff マージしたなど）は人が `ticket move --override "理由"` で進める（ブランチの記録があるチケットは、既定の境目の `requires` を満たさないため。ADR-003）
- Git を compare-and-swap として使えば、サーバーなしで claim を atomic にできる
- セッションの記録と予約をマシンの中に置くのは、同じユーザのセッションは主体の ID がどれも `<ユーザ>/agent` で claim の push では見分けられず、セッションが生きているかはそのマシンのフックの記録でしかわからないため
- 主体を申告から環境の設定に移すのは、2026-11 の調査で `--actor` の申告が抜けた呼び出しが human として通り、Workflow の人に限る制限を素通りしたため。申告の抜けは手順では防げない
- ID にホスト名を含めないのは、同じ人が別の PC から操作しても同じ人であるため。種別を ID に含めるのは、同じマシンで人と AI が動くと区別がつかず、AI がどれだけ起票・作業したかを後から数えられないため。起票者と担当者を分けるのは、AI が起票して人が進める、人が起票して AI が進める、のどちらも普通にあるため
- Plan を分けるのは、Epic は目的の範囲、Iteration は期間、Plan は実行順、Run は実績と役割が違うため。進捗を書かないのは、push の衝突を減らすため
- 段階を Plan に書くのは、難しさが範囲・方針と一緒に計画で決まり、承認の表で人が確かめられるため
- モデル名の対応を全体の 1 つだけにするのは、Skill と hooks の対象が Claude Code だけで、段階のモデルで起動する手順を進める agent が 1 つのため。使えるモデルが人ごとに違う分は、個人の設定での上書きで足りる
- `after` を `depends_on` と別に持つのは、順が 1 つの Plan の中の判断で、閉じた後もチケットに残ると別の Plan や Plan の外の着手を止めるため

## 採らなかった案

- **ツールがエージェントをヘッドレス起動して監視する**：先行プロジェクトで安定せず、失敗した実行とロックが残った
- **実行中のプロセスを監視して状態を進める**：監視の失敗が状態の誤りになる
- **ロックサーバーや DB による排他**：常駐サーバーが要り、オフラインで使えない
- **claim のセッションの記録と予約を Git に記録してマシンをまたいで効かせる**：別のマシンではセッションが生きているかを確かめられず、予約のたびに push が要る。チーム間の排他は claim の push で足りる
- **主体（human / agent）をプロセスや鍵で確かめる**：リポジトリに書ける人はファイルを直接直せるので、CLI で確かめても守れない
- **主体を申告だけに頼る**：申告の抜けが human として通り、人に限った制限を守れなかった。毎回の申告を手順で求めても、抜けは防げなかった
- **ID にホスト名を含める（`eiki@laptop`）**：同じ人が別の PC だと別人になる
- **ユーザ名と種別を 2 フィールドにする（`assignee` と `assignee_kind`）**：フィールドが倍になる。`/agent` の接尾辞で足りる
- **PR の要らない作業に専用の Workflow を足す**：PR が要るかは 1 枚ずつの性質なので claim の指定で足りる
- **先端のコミット日時と `branch_at` を比べて作業のないブランチを見分ける**：PC ごとの時計のずれで判定が変わる
- **PR の状態を照合の必須条件にする**：`gh` と GitHub に依存し、PR のない業務で使えない
- **Plan を持たず Iteration だけで進める**：実行順と承認の記録を置く場所がない
- **段階（`tier`）をチケットに、モデル名を Plan に書く**：難しさは進め方の判断でチケットの約束でない。モデル名は Adapter と世代に縛られるので、計画の記録でなく環境の設定に置く
- **モデル名の対応を agent ごとにも持つ（`models.<agent>.<tier>`）**：手順を進める agent が Claude Code だけで、全体の対応と重なるだけになる。前の版が書いた鍵は効かず、チームの config に値が残っていれば、なくした項目として警告する（`packages/core/src/storage/removed-config-keys.ts`）
- **Plan の順を `depends_on` で表す**：順がチケットに残り、Plan を閉じても別の Plan や Plan の外の着手を止め、順を変えるたびにチケットを書き換える
