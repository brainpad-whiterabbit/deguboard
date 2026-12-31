# <img src="https://raw.githubusercontent.com/brainpad-whiterabbit/deguboard/main/packages/vscode/media/icon.png" alt="" width="40" align="top"> deguboard

[English](README.md) | 日本語

deguboard は、VS Code の拡張を入れるだけで、インフラなしに始められるソフトウェアファクトリーです。何を作り、何をリリースするかは人が決めます。AI エージェントはアイデアを受け入れ条件付きの小さなチケットに分け、並列に実装し、品質ゲートを通るまで手直しを続けます。エージェントの実行はすべて記録されるので、振り返りでは数字を見ながら、どこを良くするかを決められます。

根本にあるのは [Agentic-Agile](https://github.com/microsoft/agentic-agile-template/blob/main/MANIFESTO.md) の考え方で、それを作者なりに形にしました。

- **決まりを仕組みで守る**：エージェントは指示書の約束ではなく、dg の判定に従って進みます。Status を進めるのに要る Git の事実（作業ブランチや PR など）と人の承認が要る場所はカンバンの Workflow が、PR を ready にしてマージできるかは品質ゲートが決め、それに反する操作は dg が拒否します。Claude Code では、dg を通さないマージとデータの書き換えもフックが止めます。
- **事実から次の一手、既定で並行**：dg がチケットの事実（作業ブランチ・PR・Run）から次の 1 手を決めるので、止まった作業も同じ依頼で再開でき、待ちのないチケットをエージェントが既定で並行に進めます。
- **主導権は人**：何を作り、何をリリースするかは人が決めます。エージェントはその範囲の中で作業を進め、人はそれを見守ります。その判断は、既定では `--auto` でもエージェントが先に人に聞きます。どの判断を聞くかはカンバンの [Workflow](docs/usage.ja.md#workflow) が決めます。
- **チームで共有**：ボードは Git リポジトリの専用ブランチに保存されるので、clone すれば誰でも同じボードを見られます。サーバーや外部サービスは要りません。
- **測って改善**：エージェントの作業ごとに、かかった時間・やり直しの回数を記録します。Claude Code では会話記録から、使ったトークン数も記録します。振り返りではチームで決めた指標の推移を見て、ボトルネックが見つかれば改善のチケットにして次の作業に組み込みます。

<img src="https://raw.githubusercontent.com/brainpad-whiterabbit/deguboard/main/packages/vscode/images/flow.ja.png" alt="開発の流れ：エージェントが思いつきをチケットにして順番を計画し、Iteration の中で品質ゲートを通しながら並列に実装してチケットごとの時間とトークンを報告し、リリースと振り返りに進む。チームの全員が同じボードを見て、人はチケット・計画・リリースを承認し、Iteration を監視し、何を改善するかを選ぶ" width="800">

## 動作環境

- **OS**：Linux または macOS。Windows では WSL で使います（[Windows で使う（WSL）](https://github.com/brainpad-whiterabbit/deguboard/blob/main/docs/usage.ja.md#windows-で使うwsl)）。
- **VS Code**：1.123 以上のデスクトップ版。
- **Git**：2.30 以上。
- **GitHub CLI（`gh`）**：任意。PR の工程（PR を開く・ready にする・マージする。`dg pr ready`・`dg pr merge` とエージェントの手順の動作）と、PR の状態をチケットに映すときに要ります。ボード・チケット・Git の事実による照合は gh がなくても動きます。GitHub なしで使うなら、config の `review.mode` を `local` にします。PR を使わず、dg は `gh` を呼びません（[PR を使わずに進める](docs/usage.ja.md#pr-を使わずに進める)）。
- **エージェント**：Claude Code を主に対応しています。Skill とフックは Claude Code 向けです。シェルを使えるほかのエージェント（Codex・Copilot CLI など）でも `dg` は使えますが、使用量（トークン）とモデルを取り込めるのは Claude Code だけです。フックがないと何が変わるかは[他のエージェントで使う](docs/usage.ja.md#他のエージェントで使う)にあります。

## 導入

1. **拡張を入れる**：VS Code の拡張機能のビューで `deguboard` を検索して **deguboard for VS Code** を入れるか、[Marketplace の拡張のページ](https://marketplace.visualstudio.com/items?itemName=deguboard.deguboard-vscode)の Install を押します。Marketplace を使えないエディタ（Cursor・VSCodium など）では、[GitHub Releases](https://github.com/brainpad-whiterabbit/deguboard/releases) の `deguboard-vscode.vsix` を取得し、コマンドパレットの **Extensions: Install from VSIX...** でそのファイルを選んで入れ、ウィンドウを再読み込みします。
2. **チェックリストに沿って進める**：リポジトリを開き、Activity Bar の deguboard のアイコンを押して、サイドバーのチェックリストに沿って進めます。満たしていない最初の項目に、理由が出ます。コマンドで直せるときは、ボタンと実行するコマンドも出ます。コマンドで直せないとき（git がない、remote に届かないなど）は、手で直してから「もう一度確かめる」を押します。ボードの項目では、チームのボードを取り込むか、新しく作ります。チームのボードを別のリポジトリに置いているなら、そちらを選び、リポジトリ（URL か remote 名）とブランチを入れて確かめてから取り込みます。
3. **推奨の項目を済ませる**：ボードができるといつもの画面に変わり、その上の帯に、まだ済んでいない推奨の項目が出ます。Claude Code の Skill（`/dgplan` など）とフックを入れ、`dg` コマンドを入れて、足された `.claude/.gitignore` をコミットします。`dg` コマンドは人だけでなくエージェントにも要ります。Skill とエージェントは、シェルで `dg` を呼んでボードを読み書きします。帯を消しても、サイドバーのタイトル行のチェックリストのアイコン（**セットアップ**）から、いつでもチェックリストを開き直せます。そこで **帯をまた出す** を押すと、帯が戻ります。

新しいボードは、作業ブランチを `main` から切って `main` へマージします（GitHub flow）。このブランチは config の `git.base_branch` です。`main` というブランチが手元のクローンにもリモートにもないときは、ボードを作るときに、リモートの既定のブランチ（`master` など）を代わりに書いて知らせます。既定のブランチを読めないときと、それがカンバンのデータのブランチのときは、`main` を書いて警告するので、最初のチケットに着手する前に、作業の元にするブランチを `dg config set git.base_branch <ブランチ>` で設定してください。Epic か Iteration ごとの feature ブランチにチケットを集めてから入れる進め方は、[ブランチ戦略を選ぶ](docs/usage.ja.md#ブランチ戦略を選ぶ)にあります。v1.14.0 までの git-flow・環境ブランチ・release ブランチのプリセットを使っていたボードは、[なくなったブランチの設定を置き換える](docs/usage.ja.md#なくなったブランチの設定を置き換える)を見てください。

チームの仲間は、拡張を入れて clone し、同じチェックリストに沿って進めれば同じボードが見えます。

このマシン・1 つのクローン・チームで使うのをやめるときは、使い方の細部の[アンインストール](docs/usage.ja.md#アンインストール)に沿って外します。拡張は最後に消します。

## 使い方

カンバンの操作はエージェントに頼みます。一般のカンバンツールと違い、カードをドラッグで動かしたり、画面から起票したり、Iteration・Epic・Plan を操作したりするボタンは置いていません。どの変更も dg の決まりの点検・Skill の点検・人の承認を通すためです。チケット詳細では、本文や Status などの属性を直接直せます。人が直接できる操作は、今後増やすかもしれません。

Activity Bar の deguboard のアイコンを押します。上のタブで **カンバン**・**バックログ**・**履歴** を切り替えます。作業は、行や見出しの吹き出し（**エージェントに頼む**）から頼みます。頼むことを選び、コピーした依頼文をエージェントに貼るか、開いているターミナルに送ります。依頼文は Skill の形と文章の形のどちらでも頼め、下の段のボタンで切り替えられます。

Claude Code では、「s3 を計画して」のように普通の言葉で言うだけでも、合う Skill が選ばれます。これは deguboard が入れた Skill を読む Claude Code が前提で、ほかのエージェントには文章の形で頼みます。Skill の一覧は、依頼の例とコマンドを含めて [使い方の細部](docs/usage.ja.md#skill-一覧) にあります。

### バックログ：思いつきをチケットにする

1. **起票する**：作りたいものを思いついたままの言葉で「この思いつきをチケットにして」のように頼みます（**エージェントに頼む** → **起票する**）。エージェントがコードを調べ、受け入れ条件と依存の付いた小さなチケットの案を出します。承認するとバックログに並びます。

   <img src="https://raw.githubusercontent.com/brainpad-whiterabbit/deguboard/main/packages/vscode/images/import.ja.gif" alt="雑な指示からチケットを起票する" width="560">

2. **詳細を読む**：行を押すとチケットが開きます。本文と属性はそこで直せます。
3. **検討する**：まだ曖昧なチケットは、**エージェントに頼む** → **検討する** を選ぶか、「t12 を検討して」と言います。エージェントが論点を選択肢で相談して決め、変更を承認するとチケットに反映します。

### カンバン：割り当て、計画し、並列に進める

カンバンは Iteration のチケットを Status ごとの列に出し、上の帯にその Iteration の計画（Plan）を出します。

1. **割り当てる**：バックログで行の左端を押してチケットを選び、下の **割り当てる** を押します（ボタンはおすすめの頼むことで、ほかは **▾** から選べます。1 件なら行の **エージェントに頼む** から）。エージェントが Iteration や Epic に入れる案を出し、承認するとカンバンの Todo に並びます。

   <img src="https://raw.githubusercontent.com/brainpad-whiterabbit/deguboard/main/packages/vscode/images/assign.ja.gif" alt="チケットを Iteration と Epic に割り当てる" width="560">

2. **計画を立てる**：カンバンの見出しで **エージェントに頼む** → **計画を立てる** を選びます。エージェントが依存から進める順を決め、Plan が上の帯に承認待ちで出ます。帯の Plan の行を押すと依存のグラフが開きます。

   <img src="https://raw.githubusercontent.com/brainpad-whiterabbit/deguboard/main/packages/vscode/images/plan.ja.gif" alt="進める順を計画して承認する" width="612">

3. **進める**：帯の Plan で **エージェントに頼む** → **Plan を進める** を選びます。待ちのないチケットを、エージェントがそれぞれの作業ブランチと worktree で同時に実装し、PR を出します。PR は品質ゲートが通ったら ready にし、人が承認したらエージェントがマージします。聞かずにマージするのは、カンバンの [Workflow](docs/usage.ja.md#workflow) がそのマージに承認を求めないときか、`--auto` なら通すとしていて `--auto` で始めたときだけです（値は `dg workflow show` で見られます）。ゲートを満たさない場合は、承認で越えられるのは一部の条件だけです。どの条件かは dg が決め、一覧は `dg gate --help` にあります。詳しくは[マージの承認の細部](docs/usage.ja.md#最後まで任せる)にあります。進むにつれて、グラフの色とカンバンの列が変わります。

   <img src="https://raw.githubusercontent.com/brainpad-whiterabbit/deguboard/main/packages/vscode/images/work.ja.gif" alt="エージェントが計画を並列に進め、承認を受けてマージする" width="612">

### 履歴：振り返って改善する

終わった Iteration で **エージェントに頼む** → **振り返る** を選びます。エージェントが実績（工程ごとの所要時間とトークン、失敗、やり直し）を見せ、チームが承認した観点ごとの指標を傾向つきで計算して、承認した改善を起票します。承認した指標がまだない観点には、エージェントが推薦の指標を示すので、承認したものだけを採ります。採用した指標もエージェントが見直し、何も教えなくなった指標は外すか差し替える案を示すので、承認した案だけを反映します。

<img src="https://raw.githubusercontent.com/brainpad-whiterabbit/deguboard/main/packages/vscode/images/retro.ja.gif" alt="指標を承認し、その推移から改善を起票する" width="560">

Claude Code では、deguboard が既定で読む会話記録から、トークンの数とモデル名を集計します。記録するのは数とモデル名だけで、会話の中身は記録しません。止めるしかたは[トークンを数える](docs/usage.ja.md#トークンを数える)にあります。

## 仕組み

チケットと Run はリポジトリのブランチに置き、画面もエージェントも同じ `dg` のコマンドを通り、フックがエージェントの手を借りずに Run を記録します。全体の構成、Run が記録する範囲、チケットの base のブランチの決め方は、[図で示しています](https://github.com/brainpad-whiterabbit/deguboard/blob/main/docs/how-it-works.ja.md)。チケット管理ツールと MCP の構成との[比較](https://github.com/brainpad-whiterabbit/deguboard/blob/main/docs/how-it-works.ja.md#チケット管理ツールと-mcp-との比較)も、割り切りとともに同じページにあります。

## ヒント

- [最後まで任せる](docs/usage.ja.md#最後まで任せる)：「s3 を自動でリリースまで進めて」と頼むと、Iteration のチケットを点検からリリースまで続けて進めます。どの段階で人を待つかは、カンバンの Workflow が決めます。
- [品質ゲートの段](docs/usage.ja.md#品質ゲートの段)：チケットごとに `high`（既定）・`low`・`free` を選べます。
- **データの置き場所**：カンバンのデータを[別のリポジトリ](docs/usage.ja.md#データを別のリポジトリに置く)に置くか、[手元だけ](docs/usage.ja.md#データを手元だけに置く)に置くか（公開リポジトリにチケットを出したくないときなど）、[1 つのリポジトリに複数のカンバン](docs/usage.ja.md#1-つのリポジトリに複数のカンバンを置く)を置けます。
- [エージェントへの指示を書く](docs/usage.ja.md#エージェントへの指示を書く)：`CLAUDE.md` か `AGENTS.md` に数行足すと、どの Skill にも当たらない頼みもカンバンに載り、リリースの手順も伝わります。
- [CLI で使う](docs/usage.ja.md#cli-で使う)・[Claude Desktop から使う（MCP）](docs/usage.ja.md#claude-desktop-から使うmcp)
- [他のエージェントで使う](docs/usage.ja.md#他のエージェントで使う)：シェルを使えるエージェント（Codex・Copilot CLI など）は準備が要りません。「`dg guide` を読んでから `dg` で進めて」と頼みます。

同期の競合・ラベルの軸・承認の通知・チケットへの移動などの残りは、[使い方の細部](docs/usage.ja.md)にあります。

## セキュリティとプライバシー

- 拡張はテレメトリを送らず、HTTP サーバーも起動しません。通信は `git` のリモートへの接続と、`gh` の GitHub への接続だけです。
- 拡張が書き込む場所・自分で実行するコマンド・ボタンを押したときにターミナルに入れるものと、Skill とフックの振る舞いは、使い方の細部の[書き込む場所と実行するコマンド](docs/usage.ja.md#書き込む場所と実行するコマンド)にあります。
- カンバンのデータのブランチに push できる人は、ボードを使うほかの人のマシンでコマンドを動かせます。`dg` が、共有の config に書かれたコマンドを確認なしに実行するためです。書き込む権限は、コードに push してよい人にだけ渡してください。[データを別のリポジトリに置く](docs/usage.ja.md#データを別のリポジトリに置く)ときは、特に気をつけてください。
- 脆弱性の報告先は [SECURITY.md](SECURITY.md)（英語）にあります。

## ドキュメント

- [使い方の細部](docs/usage.ja.md)：この README に収めない使い方
- [仕組み](docs/how-it-works.ja.md)：全体の構成、Run が記録する範囲、チケットの base のブランチの決め方を図で示し、チケット管理ツールと MCP の構成と比べます
- [要件定義書](docs/requirements.md)：今の仕様の正本
- [ADR](docs/adr/README.md)：設計判断の背景と理由
- [開発ガイド](docs/development.md)：このリポジトリで開発する人向け
- `dg --help` と `dg guide <topic>`：コマンドの一覧と、エージェント向けの手順の正本（CLI に同梱。英語）

## deguboard で作っています

deguboard は [Claude Code](https://claude.com/product/claude-code) と deguboard 自身で開発しています。変更はこのリポジトリのボードのチケットから始まり、エージェントが品質ゲートを通して、チケットの ID を書いた[プルリクエスト](https://github.com/brainpad-whiterabbit/deguboard/pulls?q=is%3Apr+is%3Amerged)にします。

## ライセンス

[MIT](https://github.com/brainpad-whiterabbit/deguboard/blob/main/LICENSE)。配布物に束ねた依存のライセンスは、ビルドで出る 3 つの `THIRD_PARTY_LICENSES.md`（VSIX の `dist/`・`dist/cli/`・`dist/web/`）にまとめています。
