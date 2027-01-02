# 使い方の細部

[English](usage.md) | 日本語

[README](../README.ja.md) の「使い方」に収めない、人がする操作をまとめる。コマンドの細部は `dg <コマンド> --help`、エージェントの手順は `dg guide <topic>`、約束は [requirements.md](requirements.md) が正本で、ここには写さない。

## Skill 一覧

Skill は Claude Code 向けです。普通の言葉で頼むか、コマンドを打ちます。コマンドの列は例で、引数は Skill の `argument-hint` と `dg guide <topic>` にあります。Skill を入れていないエージェントには、**エージェントに頼む** の文章の形を使います。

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
| `dgdone`    | マージ済みのチケットの完了を確かめる。ブランチと worktree は既定で残し、`merge.delete_branch` が true なら消す           | 「t12 はマージした。片付けて」    | `/dgdone t12`           |
| `dgretro`   | 閉じた Iteration を、チームの観点で振り返る                                                                              | 「s3 を振り返って」               | `/dgretro s3`           |
| `dgchange`  | 人が頼んだ変更を一つ行う（直す・閉じる・再開・やめる・取り消す）                                                         | 「s3 を閉じて」                   | `/dgchange s3 閉じて`   |
| `dgdiscuss` | チケット・Epic・Iteration の論点を、人と相談して決める                                                                   | 「t12 を検討して」                | `/dgdiscuss t12`        |
| `dgstatus`  | 進行中のチケットの作業がどこまで進み、止まっていれば理由を教える                                                         | 「t12 はどこまで進んだ？」        | `/dgstatus t12`         |
| `dgexplain` | チケット・Epic・Iteration の中身を、図を入れて人に説明する                                                               | 「t12 を説明して」                | `/dgexplain t12`        |
| `dgconfig`  | 設定と Workflow の項目を説明し、変更は前と後の差の承認を得てから書く                                                     | 「commit.mode って何？」          | `/dgconfig commit.mode` |

## 最後まで任せる

