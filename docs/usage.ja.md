# 使い方の細部

[English](usage.md) | 日本語

[README](../README.ja.md) の「使い方」に収めない、人がする操作をまとめる。コマンドの細部は `dg <コマンド> --help`、エージェントの手順は `dg guide <topic>`、約束は [requirements.md](requirements.md) が正本で、ここには写さない。

## Skill 一覧

Skill は Claude Code 向けです。普通の言葉で頼むか、コマンドを打ちます。コマンドの列は例で、引数は Skill の `argument-hint` と `dg guide <topic>` にあります。Skill を入れていないエージェントには、Ask Agent の文章の形を使います。

| Skill       | 何をするか                                                                                                               | 頼み方の例                        | コマンド                |
| ----------- | ------------------------------------------------------------------------------------------------------------------------ | --------------------------------- | ----------------------- |
| `dgimport`  | 会話・計画・設計書を、承認を得てチケットにする                                                                           | 「この検討をチケットにして」      | `/dgimport`             |
| `dgassign`  | チケットを Iteration か Epic に入れる（承認を得てから）                                                                  | 「これをスプリントに入れて」      | `/dgassign s3`          |
| `dgcheck`   | チケット・Epic・Iteration・Plan の食い違いを見つけ、直す                                                                 | 「s3 のチケットを点検して」       | `/dgcheck s3`           |
| `dgplan`    | チケットの進める順を決め、承認待ちの Plan に記録する                                                                     | 「s3 を計画して」                 | `/dgplan s3`            |
| `dgwork`    | 承認した Plan を ready・承認後のマージ・片付けまで進める（PR を使わない形は[PR を使わずに進める](#pr-を使わずに進める)） | 「p3 を進めて」                   | `/dgwork p3`            |
| `dgall`     | Iteration かチケットを、割り当てからリリースまで一つの流れで進める                                                       | 「s3 を自動でリリースまで進めて」 | `/dgall s3 --auto`      |
| `dgaudit`   | リリースの前に、リポジトリ全体を観点ごとに見直し、指摘を起票する                                                         | 「リリースの前に見直して」        | `/dgaudit s3`           |
| `dgrelease` | Iteration の完了を確かめてリリースを準備し、人に聞いてから Iteration を閉じる                                            | 「s3 をリリースして」             | `/dgrelease s3`         |
| `dgdone`    | マージ済みのチケットが完了かを確かめ、残った枝と worktree を片付ける                                                     | 「t12 はマージした。片付けて」    | `/dgdone t12`           |
| `dgretro`   | 閉じた Iteration を、チームの観点で振り返る                                                                              | 「s3 を振り返って」               | `/dgretro s3`           |
| `dgchange`  | 人が頼んだ変更を一つ行う（直す・閉じる・再開・やめる・取り消す）                                                         | 「s3 を閉じて」                   | `/dgchange s3 閉じて`   |
| `dgdiscuss` | チケット・Epic・Iteration の論点を、人と相談して決める                                                                   | 「t12 を検討して」                | `/dgdiscuss t12`        |
| `dgstatus`  | 進行中のチケットの作業がどこまで進み、止まっていれば理由を教える                                                         | 「t12 はどこまで進んだ？」        | `/dgstatus t12`         |
| `dgexplain` | チケット・Epic・Iteration の中身を、図を入れて人に説明する                                                               | 「t12 を説明して」                | `/dgexplain t12`        |
| `dgconfig`  | 設定と Workflow の項目を説明し、変更は前と後の差の承認を得てから書く                                                     | 「commit.mode って何？」          | `/dgconfig commit.mode` |

## 最後まで任せる

Claude Code で `/dgall s3 --auto` のように Iteration かチケットを渡すと、エージェントが流れの段階（[何を決めるか](#何を決めるか) の図 2）をリリースまで続けて進める。割り当ては、渡したチケットのうちどの Iteration にもないものの Iteration を決めるだけで、Iteration を渡すとその中のチケットを進め、ほかの todo を入れるかは聞かない（入れるには `/dgassign`）。作りたいものの起票はしないので、先に `/dgimport` でチケットにする。

- `--auto` を付けると、カンバンの Workflow（`workflow.yaml`）の値が `ask_unless_auto` の場面だけを聞かずに進め、ほかの場面は `--auto` でも止まって聞く。既定では、頼んだ作業の中の判断（チケットの着手・品質ゲートを通った PR のマージなど）は `--auto` で聞かずに進め、何を作り何をリリースするかの判断（起票・割り当て・リリースなど）は聞く。人だけが行う操作（`human_only`）もあり、エージェントは承認があっても行えないので、コマンドを示して人を待つ。項目ごとの値は `dg workflow show` が出す（変え方は [Workflow](#workflow)）
- `dg init` が置く Workflow では、`/dgall` は見直し（audit）とリリース（release）に入る前に、入るかを聞き、`--auto` なら聞かずに入る（[何を決めるか](#何を決めるか) の入る関所）。段階ごとの今の値は `dg workflow show` の `flow.<段階>.enter` の行が出す
- 品質ゲートを通った PR は、エージェントがマージしてよいかを聞き、承認したときだけマージする（承認は PR に残る）。聞かずにマージするのは、`--auto` で、review → done の境目の値が `ask_unless_auto` のときだけ。品質ゲートを満たさない PR は、満たさない条件を示してそれでもマージするかを聞く。承認すれば満たさない条件を越えてマージするが、PR が開いていて下書きでないこと、base と衝突しないこと、判定したコミットをマージすること、作業ブランチが base の今の先端を含むこと（含まないときは、エージェントが base を取り込んで push し直す。統合チケットは、base に自分の変更がなければ含まなくても満たす。`dg gate --help`）は越えられない
- `dg pr merge` が PR をマージした後と、`dg sync` がマージ済みのチケットを done にしたときに、dg はローカルの base をリモートから取り込んだ先端へ早送りするので、`git pull` は要らない。早送りにならないとき（ローカルの base に未 push のコミットがあるときなど）は何も変えず、手で進めるコマンドを添えて警告する。止めるには `dg config set merge.update_base false` を打つ（自分だけ止めるなら `--local` を付ける）
- 進み具合はカンバンで見られ、計画の帯の Plan の行を押すと依存のグラフが開く
- Claude Code 以外のエージェントには「`dg guide all` を読んで、`--auto` で最後まで進めて」と頼む

## 品質ゲートの段

PR を ready にする・マージするときに判定する条件は、チケットの段（`gate`）で変わる。

| 段             | 判定する条件                                              |
| -------------- | --------------------------------------------------------- |
| `high`（既定） | 検査と独立した見直しを含むすべて                          |
| `low`          | 見直しと手直しの回数の上限を除く（検査はする）            |
| `free`         | PR が開いていることだけ（マージのときは衝突しないことも） |

段はチケット詳細か `dg ticket update <id> --gate <段>` で付ける。`/dgall`・`/dgwork` に `--gate-high`・`--gate-low`・`--gate-free` を付けると、対象のチケットの段を指定する（付けなければ各チケットの段のまま）。段を上げるのはその場で反映する。段を下げる（high → low → free）のは人だけができる。エージェントの呼び出しを dg が拒否するので、流れはチケットごとに `dg ticket update <id> --gate <段>` を打つよう人に頼んで待つ。条件の細部は `dg gate --help`。

上の表は、GitHub の PR を使うカンバン（config の `review.mode: pr`。既定）のもの。PR を使わない場合は [PR を使わずに進める](#pr-を使わずに進める)を見る。

## PR を使わずに進める

`review.mode: local` を config に書くと、カンバンは PR を使わず、GitHub と `gh` は要らない。`dg gate` は PR の条件（PR が開いていること・PR の先端）なしで作業ブランチの最新のコミットを判定し、マージの前は、そのコミットが base のブランチに衝突なしでマージできることを手元で確かめる（`free` が判定するのはこれだけ）。`dg pr ready` と `dg pr merge` は拒む（`REJECTED`）。代わりに `dg ready <id>` が同じゲートを判定してチケットを review に進め、`dg merge <id>` が同じゲートと `dg pr merge` と同じ承認で判定して、作業ブランチを手元で base のブランチに squash でマージし、マージの記録（squash のコミット・承認者・承認で越えた条件）をチケットに残して、コードのリモートがあれば base のブランチを push する。その後の `dg sync` がチケットを done に進める。Skill もこの形では同じ道で進める：エージェントは PR を作らずに作業ブランチにコミットし、`dg ready` と `dg merge` で進める。`dg merge` は、base が `merge.base_methods` の `merge` か `rebase` の項目に当たるチケットを拒む（[ブランチ戦略を選ぶ](#ブランチ戦略を選ぶ)を見る）。

## ブランチ戦略を選ぶ

dg はブランチ戦略を組み込まない。チケットは claim のときに base のブランチを記録し（チケットの指定・ラベルの決まり・Epic・Iteration・`git.base_branch` の順に見る）、残りはいくつかの設定で形を決める。`dg init --branching <プリセット>` は、よくある戦略の設定を新しいボードの config に書き出す。

| プリセット            | 書く設定                                                                                                                               | 作業の進み方                                                                                                                                                                                                                                                              |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `github-flow`（既定） | `git.base_branch: main`                                                                                                                | 作業ブランチを `main` から切り、`main` へマージする。`--branching` なしの `dg init` と同じ                                                                                                                                                                                |
| `feature`             | `git.base_branch: main`、`merge.base_methods: [feature/*=squash]`                                                                      | Epic に base を付ける（`dg epic update <id> --base feature/<名前>`）と、そのチケットはそのブランチへマージし、ブランチは最初の claim が作る。dg が作ったブランチで、Epic のチケットがすべて done になると、`dg next` がそのブランチを `main` へ入れる統合チケットを勧める |
| `git-flow`            | `git.base_branch: develop`、`git.label_bases: [hotfix=main]`、`git.label_prefixes: [hotfix=hotfix]`、`git.promotions: [develop=main]`  | チケットは `develop` へマージする。`hotfix` のラベルのチケットは `main` から `hotfix/<id>-<値>` で切る。修正を `develop` へ戻すには、そのチケットに `--backport-to develop` を宣言する。`dg next` が `develop` を `main` へ入れる統合チケットを勧める                     |
| `env`                 | `git.base_branch: main`、`git.promotions: [main=staging, staging=production]`、`merge.base_methods: [staging=merge, production=merge]` | チケットは `main` へマージする。`dg next` が `main` を `staging` へ、`staging` を `production` へ入れる統合チケットを勧める                                                                                                                                               |
| `trunk-release`       | `git.base_branch: main`、`merge.base_methods: [release/*=squash]`                                                                      | チケットは `main` へマージする。release ブランチにも要る修正は `--backport-to release/<版>` を宣言し、done になると `dg next` が入れ先ごとの backport チケットを勧める                                                                                                    |

- `--base-branch <ブランチ>` はプリセットの base（`git-flow` では `develop`、ほかは `main`）を替え、統合の流れもそこから始まる：`dg init --branching env --base-branch trunk` は `git.promotions: [trunk=staging, staging=production]` を書く。プリセットのほかのブランチ（`git-flow` の `main`、`env` の `staging`・`production`）を base に渡すと、統合の流れが自分へ入れることになるので断る
- dg は値だけを記録し、プリセットの名前は記録しない。戦略を後で替えるときは `dg config branching set <モード>` を使い（次の項目を見る）、1 項目だけを変えるときは `dg config set` を使う。`/dgconfig` に頼んでもよい
- 後からボードを別の戦略に替えるときは、設定画面の「ブランチ戦略」の節の「モードを選んで書く」で、モード（github-flow・long-lived・git-flow・env）と中の値を選ぶ。5 つの設定それぞれの変更前と変更後を出し、確かめるとチームの config にまとめて保存する。そのモードが使わない設定は空にするので、手で入れた決まりは置き換わる。`dg config branching set <mode>` はコマンドで同じことをする（`--dry-run` は書かずに前後を出す）。ここでもモードの名前は記録しない
- モードは値から読み取り、記録しないので、プリセットの名前は残らない。`feature` と `trunk-release` はどちらも `long-lived` と読まれる（違うのはパターンの `feature/*` と `release/*` だけ）。今の値が作る戦略は、設定画面の「ブランチ戦略」の節で見る。節は、作業ブランチをどこから切り、作業ブランチと長く続くブランチをどうマージするかのグラフを描く。`dg config branching` も同じモード（github-flow・long-lived・git-flow・env のどれかと中の値。どのモードでもこの値を作れなければカスタム）を出し、グラフのデータを返すだけで、描かない。節には上の設定と `merge.method`・`merge.delete_branch`・`merge.update_base` も集める。`git.base_branch` は「モードを選んで書く」の下に出し、ほかは「個別に調整」に畳む（見出しにチームが変えた数を出す）
- `merge.base_methods` はチケットの base で方法を選び、統合チケットかどうかを見ない。そのため、どのプリセットも `main` の方法を書かない：`main` を base にするチケット（`feature` の普通のチケットと `git-flow` の hotfix のチケットも）は squash でマージし、`dg merge`（`review.mode: local`）でもマージできる。それでも統合の PR は履歴を残す：`--method` を省いた `dg pr merge` は、`merge.base_methods` と `merge.method` に関わらず、統合チケットをマージコミットでマージする
- `dg merge` は squash しか作らないので、base が `merge.base_methods` の `merge` か `rebase` の項目に当たるチケットを拒む（`REJECTED`）。`env` プリセットは `staging` と `production` にその項目を書くので、`review.mode: local` では、その統合チケットを `dg merge` でマージできない。`env` プリセットは `review.mode: pr` で使う前提で、その形ではこの項目は何も変えない（`dg pr merge` は統合チケットをいつもマージコミットでマージする）。PR なしで使うときは、その項目を消す（`dg config set`）：統合チケットは squash でマージし、`staging` と `production` に統合ごとの履歴は残らない。squash のたびに入れ先のブランチに元のブランチにないコミットが残るので、2 回目からの統合は毎回、統合チケットが先に入れ先のブランチを作業ブランチへ取り込む必要がある（品質ゲートの base の条件。`dg gate --help` を見る）。後の統合が前の統合で変えた所でまた競合することもある
- dg は `develop`・`staging`・`production` を作らない。最初の claim の前にコードのリモートに作る。最初の claim が作るのは、Epic と Iteration の base だけ
- config がすでにあるボードは config をそのまま残し、`--branching` は何も書かずに警告する。VS Code の導入のチェックリストは `--branching` なしで `dg init` を実行するので、ほかのプリセットで始めるときはコマンドを自分で実行する。`dg` が PATH にまだないうちは（[CLI で使う](#cli-で使う)を見る）、リポジトリのフォルダーで拡張が入れる起動ファイル `~/.local/share/deguboard/dg` を使う
- `dg next` は統合チケットと backport チケットを勧め、承認したときに起票する。自分で起票するときは `dg ticket create --promote-from <from> --promote-to <to>` か `dg ticket create --backport-of <id> --base <branch>` を使う。設定とその細部は `dg config show` と `dg init --help` にある

## Workflow

カンバンの Workflow（`workflow.yaml`）は、カンバンで誰が何をしてよいかを決める。エージェントが自分で行う Status の動き、先に人に聞く場面、人だけが行えること、`--auto` で聞かずに進める段階がここで決まる。Workflow はカンバンに 1 つでチームが共有し、個人の上書きはない。設定（`config.yaml`）とは別のファイルになる。`dg init` が既定の Workflow を置き、ファイルで省いた項目（ファイルがないときはすべて）は既定になる。

### 何を決めるか

**図 1.** Status の動き（`boundaries`・`exceptions`・`wip`）

![チケットの Status の動き。前へ進む 3 つの動き（todo → in_progress、in_progress → review、review → done）が境目（boundaries）で、それぞれに求める Git の事実（requires）と誰が決めるか（decide）がある。流れの外の動きが例外（exceptions）で、前の Status に戻す back、done・abandoned から戻す reopen、abandoned にする abandon がある。wip は列ごとのチケットの上限](images/workflow-states.ja.svg)

**図 2.** 流れの段階（`flow`）

![流れの段階は assign・check・plan・work・audit・release・retro の順に進む。work 以外の段階には誰が決めるかを書く flow の鍵があり、work は境目に従う。plan と work を除く段階には入る関所もあり、enter がその段階に入るのを誰が決めるかを決める。flow.skip に挙げた段階は飛ばす。独自の段階は after に書いた同梱の段階の後に入る](images/workflow-flow.ja.svg)

`flow` の同梱の段階には、段階の終わりの関所を誰が決めるかの値を 1 つ書く（`release: human_only`）か、`enter` と `decide` の 2 つの鍵を書く（`release: { enter: always_ask, decide: human_only }`）。値 1 つの書き方は `decide` の省略形。`enter` は、その段階に入るのを誰が決めるかを表す。`enter` を書けるのは `assign`・`check`・`audit`・`release`・`retro` と独自の段階で、`plan` と `work` には書けず、書くと `dg workflow validate` が指摘する。

v1.10.0 までの dg は `enter` を知らず、`enter` のある `workflow.yaml` を誤りとして拒み、Workflow を使えない。このため `dg init` と `dg workflow show` の `definition` は、既定と違う `enter` だけを書き、`enter` が既定のままのボードはその版でも読める。`enter` を書く前に、そのボードを読むすべての `dg` を更新する。

`enter` が `anyone` でない段階には、入る関所がある。`dg flow next` は段階の手順より先に入る関所を返し、エージェントは値が許すときだけ `dg checkpoint <段階> --enter` で通る（人が承認した後か、値が `ask_unless_auto` で人が `--auto` で始めた流れのとき）。人が断ると流れはそこで止まる。段階は飛ばさず、始め直した流れは同じ関所に戻る。通った記録は Iteration に残り、Iteration を再開するまで聞き直さない。段階ごとの今の値は `dg workflow show` が出す。

`states` は 5 つの Status の表示名で、Status は増やせず、減らせない。`governance` は、チケットの削除（`delete`）、チームの設定の変更（`config`）、ほかの人の担当と claim の変更（`reassign`）、Epic を閉じる・再開する（`epic`）、起票（`create`）、ラベルの語彙の変更（`labels`）を誰が行えるかを決める。

`requires` に書ける事実は、`deps_done`（依存するチケットが done）、`branch_exists`、`branch_pushed`、`branch_merged`、`pr_open`、`pr_draft`、`pr_merged`。`!pr_draft` のように前に `!` を付けると、その事実が偽であることを求める。

列が `wip` を超えると、dg は警告して先の列のチケットを進める手を先に返すが、着手は拒まない。

### 値の意味

`decide` と、`exceptions`・`flow`・`governance` の値は、図 3 のどれかをとる。

**図 3.** 値と `--auto`

![値ごとのエージェントの振る舞い。anyone は聞かずに行う。ask_unless_auto は先に人に聞き、--auto で始めた流れでは聞かずに行う。always_ask は --auto でも先に人に聞く。human_only は拒否され、人が打つコマンドを示す。人は agent_only 以外のどの値でも行え、agent_only では人に --override が要り、エージェントは行える](images/workflow-values.ja.svg)

エージェントが人の承認を得て行うと、dg は承認者を記録する（`dg history` で見られる）。`dg sync` が Git の事実から行う動きはエージェントの側に数える。満たさない `requires` は、人が `--override "<理由>"` で越えられる。

既定は操作の重さで決まる。エージェントは、取り消しやすい動きを自分で行う。頼んだ作業の中の判断は先に人に聞き、`--auto` なら聞かずに進める（チケットを進める指示と、そのチケットを含む Plan の承認は、着手の承認に数える）。取り消しにくいことや、何を作り何をリリースするかを決めること（起票・割り当て・リリース・チームの設定の変更など）は、いつも先に聞く。取り消せないこと（チケットの削除など）だけは人が行う。項目ごとの値と既定は `dg workflow show` が出す（下の節）。

### Core の固定

次の操作は Core が固定し、`workflow.yaml` では緩められない：Workflow 自体の変更（`dg workflow set`）にはいつも人の承認が要る。フックを外す・このクローンから deguboard を外す（`dg uninstall`）・チケットの段を下げる操作は人だけが行える。品質ゲートを満たさないマージ（PR のマージと、PR を使わない形（`review.mode: local`）での `dg merge` による作業ブランチのマージ）にはいつも人の承認が要る。作業中（`in_progress`・`review`）のチケットは active な Iteration に入っていなければならない。`claim` と `ticket move` は、チケットの Iteration が planned でほかに active がなければ、その Iteration を開始して通る。ほかの Iteration が active のとき、またはチケットの Iteration が閉じているときは拒まれ（`REJECTED`）、作業中のチケットを active でない Iteration に入れる `iteration add`・`ticket update --iteration` も拒まれる。`--override` でも越えられない。出口は `dg ticket claim --help` と `dg ticket move --help` にある。

### 見る・変える

- **見る**：`dg workflow show` が値ごとに既定と変えたかどうかを出し、その `moves` が Status の動きごとに人とエージェントにとっての意味を出す。設定画面の Workflow タブも同じ行を出し（読むだけ）、行からエージェントに頼める
- **変える**：`/dgconfig` に「flow.release は何をする？」「Iteration を閉じるのは自分だけにしたい」のように頼む。エージェントは変わる値ごとに前 → 後を示し、承認したときだけ `dg workflow set` で書く。Skill を使わないときは、`dg --json workflow show` の `definition` をファイルに書き、値を変えて `dg workflow set --file <ファイル>` を打つ。データのブランチの `workflow.yaml` を直接編集しない
- **検査する**：`dg workflow validate` がファイルの誤りを指摘する。誤りのある Workflow は使わない

項目ごとの意味は `dg workflow show --help`、独自の段階は `dg flow next --help` にある。

## 同期の競合を解く

同じチケットの同じ項目を二人が違う値に変えると、同期は push の前で止まり、通知に競合した項目の remote と local の値が並ぶ。

- 通知の「remote を採る」か「local を採る」を押すと、競合した項目だけがその側の値になる（ほかの変更は残る）。ターミナルでは `dg sync --resolve remote` か `dg sync --resolve local`
- 解くまで、push と、起票・claim のようにすぐ push する書き込みは待つ
- `config.yaml` や Workflow（`workflow.yaml`）の競合にはボタンが出ない。`dg sync` の警告にある手順で、人が手で解く

エージェント向けの手順は `dg guide overview` の「When sync stops」、細部は `dg sync --help`。

## データを別のリポジトリに置く

カンバンのデータ（`deguboard` ブランチ）は、既定ではコードと同じリモートに fetch・push する。コードとは別のリポジトリに置くには、そのリポジトリの URL か、そのリポジトリを指す git のリモートの名前を、config の `git.data_remote` に書く。URL なら、各クローンはホストとパスが同じリモートを使い（同じリポジトリの https の URL と ssh の URL は同じとみなす）、なければ dg が `deguboard-data` の名前で足す。config は認証情報（`user:token@`）を含む URL を拒むので、認証情報は git の credential helper に置く。作業ブランチと PR はコードのリモート（`git.remote`）のままで、クローンの中のデータの置き場所も変わらない。

新しくカンバンを始めるときと、新しいクローンから加わるときは、`dg init` にデータのリポジトリを渡す（リモートの名前か URL。URL なら dg がリモートを足す）。新しいボードは、渡した値を `git.data_remote` に記録する。各クローンがリモートの名前によらずにリポジトリを見つけられるように、URL を渡す。URL が認証情報を含むときは、クローンのリモートには認証情報が残り、config には認証情報を落とした URL が入る。

```sh
dg init --data-remote git@github.com:acme/kanban.git
```

VS Code では、導入のチェックリストのボードの項目で同じことができる。チームのボードが別のリポジトリにあることを選び、リポジトリとブランチを入れて確かめる。ボタンは `--data-remote` と `--data-branch` を付けて `dg init` を実行する。

データのリモートに届かない（ネットワーク・認証・URL のどれかが違う）ときは、`dg init` はボードを作らずに止まる。接続を直してから `dg init` をもう一度実行すると、チームのボードを取り込む。VS Code では、ボードの項目が理由と「もう一度確かめる」ボタンを出す。「チームのボードがないと分かっているなら」の下にある別のボタン（「新しいボードを先に作る（届いたら push）」）は `dg init --new-board` を実行し、先に手元にボードを作って、リモートに届くようになったら push する。リモートにすでにボードがあると、新しいボードは履歴を共有しないので、`dg sync` は `DATA_HISTORY_UNRELATED` で止まる。`--new-board` は、チームにまだボードがないと分かっているときか、別のボードを作ると決めたときだけ使う。「ボードを push するつもりがないなら」の下にあるもう 1 つのボタン（「このマシンだけのボードを作る」）は `dg init --no-data-remote` を実行する（[データを手元だけに置く](#データを手元だけに置く)）。

今あるカンバンを別のリポジトリへ移すときは、人が次の順に行う。

1. `dg sync` を実行し、新しいリポジトリをリモートに足して、データを push する

   ```sh
   dg sync
   git remote add kanban git@github.com:acme/kanban.git
   git push kanban deguboard
   ```

2. config を変えてから同期する。`dg config set` は変更をすぐ元のリモートへ push し、続く `dg sync` が新しいリモートへ push するので、両方に変更が入る

   ```sh
   dg config set git.data_remote git@github.com:acme/kanban.git
   dg sync
   ```

3. ほかのクローンは `dg sync` を実行する。config の変更を取り込んだ最初のコマンドは、push せずに止まってもう一度の実行を求め、それ以降そのクローンは、新しいリポジトリを指す手元のリモートか、dg が足すリモートを使う（`deguboard-data`。その名前が前の URL で dg が足したリモートなら、それを残して `deguboard-data-2` で足す）。VS Code でカンバンを開いているクローンは、変更を先に自動で取り込んでいることがあり、そのときは次のコマンドが止まらずに新しいリモートを使う。`deguboard-data` が別の URL のリモートで、dg が足したものでなければ、dg は止まり、別の名前で足す方法を示す。`deguboard-data`（か番号を付けた名前）のリモートは、`git.data_remote` か `dg init --data-remote` でデータの URL を渡して、そのリモートがデータのリポジトリを指している間に dg が一度使えば、自分で足したものでも、前の版の dg が印を付けずに足したものでも、dg が足したものとして扱う。その後で URL を変えると、dg は止まらずにそれを残して次の番号の名前で足す。dg が止まるのは、`git.data_remote` か `dg init --data-remote` でデータの URL を渡して、そのリモートがデータのリポジトリを指している間に dg が一度も使っていないときだけ。`git.data_remote` に URL でなくリモートの名前を書くなら、各クローンでその名前のリモートを足す（`git remote add kanban <URL>`）。足していないクローンは止まり、そのコマンドを示す。そのクローンだけ別のリモートを使うなら、`dg config set git.data_remote <名前か URL> --local` を実行する
4. すべてのクローンが移ってから、元のリモートのブランチを消す。移っていないクローンは元のリモートへデータを push し直すので、最後に行う

   ```sh
   git push origin --delete deguboard
   ```

カンバンのデータのブランチが `deguboard` でないとき（[1 つのリポジトリに複数のカンバンを置く](#1-つのリポジトリに複数のカンバンを置く)）は、1 で `git push kanban deguboard:<データのブランチ>` と push し、4 で `<データのブランチ>` を消す。

## データを手元だけに置く

コードにリモートがあっても、カンバンのデータをどのリモートにも置かないなら、`git.data_remote` を `none` にする。dg はデータのブランチを fetch も push もしなくなり、起票・claim・Iteration の開始は、リモートのないリポジトリと同じく、手元にコミットして成功する。作業ブランチと PR はコードのリモート（`git.remote`）のまま。公開リポジトリにチケットやエージェントの Run の記録を出したくないときと、チームでボードを共有する前に 1 人で試すときに使う。

```sh
dg init --no-data-remote
```

`dg init --no-data-remote` は、リモートに届くかを確かめない。手元にボードを作り、config に `git.data_remote: none` を記録する。

VS Code では、導入のチェックリストのボードの項目で同じことができる。リモートにボードがないときは、ボードの置き場所を選ばせる。はじめは「チームで共有する（リモートへ push）」が選ばれていて、ボタン（「新しいボードを作る」）は `dg init` を実行する。「このマシンだけに置く（push しない）」を選ぶと、ボタン（「このマシンだけのボードを作る」）は `dg init --no-data-remote` を実行する。リモートのないリポジトリでは、同じ項目が、あとでリモートを足したらボードも push するか（はじめに選ばれている）、このマシンだけに置くかを選ばせる。導入のあと、`git.data_remote` が `none` の間は、カンバンの上に「このマシンだけ」の印が出る。開くと、ボードを共有するコマンドが読める。

- `none` は 1 人が 1 台で使うときのもの。データは共有もバックアップもされず、claim はほかのマシンの人が同じチケットを claim するのを止めない。チームで共有しつつ公開しないなら、`none` にせず、`git.data_remote` で非公開のリポジトリを指す（[データを別のリポジトリに置く](#データを別のリポジトリに置く)）
- dg はデータを push しないが、git は push できる。手元のデータのブランチの名前は `deguboard` なので、`git push --all` と `git push --mirror` はそれをリモートへ送る。このリポジトリでは使わない
- 後で共有に戻すと、履歴が丸ごと push される。`git.data_remote` を空（コードのリモート）か、リモートの名前かデータのリポジトリの URL に戻して `dg sync` を実行すると、それまでにコミットしたすべてがそのリモートへ送られる。手元だけに置いていた間の Run の記録も含まれる

  ```sh
  dg config set git.data_remote ""
  dg sync
  ```

- リモートにチームのボードがあるのに `none` で始めると、`--new-board` と同じく別のボードができる。2 つは履歴を共有しないので、後で共有に戻すと `dg sync` は `DATA_HISTORY_UNRELATED` で止まる
- `none` にしても、すでにリモートにあるデータのブランチは消えない。そういうボードでは、チームの値を変える `dg config set git.data_remote none` を dg が拒む（すべてのクローンが黙って同期をやめてしまうため）。1 つのクローンだけ離れるなら `dg config set git.data_remote none --local` を実行する。dg は、そのクローンの claim がほかの人を排他しなくなることを警告する。戻るときは `dg config unset git.data_remote --local` と `dg sync` を実行する。リモートのブランチを消すのは人が行う（`git push origin --delete deguboard`）

## 1 つのリポジトリに複数のカンバンを置く

カンバン専用のリポジトリ 1 つに、複数のコードのリポジトリのカンバンを並べられる。リポジトリごとに `git.data_branch` でデータのブランチを分け（`deguboard-<名前>` を勧める）、各クローンは自分のブランチだけを fetch・push する。カンバンはリポジトリごとに分かれ、番号・依存・Iteration・Epic はリポジトリをまたがない。

```sh
# webapp のリポジトリで
dg init --data-remote git@github.com:acme/kanban.git --data-branch deguboard-webapp
# api のリポジトリで
dg init --data-remote git@github.com:acme/kanban.git --data-branch deguboard-api
```

- 新しいクローンも、同じ `--data-remote` と `--data-branch` で `dg init` する。ブランチ名は config の `git.data_branch` に入るが、config はデータの中にあるので、最初の init には渡す
- ブランチ名に `/` は使えない。`deguboard/webapp` は拒まれ、`deguboard-webapp` を勧められる
- データのリモートかデータのブランチが、ほかのカンバンのブランチを指したとき（共通の履歴がなく、両方がデータを持つ）は、`dg sync` と書き込みは取り込む前に `DATA_HISTORY_UNRELATED` で止まる。このカンバンに自分のブランチを与える：`dg init --data-branch <ブランチ>`（たとえば `deguboard-<リポジトリ>`）、`dg sync`、`dg config set git.data_branch <ブランチ>` の順に実行する
- 見る権限はリポジトリ単位でしか分けられない。専用のリポジトリを読める人は、そこのどのカンバンも読める。一部の人にだけ見せるカンバンは、別のリポジトリに置く
- 今あるカンバンのデータのブランチ名を変えるときは、前の節の手順を同じリモートで行う。1 で `git push <データのリモート> deguboard:<新しい名前>`、2 で `dg config set git.data_branch <新しい名前>` と `dg sync` を実行し、4 で元のブランチを消す。共有のリポジトリへ新しい名前で移すときは、先にブランチ名を変えてから、リポジトリへ移す（1 つずつ移す）。両方を一度に変えると、次のコマンドが新しいリポジトリの元のブランチ名へ push し、そこがほかのカンバンのブランチのこともある

## 振り返りの観点と指標

`/dgretro` は、閉じた Iteration をチームの観点で振り返る。観点はチームの `config.yaml` の `retro.perspectives` に置く。既定の観点は 8 つで、Scale（規模、`scale`）・Outcome（成果、`outcome`）・Review effectiveness（見直しの効き目、`review`）・Spec quality（仕様の質、`spec`）・Slicing（分け方、`slicing`）・Agent stability（エージェントの安定、`stability`）・Cost（コスト、`cost`）・Improvement tracking（改善の追跡、`improvement`）。規模は Iteration の大きさ（トークン・チケット数と変更行・リードタイム・ラベルごとの内訳）を置く観点で、良い向きのない数字なので評価せず、ほかの評価を読む前提にする。最初はどの観点にも指標はない。

- **指標とは**：dg が計算する式ではなく、数え方の文と、数の出どころのコマンドの組。振り返りのたびに、エージェントが定義を読んでコマンドを実行し、対象の Iteration と直近の回の値を計算して傾向を出す。値は保存しない
- **評価**：指標は評価の基準（良い向き higher / lower と、A と B の境目）を持てる。基準のある指標は、エージェントが値を A / B / C で出す。基準のない指標は評価せず、値だけを出す。観点の評価はその観点の指標で一番悪い段階で、「参考」の印の付いた評価（分母が 5 未満の値と、後の回に増えうる値の評価）は入れない。基準は `dg retro metric --better <higher|lower> --grade-a <n> --grade-b <n>` で書く
- **指標の決め方**：指標のない観点には、エージェントが dg の持つ推薦の指標を参照して指標を提案する。記録するのは人が承認したものだけ。採用した指標も振り返りのたびに直近の回の値で見直し、役に立たない指標は外すか差し替える案を出す。反映するのは人が承認した案だけで、`dg retro remove` と `dg retro metric` で反映する。トークンを数える指標は、`metrics.read_transcripts` を false にすると空になる（[トークンを数える](#トークンを数える)）
- **変える**：`dg retro perspective` で観点を足すか名前・問いを変え、`dg retro metric` で承認した指標を記録し、`dg retro remove` で指標か観点ごと消す。`dg config unset retro.perspectives` で既定の観点に戻る。`dg config set` と設定画面では書けない
- **後から足された既定の観点**：チームの一覧は既定の観点を置き換えるので、すでに `retro.perspectives` を持つボードには、後から足された既定の観点（規模）が入らない。振り返りのときにエージェントが足すことを提案し、人が承認したら `dg retro perspective scale --name <name> --question <question>` で足す
- **見る**：`dg config show` か、設定画面（読むだけ）

推薦の指標とその定義は `dg guide retro` に、コマンドの引数は `dg retro --help` にある。

## ラベルの軸と語彙

ラベルは、チームが軸を決めるまでは自由な文字列。軸は、チケットのラベルが従う見方で、`area`（触る部分）や `kind`（変更の種類）のように決める。語彙は、軸ごとのラベルの一覧で、ラベルごとに説明を持つ。どちらも使わなくてよく、軸のないカンバンは今までどおりに動く。

- **軸**：チームの `config.yaml` の `labels.axes` に置き、個人の上書きはない。`dg label axis set <名前> --description "<説明>"` で軸を足すか説明を変え、`dg label axis remove <名前>` で語彙の残っていない軸を消す。`dg label axis list --candidates` が dg の持つ候補を出す。`/dgcheck` は、軸を決めていないカンバンに一度だけ軸を勧める。使わないと決めたことは `dg label axis remove --all` で残す。`dg config set` と設定画面では書けない
- **語彙**：データのブランチの `labels.yaml` に置くので、2 台で同時に足したラベルは競合せずにマージされる。`dg label add <名前> --axis <軸> --description "<説明>"` でラベルを足し、`dg label update <名前> --description "<説明>"` で説明を変え、`dg label remove <名前>` でどのチケットにも付いていないラベルを消す
- **統合と改名**：`dg label merge <元>... <行き先>` で、ラベルを最後の名前にまとめ、元の名前を持つチケットを done・abandoned も含めてすべて、1 回の書き込みで書き換える。最後の名前が新しければ `--axis` と `--description` で作るので、改名は新しい名前への統合として行う。元の名前は統合の記録として `labels.yaml` に残る（`dg label list --merged`）
- **名前**：名前は小文字にそろえ、1 つの軸だけに属し、日本語など ASCII のほかの文字も使える。`create`・`import`・`update` がチケットに書くラベルと、`dg ticket list --label` と画面が絞る名前も、軸のないボードを含めて小文字にそろえる（`UI` は `ui` になる）。前に大文字で書いたラベルは書き直されるまで残り、絞り込み・`dg label merge`・`dg label remove`・`dg label list` の件数は、それも同じ名前として扱う。手順が付ける名前（`audit` と、`audit-`・`retro-`・`release-` で始まる名前）は語彙にしない。拒む名前は `dg label add --help` にある
- **統合済みの名前**：`create`・`import`・`update` が統合済みの名前を書くときと、`dg ticket list --label` と画面がそれで絞るときは、統合先の名前に読み替えて警告を返す
- **画面**：チケットの詳細のラベルの欄は、語彙を軸ごとに説明を添えて選ばせ、ラベルの絞り込みも候補を同じように軸ごとに分ける。語彙がある間は、行は語彙のラベルを軸の色で出し、語彙にない名前に印を付ける。手順が付けるラベルはいつも淡く出す
- **ずれ**：軸を使う間は、`dg lint` がチケットのラベルと語彙のずれを指摘する。語彙にない名前・使われない語彙・統合済みの名前などで、項目の一覧は `dg lint --help` にある
- **誰が変えられるか**：軸の変更は Workflow の `governance.config`、語彙の変更は `governance.labels` で判定する（[Workflow](#workflow)）
- **見る**：`dg label list` が語彙を軸ごとに、ラベルごとのチケットの数を添えて出す。`--undefined` で、チケットに付いているが語彙にない名前も出す。設定画面は軸を出す（読むだけ）

引数と拒むものは `dg label --help` と各コマンドのヘルプにある。

## トークンを数える

Run のいくつかの値は、エージェントの会話記録から数えます。deguboard は Run を閉じるときに、既定で会話記録を読みます。記録するのは数とモデル名だけで、会話の中身は記録しません。会話記録を読まないときは、次の値は空のままです。

| 値                                         | 会話記録から取れるエージェント  |
| ------------------------------------------ | ------------------------------- |
| 使用量（トークン）とモデル                 | Claude Code・Codex・Copilot CLI |
| ツールの回数（失敗した呼び出しの数を含む） | Claude Code                     |
| 親の依頼を待った秒数                       | Claude Code                     |
| 検査とテストを前景で回した秒数             | Claude Code                     |

チームで会話記録を読むのを止めるには次のとおりにします。

```sh
dg config set metrics.read_transcripts false
```

設定はチームで共有されます。自分のマシンだけ止めるときは `DEGUBOARD_NO_TRANSCRIPTS=1` を設定します。

検査とテストに数えるのは `actions.test`・`actions.light_test`・`actions.pre_review_test`・`dg gate --only check` です。ほかのコマンドも数えるには、`metrics.check_commands` にカンマで区切って並べます（例：`dg config set metrics.check_commands "mise run test"`）。コマンドの見分け方は `metrics.check_commands` の説明（`dg config show`）にあります。値は `dg metrics show` が集計します。

この秒数は、Run の間に回した検査のすべての回を足したものなので、検査が重くなったのか、回す回数が増えたのかを分けられません。そのために、チケットは `full_check` も持ちます。品質ゲート（`dg pr ready`・`dg pr merge`・`dg ready`・`dg merge`）が `actions.test` を実際に回して通った、最後の 1 回の秒数・コミット・時刻です。会話記録を読まずに記録してチームで共有し、`dg ticket show` と `dg ticket list` が返します。落ちた回、同じコミットの覚えた結果を使った回、ほかの検査は記録を変えません。値は、回したマシンと、同時に回っていたほかの処理にも左右されます（`dg ticket show --help`）。

## 承認待ちの通知

承認待ちの Plan と review のチケットがあると、サイドバーのタイトルに件数が出て（「DEGUBOARD: 承認待ち 3」）、増えたときは通知が出る。通知の「開く」で詳細が開く。

承認待ちの通知は設定画面（歯車）の「通知」で切れる（件数の表示は残る）。欄は今効いている値を出し、直すとチームの設定に書く。チームの設定のまま自分だけ切るときは、その行の「自分だけ変える」で開いた欄の値を変える（値を変えるまで書かない）か、`--local` で上書きを始める。

```sh
dg config set notify.approvals false --local
```

上書きした項目は、設定画面で「自分」の印が付き、横にチームの値が出る。欄を直すと自分の値に書き、「チームの値を変える」は自分の値を効かせたままチームの値を直し、「外す」で上書きを外すとチームの値に戻る。上書きしている項目だけを見るには、検索欄の横の絞り込みで「自分で変えている」を選ぶ。

## リモートの更新を取り込む

VS Code でカンバンを開いている間、dg は間を空けてリモートを fetch する。リモートの更新が fast-forward だけで取り込めるときは、確かめずに取り込んで画面を読み直す。未 push のコミット・未コミットの変更・途中の rebase・dg の外の変更があるときは取り込まないので、同期のボタンを押す。人の同期が要る間は、サイドバーのタイトル行の同期のボタンに点が付き、ツールチップに件数が出る。未 push のコミットがある間（「同期（未 push 1 / 未取り込み 2）」）と、dg が取り込めずにリモートの更新が残っている間（「同期（未取り込み 2・自動では取り込めません）」）である。Activity Bar のアイコンの数字は、未 push のコミットと未取り込みのリモートの更新の合計を示す。

## 導入のチェックリスト

導入のチェックリストの項目が欠けている間は、サイドバーのタイトル行の左端のセットアップのアイコンに点が付き、ツールチップに欠けている件数が出る（「セットアップ（2 件が欠けています）」）。

Skill と hooks を入れると、その行に、Walkthrough の[エージェントへの指示を書く](#エージェントへの指示を書く)ステップを開く案内が 1 行出る。案内だけで、チェックリストは `CLAUDE.md`・`AGENTS.md` を確かめず、欠けている項目に数えない。

## Windows で使う（WSL）

deguboard は Windows では直接動かず、WSL（Windows Subsystem for Linux）の中で使います。

1. WSL の中に git・Claude Code・GitHub CLI（`gh`）を入れ、WSL の中で `gh auth login` を行います。
2. リポジトリは `/mnt/c` ではなく WSL のホームの下（例: `~/work/your-repo`）に clone します。`/mnt/c` のファイルは Windows 側を経由するため遅く、ファイルの権限や改行コードが変わることがあります。
3. VS Code に **WSL** 拡張（旧名 Remote - WSL）を入れ、WSL 側のフォルダ（例: `~` の下）を開き直します。
4. 導入のチェックリストに従い、そこからカンバンを使います。git・Claude Code・`gh` は Windows からでなく WSL の中で動かします。Windows 側の git がカンバンのブランチをマージすると、dg のマージドライバを起動できず、マージが競合になります。

## チケットへ移動する

コマンドパレットの「deguboard: チケットへ移動」（Go to Ticket）か `Ctrl+K Ctrl+Alt+G`（macOS は `⌘K ⌘⌥G`）で、チケット・Iteration・Epic・Plan を ID かタイトルで絞り込んで詳細を開く。

## CLI で使う

画面と同じ操作をターミナルの `dg` でも行える。コマンドパレットの「dg コマンドを入れる」（Install dg command）が `~/.local/bin/dg` を張る（PATH に `~/.local/bin` がなければ足す）。

```sh
dg ticket create "ログインの検証" --summary "入力の検査" --acceptance "空のとき拒否する"
dg ticket list                # --json で機械向け
dg --help                     # コマンドの一覧
```

Skill を入れていないエージェントには、`dg ask --format text` で作った文章を貼って頼める。

## エージェントへの指示を書く

dg はエージェントへの指示（`CLAUDE.md`・`AGENTS.md`）を書かず、変えもしない。Skill と `dg guide` が作業をカンバンに載せるのは、頼みごとがそれらを通るときだけで、「このバグを直して」のようにどの Skill にも当たらない頼みは、claim もチケットもなしにそのまま進む。エージェントへの指示に数行足すと、そうした作業もカンバンに載る。

```markdown
## チケット

- チケットは `dg` で読み書きする。`.git/deguboard/` を直接編集しない
- 作業は `dg ticket claim <id>` から始め、PR の本文にチケットの ID（`t12` など）を書く
- リポジトリのファイルを変えるのはチケットを通してだけにする。合うチケットがあれば claim し、なければ先に起票（`dg ticket create`。Workflow が人の承認を求めるときは人の承認を得てから）してから claim して、ファイルを変える
- PR の要らない作業（チケットのデータの変更など）は `dg ticket claim <id> --without-branch` で claim する
- dg が操作を拒否したら（`TRANSITION_REJECTED` や `REJECTED`）、人に実行か出口の選択を頼む
- リリース：<リリースの手順>
```

- エージェントの PATH に `dg` がないときは、呼び方も書く。たとえば `~/.local/share/deguboard/dg`（拡張が入れるランチャー）か、[CLI で使う](#cli-で使う)の「dg コマンドを入れる」
- `dg guide release` の手順は、リポジトリの規約（エージェントへの指示・README・開発の文書）からリリースの手順をエージェントに探させる。見つからなければ、エージェントは手順を推し量らず、リリースなしで Iteration を閉じるかを人に尋ねる

dg の手順（計画・実装・見直し・マージの進め方）は、エージェントへの指示に写さない。`dg guide` はエージェントへの指示に写したものを読まず、guide は dg に同梱されるので、写しは dg を更新すると古くなる。リポジトリに合わせて手順を変えるときは、見出しのない文書を書き、そのパスを `guide.notes.<topic>`（たとえば `guide.notes.work`）に設定する。dg はそれを `dg guide <topic>` の題の直後に差し込む。検査のコマンドは `actions.test` と `actions.light_test` に置く。値は `dg config show` で見て、`/dgconfig` で変える。

## 他のエージェントで使う

dg のフックは、エージェントの協力なしに Run を記録し、データとマージを守る。フックが届くのは今は Claude Code だけなので、ほかのエージェントでは次の違いがある。フックがセッションに届いているかは、リポジトリで `dg hooks check` を実行して確かめる。このコマンドは、Claude Code の設定にフックがあるかを確かめ、各フックの dg コマンドを `--version` で実行して動くかを確かめ、dg が受け取ったフックの記録を調べる。フックのないエージェントでは届いていないと警告するだけになる（入れ直したあとにも回せる）。

フックが届かないエージェントでは、次のとおりになる。

- Run は、チケットの操作（`ticket claim` が実装の Run を、もう一度の claim が手直しの Run を開く）とエージェント自身の `dg run` の呼び出しでしか残らない。Run は、その step を終えた事実が出たときに閉じる。サブエージェントの Run は残らないので、親のエージェントが実装と手直しを自分で行ってよい（guide の手順がそう案内する）
- 直接の書き換えと、dg を経由しない PR の ready・マージを止めるガードが効かない。`.git/deguboard/` の直接の書き換えや、`dg pr merge` を経由しない `gh pr merge` を止めるものがなく、応答の終わりに dg の外の変更を知らせない
- トークン数は、会話記録を読めるエージェント（今は Claude Code・Codex・Copilot CLI）だけで集計される（[トークンを数える](#トークンを数える)）
- 見直し役を起動できないエージェントは、PR の見直しを人に頼み、PR の本文に見直していないと書く

## Claude Desktop から使う（MCP）

`dg mcp` は stdio の MCP サーバーで、`dg` のコマンドをツールとして出す。`claude_desktop_config.json` の `command` に、拡張が入れる起動ファイル `~/.local/share/deguboard/dg` の絶対パスを書き（JSON は `~` を展開しないので、macOS は `/Users/<you>/...`、Linux は `/home/<you>/...`）、引数に `-C <対象のリポジトリ>` と `mcp` を渡す。Claude Code は Bash で `dg` を呼べるので、登録は要らない。

```json
{
  "mcpServers": {
    "deguboard": {
      "command": "/Users/<you>/.local/share/deguboard/dg",
      "args": ["-C", "/path/to/repo", "mcp"]
    }
  }
}
```

## 書き込む場所と実行するコマンド

ボードのデータは `.git/deguboard/` に置く。拡張は起動のたびに、`.git` の外へ次の 2 つだけを書く。

- ターミナルとフックが呼ぶ `dg` の起動ファイルと、同梱の `dg` を指す `current`。`~/.local/share/deguboard/` に置く
- リポジトリの `.claude/skills/` と `~/.claude/skills/` に入れてある dg の Skill（`dg*`）。古い版の `dg` が書いたものだけを書き換える。新しい版の `dg` が書いた Skill は上書きせず、手で直した Skill は残して警告を出す

入れていない Skill は自分からは入れない。dg の Skill を入れてある置き場所に足りない同梱の Skill があれば、通知で知らせる。

- **入れる** を選ぶと入れる。リポジトリに入れたときは、`dg skill install` と同じく、入れた Skill ごとの行を `.claude/.gitignore` に足す（コミットする）
- **今後は表示しない** を選ぶと、その Skill は知らせない

`~/.local/bin/dg` は「dg コマンドを入れる」でだけ書き、「dg コマンドを外す」で外す。

拡張が自分で起動するコマンドは `git`・`gh`・`dg --version` だけで、信頼したフォルダーでだけ動く。ほかのコマンドと文はターミナルに入れ、人がボタンを押したときだけ入れる。

- 導入のチェックリストのボタンは、deguboard のターミナルにコマンドを入れて Enter で実行する。`git init`・`dg init`・チェックリストが示す `dg skill install` と `dg hooks install`・`dg uninstall`（`dg uninstall --personal`）。入れる行は先にフォルダーへ移り（`cd`）、コマンドを `&&` でつなぎ、失敗したところで止まる。`dg` は PATH からではなく起動ファイルの絶対パスで呼ぶ。このターミナルは、これらのボタンを押したときだけ開く
- 行や見出しの **エージェントに頼む** から送ると、依頼文（`dg ask` と同じ依頼文）を、選んだ開いているターミナルに入れる。Enter は押さない。複数行の依頼文はクリップボードを通して貼り付け、クリップボードは後で元に戻す。ターミナルもエージェントも起動しない

Skill は `dg guide` を読ませる文面だけ。フックは `dg hook <イベント>` を呼ぶだけで、Run を記録し、`dg` を通さない PR の ready・マージとデータへの書き込みを拒む。Skill は `dg skill install --dry-run`、フックは `dg hooks install --dry-run` で中身を見られる。dg の Skill は `dg skill uninstall` で外せる（自分の Skill と `.claude/.gitignore` は残る）。deguboard をすべて外すときは[アンインストール](#アンインストール)を見る。

## アンインストール

やめ方は 3 つある。このマシンで止める、1 つのクローンから外す、チームでやめる。リモートのボードのデータに触れるのは最後だけなので、クローンから外した後は `dg init` でボードを取り込み直せる（このマシンで止めた後は、先に拡張を入れ直す）。

VS Code 拡張は最後に消す。フックとマージドライバは、拡張が入れる起動ファイル（`~/.local/share/deguboard/dg`）を通して `dg` を絶対パスで呼ぶ。拡張を先に消すと、フックが毎回失敗し、それを外す `dg hooks uninstall` も動かなくなる。外すには Claude Code の設定を手で直すしかなくなる。

### このマシンで止める

消すもの：各クローンの中のもの（次の節）、`~/.claude/settings.json` の dg のフック、`~/.claude/skills` の dg の Skill、拡張と起動ファイル。

1. deguboard を使ったクローンごとに、次の節のとおりに外す。最後のクローンでは `dg uninstall --personal` を実行し、このマシンのどのリポジトリでも使う個人のフックと Skill も外す。クローンをもう外した後なら、代わりに `dg hooks uninstall --personal` と `dg skill uninstall --personal` を実行する
2. VS Code 拡張を消す。起動ファイル・その `current`・`~/.local/bin/dg` のリンクが、その拡張の `dg` を指していれば、それらも片付く。ほかの版やほかのエディタの拡張が使う起動ファイルは残る

### このクローンから外す

消すもの：`.claude/settings.local.json` の dg のフック、`.claude/skills` の dg の Skill（手で直した Skill は残る）、ボードの worktree（`.git/deguboard`）、手元のデータのブランチ、git config のマージドライバ（`merge.deguboard`）、`.git/deguboard-local`（個人の設定・会話記録・キャッシュ）。残すもの：リモートのデータのブランチ、データのリモート、コミットした `.claude/.gitignore`、`.claude/settings.json` の dg のフック。

リポジトリの最上位で次を実行する。`dg uninstall` を実行できるのは人だけで、エージェントは `--dry-run` だけを実行できる。

```sh
dg sync
dg uninstall --dry-run
dg uninstall
```

- `--dry-run` は、消すもの、残すもの（それぞれを手で消すコマンドつき）、止める理由を出す
- このクローンにしかないもの（送っていないデータ、dg の外でしたデータの変更や dg がコミットしていない変更、進行中か review のチケットの worktree）があるとき、rebase の途中のとき、データを読めないときは、何も消さずに止まる。`--dry-run` は理由ごとに次にすること（`dg sync`・`dg adopt`・`dg commit` など）を出すので、それをしてから実行し直す。`--force` を付けると消し、それらは失われる

VS Code では、Setup のチェックリスト（サイドバーのタイトル行のチェックリストのアイコン）の末尾の **アンインストール** の節を開くか、コマンドパレットの「deguboard: このリポジトリからアンインストール」を実行する。

1. **このリポジトリだけ** か、**個人の Skill とフックも**（`--personal` と同じ）を選ぶ
2. `dg uninstall --dry-run` の結果の **消すもの** と **残すもの** を確かめる。止める理由がある間はボタンを押せない。**同期する** でデータを送る
3. **外す…** を押し、続けて **外す** を押す。deguboard のターミナルで `dg uninstall`（か `dg uninstall --personal`）が動く

外し終わると、画面は始めるときのチェックリストに戻り、拡張は最後に消すことを知らせる。

### チームでやめる

1. フックを共有の設定に入れていたなら、1 人が `dg hooks uninstall --shared` で外し、`.claude/settings.json` をコミットする。これを先にする。そのフックが残ったまま拡張を消した人は、フックが失敗するようになる
2. 全員が、[このクローンから外す](#このクローンから外す)のとおりにクローンから外す
3. `.claude/.gitignore` から dg の行を消してコミットする
4. リモートのデータのブランチをどうするか決める。残すことを勧める。チケット・Plan・Run の履歴があり、dg がなくても読める（たとえば `git show origin/deguboard:tickets/t1.md`）。消すと戻せない。消すときは次を実行する

   ```sh
   git push origin --delete deguboard
   ```

   データを別のリポジトリに置いていたなら、そのリモートとデータのブランチを使う（たとえば `git push deguboard-data --delete deguboard`）。

5. dg がデータ用のリモートを足していたなら、クローンごとに外す。dg は、`git.data_remote` が URL のときと `dg init --data-remote` に URL を渡したときに、そのリポジトリを指すリモートがクローンになければ `deguboard-data` を足し、チームの URL を変えた後は番号を付けた名前（`deguboard-data-2` 以降）で足す。それらの名前で自分で足したリモートも、`git.data_remote` か `dg init --data-remote` でデータの URL を渡して、データのリポジトリを指している間に dg が一度使えば、dg が足したものとして扱う。クローンに残るものは、そのリモートも含めて `dg uninstall` が挙げる。それぞれ `git remote remove <名前>` で外す

   ```sh
   git remote remove deguboard-data
   ```
