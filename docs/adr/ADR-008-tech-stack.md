# ADR-008 技術構成と開発環境

- ステータス：承認

## 要約

言語は TypeScript（Node.js 24・pnpm workspace）、画面は React、VS Code 拡張は Vite で CommonJS に、同梱の CLI は ESM の入口と本体の chunk に束ねる。作業のコマンドは `mise run` に統一し、CI で検査はせずローカルの検査をマージの条件にする。マージの条件は速い検査（`mise run verify:fast`）にし、全体の検査（`mise run verify:full`）は audit の前とリリースの前に回す。GitHub Actions は、Release に添付した VSIX を Marketplace に出すことだけに使う。lint は oxlint、整形は oxfmt を使う。

## 背景

[ADR-033](ADR-033-architecture.md) の構成を何で作るか、開発環境をどう揃えるかを決める。AI エージェントが主に実装するので、ツールの入口が 1 つで、速く、設定が少ないことを重視する。

## 決定

### 言語とランタイム

- TypeScript、Node.js 24、pnpm workspace。どのパッケージも `private` にし、npm に出さない（`dg` は拡張に同梱する。[ADR-027](ADR-027-screen-vscode-writes-and-asks.md)）
- 型検査と core・server・cli のビルドは TypeScript 7（Go で書かれたネイティブ版の tsc）で行う。tsc の JS API には依存しない（lint は oxlint、変換は Vite と Vitest の oxc なので、typescript を import するツールは無い）
- スキーマと検証は Zod。CLI は commander。UI は React（Vite でビルド）。テストは Vitest
- HTTP サーバーは Node 標準の `node:http` で書き、フレームワークを入れない。要るのはコマンドの呼び出しと静的ファイルの配信だけなので、小さなルータで足りる（エンドポイントは `packages/server/src/app.ts`）
- git と gh は `child_process.execFile` で引数配列として呼ぶ。シェルを経由しない
- MCP は公式の `@modelcontextprotocol/server` の低水準の `Server` と stdio の transport を使い、検証は core の `runCommand` に任せる（高水準の `McpServer` は Zod のスキーマを自分で変換・検証するので、二重になる）。ツールの一覧の作り方は `packages/cli/src/mcp.ts` の冒頭
- DB は使わない（ADR-033）

### ツールと作業コマンドは mise に統一する

