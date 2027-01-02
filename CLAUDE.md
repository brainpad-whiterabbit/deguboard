# deguboard

インフラなしで始められるソフトウェアファクトリー。何を作り、何をリリースするかは人が決め、AI エージェントが小さなチケットを品質ゲートを通るまで並列に進める。Agentic-Agile の考え方を土台にしている。CLI は `dg`。概要は [README.md](README.md)。このファイルには毎回守る規約だけを書く。

## ドキュメント（入口と正本）

- Claude は毎回このファイルを読む。[development.md](docs/development.md)・requirements.md は見出しから要る節だけ、ADR は一覧から番号で引く。作業中の手順は `dg guide <topic>` が出す
- 仕様の正本は [docs/requirements.md](docs/requirements.md)。約束（振る舞いとデータの形）だけを書き、細部の正本はヘルプ・コード・テスト。要件の 1 項は約束の 1〜2 文と正本への案内にし、ADR の決定を写さない（字数の上限は ADR-001）。理由が要るときだけ ADR を引く。読み手ごとの入口と書く範囲は [ADR-001](docs/adr/ADR-001-doc-strategy.md)
- 設計判断は [docs/adr/](docs/adr/README.md)。**ADR を書くのは、戻すのに移行が要る・利用者に見える約束とデータの形・構成と技術の選択・また提案されそうな案を退ける、のどれかに当たる判断だけ。端のケース・バグ修正・版の扱い・1 PR で戻せる規則は、テストとコードのコメントの「なぜ」に置く。ADR は今の判断と理由だけを書き、判断を変える PR で同じ ADR の本文を直接書き換える（番号は変えない）。覆した判断のうち提案されそうなものは「採らなかった案」に 1 行で残す**（書き方は ADR-001）
- ADR の細部は、判断を変えずに正本へ移していつでも消してよい。要らなくなった ADR（判断が ADR を書く場面に当たらなくなったものを含む）は削除し、番号は使い回さない。ADR は冒頭に決定の要約を置き、長くなったら分割・整理する
- 文書と dg のヘルプ・エラー・警告の文に Workflow の既定値を書き写さない（値は `dg workflow show` と `packages/core/src/workflow/resolve.ts` に任せる）。文書全体の大きさの予算は持たない。細部は正本へ移す。文書の検査は `mise run lint:docs`（検査の項目は `scripts/check-docs.mjs` の冒頭のコメント）
- PR で変えた約束・手順・規約の文書を同じ PR で直さないのは規約の違反。前からある文書のずれは PR の見直しで重い指摘にせず、Iteration ごとの文書の見直し（`dg guide audit`）でまとめて直す
- 文書を重複させない。毎回守る規約はこのファイルにだけ書き、README と development.md に写さない。決まった場面でだけ要る規約は、その場面で読む文書に置く（Release の本文は [development.md の「リリース」](docs/development.md#リリース)、PR の見直し役の規則は [docs/guide-notes/review.md](docs/guide-notes/review.md)）
- 記述を足すだけにしない。文書・README・このファイル・コードのコメントの古い記述は、見つけた変更で消す（ADR を除く。ADR は上の ADR の項に従う）。残すのは、消すと約束や理由がわからなくなるものだけ
- 文書どうしの参照は、ファイルのパスと見出しのアンカーで書く

## 開発環境とコマンド

ツールとコマンドは mise に統一する（[mise.toml](mise.toml)、[ADR-008](docs/adr/ADR-008-tech-stack.md)）。始め方は [development.md の「開発の始め方」](docs/development.md#開発の始め方)。

- コードや文書を変更したら、コミットの前に `mise run format` で整える。検査の選び方は次のとおり（各検査の中身は mise.toml のタスクの説明）
  - 作業の途中：`mise run test:related` で、変えたファイルに関わるテストだけを回す（ほかに確かめたい観点があれば `-- --viewpoint <観点の ID>` で足す）。パスを指すなら `mise run test -- <パス>` を使い、全部（`mise run test:all`）は途中では回さない。選ばれなかったテストは、audit の前とリリースの前の全体の検査（`mise run verify:full`）が見る
  - チケットの作業：push の前に `dg --json --actor agent gate push <id>`（push の場面の検証。`mise run verify:related` を回す）が通ることを確かめる。段（`gate`）が free のチケットは検証は要らない（`mise run format` はする）。マージの検査（ready と merge の場面の検証。`mise run verify:fast`）は、`dg pr ready` が開く前の先端で 1 回だけ回す（push の前と見直しの前は回さない。ready の後に base が進んだときは、取り込んだ新しい先端で `dg pr merge` がもう 1 回回す）。場面への割り当ては `dg workflow show`
  - 全体の検査（`mise run verify:full`）：マージの検査は全体を回さないので、audit の前は base の先端（`dg gate audit <Iteration>`）、リリースの前はリリースの PR の先端（`dg gate release <チケット>`）とマージ後の base の先端（`dg gate publish <Iteration>`）で通す。手では回さず、この 3 つで回す（通っていなければ audit とリリースの関所が拒む）。落ちたら、直すか原因の変更を戻して全体が通るまで、その base への次のマージを止める（依存の脆弱性の検査 `scan` は `dg gate publish` だけが回し、落ちたら公開を止めるがマージは止めない。手順は [development.md の「チケットと作業の流れ」](docs/development.md#チケットと作業の流れ)と[「リリース」](docs/development.md#リリース)）
  - チケットの外の作業：コミットの前にだけ、`mise run verify:fast` が通ることを確かめる（全体の検査は、audit の前とリリースの前に上の場面で回す）
- 新しいタスクは mise.toml に足し、pnpm scripts を呼ぶだけにする。`pnpm run`・`npx` を直接案内しない

## コードの規約

- `packages/core` は VS Code API・HTTP・React に依存させない。パッケージどうしの依存は [ADR-033 の「依存の向き」](docs/adr/ADR-033-architecture.md#依存の向き)にあるものだけにし、逆向きの依存を作らない
- すべての操作は `packages/core/src/commands/` のコマンド定義に置き、CLI・HTTP・Webview は写すだけにする。入口にロジックを書かない
- git・gh は `child_process.execFile` で引数配列として呼ぶ。シェルを経由しない
- コマンドの中で事実から結果を決める処理は、git・gh・ファイルを読まない関数に置く。判定の組み合わせはその関数のテストで網羅し、git を通す結合テストは経路の代表だけにする（書き方は [development.md の「ビルドとテスト」](docs/development.md#ビルドとテスト)、理由は [ADR-033](docs/adr/ADR-033-architecture.md)）
- Git 操作のテストは、一時ディレクトリの bare リモート付きリポジトリで行う（原則）。例外は、同期・取り込み・push・リモート・即時の操作の取得を確かめないテストで、そのときだけリモートを外した雛形から写す（雛形の選び方は [development.md の「ビルドとテスト」](docs/development.md#ビルドとテスト)）
- 依存を足す・上げる・消すとき、snapshot を書き直すとき、振る舞いのテストを Workflow の既定値に頼らずに書くときは、先に [development.md の「ビルドとテスト」](docs/development.md#ビルドとテスト)の該当の項を読む
- コメント・ドキュメント・テスト名は日本語で書く。README.md（GitHub・Marketplace の入口）と SECURITY.md（GitHub の Security タブの入口）と docs/usage.md（README から引く使い方）と docs/how-it-works.md（README から引く仕組み）と docs/guide-notes/（dg guide に差し込む補足）は英語で書く（日本語版の README.ja.md と docs/usage.ja.md と docs/how-it-works.ja.md も同じ PR で、英語版と同じ節の構成に合わせ、先頭から英語版と互いに辿れるようにする）。README から指すほかの docs（requirements.md・development.md・ADR 一覧）は日本語のままにする。guide・Skill の雛形・dg の出力（ヘルプ・エラー・警告などエージェントと利用者が読む文字列）・GitHub Release の本文（Release ページの利用者が読む）も英語で書く（[ADR-001](docs/adr/ADR-001-doc-strategy.md)）。例外は dg ask の言語（packages/core/src/commands/ask.ts の ASK_LANGUAGES）と画面の訳（要件 UI-11）

## チケット

- このリポジトリのチケットは deguboard 自身で管理する。読み取りも編集も `mise run dg -- <引数>` で行い、`.git/deguboard/` のファイルを直接読んだり編集したりしない。Issue は使わない。手順は [development.md の「チケットと作業の流れ」](docs/development.md#チケットと作業の流れ)
- Skill（`dg*`）の手順の中の `dg` も、PATH に `dg` があっても `mise run dg --` で呼ぶ
- 作業は人に頼まれた範囲に限り、チケットに紐づける。`claim` してから着手し、PR の本文に ID（`t12`）を書く。PR の要らない作業（チケットのデータの整備・確認）は `claim --without-branch` で着手し、受け入れ条件をすべて確かめたら、agent が人の指示か承認を `--approved-by human` で記録して done にする。確かめられない項目は review に置いて人に報告する
- Claude は `--actor agent` を付けて `dg` を呼ぶ。人の指示や承認で起票するときは `--created-by human` を付ける（起票者はユーザ本人）。`--approved-by human` は人の指示か承認があるときだけ、`--auto` は人が `--auto` で始めた流れの中だけ付ける。拒否された操作（`TRANSITION_REJECTED`）は人に頼む
- 利用者への約束を変える変更は、同じ PR で requirements.md の項を直す（細部は書き足さない）。判断に関わる変更は[「ドキュメント」の節](#ドキュメント入口と正本)の ADR の項に従う

## ブランチ・PR・マージ

手順は [development.md の「チケットと作業の流れ」](docs/development.md#チケットと作業の流れ)。

- 変更はチケットの base（ふだんは `main`）から切った作業ブランチを git worktree に checkout して行う。チケットの外の作業は `main` から切り、PR も `main` に向ける。`main` に直接コミットせず、`main` の worktree で作業しない
- コミットメッセージと PR のタイトルは日本語で、要約を 1 行目に書く
- 画面の見た目を変える PR は、変えた画面のスクリーンショットを本文に載せる。画像は orphan ブランチ `pr-screenshots` に置き、作業ブランチに入れない（入れるとマージで base に入る）
- PR は同じ base に向ける。ローカルの検査（選び方は[「開発環境とコマンド」](#開発環境とコマンド)）の通過と人の承認をマージの条件にする。品質ゲートを満たさない PR も、人が承認すればマージしてよい（承認で越えられる条件は `dg gate --help`）。CI で検査はしない（[ADR-008](docs/adr/ADR-008-tech-stack.md)）
- マージは squash（統合チケットはマージコミット）で行い、リモートとローカルのブランチと worktree を消す