Claude Code で `/dgall s3 --auto` のように Iteration かチケットを渡すと、エージェントが流れの段階（[何を決めるか](#何を決めるか) の図 2）をリリースまで続けて進める。割り当ては、渡したチケットのうちどの Iteration にもないものの Iteration を決めるだけで、Iteration を渡すとその中のチケットを進め、ほかの todo を入れるかは聞かない（入れるには `/dgassign`）。作りたいものの起票はしないので、先に `/dgimport` でチケットにする。

- `--auto` で変わるのは、カンバンの Workflow（`workflow.yaml`）の値が `ask_unless_auto` の判断だけで、エージェントはそれを聞かずに進める。いつも聞く値（`always_ask`）の判断は `--auto` でも止まって聞き、承認の要らない値の判断は `--auto` がなくても聞かずに進める。既定の決め方は[値の意味](#値の意味)にある。人だけが行う操作（`human_only`）もあり、エージェントは承認があっても行えないので、コマンドを示して人を待つ。項目ごとの値は `dg workflow show` が出す（変え方は [Workflow](#workflow)）
- `dg init` が置く Workflow では、`/dgall` は見直し（audit）とリリース（release）に入る前に、入るかを聞き、`--auto` なら聞かずに入る（[何を決めるか](#何を決めるか) の入る関所）。段階ごとの今の値は `dg workflow show` の `flow.<段階>.enter` の行が出す
- 品質ゲートを通った PR のマージに承認が要るとき、エージェントはマージできるようになったらすぐ文章で知らせ、ほかのチケットを続ける。返事で承認すればすぐマージし（承認は PR に残る）、承認がなければマージしない。選択肢で聞くのは、ほかに進めるものがなくなったときだけで、まだ待っている PR についてまとめて聞く。承認が要るかは [Workflow](#workflow) の review → done の境目の値が決める。聞かずにマージするのは、値が承認を求めないときと、値が `ask_unless_auto` で、人が `--auto` で始めた流れのとき。品質ゲートを満たさない PR は、いつも、満たさない条件を示してそれでもマージするかを聞く。承認すれば満たさない条件を越えてマージするが、承認でも越えられない条件は越えられず、その一覧は `dg gate --help` にある
- `dg pr merge` が PR をマージした後と、`dg sync` がマージ済みのチケットを done にしたときに、dg はローカルの base をリモートから取り込んだ先端へ早送りするので、`git pull` は要らない。早送りにならないとき（ローカルの base に未 push のコミットがあるときなど）は何も変えず、手で進めるコマンドを添えて警告する。止めるには `dg config set merge.update_base false` を打つ（自分だけ止めるなら `--local` を付ける）
- 進み具合はカンバンで見られ、計画の帯の Plan の行を押すと依存のグラフが開く
- Claude Code 以外のエージェントには「`dg guide all` を読んで、`--auto` で最後まで進めて」と頼む

## リポジトリ全体を深く見直す

リリースの前の見直し（audit）は、前のリリースからの変更を先に見る。変更によらずリポジトリ全体を見直すには、`/dgaudit --deep` を頼む（「リポジトリ全体を深く見直して」）。普段の観点に加えて、溜まった重複（テストを含む）、役目を終えた機能と設定、リポジトリ自身のコードの安全性を見る。`/dgaudit --deep 安全性だけ` のように言葉を添えると観点を絞れる。Iteration を渡さなければ聞かずに始め、Iteration の見直しには数えない。`/dgaudit s3 --deep` のように渡すと、その Iteration の見直しを兼ねる。`/dgall` からは始めない。見た範囲と見なかった範囲を報告し、使われているか判断できない機能を消す起票は、先に人に聞く。

## 品質ゲートの段

PR を ready にする・マージするときに判定する条件は、チケットの段（`gate`）で変わる。

| 段             | 判定する条件                                              |
| -------------- | --------------------------------------------------------- |
| `high`（既定） | 検査と独立した見直しを含むすべて                          |
| `low`          | 見直しと手直しの回数の上限を除く（検査はする）            |
| `free`         | PR が開いていることだけ（マージのときは衝突しないことも） |

段はチケット詳細か `dg ticket update <id> --gate <段>` で付ける。`/dgall`・`/dgwork` に `--gate-high`・`--gate-low`・`--gate-free` を付けると、対象のチケットの段を指定する（付けなければ各チケットの段のまま）。段を上げるのはその場で反映する。段を下げる（high → low → free）のは人だけができる。エージェントの呼び出しを dg が拒否するので、流れはチケットごとに `dg ticket update <id> --gate <段>` を打つよう人に頼んで待つ。条件の細部は `dg gate --help`。

上の表は、GitHub の PR を使うカンバン（config の `review.mode: pr`。既定）のもの。PR を使わない場合は [PR を使わずに進める](#pr-を使わずに進める)を見る。

## 品質ゲートで回す検証を決める

品質ゲートは、3 つの場面で検証（書式・lint・型・テストなど、リポジトリのコマンドが確かめるもの）を回す。見直しの前（エージェントが push の前に回す `dg gate <id> --only verify`）、PR を ready にする前、マージの前。コマンドには設定で名前を付け、Workflow で場面ごとに名前を指す。

```yaml
# config.yaml：dg config set verify.related mise,run,verify:related
verify:
  related: [mise, run, verify:related]
  fast: [mise, run, verify:fast]
```

```yaml
# workflow.yaml：dg workflow set
verify:
  pre_review: related
  ready: fast
  merge: fast
```

コマンドは引数の配列で、シェルを通さずに回す。Workflow に書けるのは名前だけで、コマンドは書けない。`dg workflow set` は設定にない名前を拒むので、先に設定を書く。`dg config unset` は、場面が指している名前を消すのを拒む。同じ名前を指す場面どうしは、1 つのコミットにつき 1 回の結果を使い回す。上の例では、`dg pr ready` が確かめたコミットで、`dg pr merge` は `fast` を回し直さない。どの場面も指していない名前は、どこでも回らない。

Workflow に書いていない場面は、`verify` より前に書いたカンバンと同じく、設定の `actions.*` で決まる。`actions.test` か、見直しの前は `actions.pre_review_test`、変えたファイルが `actions.light_paths` に入るものだけなら軽い `actions.light_test`。名前を指した場面は、その名前のコマンドだけを回し、軽い検査には替えない。どちらもない場面は、何も回さずにこの条件を通す。`dg gate` の出力での条件の名前は `verify`。前の名前は `check` で、`--only check` も今までどおり使える。細部は `dg gate --help`。

**`verify` を書く前に、すべての `dg` を更新する。** v2.6.0 までの dg は `verify` を読まず、エラーも出さない。`actions.*` のとおりに回し続けるので、`actions.test` が空なら何も回さずに品質ゲートを通し、その dg が書き直した `workflow.yaml` からは `verify` が消える。先に、カンバンで作業する全員の CLI と VS Code 拡張を更新し、それから `verify` を書き、`actions.*` を消すのはその後にする。

## PR を使わずに進める

`review.mode: local` を config に書くと、カンバンは PR を使わず、GitHub と `gh` は要らない。`dg gate` は PR の条件（PR が開いていること・PR の先端）なしで作業ブランチの最新のコミットを判定し、マージの前は、そのコミットが base のブランチに衝突なしでマージできることを手元で確かめる（`free` が判定するのはこれだけ）。`dg pr ready` と `dg pr merge` は拒む（`REJECTED`）。代わりに `dg ready <id>` が同じゲートを判定してチケットを review に進め、`dg merge <id>` が同じゲートと `dg pr merge` と同じ承認で判定して、作業ブランチを手元で base のブランチに squash でマージし、マージの記録（squash のコミット・承認者・承認で越えた条件）をチケットに残して、コードのリモートがあれば base のブランチを push する。その後の `dg sync` がチケットを done に進める。Skill もこの形では同じ道で進める：エージェントは PR を作らずに作業ブランチにコミットし、`dg ready` と `dg merge` で進める。`dg merge` はいつも squash する。`merge.method` が効くのは `dg pr merge` だけ。

## ブランチ戦略を選ぶ

dg のブランチ戦略のモードは 2 つで、`git.branching.mode` で選ぶ。チケットは claim のときに base のブランチを記録する（チケットの指定・Epic・Iteration・`git.base_branch` の順に見る）。`github-flow`（既定）はこれだけ。`feature` は、Epic ごとか Iteration ごと（`git.branching.unit`：`epic` か `iteration`）のチケットを、`e3-login` のような `<ID>-<値>` という名前のブランチに集める（チケットの作業ブランチ `t12-fix-login` と同じ形）：base が書いていなければ、作業ブランチを切る最初の claim がブランチに名前を付け（`--feature-branch <短い英語>`。省くと ID だけの `e3`）、その名前を Epic か Iteration の base に書き、`git.base_branch` からブランチを作る。`dg init --branching <モード>` は、モードの設定を新しいボードの config に書き出す：

| モード                | 書く設定                                                                           | 作業の進み方                                                                                                                                                                 |
| --------------------- | ---------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `github-flow`（既定） | `git.base_branch: main`                                                            | 作業ブランチを `main` から切り、`main` へマージする。`--branching` なしの `dg init` と同じ                                                                                   |
| `feature`             | `git.base_branch: main`・`git.branching.mode: feature`・`git.branching.unit: epic` | 作業ブランチをチケットの Epic の feature ブランチ（`e3-login`）から切り、そこへマージする。`--unit iteration` なら Iteration ごとに 1 本。単位の外のチケットは `main` を使う |

- 表の `main` は `git.base_branch` で、`dg init --base-branch <ブランチ>` で選べる。`--base-branch` を省くと `dg init` は `main` を書く。`main` というブランチが手元のクローンにもコードのリモートにもないときは、リモートの既定のブランチ（`master` など）を書き、警告でその名前を示す。既定のブランチを読めないとき（リモートがない、コミットがまだない）と、それがカンバンのデータのブランチのときは、`main` を書き、最初の claim の前にすること（`dg config set git.base_branch <ブランチ>` で設定するか、最初のコミットをする）を警告が示す
- **claim のときに base のブランチがない場合**：結果は、base の出どころで変わる
  - `git.base_branch` かチケットの指定から来た base：claim は成功して警告が出るが、作業ブランチも worktree も切られない。警告が、直し方と、unclaim して claim し直すことを示す
  - Epic か Iteration から来た base（feature ブランチを含む）：claim が `git.base_branch` からブランチを作る。`git.base_branch` のブランチもない、リモートに届かないなどで作れないときは、claim は拒否され、チケットは着手されない。エラーが、claim し直す前に直すことを示す
- `dg` が PATH にまだないときは、リポジトリのフォルダーで拡張が入れる起動ファイルから実行する：`~/.local/share/deguboard/dg init --branching <モード>`。
- 後からモードや中の値を替えるときは、`dg config branching set <モード>` を実行する（例：`dg config branching set feature --unit iteration`。`--dry-run` は書かずに前後を出す）か、[設定画面](#設定画面)の「ブランチ戦略」の節で、モードと中の値を選ぶ。省いた値は今のまま
- **ブランチに好きな名前を付ける**：最初の claim の前に、その名前を base に書く。例：`dg epic update e3 --base feature/login`（Iteration なら `dg iteration update <id> --base <ブランチ>`）。ブランチ名として使えればどんな名前でもよく、リモートになければ最初の claim が作る。もうあるブランチは人が用意したものとして扱う：dg は使うだけで、統合を勧めず、Epic・Iteration を閉じるときにも確かめない
- **feature ブランチを統合する**：dg が作った feature ブランチは、統合チケットで `git.base_branch` へ統合する。Epic か Iteration のチケットがすべて done になると `dg next` が起票を勧め、起票は人が承認する
- **リリースの前に**：チケットは feature ブランチにマージされた時点で done になる。そのため `unit: epic` では、Epic のブランチを統合するまで、その Epic の done のチケットはリリースに入らない。`/dgrelease` は、リリースの準備の前に、Iteration の done のチケットが残っている Epic・Iteration のブランチを見せ、承認されたものを統合する。Iteration を閉じるときは、中の Epic のブランチまでは確かめない
- **閉じる**：dg がその Epic・Iteration のために作ったブランチに、`git.base_branch` にない変更が残っている間は、`dg epic close` と `dg iteration close` は拒まれ、エラーが手順を示す。`dg epic close --force` でも越えられない。`--force` で越えられるのは、終わっていないチケットが Epic に残っていることだけ。リモートに届かないなどで 2 つのブランチを比べられないときは、警告を出して閉じるので、ブランチを自分で確かめる
- **`github-flow` に戻す**：モードを替えても、始めた作業は動かない。claim が Epic・Iteration に書いた base は残り、後のチケットもそこに集まり続ける。そのブランチから着手済みのチケットを終え、統合チケットで統合してから（`dg next` が勧めないときは `dg ticket create "e3-login を統合" --promote-from e3-login --promote-to main`）、`dg epic update <id> --base none` か `dg iteration update <id> --base none` で base を外す
- **統合する前に base を外さない・変えない**：変更は feature ブランチに残ったまま `git.base_branch` に入らず、dg は統合を勧めることも、閉じるのを拒むこともしなくなる。dg が作ったブランチの場合、エージェントがこれを行うには `--auto` でも人の承認が要り、人が行うと警告が出る。元に戻すには、ブランチ名を base に書き直す（`dg epic update e3 --base e3-login`）。ただし、別の名前に変えた後に claim がその名前のブランチを新しく作っていると、`e3-login` に書き直しても、統合の勧めも閉じるときの守りも戻らない。そのときは `e3-login` の統合チケットを自分で起票する

細部は `dg config branching set --help`・`dg ticket claim --help`・`dg epic close --help` にある。

### なくなったブランチの設定を置き換える

v1.14.0 までの dg には、プリセットの `git-flow`・`env`・`trunk-release`、ラベルや統合の流れでブランチを決める設定、backport チケットもあった。今はどれもない。なくなった設定に値が残っていると、`dg validate` と `dg config show` が警告する。値は効かないので、警告が示すコマンド（例：`dg config unset git.promotions`）で消す。`git.base_branch` は今までどおり効くので、`develop` を base にしているボードは `develop` のまま使える。着手済みのチケットの base とブランチ名も変わらない。

| 前                                                               | 今                                                                                                                                                                                                                                                                                                                  |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `git.label_bases`（例：`[hotfix=main]`）                         | チケットごとに base を指定する：`dg ticket create "<タイトル>" --label hotfix --base main`。起票済みで着手前のチケットにも要る（ないと `git.base_branch` から始まる）：`dg ticket update <id> --base main`                                                                                                          |
| `git.label_prefixes`（例：`[hotfix=hotfix]`）                    | 代わりはない。新しい作業ブランチの名前はいつも `<id>-<値>` なので、`hotfix/*` に当てている CI やブランチ保護の規則を直す                                                                                                                                                                                            |
| `git.promotions`（例：`[develop=main]`・`[main=staging]`）       | 統合したいときに、そのつど統合チケットを起票する：`dg ticket create "develop を main へ統合" --promote-from develop --promote-to main`                                                                                                                                                                              |
| `merge.base_methods`                                             | どの base にも `merge.method` が効く。1 つの PR だけ変えるなら `dg pr merge <id> --method merge`。統合チケットの PR は、今までどおりマージコミットで入る。PR を使わない `dg merge` は、前は拒んでいた base も含めて、どの base にも squash でマージする                                                             |
| backport（`--backport-to`・`--backport-of`）                     | 入れ先のブランチごとに普通のチケットを起票する：`dg ticket create "t12 の backport" --base release/1.x --depends-on t12`。チケットには、t12 のマージ済みのコミットを `git cherry-pick` で取り込むことを書く。宣言しただけでまだ起票していない backport は、もう勧められないので、下のコマンドで探して自分で起票する |
| v1.14.0 の `feature` プリセット（Epic ごとに base を自分で書く） | 自分で書いた base は、どちらのモードでも今までどおり使える。dg がそのブランチを最初の claim で作ったときは `base_created` に記録され、統合の勧めと閉じるときの確認は `feature` モードと同じように働く。もうあるブランチには働かない。ブランチの名前付けと作成を dg に任せるなら `dg config branching set feature`   |

宣言しただけで起票していない backport は、版を上げた後、backport を起票する前に、次のコマンドで一度にまとめて探せる（`jq` が要る）。done のチケットの `backport_to` にあるブランチのうち、`backport_of` がそのチケットで `base` がそのブランチの行がないものが、まだ起票していない backport：

```bash
dg --json ticket list | jq -c '.data[] | select(.backport_to or .backport_of) | {id, status, base, backport_to, backport_of}'
```

ラベルから base やブランチ名の接頭辞を決めること、base ごとにマージの方法を変えること、dg が Epic・Iteration のために作ったもの以外の長く続くブランチの統合を勧めること、backport を勧めることは、もうできない。これらは自分で決めるか、エージェントの指示書に書いておく。

v1.14.0 までの設定画面と `dg config branching` が `long-lived` と呼んだモード（`feature` と `trunk-release` のプリセットは、どちらもこのモードと読まれた）は、上の表の `merge.base_methods` と `feature` の行にある。backport もこのモードの値ではない。上の表の backport の行を見る。

PR を使わない（`review.mode: local`）ボードでは、`dg merge` が統合チケットを毎回 squash でマージする。squash のたびに入れ先のブランチに、元のブランチにないコミットが残る。同じ 2 つのブランチの 2 回目からの統合では、品質ゲートの base の条件を満たさず（`dg gate --help`）、前の統合で変えた所でまた競合しうる。統合チケットの作業ブランチは元のブランチそのものなので、先に入れ先のブランチを、元のブランチを基にした別のチケットで、マージコミットとして元のブランチへ取り込む必要がある（手順は `dg next` が出す）。入れ先に元のブランチにない変更（squash のコミットだけでなく）があるときも、同じ手順が要る。`dg merge` はそのチケットも squash するので、PR が要る。ボードの `review.mode: pr` を設定する（`dg config set review.mode pr`）。PR を使わない間は `dg pr merge` が拒否されるため。避けるには PR を使い、その取り込みのチケットを `dg pr merge <id> --method merge` でマージする。マージコミットが元のブランチの履歴に入るので、次の統合は追加の手間なしで base の条件を満たす。

## Workflow

カンバンの Workflow（`workflow.yaml`）は、カンバンで誰が何をしてよいかを決める。エージェントが自分で行う Status の動き、先に人に聞く場面、人だけが行えること、`--auto` で聞かずに進める段階がここで決まる。Workflow はカンバンに 1 つでチームが共有し、個人の上書きはない。設定（`config.yaml`）とは別のファイルになる。`dg init` が既定の Workflow を置き、ファイルで省いた項目（ファイルがないときはすべて）は既定になる。

### 何を決めるか

**図 1.** Status の動き（`boundaries`・`exceptions`・`wip`）

![チケットの Status の動き。前へ進む 3 つの動き（todo → in_progress、in_progress → review、review → done）が境目（boundaries）で、それぞれに求める Git の事実（requires）と誰が決めるか（decide）がある。流れの外の動きが例外（exceptions）で、前の Status に戻す back、done・abandoned から戻す reopen、abandoned にする abandon がある。wip は列ごとのチケットの上限](images/workflow-states.ja.svg)

**図 2.** 流れの段階（`flow`）

![流れの段階は assign・check・plan・work・audit・release・retro の順に進む。work 以外の段階には誰が決めるかを書く flow の鍵があり、work は境目に従う。plan と work を除く段階には入る関所もあり、enter がその段階に入るのを誰が決めるかを決める。flow.skip に挙げた段階は飛ばす。独自の段階は after に書いた同梱の段階の後に入る](images/workflow-flow.ja.svg)

`flow` の同梱の段階には、段階の終わりの関所を誰が決めるかの値を 1 つ書く（`release: human_only`）か、`enter` と `decide` の 2 つの鍵を書く（`release: { enter: always_ask, decide: human_only }`）。値 1 つの書き方は `decide` の省略形。`enter` は、その段階に入るのを誰が決めるかを表す。`enter` を書けるのは `assign`・`check`・`audit`・`release`・`retro` と独自の段階で、`plan` と `work` には書けず、書くと `dg workflow validate` が指摘する。

v1.10.0 までの dg は `enter` を読めない。そのため `enter` を書く前に、そのボードを読むすべての `dg` を更新する。dg がいつ `enter` を書くかは `dg workflow show --help` にある。

`enter` が `anyone` でない段階には、入る関所がある。`dg flow next` は段階の手順より先に入る関所を返し、エージェントは値が許すときだけ `dg checkpoint <段階> --enter` で通る（人が承認した後か、値が `ask_unless_auto` で人が `--auto` で始めた流れのとき）。人が断ると流れはそこで止まる。段階は飛ばさず、始め直した流れは同じ関所に戻る。通った記録は Iteration に残り、Iteration を再開するまで聞き直さない。段階ごとの今の値は `dg workflow show` が出す。

`states` は 5 つの Status の表示名で、Status は増やせず、減らせない。`governance` は、チケットの削除（`delete`）、チームの設定の変更（`config`）、ほかの人の担当と claim の変更（`reassign`）、Epic を閉じる・再開する（`epic`）、起票（`create`）、ラベルの語彙の変更（`labels`）を誰が行えるかを決める。`verify` は、品質ゲートが場面ごとに回す検証を決める（[品質ゲートで回す検証を決める](#品質ゲートで回す検証を決める)）。

`requires` に書ける事実は、`deps_done`（依存するチケットが done）、`branch_exists`、`branch_pushed`、`branch_merged`、`pr_open`、`pr_draft`、`pr_merged`。`!pr_draft` のように前に `!` を付けると、その事実が偽であることを求める。

列が `wip` を超えると、dg は警告して先の列のチケットを進める手を先に返すが、着手は拒まない。

### 値の意味

`decide` と、`exceptions`・`flow`・`governance` の値は、図 3 のどれかをとる。

**図 3.** 値と `--auto`

![値ごとのエージェントの振る舞い。anyone は聞かずに行う。ask_unless_auto は先に人に聞き、--auto で始めた流れでは聞かずに行う。always_ask は --auto でも先に人に聞く。human_only は拒否され、人が打つコマンドを示す。人は agent_only 以外のどの値でも行え、agent_only では人に --override が要り、エージェントは行える](images/workflow-values.ja.svg)

エージェントが人の承認を得て行うと、dg は承認者をデータのブランチのコミットメッセージに記録する（`dg pr ready` と `dg pr merge` は代わりに PR のコメントに残す）。`dg history` で見られるのは、`dg history` が出すチケット・Epic・Iteration の変化の分だけ。ほか（Plan の承認、設定や Workflow の変更など）は、データのブランチの `git log` で見る。`dg sync` が Git の事実から行う動きはエージェントの側に数える。満たさない `requires` は、人が `--override "<理由>"` で越えられる。

既定は操作の重さで決まる。エージェントは、取り消しやすい動きを自分で行う。頼んだ作業の中の判断は先に人に聞き、`--auto` なら聞かずに進める（チケットを進める指示と、そのチケットを含む Plan の承認は、着手の承認に数える）。取り消しにくいことや、何を作り何をリリースするかを決めること（起票・割り当て・リリース・チームの設定の変更など）は、いつも先に聞く。取り消せないこと（チケットの削除など）だけは人が行う。項目ごとの値と既定は `dg workflow show` が出す（下の節）。

### Core の固定

次の操作は Core が固定し、`workflow.yaml` では緩められない：Workflow 自体の変更（`dg workflow set`）にはいつも人の承認が要る。フックを外す・このクローンから deguboard を外す（`dg uninstall`）・チケットの段を下げる操作は人だけが行える。品質ゲートを満たさないマージ（PR のマージと、PR を使わない形（`review.mode: local`）での `dg merge` による作業ブランチのマージ）にはいつも人の承認が要る。Epic・Iteration の base が dg の作ったブランチのとき、エージェントがそれを外す・変えるのにも、いつも人の承認が要る。作業中（`in_progress`・`review`）のチケットは active な Iteration に入っていなければならず、`--override` でも越えられない。これを崩す操作は拒まれ（`REJECTED`）、出口は `dg ticket claim --help` と `dg ticket move --help` にある。

### 見る・変える

- **見る**：`dg workflow show` が値ごとに既定と変えたかどうかを出し、その `moves` が Status の動きごとに人とエージェントにとっての意味を出す。[設定画面](#設定画面)の Workflow タブは、流れの段階とチケットの Status を 1 本の縦の図で出し（読むだけ）、場所ごとに誰が決めるかを印で示す。行を開くと値とキーが読め、その値をエージェントに頼める。節の全体は見出しから頼める。流れの外の動きとカンバンの管理は、図の下に同じ形の行で出す。このタブの検索は、当たらない行を隠さずに薄くし、当たった行の数を図の上に出す
- **変える**：`/dgconfig` に「flow.release は何をする？」「Iteration を閉じるのは自分だけにしたい」のように頼む。エージェントは変わる値ごとに前 → 後を示し、承認したときだけ `dg workflow set` で書く。Skill を使わないときは、`dg --json workflow show` の `definition` をファイルに書き、値を変えて `dg workflow set --file <ファイル>` を打つ。データのブランチの `workflow.yaml` を直接編集しない
- **検査する**：`dg workflow validate` がファイルの誤りを指摘する。誤りのある Workflow は使わない

項目ごとの意味は `dg workflow show --help`、独自の段階は `dg flow next --help` にある。

## 同期の競合を解く

同じチケットの同じ項目を二人が違う値に変えると、同期は push の前で止まり、通知に競合した項目の remote と local の値が並ぶ。

- 通知の「remote を採る」か「local を採る」を押すと、競合した項目だけがその側の値になる（ほかの変更は残る）。ターミナルでは `dg sync --resolve remote` か `dg sync --resolve local`
- 解くまで何も push しない。チケット・Epic・Iteration・Plan の作成、claim、Iteration の開始と再開、チケットを Iteration に入れるか Iteration を開始する Status の変更は失敗し、何も残らない。ほかの書き込みは手元に残る
- `config.yaml` や Workflow（`workflow.yaml`）の競合にはボタンが出ない。`dg sync` の警告にある手順で、人が手で解く

エージェント向けの手順は `dg guide overview` の「When sync stops」、細部は `dg sync --help`。

## データを別のリポジトリに置く

カンバンのデータ（`deguboard` ブランチ）は、既定ではコードと同じリモートに fetch・push する。コードとは別のリポジトリに置くには、そのリポジトリの URL か、そのリポジトリを指す git のリモートの名前を、config の `git.data_remote` に書く。URL なら、各クローンはホストとパスが同じリモートを使い（同じリポジトリの https の URL と ssh の URL は同じとみなす）、なければ dg が `deguboard-data` の名前で足す。config は認証情報（`user:token@`）を含む URL を拒むので、認証情報は git の credential helper に置く。作業ブランチと PR はコードのリモート（`git.remote`）のままで、クローンの中のデータの置き場所も変わらない。

**データのリポジトリに書き込む権限は、コードに push してよい人にだけ渡す。** チームの config はデータの中にあり、dg は config に書かれたコマンド（`worktree.setup` と、`actions.*` の検査）を、`dg ticket claim`・`dg gate`・`dg pr ready` などで確認なしに実行する。そのため、データのブランチに push できる人は、ボードを同期するほかの人のマシンで任意のコマンドを動かせる。ボードを見るだけの人には、読む権限だけを渡す。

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

3. ほかのクローンでは `dg sync` を 2 回実行する。1 回目はまだ元のリモートを使い、変わった config を取り込んだところで、元の置き場所へ何も送らないように、push の前に `DATA_REMOTE_CHANGED` で止まる。画面などの自動の取り込みで変わった config をすでに取り込んでいたクローンでは、1 回目は止まらず、新しいリポジトリを使う。2 回目は新しいリポジトリを使い、手元に残っていたコミットも送る。**`Cannot fetch from the remote`・`Cannot push`（`Cannot push the reconcile result` を含む）・`Conflicts` で始まる警告が出た実行では、クローンはまだ移り終わっていない**。`dg sync` は、取り込みか push に失敗したときや、競合したときも、警告を出して成功で終わることがあり、そのときコミットは手元に残ったまま新しいリポジトリへ届いていない。原因を直してもう一度 `dg sync` を実行し、この 3 種の警告が出ずに終わって初めて、そのクローンは移り終わっている。ほかの警告（チケットの照合など）は、移り終わったかには関わらない。config の値が URL でなくリモートの名前なら、先にそのクローンにその名前でリモートを足す。URL なら、新しいリポジトリを指すリモートがないときに dg が足し（`deguboard-data`、または番号を付けた名前）、`dg uninstall` の一覧にも出る。リモートの名前の決め方と、dg が止まる場合は `dg config show --fields` の `git.data_remote` の説明にある。そのクローンだけ別のリモートを使うなら、`dg config set git.data_remote <名前か URL> --local` を実行する
4. すべてのクローンの最後の `dg sync` が、それらの警告なしで終わってから、元のリモートのブランチを消す。移っていないクローンは元のリモートへデータを push し直すので、最後に行う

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
- データのリモートかデータのブランチが、ほかのカンバンのブランチを指したとき（共通の履歴がなく、両方がデータを持つ）は、`dg sync` と書き込みは取り込む前に `DATA_HISTORY_UNRELATED` で止まる。このカンバンに自分のブランチを与える：`dg init --data-branch <ブランチ>`（たとえば `deguboard-<リポジトリ>`）、`dg sync`、`dg config set git.data_branch <ブランチ>` の順に実行する。その後、このカンバンのほかのクローンごとに、`DATA_HISTORY_UNRELATED` で止まるまで `dg sync` を実行し（先に `DATA_REMOTE_CHANGED` で止まることがある）、同じブランチで `dg init --data-branch <ブランチ>`、`dg sync` の順に実行する。`dg sync` を繰り返すだけでは移らず、`DATA_HISTORY_UNRELATED` で止まる前に `dg init` を実行すると、元のリモートにそのブランチができてカンバンが分かれることがある。そのクローンのまだ同期していない変更は残る
- 見る権限はリポジトリ単位でしか分けられない。専用のリポジトリを読める人は、そこのどのカンバンも読める。一部の人にだけ見せるカンバンは、別のリポジトリに置く
- 専用のリポジトリに書き込む権限は、そこにカンバンを置くすべてのリポジトリのコードに push してよい人にだけ渡す。push できる人は、ふつうはどのカンバンのデータのブランチにも push でき、そのすべてのチームの人のマシンでコマンドを動かせる（[理由](#データを別のリポジトリに置く)）。開発者が違うカンバンは、別のリポジトリに置く
- 今あるカンバンのデータのブランチ名を変えるときは、前の節の手順を同じリモートで行う。1 で `git push <データのリモート> deguboard:<新しい名前>`、2 で `dg config set git.data_branch <新しい名前>` と `dg sync` を実行し、3 でほかのクローンごとに `dg sync` を 2 回実行し（1 回目は、新しい名前を取り込んだところで push の前に `DATA_REMOTE_CHANGED` で止まるか、すでに取り込んでいて止まらず、2 回目が新しいブランチを使う）、最後の実行がそれらの警告なしで終わったことを確かめてから、4 で元のブランチを消す。共有のリポジトリへ新しい名前で移すときは、先にブランチ名を変えてから、リポジトリへ移す（1 つずつ移す）。両方を一度に変えると、次のコマンドが新しいリポジトリの元のブランチ名へ push し、そこがほかのカンバンのブランチのこともある

## 振り返りの観点と指標

`/dgretro` は、閉じた Iteration をチームの観点で振り返る。観点はチームの `config.yaml` の `retro.perspectives` に置く。既定の観点は 8 つで、Scale（規模、`scale`）・Outcome（成果、`outcome`）・Review effectiveness（見直しの効き目、`review`）・Spec quality（仕様の質、`spec`）・Slicing（分け方、`slicing`）・Agent stability（エージェントの安定、`stability`）・Cost（コスト、`cost`）・Improvement tracking（改善の追跡、`improvement`）。規模は Iteration の大きさ（トークン・チケット数と変更行・リードタイム・ラベルごとの内訳）を置く観点で、良い向きのない数字なので評価せず、ほかの評価を読む前提にする。最初はどの観点にも指標はない。

- **指標とは**：dg が計算する式ではなく、数え方の文と、数の出どころのコマンドの組。振り返りのたびに、エージェントが定義を読んでコマンドを実行し、対象の Iteration と直近の回の値を計算して傾向を出す。値は保存しない
- **評価**：指標は評価の基準（良い向き higher / lower と、A と B の境目）を持てる。基準のある指標は、エージェントが値を A / B / C で出す。基準のない指標は評価せず、値だけを出す。観点の評価はその観点の指標で一番悪い段階で、「参考」の印の付いた評価（分母が 5 未満の値と、後の回に増えうる値の評価）は入れない。基準は `dg retro metric --better <higher|lower> --grade-a <n> --grade-b <n>` で書く
- **指標の決め方**：指標のない観点には、エージェントが dg の持つ推薦の指標を参照して指標を提案する。記録するのは人が承認したものだけ。採用した指標も振り返りのたびに直近の回の値で見直し、役に立たない指標は外すか差し替える案を出す。反映するのは人が承認した案だけで、`dg retro remove` と `dg retro metric` で反映する。トークンを数える指標は、`metrics.read_transcripts` を false にすると空になる（[トークンを数える](#トークンを数える)）
- **変える**：`dg retro perspective` で観点を足すか名前・問いを変え、`dg retro metric` で承認した指標を記録し、`dg retro remove` で指標か観点ごと消す。`dg config unset retro.perspectives` で既定の観点に戻る。`dg config set` と設定画面では書けない
- **誰が変えられるか**：これらのコマンドは Workflow の `governance.config` で判定する（[Workflow](#workflow)）
- **後から足された既定の観点**：チームの一覧は既定の観点を置き換えるので、すでに `retro.perspectives` を持つボードには、後から足された既定の観点（規模）が入らない。振り返りのときにエージェントが足すことを提案し、人が承認したら `dg retro perspective scale --name <name> --question <question>` で足す
- **見る**：`dg config show` か、設定画面（読むだけ）

推薦の指標とその定義は `dg guide retro` に、コマンドの引数は `dg retro --help` にある。

## ラベルの軸と語彙

ラベルは、チームが軸を決めるまでは自由な文字列。軸は、チケットのラベルが従う見方で、`area`（触る部分）や `kind`（変更の種類）のように決める。語彙は、軸ごとのラベルの一覧で、ラベルごとに説明を持つ。どちらも使わなくてよく、軸のないカンバンは今までどおりに動く。

- **軸**：チームの `config.yaml` の `labels.axes` に置き、個人の上書きはない。`dg label axis set <名前> --description "<説明>"` で軸を足すか説明を変え、`dg label axis remove <名前>` で語彙の残っていない軸を消す。`dg label axis list --candidates` が dg の持つ候補を出す。`/dgcheck` は、軸を決めていないカンバンに一度だけ軸を勧める。使わないと決めたことは `dg label axis remove --all` で残す。`dg config set` と設定画面では書けない
- **語彙**：データのブランチの `labels.yaml` に置くので、2 台で同時に足したラベルは競合せずにマージされる。`dg label add <名前> --axis <軸> --description "<説明>"` でラベルを足し、`dg label update <名前> --description "<説明>"` で説明を変え、`dg label remove <名前>` でどのチケットにも付いていないラベルを消す
- **統合と改名**：`dg label merge <元>... <行き先>` で、ラベルを最後の名前にまとめ、元の名前を持つチケットを done・abandoned も含めてすべて、1 回の書き込みで書き換える。最後の名前が新しければ `--axis` と `--description` で作るので、改名は新しい名前への統合として行う。元の名前は統合の記録として `labels.yaml` に残る（`dg label list --merged`）
- **名前**：名前は 1 つの軸だけに属し、日本語など ASCII のほかの文字も使える。小文字にそろえる規則、拒む名前、手順が付ける名前（語彙ではない）は `dg label add --help` にある
- **統合済みの名前**：`create`・`import`・`update` が統合済みの名前を書くときと、`dg ticket list --label` と画面がそれで絞るときは、統合先の名前に読み替えて警告を返す
- **画面**：チケットの詳細のラベルの欄は、語彙を軸ごとに説明を添えて選ばせ、ラベルの絞り込みも候補を同じように軸ごとに分ける。語彙がある間は、行は語彙のラベルを軸の色で出し、語彙にない名前に印を付ける。手順が付けるラベルはいつも淡く出す
- **ずれ**：軸を使う間は、`dg lint` がチケットのラベルと語彙のずれを指摘する。語彙にない名前・使われない語彙・統合済みの名前などで、項目の一覧は `dg lint --help` にある
- **誰が変えられるか**：軸の変更は Workflow の `governance.config`、語彙の変更は `governance.labels` で判定する（[Workflow](#workflow)）
- **見る**：`dg label list` が語彙を軸ごとに、ラベルごとのチケットの数を添えて出す。`--undefined` で、チケットに付いているが語彙にない名前も出す。[設定画面](#設定画面)は軸を出す（読むだけ）

引数と拒むものは `dg label --help` と各コマンドのヘルプにある。

## トークンを数える

Run のいくつかの値は、エージェントの会話記録から数えます。deguboard は Run を閉じるときに、既定で会話記録を読みます。記録するのは数とモデル名だけで、会話の中身は記録しません。会話記録を読まないときは、次の値は空のままです。

| 値                                         | 会話記録から取れるエージェント |
| ------------------------------------------ | ------------------------------ |
| 使用量（トークン）とモデル                 | Claude Code                    |
| ツールの回数（失敗した呼び出しの数を含む） | Claude Code                    |
| 親の依頼を待った秒数                       | Claude Code                    |
| 検査とテストを前景で回した秒数             | Claude Code                    |

ほかのエージェントの Run も記録します。使用量（トークン）は空のままです。モデルは `dg run start` か `dg run finish` に `--model` で渡したときだけ記録し、渡さなければ空のままです。Run を閉じるときに、取り込めなかった値があると警告します。

チームで会話記録を読むのを止めるには次のとおりにします。

```sh
dg config set metrics.read_transcripts false
```

設定はチームで共有されます。自分のマシンだけ止めるときは `DEGUBOARD_NO_TRANSCRIPTS=1` を設定します。

検査とテストに数えるのは `verify` の下のコマンド・`actions.test`・`actions.light_test`・`actions.pre_review_test`・`dg gate --only verify` です。ほかのコマンドも数えるには、`metrics.check_commands` にカンマで区切って並べます（例：`dg config set metrics.check_commands "mise run test"`）。コマンドの見分け方は `metrics.check_commands` の説明（`dg config show --fields`）にあります。値は `dg metrics show` が集計します。

この秒数は、Run の間に回した検査のすべての回を足したものなので、検査が重くなったのか、回す回数が増えたのかを分けられません。そのために、チケットは `full_check` も持ちます。品質ゲートが ready かマージの場面の検証（`verify` の名前のコマンドか `actions.test`）を実際に回して通った、最後の 1 回の秒数・コミット・時刻です。会話記録を読まずに記録してチームで共有します。何を数えて何を数えないかは `dg ticket show --help` にあります。

## 承認待ちの通知

承認待ちの Plan と review のチケットがあると、サイドバーのタイトルに件数が出て（「DEGUBOARD: 承認待ち 3」）、増えたときは通知が出る。通知の「開く」で詳細が開く。

承認待ちの通知は[設定画面](#設定画面)（歯車）の「通知」で切れる（件数の表示は残る）。チームの設定のまま自分だけ切るときは、その行の「自分だけ変える」を使う。コマンドなら次のとおりで、`--local` はこのクローンだけに効く。

```sh
dg config set notify.approvals false --local
```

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
4. WSL のウィンドウで拡張のビューを開き、**deguboard** を検索して **Install** を選びます。拡張のビューから入れた拡張は、このウィンドウでは WSL の側に自動で入るため、git と `dg` と同じ場所で動きます。**Local - Installed** に薄く表示された deguboard があれば、そこで **Install** を選ぶと WSL の側に入ります。
5. 導入のチェックリストに従い、そこからカンバンを使います。git・Claude Code・`gh` は Windows からでなく WSL の中で動かします。Windows 側の git がカンバンのブランチをマージすると、dg のマージドライバを起動できず、マージが競合になります。

## チケットへ移動する

コマンドパレットの「deguboard: チケットへ移動」（Go to Ticket）か `Ctrl+K Ctrl+Alt+G`（macOS は `⌘K ⌘⌥G`）で、チケット・Iteration・Epic・Plan を ID かタイトルで絞り込んで詳細を開く。

## 表示と並び順を変える

バックログとカンバンのタブでは、絞り込みの隣の **表示** のボタンから、行の見た目と並び順を変えるメニューを開けます。

- **ラベルを出す**と**手順のラベルを出す**で、行のタイトルの下のラベルと、手順のラベル（`audit-`・`retro-`・`release-`）を出すかを切り替えます。二つのタブで同じ設定を使います。
- **並び順**は、バックログでは Iteration の区画の中、カンバンでは Status の節の中の行を並べます。基準は優先度（既定。high が先）・番号・更新日で、バックログはそれに Status も選べます。選んでいる基準をもう一度選ぶと向きが入れ替わり、矢印で分かります。並び順はタブごとに残ります。

見た目が既定と違うあいだは **表示** のボタンに色が付きます。並び順が既定と違うときは札が出て、**×** で戻せます。札の場所は、カンバンでは左パネルをスクロールしても上の端に残る見出しの下、バックログでは絞り込みの行で、スクロールすると検索の行の下に重なる帯に残ります。

## 選んだチケットの ID をコピーする

行の左端を押すと、その行だけを選び・外します。左端の上をなぞると、通った行をまとめて選びます。Ctrl/⌘+クリックで 1 行ずつ足し外しし、Shift+クリックで範囲を選びます。どちらも行のどこでも使えますが、ボタン・PR のリンク・ラベルの上は除きます。画面の下の帯に選んだ件数が出て、そのコピーのアイコンを押すと、見えている順に ID を空白で区切ってコピーします。`/dgplan t12 t13` のように、そのまま依頼の引数に貼れます。隣の **▾** からは別の形を選べます：ID・ID とタイトル（1 行に 1 件）・Markdown のリスト。Ctrl/⌘+C も同じようにコピーします。

## Run の丸と回数を読む

カンバンの行のうち In Progress・Review・Done の行は、右下の段にそのチケットの Run を丸で並べます。古い順に並び、1 つの丸が 1 回の Run です。丸は 3 個まで出し、それより古いものは **+n** で数えます。最後の丸は大きく、横の文字にその Run の今の様子が出ます。実行中は工程と経過の時間、返事を待っているときは「返事待ち」と待っている時間、終わったあとは成功なら工程、失敗・中断・重い指摘などは結果と、終わってからの時間です。丸の形と色が結果を表します。

| 丸                       | 結果                                                 |
| ------------------------ | ---------------------------------------------------- |
| 塗り、完了の色           | 成功                                                 |
| 塗り、明滅する           | 実行中                                               |
| 塗り、明滅する、警告の色 | 返事待ち                                             |
| 中抜き、エラーの色       | 失敗、または成功したが重い指摘が残った（`重い指摘`） |
| 半分塗り、警告の色       | 中断                                                 |
| 中抜き、灰色             | 未完了                                               |

実行中の Run のない Done の行は、最後の丸の右に、横の文字と **+n** の代わりに Run の総数（「3 回」）を出します。丸に重ねるか Tab で移ると、工程・結果・開始の時刻・かかった時間・直した回数・指摘の数を見られます。

## 履歴のタブ

履歴のタブは、終わったものを **見方** で 3 通りに見ます。**Iteration**・**Epic**・**チケット** です。検索欄は 3 つとも共通です。

- **Iteration**：閉じた Iteration を新しい順に、番号・目標と件数（完了のほか、中止・持ち越しは 1 件以上のときだけ）を出し、実績の期間と、終わったチケットの Epic ごとの内訳を続けます。行を開くと、中のチケットを結果ごとに見られます。
- **Epic**：閉じた Epic を新しい順に、チケットが入っていた Iteration と一緒に出します。開くと、終わったチケットを見られます。
- **チケット**：完了と中止のチケットを新しい順に、終えた日と PR を付けて出します。Iteration が変わるところに見出しが入ります。結果は **すべて**・**完了**・**中止** で絞り込めます。

番号を押すとチケットの詳細を開きます。終えた日は、カンバンのブランチの履歴から求めます。履歴が浅くて欠けているものは、更新日で並べ、日付に `~` を付けて示します。

## 設定画面

歯車のアイコン（サイドバーのタイトル行）で開く。**設定** と **Workflow** の 2 つのタブがある。Workflow のタブの説明は [Workflow](#workflow) にあり、この節の残りは設定のタブの説明。

設定のタブは、項目ごとに今効いている値を出す。直した値は、チームの `config.yaml` に保存して全員に届くか、個人で上書きできる項目なら、このクローンだけの自分の値に保存する。項目の意味は `dg config show --fields` にある。

- **節**：節の見出しを押すと開け閉めする。見出しには、項目の数、チームが既定から変えた数、自分が上書きしている数を出す。自分で開け閉めしていない節は、変えた項目か上書きのある項目があると開き、「コミットと push」の節は既定で開く。開け閉めは、画面を開き直しても残る。
- **検索と絞り込み**：検索欄は、項目の名前・キー・要約・詳しい説明に当てる。横の絞り込みは、すべて・チームで変えた・自分で変えている・自分で変えられる、から選ぶ。検索中は当たった項目のある節を開き、畳んだキーや詳しい説明にだけ当たったときは、その項目の「詳しく」を開いて出す。
- **自分の値**：上書きできる項目の行には「自分だけ変える」がある。押すとチームの値を入れた欄が行の下に開き、値を変えて確定するまで書かない。確定すると、このクローンだけの自分の値になる。上書きしている行には「自分」の印が付き、横にチームの値を出す。「チームの値を変える」はチームの値を直し、自分の値は効いたまま残る。「外す」は上書きを外し、チームの値に戻す。
- **確かめる項目**：作業ブランチの行き先（コードのリモートと、マージの判定の基準のブランチ）、worktree の置き場所、データの同期先（データのリモートとブランチ）、確認なしに実行するコマンド（テストのコマンドと `worktree.setup`）を変える項目は、保存の前に欄の下で確かめる。上書きを外して効く値が変わるときも、戻るチームの値を出して確かめる。
- **ブランチ戦略**：「モードを選んで書く」で、モードと中の値を選び、変更前と変更後を見てからまとめて書く。その下に、作業ブランチをどこから切り、作業ブランチと Epic・Iteration の base のブランチをどうマージするかのグラフを描く。モードは `git.branching.mode` から読み取り、選んでいる間は、選んだ値のグラフを「まだ保存していない」の印を付けて見せる。モードと単位（`git.branching.mode`・`git.branching.unit`）は、ここだけで変える。既定から変えた値には印と既定に戻すボタンが付き、戻すときも変更前と変更後を見てから書く。`git.base_branch` はグラフの下に出し、`merge.method`・`merge.delete_branch`・`merge.update_base` は「マージの設定」に畳む。同じモードは `dg config branching` が出す。
- **通知**：承認待ちの通知は「通知」の節で切る（[承認待ちの通知](#承認待ちの通知)）。
- **読むだけ**：ラベルの軸・振り返りの観点は、ここでは読むだけで、変えるのは[ラベルの軸と語彙](#ラベルの軸と語彙)・[振り返りの観点と指標](#振り返りの観点と指標)のコマンドで行う。
- **エージェントに頼む**：行か節の見出しの吹き出しから、項目の説明や変更をエージェントに頼める（`dg ask`）。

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

- エージェントの PATH に `dg` がないときは、呼び方も書く。たとえば `~/.local/share/deguboard/dg`（拡張が入れる起動ファイル）か、[CLI で使う](#cli-で使う)の「dg コマンドを入れる」
- `dg guide release` の手順は、リポジトリの規約（エージェントへの指示・README・開発の文書）からリリースの手順をエージェントに探させる。見つからなければ、エージェントは手順を推し量らず、リリースなしで Iteration を閉じるかを人に尋ねる

dg の手順（計画・実装・見直し・マージの進め方）は、エージェントへの指示に写さない。`dg guide` はエージェントへの指示に写したものを読まず、guide は dg に同梱されるので、写しは dg を更新すると古くなる。リポジトリに合わせて手順を変えるときは、見出しのない文書を書き、そのパスを `guide.notes.<topic>`（たとえば `guide.notes.work`）に設定する。dg はそれを `dg guide <topic>` の題の直後に差し込む。検査のコマンドは `actions.test` と `actions.light_test` に置く。値は `dg config show` で見て、`/dgconfig` で変える。

## 他のエージェントで使う

dg のフックは、エージェントの協力なしに Run を記録し、データとマージを守る。フックが届くのは今は Claude Code だけなので、ほかのエージェントでは次の違いがある。フックがセッションに届いているかは、リポジトリで `dg hooks check` を実行して確かめる。このコマンドは、Claude Code の設定にフックがあるかを確かめ、各フックの dg コマンドを `--version` で実行して動くかを確かめ、dg が受け取ったフックの記録を調べる。フックのないエージェントでは届いていないと警告するだけになる（入れ直したあとにも回せる）。

フックが届かないエージェントでは、次のとおりになる。

- Run は、チケットの操作（`ticket claim` が実装の Run を、もう一度の claim が手直しの Run を開く）とエージェント自身の `dg run` の呼び出しでしか残らない。Run は、その step を終えた事実が出たときに閉じる。dg が環境から見分けるのは Claude Code だけなので、ほかのエージェントは `--agent` で名前を渡す（渡さないと `ticket claim` は Run を開かず、`dg run start` は使い方の誤りとして拒まれる）。サブエージェントの Run は残らないので、親のエージェントが実装と手直しを自分で行ってよい（guide の手順がそう案内する）
- 直接の書き換えと、dg を経由しない PR の ready・マージを止めるガードが効かない。`.git/deguboard/` の直接の書き換えや、`dg pr merge` を経由しない `gh pr merge` を止めるものがなく、応答の終わりに dg の外の変更を知らせない
- 使用量（トークン）を取り込めるのは Claude Code だけだ。ほかのエージェントの Run は、モデルを `dg run start` か `dg run finish` に `--model` で渡したときだけ記録し（会話記録から取れないときに使う値だ）、渡さなければ空のままになる（[トークンを数える](#トークンを数える)）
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

同期のボタンは `dg sync` と同じことをする。ボードのデータを同期するほか、チケットの PR か作業ブランチがマージ済みだとわかると、そのチケットを done にする。このとき、コードのリポジトリも変えることがある。

- **作業ツリー**：PR を使うボードでは、手元の base のブランチ（`main` など）をリモートの先端へ早送りする。そのブランチを checkout していれば、ファイルも変わる。`merge.update_base: false` で止められる
- **ブランチ**：`merge.delete_branch` が true のとき、そのチケットの worktree と、手元とリモートの作業ブランチを消す。既定では残す
- **PR**：done になったチケットの上に積み上げた別のチケットがあれば、その PR の向き先を新しい base のブランチに変え、新しい base を作業ブランチにマージして push する

未コミットの変更がある worktree は消さない。できなかった手順は、理由を添えて警告する。細部は `dg sync --help` にある。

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

VS Code では、導入のチェックリスト（サイドバーのタイトル行のチェックリストのアイコン）の末尾の **アンインストール** の節を開くか、コマンドパレットの「deguboard: このリポジトリからアンインストール」を実行する。

1. **このリポジトリだけ** か、**個人の Skill とフックも**（`--personal` と同じ）を選ぶ
2. `dg uninstall --dry-run` の結果の **消すもの** と **残すもの** を確かめる。止める理由がある間はボタンを押せない。**同期する** でデータを送る
3. **外す…** を押し、続けて **外す** を押す。deguboard のターミナルで `dg uninstall`（か `dg uninstall --personal`）が動く

外し終わると、画面は導入のチェックリストに戻り、拡張は最後に消すことを知らせる。

### チームでやめる

1. フックを共有の設定に入れていたなら、1 人が `dg hooks uninstall --shared` で外し、`.claude/settings.json` をコミットする。これを先にする。そのフックが残ったまま拡張を消した人は、フックが失敗するようになる
2. 全員が、[このクローンから外す](#このクローンから外す)のとおりにクローンから外す
3. `.claude/.gitignore` から dg の行を消してコミットする
4. リモートのデータのブランチをどうするか決める。残すことを勧める。チケット・Plan・Run の履歴があり、dg がなくても読める（たとえば `git show origin/deguboard:tickets/t1.md`）。消すと戻せない。消すときは次を実行する

   ```sh
   git push origin --delete deguboard
   ```

   データを別のリポジトリに置いていたなら、そのリモートとデータのブランチを使う（たとえば `git push deguboard-data --delete deguboard`）。

5. dg がデータ用のリモート（`deguboard-data`、または番号を付けた名前）を足していたなら、クローンごとに外す。クローンに残るものは `dg uninstall` が挙げる。それぞれ `git remote remove <名前>` で外す

   ```sh
   git remote remove deguboard-data
   ```