- `mise.toml` で node と pnpm の版を固定する。開発者は `mise install` でツールを揃える
- 作業のコマンドは `mise run <task>` を唯一の入口にする。タスクの一覧は mise.toml が正本（`mise tasks`）
- タスクは pnpm scripts を呼ぶだけにし、同じ内容を 2 か所に書かない。pnpm scripts は mise から呼ばれる前提で、人は `mise run` だけ覚える
- 依存の追加・更新・削除は、pnpm の選択肢をそのまま使えるようタスクにせず、mise の固定した pnpm で行い、lockfile をコミットする。版は固定する（コマンドと `savePrefix` は [development.md の「ビルドとテスト」](../development.md#ビルドとテスト)）
- 検査のタスクは、dg が呼ぶ `verify:*`・`scan` と、`verify:*` の中で回す `lint`・`test`・`screen` に分ける。コロンのない名前はその種類の全部、コロン付きはその一部にする。何を回すかと、どれがどれを含むかが、名前から分かるようにするため。`test` だけは例外で、渡したパスのテストだけを回し、パスがなければ何も回さずに失敗する。全部は `test:all` が回す
- `verify:full` は全体の検査で、書式・lint（コード・文書・使わない export・テストの観点の対応）・型・テスト・画面のテストを検査する（順は mise.toml）。`scan` は入れない。コードが同じでも結果が変わるので分け、公開の直前に毎回回す
- `verify:fast` は速い検査で、書式・lint・型と、テストのうち git を使わないものの全部・E2E・変えたファイルに関わるものを検査する。git を使うかを見分けられないテストは回す（見分け方は `scripts/lib/fast-tests.mjs`）
- CI で検査はしない。検査は作業者がローカルで通すことにとどめ、マージの条件にする
- マージの条件にする検査（ready と merge の場面の検証。割り当ては `dg workflow show`）は `verify:fast` にする。`verify:full` は audit・release・publish の場面に割り当て、audit の前は base の先端、リリースの前は PR の先端とマージ後の base の先端で通っていることを dg が確かめる（[ADR-026](ADR-026-guard-pr-and-data.md)）。`scan` は publish にだけ足す（手順は [development.md の「リリース」](../development.md#リリース)）
- 全体の検査が落ちたら、直すか原因の変更を戻して全体が通るまで、その base への次のマージを止める（マージの後に毎回は回さない判断は [ADR-026](ADR-026-guard-pr-and-data.md)）。`scan` が落ちたときは、変更で base が壊れたのではないのでマージは止めず、公開だけを止める

### 拡張の公開だけ GitHub Actions を使う

- Release を公開したとき（`release: published`）だけ走るワークフロー（`.github/workflows/publish-extension.yml`）が、その Release に添付した VSIX を VS Code Marketplace に出す。build も検査もしない。出すのは手元で検査を通して作り、Release に添付した VSIX そのもの
- Marketplace へは PAT を置かず、trusted publishing（`vsce publish --oidc`。GitHub の OIDC のトークンを引き換える）で出す。secret は置かない
- 公開の job は GitHub の environment で人の承認を待つ。承認は公開した本人がしてもよい。防ぐのは誤った公開で、承認者のアカウントから漏れたトークンは防がない

### lint は oxlint、整形は oxfmt

- lint は oxlint（`.oxlintrc.json`）。既定の `correctness` から始め、規則は必要になったときに足す。指摘は直し、直すと振る舞いが変わるものと誤検知だけを行ごとに理由を書いて外す（plugin の選び方は [development.md の「ビルドとテスト」](../development.md#ビルドとテスト)）
- 整形は oxfmt（`.oxfmtrc.json`）。既定の設定から始める
- ESLint・Prettier・Biome は入れない
- 版は package.json に固定する

### 画面（web）は依存を少なく

- React 19 を Vite でビルドし、相対パスで出して `dg serve` でも VS Code の Webview でも読めるようにする（`packages/web/vite.config.ts`）
- CSS は自前で、VS Code の `--vscode-*` 変数を基準にする（Webview の外での既定値は `styles.css` の冒頭）
- ドラッグ＆ドロップは置かない（[ADR-027](ADR-027-screen-vscode-writes-and-asks.md)）。画面の切り替えは URL のハッシュで自前。状態管理のライブラリは入れず、React の context だけで持つ
- 更新は書き込み後の読み直しとポーリング（VS Code では拡張ホストのファイルの見張り。`packages/vscode/src/watch.ts`）。WebSocket と SSE は入れない
- テストは Vitest + Testing Library + jsdom で、`CommandClient` を差し替えて画面を結合して確かめる

### VS Code 拡張と同梱の CLI は Vite で束ねる

- 拡張ホストは CommonJS を読むので、`packages/vscode` は Vite の SSR ビルドで CommonJS の 1 ファイル `extension.cjs` に束ねる（`packages/vscode/vite.config.ts`）。拡張のためのバンドラは増やさない（esbuild や webpack は入れない）
- VSIX に同梱する CLI も同じ Vite で ESM に束ね、小さな入口（`dist/cli/dg.mjs`）と、依存ごと束ねた本体の chunk（同じディレクトリ）に分ける（`packages/vscode/vite.cli.config.ts`）。入口は Node のコンパイルキャッシュを有効にしてから本体を読む。キャッシュは有効にした後に読むモジュールにだけ効くので、1 つのファイルに束ねると、呼ばれるたびに（フックは使うたびに）本体をコンパイルし直す。ネイティブのモジュールを含まないので、VSIX はプラットフォームごとに分けない
- 拡張の `engines.vscode` は拡張ホストが Node 24 になった版からにし、束ねる core の Node 24 に揃える（版の理由は [development.md の「ビルドとテスト」](../development.md#ビルドとテスト)）
- VSIX は `@vscode/vsce` で作る（`mise run vsix`）
- 実機の確認（`mise run screen:vscode`）は `@vscode/test-electron` で VS Code 本体を落とすだけに使い、起動と操作は Playwright の `_electron` で行う。VS Code の版は固定する。ダウンロードと画面が要るので、マージのたびに回る `verify:fast` には入れず、`verify:full` に入れる（細部は `test/vscode/host.ts` の冒頭）

### 文書の検査

- 文書は `mise run lint:docs` が検査する。検査する範囲は [ADR-001](ADR-001-doc-strategy.md#重複と参照の検査) のとおり。`mise run lint` に含め、どの `verify:*` も回す

## 理由

- 入口が `mise run` の 1 つなら、エージェントも人も CLAUDE.md の 1 行で使い方がわかる。ツールの版が固定されるので、マシンごとの差で壊れない
- oxlint と oxfmt は同じツールチェーン（oxc）で、ESLint と Prettier より桁違いに速く、設定がほとんど要らない。エージェントが毎回の変更で検査を回すので、速さがそのまま開発速度になる
- TypeScript 7 は 5.9 に比べて型検査が約 4 倍速い（このリポジトリで 11.8 秒から 2.7 秒）。emit の JS は同じで、.d.ts は union の並びが安定するだけで 5.x でも読める。7.0 には JS API と言語サーバのプラグインが無いが、どちらも使っていない
- Zod は型とスキーマを 1 か所に書け、`core/commands` の入力スキーマから CLI のヘルプと HTTP の検証を生成できる
- `execFile` で引数配列として呼べば、ブランチ名やタイトルにシェルの特殊文字が入っても安全
- HTTP にフレームワークを入れないのは、エンドポイントが core のコマンド定義から機械的に決まり、ルーティングの表現力が要らないため。依存が減り、`127.0.0.1` に閉じるローカルの用途に合う
- Vitest は TypeScript と ESM をそのまま扱え、workspace のパッケージをまとめて走らせられる
- CI で検査しないのは、実装するのが主にエージェントで、変更のたびにローカルで検査を回すから。同じ検査を CI でもう一度回しても得るものが少なく、ワークフローの保守が増える
- マージの条件を速い検査にするのは、全体の検査を PR の ready とマージのたびに回す待ちが、並列の作業のボトルネックになったため（2026-12 の直近 40 件の中央値は約 6 分半で、テストの段は lock で 1 本ずつになる）。時間の約 9 割は git を使うテストなので、変更に関わらない分を外せば大きく縮む。外した分は audit の前とリリースの前の全体の検査が見るので、落ちたまま公開はしない
- 見分けられないテストを回す側に入れるのは、見分けを誤ったときに、回すべきテストが黙って抜けるのでなく、遅くなる側へ倒すため
- `test` を例外にするのは、全部のテストに数分かかり、作業の途中のエージェントが引数なしで打って全部を回すことがあったため。`lint` は短く終わり、`screen` は途中に打つ場面が少ないので、例外にしない
- 全体が落ちたら次のマージを止めるのは、壊れた base に変更を重ねると、原因のマージを絞りにくくなり、戻すのも難しくなるため
- 公開だけ GitHub Actions に置くのは、Marketplace の trusted publishing が GitHub Actions の OIDC でしか使えず、手元から出すには期限のある PAT を人が持ち回すことになるから。公開する VSIX は利用者が Release から落とすものと同じにし、SHA256 を本文に載せた VSIX をそのまま出す。CI で build し直すと、手元で検査した VSIX と別のものが出る

## 採らなかった案

- **TypeScript 5.9 や 6.0 に留める**：型検査が遅く、残る JS API はこのリポジトリで使わない
- **ESLint + Prettier**：設定と plugin が多く、遅い
- **Biome**：oxc の方が速く、Prettier との互換が高い
- **npm scripts を直接使う**：ツールの版が揃わず、入口が `npm run` と `mise` の 2 つになる
- **Hono や Fastify**：コマンドの呼び出しと静的ファイルの配信が主な用途では依存が増えるだけ
- **Turborepo や Nx**：パッケージが 5 つで、pnpm workspace の `-r` で足りる
- **Tailwind**：Webview のテーマは CSS 変数で渡るので、変数を直接使う自前の CSS の方が短い
- **react-router**：Webview では遷移できず、画面が少ないのでハッシュの解析で足りる
- **Redux や Zustand**：状態が少なく、書き込みのたびに読み直す方が CLI との整合が取りやすい
- **ネイティブの Windows 対応**：起動ファイル・PATH・rename の挙動を作り直す必要があり、WSL で足りるため
- **Node 22（LTS）**：VS Code の拡張ホストの Node 24 と揃える
- **`dg` を npm に公開して `npm i -g` で入れてもらう**：利用者に Node.js と npm を求め、入口が拡張と npm の 2 つになり、拡張と CLI の版がずれる。拡張に `dg` を同梱して入口を 1 つにする
- **Marketplace の PAT を secret に置いて出す**：期限が来るたびに人が作り直し、漏れると誰でも出せる。trusted publishing なら置く秘密がない
- **Open VSX にも出す**：出すには期限のあるトークンを secret に置いて人が持ち回すことになる。Marketplace を使えないエディタ（Cursor・VSCodium など）には、GitHub Releases の VSIX を手で入れてもらう（手順は [README の「Installation」](../../README.md#installation)）
- **Marketplace への公開に、公開した人と別のアカウントの承認を必須にする**：漏れたトークンにもある程度効くが、リリースのたびに手間が増える
- **全体の検査を PR の ready とマージのたびに回す**：変更に関わらない失敗もマージの前に見つかるが、1 回に数分かかり lock で 1 本ずつになるので、並列のマージがその待ちで詰まる
- **速い検査で、git を使うテストを名前や置き場所の一覧で外す**：一覧から漏れたテストや、新しく足したテストの扱いが決まらず、回すべきテストが黙って抜ける。字面の印で見分け、印のないものは回す
- **公開のワークフローで build と検査を回してから出す**：手元で検査して Release に添付した VSIX と別のものが出て、検査も二重になる
- **拡張を esbuild や webpack で束ねる**：web のビルドに使っている Vite で足りる
- **oxlint の版を留めたまま、規則 `react(immutability)` を off にする**：web の React の不変性の違反を検査で見つけられなくなる
