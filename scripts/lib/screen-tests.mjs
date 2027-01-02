// mise run screen:related（scripts/test-screens.mjs。mise run verify:related の最後の段）が、変えたファイルから
// screen:browser と screen:vscode のどれを回すかを決める。どちらも数分かかりブラウザか VS Code が要るので、マージの検査
// （verify:fast）には入れない。s45 で ticket move の開始の規則を変えた PR（t1223）が screen:browser を壊したまま入った（t1235）ため、
// 見直しの前の検査で選ぶ（t1292）。
// git もファイルも読まない。振る舞いは test/scripts/screen-tests.test.ts が確かめる。
// import はたどらず、下の表のパスだけで選ぶ（test:related と同じく、たどると core を 1 つ変えただけで毎回回るため）。
// 表にない経路で壊れたものは、audit の前とリリースの前の verify:full が screen:browser と screen:vscode の全部で見る

import { isTestFile } from "./related-tests.mjs";

/** 回すタスクの名前。この順で回す */
const SCREEN_SUITES = ["screen:browser", "screen:vscode"];

/**
 * 回すタスクを選ぶパスの表（対象のパスの正本）。
 * - Web の画面：screen:browser が開く packages/web/dist と、screen:vscode の Webview が同梱する画面の元
 * - 拡張：VS Code の実機の左パネル（Webview の器・訳・アイコン・manifest）
 * - server：screen:browser が startServer で直に立てる dg serve（コマンドの経路と packages/web/dist の静的な配信）。
 *   screen:vscode の Webview は server を通らないので screen:browser だけ
 * - core：packages/core/src/workflow/resolve.ts の既定値と、test/layout・test/vscode の準備が呼ぶコマンドと検査が画面から
 *   動かすコマンドの定義と、そのコマンドが何を拒み・始め・書くかを決める判定（準備の手順が通らなくなり、画面が描けなくなるため）。
 *   設定画面のブランチ戦略の節が動かす config.branching・config.branching.set（branching.ts と、書く値を決める
 *   branching-set-judge.ts）もここに入れる（t1399）。準備が直に import する core のファイル（run/record.ts・git/write.ts・
 *   一時リポジトリを作る git-fixture.ts。src/index.ts を除く）も入れる。
 *   Epic・Iteration を閉じるのを拒む判定（close-base.ts・close-base-judge.ts。test/layout の準備が iteration.close を呼ぶ）と、
 *   設定画面のブランチ戦略のグラフを組むモデル（model/branching.ts・model/branching-graph.ts。t1446）と、それが直に使って
 *   レーンの名前・統合の線・マージの方法を決めるモデル（model/ticket-base.ts・promote.ts・merge-method.ts。t1455）と、
 *   Workflow のタブの図の並びと印の元を決める workflow/diagram.ts（t1480）と、それが直に使って印の元になる効き方と
 *   段階・境目・動きの並びを決める workflow/conditions.ts・model/workflow.ts（t1490）・検証の場面の一覧の model/verify.ts（t1624）も入れる。
 *   頼むことの候補（ask.ts）と履歴（history.ts）も入れる。導入のチェックリストとアンインストールの節が動かす
 *   setup-check.ts・uninstall.ts・skill-files.ts・hook-settings.ts は、VS Code の実機だけが開くので screen:vscode だけ（t1514）。
 *   準備が呼ぶコマンドや検査が画面から動かすコマンドを増やしたら、その定義のファイルをここに足す（コマンドの定義と、
 *   準備の直の import と、グラフを組むモデルと workflow/diagram.ts の直の import の漏れは test/scripts/screen-tests.test.ts が見る）
 * - 依存：pnpm-lock.yaml（t1560）。理由は下の行のコメント
 * - それぞれの検査のファイルと vitest の設定
 */
