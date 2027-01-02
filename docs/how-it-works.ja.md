# 仕組み

[English](how-it-works.md) | 日本語

このページでは、deguboard の全体の構成と、Run がどこからどこまでを記録するか、チケットの base のブランチがどう決まり、積み上げ・統合がどこに入るか、チケット管理ツールと MCP の構成とどう違うかを説明します。操作の仕方は[使い方の細部](usage.ja.md)に、約束は[要件定義書](requirements.md)（正本）に、判断の理由は [ADR](adr/README.md) にあります。このページはそれらを写しません。

## 全体の構成

![deguboard のアーキテクチャ。人とエージェントは入口（VS Code 拡張・CLI と MCP・dg hook。dg serve は開発用）を通り、入口はすべて Core のコマンド定義を呼ぶ。Core はデータのブランチ・作業ブランチ・このマシンの deguboard-local を読み書きし、リモートと GitHub と会話記録につながる](images/how-it-works.ja.svg)

矢印は依存と呼び出しの向きです。人とエージェントは入口を通り、入口はどれも Core の同じコマンドを呼びます。Core だけがデータを読み書きします。

- **入口**：VS Code 拡張・CLI と MCP・`dg hook` は、Core の同じコマンドを写すだけで、ロジックを持ちません。`dg serve` は配置の確認とスクリーンショットのための開発用の HTTP サーバーで、利用者の入口ではありません（`dg serve --help`・[ADR-027](adr/ADR-027-screen-vscode-writes-and-asks.md)）。フックの出来事の判定（Run を開く・閉じる、ツールの呼び出しを拒む）も Core にあり、フックの速い経路も同じ関数を呼びます。画面からの操作も、エージェントの `dg` も、同じ結果になります
- **Core**：ドメインのモデル・保存・カンバンの Workflow・Git の同期と照合・Run の記録・guide の本文を持ちます。エージェントの製品ごとの違い（フックの入力・会話記録の読み方）は `agents` に閉じ込めます。どのパッケージがどれに依存してよいかの規則は [ADR-033](adr/ADR-033-architecture.md) にあります
- **データ**：チケット・Epic・Iteration・Plan・Run は、1 件 1 ファイルで、データのリモート（`git.data_remote`。空ならコードのリモート `git.remote`、リモートの名前かリポジトリの URL も書ける）の orphan ブランチ（既定は `deguboard`。`git.data_branch`）に置き、push すればチームと共有されます。チケットの見直しの片付いていない指摘も同じブランチに置き（`reviews/<ticket>.yaml`）、担当を引き継いだ人に届け、チケットの作業が止まると（todo に戻す・done・abandoned・削除）消します。置き場所は変えられます（[データを別のリポジトリに置く](usage.ja.md#データを別のリポジトリに置く)・[データを手元だけに置く](usage.ja.md#データを手元だけに置く)・[1 つのリポジトリに複数のカンバンを置く](usage.ja.md#1-つのリポジトリに複数のカンバンを置く)）。サーバーやデータベースはありません。実行中の Run の記録・チケットを claim したセッションの記録・Plan とチケットの予約・ロックは、このマシンの `deguboard-local/` に置き、Git には入れません
- **照合**：`dg sync` が作業ブランチと PR の事実を見て、チケットを進めます（PR が ready になったら review、マージされたら done）
- **エージェント**：Skill か `dg guide <topic>` で手順を読み、`dg next` が返す次の一手を `dg` で進めます。Run はエージェントでなく、harness のフックが `dg hook` を通して記録します（[Run の記録の範囲](#run-の記録の範囲)と [ADR-025](adr/ADR-025-runs-by-hooks.md)）

## エージェントが次の一手を決める仕組み

エージェントは手順を覚えて動くのではありません。`dg next` に聞くたびに、dg がチケット・作業ブランチ・PR・Run・Plan（承認と待ち）・段の事実からその時点の段階を求め、次の 1 手を返します。段階は保存しないので、途中で止まっても同じ問いで続きから再開できます。

![エージェントが dg next に聞き、返った 1 手だけを行う流れ。dg はチケットの状態・作業ブランチ・PR・Run・Plan（承認と待ち）・段の事実から段階を求め、エージェントはその 1 手を行ってまた聞く。人だけが決めることは、人に聞く手として返る](images/how-it-works-next.ja.svg)

エージェントは、dg が返す 1 手だけを行い、また聞きます。マージの承認のように人だけが決めることは、dg が「人に聞く」手として返します。

### この節の決まり

- 手順の中身は dg にあり（Skill・`dg guide`・`dg next`。Skill も dg が同梱する手順）、エージェントは事実を見て、返った 1 手を行う
- 段階を保存しないので、止まっても `dg next` で続きから戻れる
- 人が決めること（マージの承認・リリース・やめる）は dg が止めて聞く。段（gate）で見直しの有無が変わる

### 書かないこと（リンク先）

- 手の一覧とやり方 → `dg guide work`・`dg next --help`
- 品質ゲートの条件 → [品質ゲートの段](usage.ja.md#品質ゲートの段)・`dg gate --help`
- 手順を guide の文章でなく dg に持たせた理由 → [ADR-011](adr/ADR-011-procedure-in-code.md)・[ADR-030](adr/ADR-030-flow-and-guide-in-core.md)

## Run の記録の範囲

Run は、1 回の AI の作業（実装・見直し・手直し）の記録で、使用量（トークン）と時間を持ちます。下の図の色の付いた区間が、それぞれ 1 つの Run です。区間の外の親セッションの作業は、どの Run にも入りません。

```mermaid
sequenceDiagram
  participant H as 人
  participant P as 親セッション
  participant K as Hooks (Claude Code)
  participant D as dg
  participant S as サブエージェント

  Note over P,D: どの Run にも入らない（親の作業）
  K->>P: セッションの開始で主体とセッション ID を環境に入れる
  P->>D: ticket claim --no-run --approved-by human（todo → in_progress）

  rect rgba(80,140,255,0.18)
  Note over K,S: Run 1 — implement（使用量はサブエージェントの会話記録だけ）
  P->>S: 印「deguboard: ticket=t12 step=implement」を付けて起動
  K->>D: Run を開く（開始は起動の時刻）
  S->>D: gate --only verify・draft PR
  S-->>P: 質問して止まる
  P-->>S: 答える（同じ Run の続き。待った時間は別に数える）
  K->>D: 止まったとき PR がある → Run を閉じる
  end

  P->>D: 受け入れ条件の印・PR の番号を記録

  rect rgba(255,170,60,0.18)
  Note over K,S: Run 2 — review
  P->>S: 印 step=review を付けて起動
  K->>D: Run を開く
  S->>D: run review-result（指摘の数・通ったか）
  K->>D: 止まったとき結果がある → Run を閉じる
  end

  rect rgba(80,200,120,0.18)
  Note over K,S: Run 3 — fix
  P->>S: 印 step=fix を付けて起動
  K->>D: Run を開く
  S->>D: push・run retry-reason
  K->>D: 止まったとき開始より後の push がある → Run を閉じる
  end

  Note over P,D: どの Run にも入らない
  P->>D: pr ready（照合で in_progress → review）
  H->>P: マージを承認
  P->>D: pr merge・片付け（review → done）
  K->>D: セッションの終わりに、開いたままのサブエージェントの Run を閉じる
```

### 範囲の決まり

- **開く**：親が頼む文の 1 行目に印 `deguboard: ticket=<id> step=<step>` を書いてサブエージェントを起動すると、フックがその Run を開きます。印のない起動（調べものなど）は Run になりません
- **閉じる**：サブエージェントが止まったとき、その step を終えた事実（実装は PR、見直しは結果の記録、手直しは開始より後の push）があれば閉じます。`review.mode` が `local` でコードのリモートがないときは PR も push もないので、実装と手直しは開始より後の作業ブランチへのコミットで閉じます。なければ閉じずに待ち、再開した後の作業も同じ Run に数えます
- **使用量**：その Run のサブエージェントの会話記録だけから数えます。エージェントの自己申告の数字は書きません。数えるのは `metrics.read_transcripts` が true のときだけです（既定は true で、止めるには false にします。[トークンを数える](usage.ja.md#トークンを数える)）。親セッションのトークンは、どの Run にも入りません

### 図に描いていない場合

- 段（gate）が `low` のチケットには見直しの Run がありませんが、ready の前に base を取り込むときに競合で止まると、手直しの Run が開きます。`free` には見直しと手直しの Run がありません（[品質ゲートの段](usage.ja.md#品質ゲートの段)）
- フックが届くセッションでは、印で頼んだサブエージェントだけが Run を持ちます。agent の `ticket claim` はそこでは Run を開かず、親が自分で進める作業（PR の要らない作業など）はどの Run にも入りません
- フックが届かないエージェントでは、印で頼んだサブエージェントの Run は記録されず、親が自分で進める作業は claim が Run を開きます（もう一度の claim と `run start` も開きます）。Claude Code 以外のエージェントは名前を `--agent` で渡します。渡さないと claim は Run を開かず、`run start` は使い方の誤りになります。届いているかは `dg hooks check` で確かめます（[他のエージェントで使う](usage.ja.md#他のエージェントで使う)）
- 使用量・ツールの回数・親の依頼を待った秒数・検査とテストを回した秒数は、`metrics.read_transcripts` が false（既定は true）か、`DEGUBOARD_NO_TRANSCRIPTS` の設定があると空のままです。4 つとも Claude Code でだけ数えます（[トークンを数える](usage.ja.md#トークンを数える)）
- 段が `high`・`low` のチケットの ready の前に、リモートの作業ブランチが今の base を含まないときは、`dg next` が base を取り込んで push する手を返し、Run は開きません（細部は `dg next --help`）
- 端のケース（落ちたセッションの残り、持ち主のない見直しの結果、次の区切りまで開いたままの手直しの Run など）は、`dg hook --help` と [ADR-025](adr/ADR-025-runs-by-hooks.md) にあります

## ブランチの決め方

チケットには base のブランチがあります。作業ブランチを切る元であり、PR をマージする先です。base は claim のときに一度決まり、チケットに記録されます。設定でどの戦略を選ぶかは、[ブランチ戦略を選ぶ](usage.ja.md#ブランチ戦略を選ぶ)にあります。

### base の決まり方

```mermaid
flowchart LR
  T["チケットの指定 base<br/>（作成・更新のとき）"] -->|ある| R["その値を使う"]
  T -->|ない| E["Epic の base"]
  E -->|ある| R
  E -->|ない| I["Iteration の base"]
  I -->|ある| R
  I -->|ない| F["feature モードで、チケットが<br/>単位の Epic か Iteration に入っている"]
  F -->|はい| W["e3-login か s5-search<br/>（claim が名前を付けて、その base に書く）"]
  W --> R
  F -->|いいえ| D["git.base_branch"]
  D --> R
  R --> C["claim が base と出どころ（base_from）を記録する"]
  C --> U["作業ブランチを切る・品質ゲート・マージ・照合・片付けは、この base を読む"]
```

feature モード（`git.branching.mode: feature`）では、作業ブランチを切る claim が、base が書いていないチケットの Epic（`git.branching.unit` によっては Iteration）に feature ブランチを base として与えます。ブランチの名前は `<ID>-<値>`（`e3-login`）で、値は claim が渡す短い英語です（省くと ID だけ）。claim はその名前を Epic か Iteration の base に書き、リモートになければ `git.base_branch` からブランチを作ります。後のチケットは書いてある base として読み、モードを `github-flow` に戻しても同じです。

チケットのラベルは base を決めません。記録した base は、後で config・Epic・Iteration を変えても動きません。動かすのは `dg ticket update --base` と、下の積み上げた作業の付け替えだけです。

チケットの画面は、記録した base を「作業」の組に出します。base が自分の指定でないときは、その出どころ（`base_from`）を横に添えます。`dg ticket show` は `base` と `base_from` を返します。Epic と Iteration の画面は、それぞれが指定した base を出します。チケットに指定がないとき、その base がチケットの base の元になります。

### 統合・積み上げ

図は 1 つずつの場合を示します。チケットの名前は例です。

**統合（promote のチケット）。** 長く続くブランチ（図では feature ブランチの `e3-login`）を `main` へ入れます。promote のチケットは 2 つのブランチを記録します。入れる元の `from`（`e3-login`）と、入れる先の `to`（`main`）です。`from` がそのまま作業ブランチに、`to` が base になるので、PR の head は長く続くブランチそのものになります。`from` が dg の作った Epic か Iteration の base で、そのチケットがすべて done になると、`dg next` が `git.base_branch` へ入れる promote のチケットの起票を勧めます。起票は人が承認します。このブランチを統合するまで、dg はその Epic・Iteration を閉じるのを拒みます。`develop` から `main` へのような、ほかのブランチの組は勧めないので、人が `dg ticket create "<タイトル>" --promote-from <from> --promote-to <to>` で起票します。

```mermaid
gitGraph
  commit id: "main"
  branch e3-login
  commit id: "t20 の作業"
  commit id: "t21 の作業"
  checkout main
  merge e3-login id: "t30 統合（マージコミット）"
```

**積み上げた作業。** チケット t11 は t10 の作業ブランチを base にします。`dg ticket update t11 --base t10-a` でそれを設定し、claim は t11 の作業ブランチを `t10-a` から切るので、PR は `t10-a` へ向きます。t10 が done になると、`dg sync` が t11 の base を t10 の base（`main`）に書き換え、PR の向きを `main` に変え、`main` を t11 の作業ブランチへ merge で取り込みます。rebase はしないので、push 済みのコミットは残ります。

```mermaid
gitGraph
  commit id: "main"
  branch t10-a
  commit id: "t10"
  branch t11-b
  commit id: "t11"
  checkout main
  merge t10-a id: "t10 をマージ"
  checkout t11-b
  merge main id: "sync が main を取り込む"
  commit id: "t11 の作業を続ける"
```

### この節の決まり

- base は claim のとき、その時点で当たる最初の出どころから決めて記録し、あとはその記録で判定する（出どころは `base_from` に残る）
- promote のチケットは、長く続くブランチ `from` を作業ブランチにし、ほかの出どころより先に `to` を base に記録する
- 積み上げた作業は、前のチケットが done になると `dg sync` が付け替える。それまで前の作業ブランチは残す

### 書かないこと（リンク先）

- 出どころの順、claim が記録すること・拒むこと → `dg ticket claim --help`
- `dg next` が勧めること・その条件 → `dg next --help`
- 積み上げた作業の付け替えの細部と、しないこと → `dg sync --help`
- base を 1 チケットごとに持つ理由と、ブランチ戦略のモードを 2 つ持つ理由 → [ADR-039](adr/ADR-039-branching.md)
- 長く続くブランチの統合を専用のチケットにする理由と、`dg next` がどの統合を勧めるか → [ADR-040](adr/ADR-040-promote.md)

## チケット管理ツールと MCP との比較

Jira・Redmine・GitHub Projects などのチケット管理ツールに MCP サーバーを足せば、エージェントもチケットを読み書きできます。ただ、その構成で決まるのはチケットの置き場所までで、作業の進め方と決まりを守るかどうかはエージェントへの指示書に任されます。deguboard は開発の流れそのものを dg に持たせ、エージェントは dg の判定に従って進みます。次の表は 2 つの構成を比べたもので、✅ は有利な側です。

| 軸                   | 観点                     | チケット管理ツール＋MCP                                            | deguboard                                                                                                                                              |
| -------------------- | ------------------------ | ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| エージェントに任せる | 次に何をするか           | エージェントが指示書と会話から判断する                             | ✅ dg がチケット・作業ブランチ・PR・Run の事実から次の 1 手を返す                                                                                      |
|                      | 中断と再開               | 続きは会話の文脈と人の説明に頼る                                   | ✅ 段階を保存せず事実から求めるので、同じ依頼で続きから再開する                                                                                        |
|                      | 並列の作業               | 作業ブランチと作業場所は人かエージェントが用意する                 | ✅ claim でチケットごとに作業ブランチと worktree を作り、待ちのないチケットをエージェントが並列に実装する                                              |
| 決まりと承認         | 人の承認                 | どこで人に聞くかを指示書に書き、守るかはエージェント次第           | ✅ 人に聞く操作を Workflow で決め、承認の記録のない操作と人だけが行える操作は、dg がエージェントに拒否する                                             |
|                      | 品質ゲート               | CI の検査とブランチ保護で組める                                    | 検査と、別のエージェントによる独立した見直しを、見直したコミットに結びつけてチケットの段ごとに判定する。満たさない PR のマージには人の承認が要る       |
|                      | エージェントの誤操作     | MCP のトークンに許された範囲で操作する。手順に合うかは指示書に頼る | ✅ 決まりに合わない操作は dg が拒否する。dg を通さないマージとデータの書き換えはフックが止め、すり抜けたデータの書き換えは dg が次のコマンドで見つける |
| 測って改善           | エージェントの作業の記録 | エージェントの作業ごとの記録はない                                 | ✅ フックが作業（Run）ごとに時間・やり直しを記録し、止めない限りトークンも記録する                                                                     |
|                      | 振り返りの指標           | 人の作業の指標（ベロシティ・バーンダウンなど）が揃っている         | チームで決めた指標の推移を Run の記録から計算し、改善を起票する                                                                                        |
| チームで共有         | 同時編集の競合           | ✅ サーバーが一元管理するので、競合が起きにくい                    | 項目ごとに自動で解き、解けない競合は両側の値を示して人が選ぶ                                                                                           |
|                      | 見られる人               | ✅ エンジニア以外も Web で見られ、権限も細かく分けられる           | リポジトリを clone して VS Code か CLI を使う人                                                                                                        |
|                      | 他のサービスとの連携     | ✅ 豊富                                                            | Git と GitHub だけ                                                                                                                                     |
| 導入と運用           | 置き場所                 | 外部のサービスかサーバー。エージェントは MCP の認証を通して読む    | ✅ リポジトリのブランチ。clone すれば人もエージェントも同じボードを読める                                                                              |
|                      | 導入の手間と費用         | サービスの契約か、サーバーの運用が要る                             | ✅ 拡張を入れてチェックリストに沿うだけ。MIT ライセンスで、サーバーは要らない                                                                          |

フックがすべて効くのは、今は Claude Code だけです。シェルを使えるほかのエージェント（Codex・Copilot CLI など）でも Workflow と品質ゲートの判定は同じですが、Run はチケットの操作（`--agent` を付けた claim が実装の Run を開く）とエージェント自身の `dg run` の呼び出しでしか残らず、使用量（トークン）も取り込まれません。dg を通さないマージとデータの書き換えをその場で止めるものはありません（データの書き換えは、dg が次に動いたときに見つけて書き込みを止めます）。違いは[他のエージェントで使う](usage.ja.md#他のエージェントで使う)にあります。