export const SCREEN_PATHS = [
  {
    pattern: /^packages\/web\/(?:src\/|index\.html$|vite\.config\.ts$)/,
    suites: ["screen:browser", "screen:vscode"],
  },
  {
    pattern:
      /^packages\/vscode\/(?:src\/|media\/|l10n\/|package(?:\.nls(?:\.[a-z]+)?)?\.json$|vite\.config\.ts$)/,
    suites: ["screen:vscode"],
  },
  {
    pattern:
      /^packages\/core\/src\/(?:workflow\/(?:resolve|diagram|conditions)\.ts|commands\/(?:ticket|ticket-claim|iteration|epic|plan|run|setup|sync|lint|lint-judge|config|shared-data-target|label|retro|workflow|client|claim-judge|claim-setup|work-iteration-judge|run-close-judge|ticket-base|base-create-judge|run-open-judge|branching|branching-set-judge|close-base|close-base-judge|ask|history)\.ts|model\/(?:branching|branching-graph|ticket-base|promote|merge-method|workflow|verify)\.ts|run\/record\.ts|git\/write\.ts)$/,
    suites: ["screen:browser", "screen:vscode"],
  },
  {
    pattern:
      /^packages\/core\/src\/commands\/(?:setup-check|uninstall|skill-files|hook-settings)\.ts$/,
    suites: ["screen:vscode"],
  },
  { pattern: /^packages\/server\/src\//, suites: ["screen:browser"] },
  {
    pattern: /^packages\/core\/test\/helpers\/git-fixture\.ts$/,
    suites: ["screen:browser", "screen:vscode"],
  },
  // 依存（react・vite など）を上げると画面が変わりうる。package.json ではなく lockfile で選ぶのは、パッケージの版だけを上げる変更
  // （mise run release:version）も package.json を変えるため。lockfile はパッケージ自身の版を持たないので、依存の変更だけに当たる。
  // どの依存が変わったかはパスではわからないので、画面に関わらない依存の変更でも回る
  { pattern: /^pnpm-lock\.yaml$/, suites: ["screen:browser", "screen:vscode"] },
  { pattern: /^(?:test\/layout\/|vitest\.layout\.config\.ts$)/, suites: ["screen:browser"] },
  { pattern: /^(?:test\/vscode\/|vitest\.vscode\.config\.ts$)/, suites: ["screen:vscode"] },
];

/** 画面を変えないファイルか（mise run test が回す単体のテスト・その snapshot・型の宣言） */
function isIgnored(file) {
  return isTestFile(file) || file.includes("/__snapshots__/") || /\.d\.[mc]?ts$/.test(file);
}

/** 知らせに並べるファイルの数の上限 */
const LISTED = 3;

/** ファイルの一覧を、上限までの名前と残りの数にした文 */
function listFiles(files) {
  const shown = files.slice(0, LISTED).join(", ");
  return files.length > LISTED ? `${shown}, and ${files.length - LISTED} more` : shown;
}

/**
 * 変えたファイル（changed。分岐点からの差分と未追跡のファイルで、消したファイルを含む）から回すタスクを決める。
 * 消したファイルも画面を変えるので外さない。suites は SCREEN_SUITES の順で、messages は標準エラーに 1 行ずつ出す知らせ。
 * suites が空なら何も回さずに成功で終わる
 * @param {readonly string[]} changed
 * @returns {{ suites: string[], messages: string[] }}
 */
export function planScreenRun(changed) {
  /** @type {Map<string, string[]>} */
  const reasons = new Map();
  for (const file of changed) {
    if (isIgnored(file)) continue;
    for (const entry of SCREEN_PATHS) {
      if (!entry.pattern.test(file)) continue;
      for (const suite of entry.suites) {
        const files = reasons.get(suite) ?? [];
        if (!files.includes(file)) files.push(file);
        reasons.set(suite, files);
      }
    }
  }
  const suites = SCREEN_SUITES.filter((suite) => reasons.has(suite));
  const messages =
    suites.length === 0
      ? [
          `screen:related: no changed file affects the screens; skipping ${SCREEN_SUITES.join(" and ")}`,
        ]
      : suites.map(
          (suite) => `screen:related: running ${suite} for ${listFiles(reasons.get(suite) ?? [])}`,
        );
  return { suites, messages };
}
