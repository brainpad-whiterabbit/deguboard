// README（と、そこから作る拡張の README）に載せる使い方の GIF（packages/vscode/images/ の 5 本）を、英語と日本語の 2 通りで録り直す。mise run gifs から呼ぶ。
// 英語は import.gif などで README.md（と拡張の README）が、日本語は import.ja.gif などで README.ja.md が引く（t879）。引数に名前（import.gif・import.ja.gif など）を渡せばその分だけ録る。
// 5 本は README の流れ（起票 → 割り当て → 計画 → 並列の実装 → 振り返り）の順で、import・assign・plan・work・retro（t844）。README の冒頭は GIF ではなく開発の流れの図（同じ場所の flow.png・flow.ja.png。元は flow.svg・flow.ja.svg）。
// 一時ディレクトリに bare リモート付きのリポジトリを作って見本のチケットを起票し、dg serve の左パネルの画面を
// Chromium（playwright-core）で操作して 1 コマずつスクリーンショットを撮り、gifenc で GIF にまとめる。ffmpeg などの外のツールは使わない。
// VS Code 本体は録れないので、Activity Bar・エディタ・ターミナルの部分は画面の外枠として自前で描く（frameHtml）。左パネルの中身は実際の画面。
// マウスのカーソルはスクリーンショットに映らないので、外枠の上に矢印を描いて動かす。コマの表示時間は撮った時刻ではなく台本（各 shot の delay）で決めるので、
// 機械の速さによらず同じ長さになる。
// どれもエージェントの流れで、実際の実行の録画ではなく仮の GUI で録る（t348）。ターミナルのエージェント（Claude Code の入力と出力）は
// 外枠に描いた模した画面で、エージェントが dg を動かした結果（起票・割り当て・計画・状態の遷移）は、台本が一時リポジトリで実際に dg のコマンドを流して左パネルに反映させる。
// import.gif は README の頼み方に合わせて普通の言葉で頼み（Skill は Claude Code が選ぶ。t878）、ほかの 4 本は Ask Agent から Skill の形の依頼文をコピーして貼る（小窓から手軽に頼めることを見せる）。
// 左パネルとエディタのパネル（チケットの詳細）は、拡張ホストの代わりの小さな仲立ち（vscodeShim）で Webview として動かし、
// 詳細を開く・コピー・読み直しを拡張と同じ通り道で受ける。ターミナルに出す数字（retro.gif の要約・指標の値と推移・Keep / Problem / Try など）は見本で、
// 流れは dg guide retro に合わせる（チームの観点の定義のない観点にだけ指標を提案し、承認した定義を dg retro metric で記録し、
// 定義のある指標の推移と、指標の ID と数字を根拠にした Keep / Problem / Try を見せる。振り返りはチャットで答え、報告書のファイルは書かない）。
// 言語ごとに変わるのは、画面の表示言語（<html data-language>）・見本のチケットの文・ターミナルの文・外枠の文で、どれも TEXT に置く。台本の操作と時間は言語によらず同じ。
// CSS の 760x460 を 1.5 倍の解像度で撮る（GIF は 1140x690。README の表示幅 560px の 2 倍で文字がにじまない。t458）。
// plan.gif と work.gif だけは 3 段の依存グラフが収まるように左パネルを広げ、830x460（GIF は 1245x690、README の表示幅は 612px）で撮る（PLAN_SIDE）。
// 先に mise run build（タスクが依存する）と mise run playwright:install が要り、.ja.gif には日本語のフォントが要る（fc-list で見つからなければ録る前に止まる）。
// 一時リポジトリの dg は人として動かす（親の DEGUBOARD_ACTOR を引き継がない）。各 GIF が 20 秒以下・1MB 以下に収まらなければ失敗する。
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { chromium } from "playwright-core";
import { RECOMMENDED_RETRO_METRICS } from "../packages/core/dist/model/retro-recommended.js";
import { startServer } from "../packages/server/dist/index.js";
import { checkGif, encodeGif } from "./lib/gif.mjs";
import { cjkFontError, judgeCjkFont, recordEnv } from "./lib/record-env.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outDir = path.join(root, "packages", "vscode", "images");
const webDist = path.join(root, "packages", "web", "dist");
const dgBin = path.join(root, "packages", "cli", "bin", "dg.js");
const run = promisify(execFile);

/**
 * 画面の大きさ（CSS の px）。左パネルは VS Code の既定に近い 300px。GIF の寸法は SCALE 倍になる。
 * README の表示幅（560px）の 2 倍（1120px）以上で文字がにじまないように、1.5 倍の解像度で撮る（t458）。
 * plan.gif と work.gif は 3 段の依存グラフ（324px 幅）が横に送られずに収まるように、左パネルを PLAN_SIDE に広げ、
 * 画面の幅も同じだけ広げる（830px、GIF は 1245px。README の表示幅は 612px にして、ほかの GIF と文字の大きさを揃える）。
 * パネルの中の余白で、グラフに使えるのは左パネルの幅より約 40px 狭い（360px では 3px 足りない。waitGraphFits が検査する）
 */
const WIDTH = 760;
const HEIGHT = 460;
const SCALE = 1.5;
const BAR = 48;
const SIDE = 300;
const PLAN_SIDE = 370;
/** カーソルを動かすときの 1 コマの長さ（ミリ秒） */
const STEP = 50;

/**
 * 言語ごとの文。en は README.md の GIF（import.gif など）、ja は README.ja.md の GIF（import.ja.gif など）。
 * 見本のチケットの題・目標と、ターミナルの文と、外枠の文を持つ。ターミナルの文はエージェント（Claude Code）が利用者の言語で答える体にする。
 * 画面の文言（タブ・頼むことの名前）を選ぶ文字列も持つ（nav・menu。web の l10n と core の CORE_LABELS の訳に合わせる）
 */
const TEXT = {
  en: {
    term: "Terminal",
    fastForward: "▶▶ Fast forward",
    accept: "Checked on screen",
    nav: { board: "Board", backlog: "Backlog" },
    menu: { assign: "Assign", plan: "Plan", work: "Run Plan", retro: "Retrospect" },
    choice: { revise: "Revise" },
    sortNumber: "Number",
    import: {
      goal: "Add export",
      tickets: [
        "Export to CSV",
        "Review the dark theme colors",
        "Let labels have their own colors",
      ],
      loginFailed: "Login failed",
      request: "Login is slow and the errors are hard to follow. Turn this into tickets",
      looking: "● Looking at src/auth/ and the login screen…",
      drafts: "● Draft tickets (3)",
      high: "high",
      after: "after 1",
      ask: "? Create these tickets?",
      create: "Create tickets",
      details: [
        {
          summary:
            "Login fetches the user and permissions separately, which takes two round trips. Return both in one call.",
          acceptance: [
            "Login calls the API once",
            "The screen and permission checks stay the same",
          ],
        },
        {
          summary: "A wrong password, a lock, and a network failure all show 'Login failed'.",
          acceptance: [
            "Each cause shows a message that says what to do next",
            "The existing tests still pass",
          ],
        },
        {
          summary: "Check the effect of the single call with numbers, and catch slowdowns.",
          acceptance: [
            "A test measures login time",
            "The test fails when login takes over 1 second",
          ],
        },
      ],
      created: "✓ Created t4 t5 t6 in the backlog",
      row: "measures login",
    },
    login: [
      "Make login call the API once",
      "Split error messages by cause",
      "Add a test that measures login time",
    ],
    assign: {
      goal: "Faster, clearer login",
      reading: "● Reading t3 t4 t5 and the open Iterations…",
      proposal: "● Proposal",
      epic: "Faster login",
      epicLine: '  New Epic e1 "Faster login": t3 t4 t5',
      iterationLine: '  Iteration s1 "Faster, clearer login": t3 t4 t5',
      ask: "? Apply this assignment?",
      apply: "Apply",
      done: "✓ Created e1 and added t3 t4 t5 to e1 and s1",
    },
    export: [
      "Decide the export columns",
      "Add an export button",
      "Add a download endpoint",
      "Build the CSV from the list",
      "Wire the button to the endpoint",
      "Stream large lists",
      "Tell when the export finishes",
    ],
    plan: {
      goal: "Export to CSV",
      reading: "● Reading s1: 7 tickets and their dependencies…",
      created: "● Plan p1 (awaiting approval)",
      first: "  t1 ∥ t2 ∥ t3 can start at once",
      later: "  then t4 ∥ t5, last t6 ∥ t7",
      ask: "? Approve plan p1?",
      approve: "Approve",
      approved: "✓ Approved p1. Start it with /dgwork",
    },
    work: {
      start: "● Plan p1 is approved. t1, t2 and t3 can start",
      parallel: "● Working on t1, t2 and t3 in parallel (worktrees)…",
      ready: (id, pr) => `● PR #${pr} for ${id} is ready (gate passed)`,
      canMerge: "  I can merge it once you approve",
      meanwhile: (ids) => `● Meanwhile, still working on ${list(ids, "en")}…`,
      approve: (pr) => `OK, merge PR #${pr}`,
      merged: (id, pr) => `✓ ${id} merged (PR #${pr}, approved by you)`,
      unblocked: (id, ids) => `● ${id} is unblocked. Working on ${list(ids, "en")}…`,
      finished: "✓ Plan p1 finished: 7/7 done",
    },
    retro: {
      sprints: [
        [
          "Ask an agent",
          [
            "Pick a request from the speech bubble",
            "Copy the request",
            "Allow adding instructions",
          ],
        ],
        [
          "Show priority clearly",
          [
            "Show priority with arrows and words",
            "Show high and low on the first line of rows",
            "Show the criteria in the tooltip",
            "Let the detail view set priority",
            "Let settings change the priority criteria",
          ],
        ],
      ],
      current: [
        "Make history easier to read",
        "Show the period on history rows",
        "Keep search terms",
      ],
      summary: "● s2: 5/5 done · 19 runs · 2 h 11 min · 2.4M tokens",
      heavy: "  review + fix: 53% of time · 48% of tokens",
      counts: "  9 retries · 2 heavy findings · 1 failure",
      proposal: "● Metrics to propose (cost is already defined)",
      ask: "? Approve which metrics? (multi-select)",
      pick: [
        "  ◉ 1. stability · retries-per-ticket",
        "        s2: 1.8 (9 retries / 5 tickets) · C",
      ],
      others: ["  ○ 2. review · heavy-per-reviewed  s2: 0.4 (2/5)", "  ○ 3. Approve none"],
      recorded: "✓ Recorded stability · retries-per-ticket",
      conclusion: [
        "● Conclusion: stability C · cost B (worst metric)",
        "  retries-per-ticket 1.8 · tokens-per-line 150",
      ],
      trend: "● Trend s1 → s2",
      trendRows: [
        "  stability · retries-per-ticket  1.2 → 1.8  worse",
        "  cost · tokens-per-line   output 190 → 150  better",
      ],
      keep: "  Keep    cost · tokens-per-line: output 190 → 150",
      problem: [
        "  Problem stability · retries-per-ticket 1.8:",
        "          t5 t7 retried for unclear criteria",
      ],
      try: [
        "  Try #3  Write checkable acceptance criteria when",
        "          filing (aims at it, lower: 1.8) → File",
      ],
      reflect: "? Reflect which Try rows?",
      file: "#3 File",
      skip: "Do not reflect",
      ticket: "Write checkable acceptance criteria when filing",
      ticketSummary:
        "stability · retries-per-ticket was 1.8 in s2: t5 and t7 were retried for unclear criteria.",
      ticketAccept: "stability · retries-per-ticket is 1 or less in the next Iteration (1.8 in s2)",
      filed: "✓ Filed t11 (retro-s2)",
    },
  },
  ja: {
    term: "ターミナル",
    fastForward: "▶▶ 早送り",
    accept: "画面で確かめた",
    nav: { board: "カンバン", backlog: "バックログ" },
    menu: { assign: "割り当てる", plan: "計画を立てる", work: "Plan を進める", retro: "振り返る" },
    choice: { revise: "直す" },
    sortNumber: "番号",
    import: {
      goal: "書き出しを足す",
      tickets: ["CSV に書き出す", "ダークテーマの色を見直す", "ラベルに色を付けられるようにする"],
      loginFailed: "ログインに失敗しました",
      request: "ログインが遅いし、エラーも分かりにくい。チケットにして",
      looking: "● src/auth/ とログインの画面を調べています…",
      drafts: "● チケットの案（3 件）",
      high: "高",
      after: "1 のあと",
      ask: "? このチケットを起票しますか？",
      create: "起票する",
      details: [
        {
          summary:
            "ログインはユーザーと権限を別々に取りに行くので、往復が 2 回かかる。1 回の呼び出しで両方を返す。",
          acceptance: ["ログインで API を 1 回だけ呼ぶ", "画面と権限の確かめ方は変わらない"],
        },
        {
          summary:
            "パスワードの誤り・ロック・通信の失敗のどれでも「ログインに失敗しました」と出る。",
          acceptance: ["原因ごとに、次にすることが分かる文を出す", "今のテストが通る"],
        },
        {
          summary: "1 回の呼び出しの効果を数字で確かめ、遅くなったら気づけるようにする。",
          acceptance: [
            "ログインの時間を測るテストがある",
            "ログインに 1 秒より長くかかるとテストが落ちる",
          ],
        },
      ],
      created: "✓ t4 t5 t6 をバックログに起票しました",
      row: "時間を測る",
    },
    login: [
      "ログインで API を 1 回だけ呼ぶ",
      "エラーの文を原因ごとに分ける",
      "ログインの時間を測るテストを足す",
    ],
    assign: {
      goal: "速く分かりやすいログイン",
      reading: "● t3 t4 t5 と開いている Iteration を読んでいます…",
      proposal: "● 割り当ての案",
      epic: "ログインを速く",
      epicLine: "  新しい Epic e1「ログインを速く」: t3 t4 t5",
      iterationLine: "  Iteration s1「速く分かりやすいログイン」: t3 t4 t5",
      ask: "? この割り当てを反映しますか？",
      apply: "反映する",
      done: "✓ e1 を作り、t3 t4 t5 を e1 と s1 に入れました",
    },
    export: [
      "書き出す列を決める",
      "書き出しのボタンを足す",
      "ダウンロードの口を足す",
      "一覧から CSV を作る",
      "ボタンとダウンロードの口をつなぐ",
      "大きな一覧を少しずつ流す",
      "書き出しの終わりを知らせる",
    ],
    plan: {
      goal: "CSV に書き出す",
      reading: "● s1 の 7 件のチケットと依存を読んでいます…",
      created: "● Plan p1（承認待ち）",
      first: "  t1 ∥ t2 ∥ t3 は同時に始められます",
      later: "  次に t4 ∥ t5、最後に t6 ∥ t7",
      ask: "? Plan p1 を承認しますか？",
      approve: "承認する",
      approved: "✓ p1 を承認しました。/dgwork で始められます",
    },
    work: {
      start: "● Plan p1 は承認済みです。t1・t2・t3 を始められます",
      parallel: "● t1・t2・t3 を並列に進めています（worktree）…",
      ready: (id, pr) => `● ${id} の PR #${pr} が ready になりました（ゲート通過）`,
      canMerge: "  承認をもらえればマージできます",
      meanwhile: (ids) => `● その間も ${list(ids, "ja")} を進めています…`,
      approve: (pr) => `PR #${pr} をマージして`,
      merged: (id, pr) => `✓ ${id} をマージしました（PR #${pr}、承認済み）`,
      unblocked: (id, ids) => `● ${id} の待ちが済みました。${list(ids, "ja")} を進めています…`,
      finished: "✓ Plan p1 が終わりました：7/7 done",
    },
    retro: {
      sprints: [
        [
          "エージェントに頼む",
          ["吹き出しから頼むことを選ぶ", "依頼文をコピーする", "指示を書き足せるようにする"],
        ],
        [
          "優先度を分かりやすく見せる",
          [
            "優先度を矢印と言葉で見せる",
            "行の 1 行目に高と低を見せる",
            "ツールチップに基準を見せる",
            "詳細から優先度を変えられるようにする",
            "設定で優先度の基準を変えられるようにする",
          ],
        ],
      ],
      current: ["履歴を読みやすくする", "履歴の行に期間を見せる", "検索の言葉を残す"],
      summary: "● s2：5/5 done · Run 19 回 · 2 時間 11 分 · 2.4M トークン",
      heavy: "  見直し + 手直し：時間の 53% · トークンの 48%",
      counts: "  やり直し 9 回 · 重い指摘 2 件 · 失敗 1 回",
      proposal: "● 定義のない観点の指標の案（cost は承認済み）",
      ask: "? どの指標を承認しますか？（複数選択）",
      pick: [
        "  ◉ 1. stability · retries-per-ticket",
        "        s2：1.8（やり直し 9 回 / チケット 5 件）· C",
      ],
      others: ["  ○ 2. review · heavy-per-reviewed  s2：0.4（2/5）", "  ○ 3. 承認しない"],
      recorded: "✓ stability · retries-per-ticket を記録しました",
      conclusion: [
        "● 結論：stability C · cost B（一番悪い指標）",
        "  retries-per-ticket 1.8 · tokens-per-line 150",
      ],
      trend: "● 推移 s1 → s2",
      // 全角の文字は半角のちょうど 2 つ分の幅で描かれないので、数字の前には全角の文字を置かず（output は metrics show の欄の名前）、上の行の数字と揃える
      trendRows: [
        "  stability · retries-per-ticket  1.2 → 1.8  悪化",
        "  cost · tokens-per-line   output 190 → 150  改善",
      ],
      keep: "  Keep    cost · tokens-per-line：output 190 → 150",
      problem: [
        "  Problem stability · retries-per-ticket 1.8：",
        "          t5 t7 は条件があいまいでやり直した",
      ],
      try: [
        "  Try #3  起票のときに確かめられる受け入れ条件",
        "          を書く（ねらいは同じ指標を lower）→ 起票",
      ],
      reflect: "? どの Try を反映しますか？",
      file: "#3 を起票",
      skip: "反映しない",
      ticket: "起票のときに確かめられる受け入れ条件を書く",
      ticketSummary:
        "s2 の stability · retries-per-ticket は 1.8 で、t5 と t7 は条件があいまいでやり直した。",
      ticketAccept: "次の Iteration で stability · retries-per-ticket が 1 以下になる（s2 は 1.8）",
      filed: "✓ t11 を起票しました（retro-s2）",
    },
  },
};

/** ID の並びを言語の書き方でつなぐ（en は「t4 and t5」「t2, t3 and t4」、ja は「t4・t5」） */
function list(ids, lang) {
  if (lang === "ja") return ids.join("・");
  return ids.length > 1 ? `${ids.slice(0, -1).join(", ")} and ${ids.at(-1)}` : ids[0];
}

// 一時リポジトリの組み立て（initRepo など）は packages/core/test/helpers/git-fixture.ts と共有しない。理由：
// git-fixture は TypeScript で core の src（Store・ensureDeguboardWorktree）を import し、vitest の中で動く前提で
// process.env を書き換える。この録画スクリプトは素の node で動き、ビルド済みの dg（dist）だけを呼ぶ。
// また作るものも違い、こちらは clone 1 つに dg init と Skill の取り込みまで済ませた見本、あちらは clone 2 つの競合の検証用。
// bare リモートの作成・clone・ユーザーの設定という数行は重なるが、共有のための層（ビルド・型・環境変数の扱い）の方が重いので別に持つ。
// 開発者のグローバル設定（hooksPath・gpgsign など）に影響されないようにし、親の DEGUBOARD_ACTOR を外す（recordEnv）。
// git-fixture が足す裏の maintenance・gc の停止（GIT_CONFIG_COUNT）は、ここでは要らないので足さない（一時ディレクトリの後片付けは rm の再試行で足りる）
const gitEnv = recordEnv(process.env);
const git = (cwd, args) => run("git", args, { cwd, env: gitEnv });
const dg = (cwd, args) =>
  run("node", [dgBin, "-C", cwd, "--json", "--user", "Sample", ...args], { env: gitEnv });

/** bare リモート付きのリポジトリを作り、dg の初期化と Skill の取り込みまで済ませる。作業ディレクトリを返す */
async function initRepo(dir) {
  const remote = path.join(dir, "remote.git");
  const work = path.join(dir, "work");
  await git(dir, ["init", "--quiet", "--bare", "-b", "main", remote]);
  await git(dir, ["clone", "--quiet", remote, work]);
  await git(work, ["config", "user.name", "Sample"]);
  await git(work, ["config", "user.email", "sample@example.com"]);
  await git(work, ["commit", "--quiet", "--allow-empty", "-m", "Initial commit"]);
  await git(work, ["push", "--quiet", "origin", "main"]);
  await dg(work, ["init"]);
  // リポジトリに dg の Skill があると、依頼文の形式の既定が Skill になる（開発者の ~/.claude/skills に左右されない）
  await dg(work, ["skill", "install"]);
  return work;
}

/** チケットを作り、Status を順に進める。作った ID を返す */
async function createTicket(
  work,
  t,
  title,
  { iteration, priority = "medium", labels = [], moves = [] } = {},
) {
  const args = ["ticket", "create", title, "--priority", priority, "--acceptance", t.accept];
  if (iteration) args.push("--iteration", iteration);
  for (const label of labels) args.push("--label", label);
  const { stdout } = await dg(work, args);
  const { id } = JSON.parse(stdout).data;
  for (const status of moves) await dg(work, ["ticket", "move", id, status]);
  return id;
}

/** エージェントが起票した体のチケットを ticket import で入れる（依存は depends_on）。iteration を渡せばその Iteration に入れる */
async function importDrafts(work, dir, t, drafts, iteration) {
  const file = path.join(dir, "drafts.json");
  const rows = drafts.map((d) => ({
    acceptance: [t.accept],
    ...d,
    ...(iteration ? { iteration } : {}),
  }));
  await writeFile(file, JSON.stringify(rows));
  await dg(work, ["ticket", "import", file]);
}

/** import.gif の見本：バックログに 3 件だけある。起票は台本が dg ticket import で行う */
async function importRepo(dir, t) {
  const work = await initRepo(dir);
  const [csv, dark, labels] = t.import.tickets;
  await dg(work, ["iteration", "create", "Iteration 1", "--goal", t.import.goal]);
  await dg(work, ["iteration", "start", "s1"]);
  await createTicket(work, t, csv, { iteration: "s1", labels: ["export"] });
  await createTicket(work, t, dark, { priority: "low", labels: ["ui"] });
  await createTicket(work, t, labels, { labels: ["ui"] });
  return work;
}

/** import.gif で起票し、assign.gif で割り当てるログインの 3 件（題は言語ごとの t.login。ラベルは行のタイトルの下に出る） */
const LOGIN_DRAFTS = [
  { key: "api", priority: "high", labels: ["auth", "api"] },
  { key: "message", labels: ["auth", "ui"] },
  { key: "perf", depends_on: ["api"], labels: ["auth", "test"] },
];
const loginDrafts = (t) => LOGIN_DRAFTS.map((d, i) => ({ ...d, title: t.login[i] }));

/**
 * assign.gif の見本：始めたばかりの空の Iteration（s1）と、どこにも入っていないバックログの 5 件（t3〜t5 が起票したばかりのログインの 3 件）。
 * Epic の作成と割り当ては台本が dg で行う
 */
async function assignRepo(dir, t) {
  const work = await initRepo(dir);
  const [, dark, labels] = t.import.tickets;
  await dg(work, ["iteration", "create", "Iteration 1", "--goal", t.assign.goal]);
  await dg(work, ["iteration", "start", "s1"]);
  await createTicket(work, t, dark, { priority: "low", labels: ["ui"] });
  await createTicket(work, t, labels, { labels: ["ui"] });
  await importDrafts(work, dir, t, loginDrafts(t));
  return work;
}

/**
 * plan.gif と work.gif の見本のチケット（この順で起票して t1〜t7 になる。題は言語ごとの t.export）。段は 3 つ：t1 t2 t3 は待ちがなく、
 * t4 は t1 を、t5 は t2 と t3 を、t6 は t3 と t4 を、t7 は t5 を待つ（work.gif で 3 件が並列に In Progress になり、
 * 複数を待つチケットも見せるため）。3 段の依存グラフは 3×76+2×48 = 324px 幅なので、この 2 本だけ左パネルを PLAN_SIDE に広げる
 */
const EXPORT_DRAFTS = [
  { key: "columns", priority: "high", labels: ["export"] },
  { key: "button", labels: ["ui"] },
  { key: "endpoint", labels: ["api"] },
  { key: "csv", depends_on: ["columns"], labels: ["export"] },
  { key: "wire", depends_on: ["button", "endpoint"], labels: ["ui", "api"] },
  { key: "stream", depends_on: ["endpoint", "csv"], labels: ["api"] },
  { key: "notice", depends_on: ["wire"], priority: "low", labels: ["ui"] },
];
const EXPORT_IDS = EXPORT_DRAFTS.map((_, i) => `t${i + 1}`);

/** plan.gif の見本：割り当て済みの 7 件が入った、始めたばかりの Iteration（s1）。計画は台本が dg で立てる */
async function planRepo(dir, t) {
  const work = await initRepo(dir);
  await dg(work, ["iteration", "create", "Iteration 1", "--goal", t.plan.goal]);
  await dg(work, ["iteration", "start", "s1"]);
  const drafts = EXPORT_DRAFTS.map((d, i) => ({ ...d, title: t.export[i] }));
  await importDrafts(work, dir, t, drafts, "s1");
  return work;
}

/** work.gif の見本：plan.gif のあと（承認済みの Plan p1）。遷移は台本が dg で行う */
async function workRepo(dir, t) {
  const work = await planRepo(dir, t);
  await dg(work, ["plan", "create", ...EXPORT_IDS]);
  await dg(work, ["plan", "approve", "p1"]);
  return work;
}

/** 推薦の指標の定義を dg retro metric の引数にする（人が承認した体で config.yaml に記録する） */
function retroMetricArgs(perspective, id) {
  const m = RECOMMENDED_RETRO_METRICS[perspective][id];
  const args = ["retro", "metric", perspective, id, "--definition", m.definition];
  for (const source of m.sources) args.push("--source", source);
  if (m.unmeasured) args.push("--unmeasured", m.unmeasured);
  if (m.grade) {
    const { better, a, b } = m.grade;
    args.push("--better", better, "--grade-a", String(a), "--grade-b", String(b));
  }
  return args;
}

/**
 * retro.gif の見本：閉じた Iteration が 2 つ（新しい s2 を振り返る）と、進行中が 1 つ。
 * 前回（s1）の振り返りで cost · tokens-per-line だけを承認した体で、ほかの観点には定義がない
 */
async function retroRepo(dir, t) {
  const work = await initRepo(dir);
  await dg(work, retroMetricArgs("cost", "tokens-per-line"));
  const done = ["in_progress", "review", "done"];
  for (const [n, [goal, titles]] of t.retro.sprints.entries()) {
    const id = `s${n + 1}`;
    await dg(work, ["iteration", "create", `Iteration ${n + 1}`, "--goal", goal]);
    await dg(work, ["iteration", "start", id]);
    for (const title of titles) await createTicket(work, t, title, { iteration: id, moves: done });
    await dg(work, ["iteration", "close", id]);
  }
  const [goal, period, search] = t.retro.current;
  await dg(work, ["iteration", "create", "Iteration 3", "--goal", goal]);
  await dg(work, ["iteration", "start", "s3"]);
  await createTicket(work, t, period, {
    iteration: "s3",
    labels: ["history"],
    moves: ["in_progress"],
  });
  await createTicket(work, t, search, { iteration: "s3", labels: ["history"] });
  return work;
}

/**
 * 画面の言語を lang にする。main.tsx は <html data-language> を読んで起動するので、その前に付ける（拡張ホストが vscode.env.language で渡すのと同じ印）。
 * dg serve は印がなければ日本語で出すが、録るときは英語・日本語のどちらも印で決める（t458・t879）
 */
function screenLanguage(lang) {
  const mark = () => {
    if (!document.documentElement) return false;
    document.documentElement.dataset.language = lang;
    return true;
  };
  if (!mark())
    new MutationObserver((_, observer) => {
      if (mark()) observer.disconnect();
    }).observe(document, { childList: true });
}

/**
 * 拡張ホストの代わりの仲立ち。Chromium の各フレームで画面のスクリプトより先に走り（addInitScript）、
 * ?gif-host=sidebar|panel の付いた画面にだけ acquireVsCodeApi を置いて Webview として動かす（surface は data 属性で渡す）。
 * コマンドは dg serve の HTTP に写し、詳細を開く・コピーは外枠（親のフレーム）に postMessage で渡し、一覧を出す（show）はハッシュを変える。
 * 見た目の状態はフレームの中だけに持つ
 */
function vscodeShim() {
  const surface = new URLSearchParams(location.search).get("gif-host");
  if (surface !== "sidebar" && surface !== "panel") return;
  // 初めての案内は閉じ、カンバンの Done の節は開いておく（チケットが Done に並ぶのを見せる）
  let state = { "ask.hintDismissed": true, "board.section.done": true };
  const reply = (data) => window.dispatchEvent(new MessageEvent("message", { data }));
  const answer = async (msg) => {
    try {
      if (msg.kind === "action") {
        if (msg.name === "show") location.hash = msg.route;
        else window.parent.postMessage({ gif: msg.name, route: msg.route, text: msg.text }, "*");
        // 開いているターミナルの一覧は仲立ちにない（外枠のターミナルは模したもの）ので、空の一覧を返す。null だと送り先の選びが落ちる
        const data = msg.name === "terminals" ? [] : null;
        return reply({ id: msg.id, ok: true, data, warnings: [], write: null });
      }
      const res =
        msg.kind === "run"
          ? await fetch(`/api/commands/${encodeURIComponent(msg.name)}`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ input: msg.input }),
            })
          : await fetch("/api/status");
      const body = await res.json();
      reply(
        body.ok
          ? {
              id: msg.id,
              ok: true,
              data: body.data,
              warnings: body.warnings ?? [],
              write: body.write ?? null,
            }
          : { id: msg.id, ok: false, error: body.error },
      );
    } catch (error) {
      reply({ id: msg.id, ok: false, error: { code: "UNREACHABLE", message: String(error) } });
    }
  };
  window.acquireVsCodeApi = () => {
    document.documentElement.dataset.surface = surface;
    return {
      postMessage: (msg) => void answer(msg),
      getState: () => state,
      setState: (value) => (state = value),
    };
  };
}

/**
 * VS Code の窓に見立てた外枠。左パネルの中身は iframe の実際の画面。
 * エディタの下にターミナルのエージェント（Claude Code）を模した画面を置き、詳細を開く頼みでエディタにパネルの画面（iframe）を開く。
 * lang は <html lang> に入れ、日本語の文に日本語の字形のフォントが選ばれるようにする
 */
function frameHtml(appUrl, icon, side, lang, t) {
  return `<!doctype html><html lang="${lang}"><head><meta charset="utf-8"><style>
  *{box-sizing:border-box}
  html,body{margin:0;height:100%;background:#1f1f1f;font-family:system-ui,-apple-system,"Segoe UI",sans-serif;overflow:hidden}
  .win{display:flex;height:100%}
  .bar{width:${BAR}px;background:#181818;border-right:1px solid #2b2b2b;display:flex;flex-direction:column;align-items:center;padding-top:10px;gap:18px;flex:none}
  .bar span{width:24px;height:24px;color:#868686;position:relative;display:block}
  .bar span.on{color:#d7d7d7}
  .bar span.on::before{content:"";position:absolute;left:-12px;top:-4px;width:2px;height:32px;background:#0078d4}
  .bar svg{width:24px;height:24px;display:block}
  .side{width:0;overflow:hidden;flex:none;border-right:1px solid #2b2b2b;background:#181818}
  .side iframe{width:${side}px;height:100%;border:0;display:block}
  .main{flex:1;min-width:0;display:flex;flex-direction:column}
  .tabs{height:35px;background:#181818;border-bottom:1px solid #2b2b2b;display:flex}
  .tabs b{font-weight:400;font-size:13px;color:#ccc;background:#1f1f1f;padding:9px 16px;border-right:1px solid #2b2b2b}
  .cursor{position:fixed;left:0;top:0;width:16px;height:22px;z-index:10;pointer-events:none}
  .ring{position:fixed;width:22px;height:22px;margin:-11px 0 0 -11px;border-radius:50%;border:2px solid #4daafc;z-index:9;pointer-events:none;display:none}
  .tabs b[hidden],.editor [hidden]{display:none}
  .tabs b.off{background:#181818;color:#8b8b8b}
  .editor{flex:1;min-height:0;position:relative;overflow:hidden}
  .editor pre{margin:0;padding:12px 18px;color:#9cdcfe;font:12px/1.7 ui-monospace,Menlo,Consolas,monospace;white-space:pre}
  .editor pre em{font-style:normal;color:#c586c0}
  .editor iframe{position:absolute;inset:0;width:100%;height:100%;border:0;background:#1f1f1f}
  .term{height:var(--term,46%);flex:none;border-top:1px solid #2b2b2b;background:#181818;display:flex;flex-direction:column;padding:6px 12px 10px;gap:3px;color:#d4d4d4;font:11.5px/1.55 ui-monospace,Menlo,Consolas,monospace;overflow:hidden}
  .term-head{color:#8b8b8b;font:11px system-ui,-apple-system,"Segoe UI",sans-serif;flex:none;margin-bottom:2px;display:flex;gap:12px}
  .term-head b{font-weight:400;color:#d4d4d4;border-bottom:1px solid #d4d4d4;padding-bottom:1px}
  .term-head .ff{margin-left:auto;color:#1f1f1f;background:#e2c08d;border-radius:3px;padding:0 6px;font-weight:600}
  .term-lines{flex:1;min-height:0;display:flex;flex-direction:column;justify-content:flex-end;overflow:hidden}
  .term-lines div{white-space:pre-wrap;word-break:break-all;flex:none}
  .term-lines .you{color:#d4d4d4;margin-bottom:3px;padding-left:1.3em;position:relative}
  .term-lines .you::before{content:">";color:#8b8b8b;position:absolute;left:0}
  .term-lines .dot::first-letter{color:#d4d4d4}
  .term-lines .dim{color:#8b8b8b}
  .term-lines .ok{color:#73c991}
  .term-lines .ask{color:#e2c08d}
  .term-lines .sel{color:#4daafc}
  .term-lines .tool{color:#d4d4d4}
  .term-lines .tool i{font-style:normal;color:#73c991}
  .term-lines .keep{color:#73c991}
  .term-lines .prob{color:#f47067}
  .term-lines .try{color:#4daafc}
  .term-input{flex:none;border:1px solid #4a4a4a;border-radius:6px;padding:4px 8px;display:flex;gap:6px;min-height:26px;overflow:hidden}
  .term-input .text{flex:1;min-width:0;word-break:break-all}
  .term-input.focus{border-color:#8b8b8b}
  .term-input.focus .text::after{content:"";display:inline-block;width:7px;height:13px;background:#d4d4d4;vertical-align:-2px;margin-left:1px}
  .term-input .text div,.term-lines .you div{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
</style></head><body><div class="win">
  <div class="bar">
    <span><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M6 3h8l4 4v14H6z"/><path d="M14 3v4h4"/></svg></span>
    <span><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><circle cx="10.5" cy="10.5" r="6"/><path d="M15 15l5.5 5.5"/></svg></span>
    <span><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><circle cx="7" cy="6" r="2"/><circle cx="7" cy="18" r="2"/><circle cx="17" cy="9" r="2"/><path d="M7 8v8M17 11c0 4-10 2-10 5"/></svg></span>
    <span class="dg">${icon}</span>
  </div>
  <div class="side"><iframe src="${appUrl}" allow="clipboard-read; clipboard-write"></iframe></div>
  <div class="main">
    <div class="tabs"><b class="tab-code">README.md</b><b class="tab-doc" hidden></b></div>
    <div class="editor"><pre class="src"></pre><iframe class="detail" hidden></iframe></div>
    <div class="term">
      <div class="term-head"><b>${t.term}</b><span>claude</span><span class="ff" hidden>${t.fastForward}</span></div>
      <div class="term-lines"></div>
      <div class="term-input"><span>&gt;</span><span class="text"></span></div>
    </div>
  </div>
</div>
<div class="ring"></div>
<svg class="cursor" viewBox="0 0 16 22"><path d="M1 1v17l4.5-4.2 3 6.7 2.8-1.3-3-6.5H14z" fill="#fff" stroke="#000" stroke-width="1.2" stroke-linejoin="round"/></svg>
<script>${FRAME_SCRIPT}</script>
</body></html>`;
}

/**
 * 外枠が左パネル・詳細のパネルの仲立ち（vscodeShim）から受ける頼み。copy は受けた文を残し（台本が貼る）、
 * open は詳細のルートをエディタのパネル（iframe）に開く。開いていればハッシュだけを変える（VS Code のパネルと同じく 1 枚を使い回す）
 */
const FRAME_SCRIPT = `
window.copied = "";
addEventListener("message", (e) => {
  const m = e.data;
  if (!m || !m.gif) return;
  if (m.gif === "copy") window.copied = m.text;
  if (m.gif !== "open") return;
  const f = document.querySelector(".detail");
  if (f.hidden) {
    f.src = location.origin + "/?gif-host=panel" + m.route;
    f.hidden = false;
  } else f.contentWindow.location.hash = m.route;
  showDoc(m.route.split("/").pop());
});
// 入力欄の文。複数行（貼った依頼文）は行ごとに 1 行に縮めて見せる
function setInput(text) {
  const el = document.querySelector(".term-input .text");
  el.dataset.text = text;
  el.replaceChildren();
  const lines = text.split("\\n");
  if (lines.length === 1) el.textContent = text;
  else for (const line of lines) el.append(Object.assign(document.createElement("div"), { textContent: line }));
}
// 入力欄の文を送る：出力の欄に「> 文」として移し、入力欄を空にする
function sendInput() {
  const el = document.querySelector(".term-input .text");
  const line = document.createElement("div");
  line.className = "you";
  line.append(...el.childNodes);
  document.querySelector(".term-lines").append(line);
  el.replaceChildren();
}
function showDoc(name) {
  const tab = document.querySelector(".tab-doc");
  tab.textContent = name;
  tab.hidden = false;
  document.querySelector(".tab-code").classList.add("off");
  document.querySelector(".src").hidden = true;
}
`;

/** 台本どおりに操作し、1 コマずつ撮る。shot の delay がそのコマの表示時間 */
class Recorder {
  frames = [];
  y = HEIGHT * 0.7;
  /** width は画面の幅、side は左パネルの幅（CSS の px） */
  constructor(page, width, side) {
    this.page = page;
    this.side = side;
    this.x = width * 0.6;
  }
  async shot(delay) {
    this.frames.push({ png: await this.page.screenshot({ type: "png" }), delay });
  }
  async setCursor() {
    await this.page.evaluate(
      ([x, y]) => {
        document.querySelector(".cursor").style.transform = `translate(${x}px,${y}px)`;
      },
      [this.x, this.y],
    );
    await this.page.mouse.move(this.x, this.y);
  }
  /** 要素の中の (fx, fy) の割合の位置へ、ms ミリ秒かけてカーソルを動かす */
  async moveTo(locator, ms = 500, fx = 0.5, fy = 0.5) {
    const box = await locator.boundingBox();
    if (!box) throw new Error(`位置が分からない: ${locator}`);
    const [x0, y0] = [this.x, this.y];
    const [x1, y1] = [box.x + box.width * fx, box.y + box.height * fy];
    const n = Math.max(1, Math.round(ms / STEP));
    for (let i = 1; i <= n; i++) {
      const t = i / n;
      const e = t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2;
      this.x = x0 + (x1 - x0) * e;
      this.y = y0 + (y1 - y0) * e;
      await this.setCursor();
      await this.shot(STEP);
    }
  }
  /** カーソルの位置を押し、押した印を 1 コマ出す */
  async click() {
    await this.page.evaluate(
      ([x, y]) => {
        const ring = document.querySelector(".ring");
        Object.assign(ring.style, { left: `${x}px`, top: `${y}px`, display: "block" });
      },
      [this.x, this.y],
    );
    await this.page.mouse.click(this.x, this.y);
    await this.page.waitForTimeout(150);
    await this.shot(150);
    await this.page.evaluate(() => (document.querySelector(".ring").style.display = "none"));
  }
  /** 画面が落ち着くのを待って、ms ミリ秒止める */
  async hold(ms) {
    await this.page.waitForTimeout(250);
    await this.shot(ms);
  }
}

/** 外枠を整える：左パネルを開き、エディタにファイル名とコード、ターミナルの高さを入れる（コードが空ならターミナルだけ） */
async function setupAgent(rec, { file, code, term }) {
  await rec.page.evaluate(
    ([side, file, code, term]) => {
      document.querySelector(".bar .dg").classList.add("on");
      document.querySelector(".side").style.width = `${side}px`;
      document.querySelector(".tab-code").textContent = file;
      document.querySelector(".src").innerHTML = code;
      document.querySelector(".term").style.setProperty("--term", term);
      // コードがなければエディタを隠し、ターミナルをタブの下の高さいっぱいにする
      if (!code) {
        document.querySelector(".editor").style.display = "none";
        document.querySelector(".term").style.flex = "1 1 0";
      }
    },
    [rec.side, file, code, term],
  );
  await rec.setCursor();
}

/** ターミナルの入力欄に text を打つ（2 文字ずつ 1 コマ）。paste なら一度に入れる（貼り付け） */
async function termType(rec, text, paste = false) {
  await rec.page.evaluate(() => document.querySelector(".term-input").classList.add("focus"));
  for (let i = paste ? text.length : 2; i < text.length + 2; i += 2) {
    await rec.page.evaluate((t) => window.setInput(t), text.slice(0, i));
    await rec.shot(70);
  }
}

/** 入力欄の文を送る（Enter） */
async function termEnter(rec) {
  await rec.page.evaluate(() => window.sendInput());
  await rec.shot(200);
}

/** 出力の欄に 1 行足して ms ミリ秒止める。kind は色（dot はエージェントの発言の ●、tool は道具の呼び出し） */
async function termSay(rec, kind, html, ms = 600) {
  await termBlock(rec, [[kind, html]], ms);
}

/**
 * 出力の欄に複数の行（[kind, html] の並び）を 1 コマで足して ms ミリ秒止める。
 * 行が足されるたびに出力の欄の全体が上に送られ、GIF ではそのコマが欄の全体を書き直すので、まとめて出す行を 1 コマにして大きさを抑える
 */
async function termBlock(rec, lines, ms = 600) {
  await rec.page.evaluate((lines) => {
    for (const [kind, html] of lines) {
      const line = document.createElement("div");
      line.className = kind;
      line.innerHTML = html;
      document.querySelector(".term-lines").append(line);
    }
  }, lines);
  await rec.hold(ms);
}

/** 選択肢を番号で選んで送る（Claude Code の問いに答える） */
async function termChoose(rec, answer) {
  await termType(rec, answer);
  await rec.hold(300);
  await termEnter(rec);
}

/**
 * 一時リポジトリで dg のコマンドを順に流し、左パネル（と開いていれば詳細のパネル）に読み直しを知らせる。
 * 拡張ホストがファイルの変化で送る reload と同じ通知。読み直しが描き終わるまで少し待つ
 */
async function dgSteps(rec, work, steps) {
  for (const args of steps) await dg(work, args);
  await rec.page.evaluate(() => {
    for (const f of document.querySelectorAll(".side iframe, .detail:not([hidden])"))
      f.contentWindow.postMessage({ kind: "event", name: "reload" }, "*");
  });
  await rec.page.waitForTimeout(700);
}

/**
 * opener（吹き出しか選択の帯の ▾）から頼むこと item（表示言語の名前）を選び、依頼文をコピーしてターミナルに貼って送る。
 * item が null なら、opener は一覧を通らずに入力欄を開くボタン（選択の帯のおすすめの名前のボタン）。
 * README の「Ask Agent から選び、コピーした依頼文をエージェントに貼る」の流れ
 */
async function askAndPaste(rec, app, opener, item) {
  await rec.moveTo(opener, 350);
  await rec.click();
  if (item !== null) {
    await app.locator(".ask-menu").waitFor();
    await rec.hold(600);
    const choice = app.locator(".ask-menu [role=menuitem]", { hasText: item }).first();
    if (!(await choice.count())) {
      const items = await app.locator(".ask-menu [role=menuitem]").allInnerTexts();
      throw new Error(`頼むことの一覧に ${item} がない（${items.join("・")}）`);
    }
    await rec.moveTo(choice, 350);
    await rec.click();
  }
  const composer = app.locator(".ask-composer");
  await composer.waitFor();
  await rec.hold(500);
  await rec.moveTo(composer.locator(".ask-copy"), 400);
  await rec.click();
  await rec.hold(300);
  const copied = await rec.page.evaluate(() => window.copied);
  if (!copied) throw new Error(`${item} の依頼文をコピーできなかった`);
  // 入力欄が左パネルの下を覆うので、閉じてから貼りに行く（左パネルの変わる様子を見せるため）
  await rec.moveTo(app.locator(".ask-close"), 300);
  await rec.click();
  await rec.moveTo(rec.page.locator(".term-input"), 500, 0.3);
  await rec.click();
  await termType(rec, copied, true);
  await rec.hold(500);
  await termEnter(rec);
}

/** import.gif のエディタに開いておくコード（エラーの文だけ言語ごと） */
const importCode = (t) =>
  [
    "<em>export async function</em> login(id, password) {",
    "  <em>const</em> user = <em>await</em> fetchUser(id);",
    "  <em>const</em> perms = <em>await</em> fetchPerms(id);",
    `  <em>if</em> (!user) <em>throw new</em> Error("${t.import.loginFailed}");`,
    "  <em>return</em> { user, perms };",
    "}",
  ].join("\n");

/**
 * 思いついたままの言葉でチケットにするよう頼み（/dgimport は打たない。Claude Code が Skill を選ぶ。README の頼み方と同じ）、
 * 起票の案を承認し、バックログに並んだチケットの詳細を開く
 */
async function importFlow(rec, app, { work, tmp, t }) {
  await setupAgent(rec, { file: "login.ts", code: importCode(t), term: "52%" });
  await rec.hold(500);
  await rec.moveTo(rec.page.locator(".term-input"), 500, 0.3);
  await rec.click();
  await termType(rec, t.import.request);
  await rec.hold(300);
  await termEnter(rec);
  await termSay(rec, "dot", t.import.looking, 900);
  await termSay(rec, "dot", t.import.drafts, 300);
  const [api, message, perf] = t.login;
  await termSay(rec, "dim", `  1. ${api} · ${t.import.high}`, 300);
  await termSay(rec, "dim", `  2. ${message}`, 300);
  await termSay(rec, "dim", `  3. ${perf} · ${t.import.after}`, 300);
  await termSay(rec, "ask", t.import.ask, 200);
  await termSay(rec, "sel", `  ❯ 1. ${t.import.create}`, 100);
  await termSay(rec, "dim", `    2. ${t.choice.revise}`, 700);
  await termChoose(rec, "1");
  const drafts = loginDrafts(t).map((d, i) => ({ ...d, ...t.import.details[i] }));
  const file = path.join(tmp, "import.json");
  await writeFile(file, JSON.stringify(drafts));
  await dgSteps(rec, work, [["ticket", "import", file]]);
  await termSay(rec, "ok", t.import.created, 1000);
  const row = app.locator("a.ticket-row", { hasText: t.import.row }).first();
  await rec.moveTo(row, 700, 0.4);
  await rec.click();
  await rec.page.frameLocator(".detail").locator("main.page h1").waitFor();
  // 詳細を読めるように、ターミナルを下に縮める
  await rec.page.evaluate(() => document.querySelector(".term").style.setProperty("--term", "26%"));
  await rec.hold(3600);
}

/**
 * バックログを「表示」のメニューで番号の順に並べ替え（起票したばかりのログインの 3 件が下にまとまる）、3 件を行の左端の帯で選び、
 * 選択の帯の主ボタン（おすすめの頼むことの名前）から Assign を頼み、Epic を作って Iteration に入れる案を承認する。
 * おすすめが Assign でなければ、横の ▾ の一覧から選ぶ
 */
async function assignFlow(rec, app, { work, t }) {
  await setupAgent(rec, { file: "claude", code: "", term: "auto" });
  await rec.hold(500);
  const toggle = app.locator(".view-toggle").first();
  await rec.moveTo(toggle, 400);
  await rec.click();
  await app.locator(".view-menu-list").waitFor();
  await rec.hold(700);
  await rec.moveTo(
    app.locator(".view-menu-list [role=menuitemradio]", { hasText: t.sortNumber }),
    350,
  );
  await rec.click();
  await rec.hold(500);
  await rec.moveTo(toggle, 300);
  await rec.click();
  await rec.hold(300);
  // 行の左端の帯（12px）を押すと 1 行ずつ選びに足す（selection.tsx）
  for (const title of t.login) {
    const row = app.locator("a.ticket-row", { hasText: title }).first();
    await rec.moveTo(row, 350, 0.02);
    await rec.click();
    await rec.hold(150);
  }
  await rec.hold(400);
  const bar = app.locator(".selection-bar");
  // おすすめは core が引いてから主ボタンに出る（届く前は「頼む」）。名前が変わるのを待つ
  await bar
    .locator(".selection-ask-name", { hasText: t.menu.assign })
    .waitFor({ timeout: 5000 })
    .catch(() => {});
  const recommended = await bar.locator(".selection-ask-name").innerText();
  if (recommended.trim() === t.menu.assign)
    await askAndPaste(rec, app, bar.locator(".selection-ask"), null);
  else await askAndPaste(rec, app, bar.locator(".selection-ask-more"), t.menu.assign);
  await termSay(rec, "dot", t.assign.reading, 900);
  await termSay(rec, "dot", t.assign.proposal, 200);
  await termSay(rec, "dim", t.assign.epicLine, 250);
  await termSay(rec, "dim", t.assign.iterationLine, 250);
  await termSay(rec, "ask", t.assign.ask, 200);
  await termSay(rec, "sel", `  ❯ 1. ${t.assign.apply}`, 100);
  await termSay(rec, "dim", `    2. ${t.choice.revise}`, 600);
  await termChoose(rec, "1");
  await dgSteps(rec, work, [
    ["epic", "create", t.assign.epic],
    ["epic", "add", "e1", "t3", "t4", "t5"],
    ["iteration", "add", "s1", "t3", "t4", "t5"],
  ]);
  await termSay(rec, "ok", t.assign.done, 1600);
  // カンバンに移り、Iteration の Todo に並んだのを見せる
  await rec.moveTo(app.locator(".topbar nav a", { hasText: t.nav.board }), 500);
  await rec.click();
  await rec.hold(2600);
}

/** 依存グラフが開くのを待ち、左パネルの中で横に送られる（はみ出す）なら失敗する（PLAN_SIDE が足りない） */
async function waitGraphFits(app) {
  const graph = app.locator(".plan-graph").first();
  await graph.waitFor();
  const [scroll, client] = await graph.evaluate((el) => [el.scrollWidth, el.clientWidth]);
  if (scroll > client)
    throw new Error(`依存グラフが左パネルに収まらない（${scroll}px > ${client}px）`);
}

/** カンバンの Iteration の見出しから Plan を頼み、承認待ちの Plan の依存グラフを開いて、承認する */
async function planFlow(rec, app, { work, t }) {
  await setupAgent(rec, { file: "claude", code: "", term: "auto" });
  await rec.hold(600);
  await askAndPaste(rec, app, app.locator("header.board-head .ask-bubble").first(), t.menu.plan);
  await termSay(rec, "dot", t.plan.reading, 900);
  await dgSteps(rec, work, [["plan", "create", ...EXPORT_IDS]]);
  await termSay(rec, "dot", t.plan.created, 200);
  await termSay(rec, "dim", t.plan.first, 200);
  await termSay(rec, "dim", t.plan.later, 500);
  // 番号は Plan 詳細へのリンクなので、状態の文字を押してグラフを開く
  await rec.moveTo(app.locator(".plan-line .plan-state").first(), 600);
  await rec.click();
  await waitGraphFits(app);
  await rec.hold(1600);
  await termSay(rec, "ask", t.plan.ask, 200);
  await termSay(rec, "sel", `  ❯ 1. ${t.plan.approve}`, 100);
  await termSay(rec, "dim", `    2. ${t.choice.revise}`, 600);
  await rec.moveTo(rec.page.locator(".term-input"), 500, 0.3);
  await termChoose(rec, "1");
  await dgSteps(rec, work, [["plan", "approve", "p1"]]);
  await termSay(rec, "ok", t.plan.approved, 2600);
}

/** Run を 1 つ開いて閉じる（人が記録した体。カンバンの行の Run の丸になる）。result は success・failure */
async function recordRun(work, id, step, result = "success") {
  const { stdout } = await dg(work, ["run", "start", id, step, "--agent", "claude-code"]);
  const run = JSON.parse(stdout).data.id;
  await dg(work, ["run", "finish", run, "--result", result]);
}

/**
 * カンバンの上の帯の Plan から Run Plan（/dgwork p1）を頼み、依存グラフを開いたまま、待ちのないチケットが並列に In Progress になって
 * すべて Done になるまでを見せる（グラフのノードの色と、下のカンバンの列が一緒に変わる。Done の行には Run の丸と回数が出る）。
 * 最初の PR（t1）は ready になったところで、マージできることを文章で知らせ、人が文章で承認してからマージする。t2 と t3 が進行中なので
 * 選択肢では聞かない（dg guide work の「Merging after approval」。選択肢で聞くのは、ほかに進めるものも待つものもないときだけ）。
 * 残りの PR は承認を受けた形で早送りで流す
 */
async function workFlow(rec, app, { work, t }) {
  await setupAgent(rec, { file: "claude", code: "", term: "auto" });
  await rec.hold(500);
  await rec.moveTo(app.locator(".plan-line .plan-state").first(), 500);
  await rec.click();
  await waitGraphFits(app);
  await rec.hold(700);
  await askAndPaste(rec, app, app.locator(".plan-row .ask-bubble").first(), t.menu.work);
  await rec.moveTo(rec.page.locator(".term-lines"), 400, 0.5, 0.6);
  await termSay(rec, "dot", t.work.start, 500);
  const fastForward = (on) =>
    rec.page.evaluate((on) => (document.querySelector(".ff").hidden = !on), on);
  // Run は実装と見直しの 2 つ（t3 は見直しでやり直した体で、失敗した見直し・手直し・見直しの 4 つ）を、PR が ready になるときにまとめて記録する
  const runs = (id) =>
    id === "t3"
      ? [
          ["implement", "success"],
          ["review", "failure"],
          ["fix", "success"],
          ["review", "success"],
        ]
      : [
          ["implement", "success"],
          ["review", "success"],
        ];
  const start = (...ids) =>
    dgSteps(
      rec,
      work,
      ids.map((id) => ["ticket", "move", id, "in_progress"]),
    );
  // ready は Run の記録と Review・PR の番号を、マージは Done をまとめて流す（読み直しを 1 回にする）
  const ready = async (id, pr) => {
    for (const [step, result] of runs(id)) await recordRun(work, id, step, result);
    await dgSteps(rec, work, [
      ["ticket", "move", id, "review"],
      ["ticket", "update", id, "--pr", String(pr)],
    ]);
  };
  const merge = async (id, pr) => {
    await ready(id, pr);
    await dgSteps(rec, work, [["ticket", "move", id, "done"]]);
    await termSay(rec, "ok", t.work.merged(id, pr), 400);
  };
  // 3 人のエージェントで進める。待ちが済んだチケットから着手する（t4 は t1、t5 は t2 と t3、t6 は t3 と t4、t7 は t5 のあと）
  await start("t1", "t2", "t3");
  await termSay(rec, "dot", t.work.parallel, 900);
  // 最初の PR は、ほかの 2 件を進めたままマージできると知らせ、人が承認を打つまでを早送りせずに見せる
  await ready("t1", 1);
  await termBlock(
    rec,
    [
      ["dot", t.work.ready("t1", 1)],
      ["ask", t.work.canMerge],
      ["dot", t.work.meanwhile(["t2", "t3"])],
    ],
    1600,
  );
  await termType(rec, t.work.approve(1));
  await rec.hold(400);
  await termEnter(rec);
  await dgSteps(rec, work, [["ticket", "move", "t1", "done"]]);
  await termSay(rec, "ok", t.work.merged("t1", 1), 500);
  await fastForward(true);
  await start("t4");
  await termSay(rec, "dot", t.work.unblocked("t4", ["t2", "t3", "t4"]), 900);
  await merge("t2", 2);
  await merge("t3", 3);
  await start("t5");
  await termSay(rec, "dot", t.work.unblocked("t5", ["t4", "t5"]), 700);
  await merge("t4", 4);
  await start("t6");
  await termSay(rec, "dot", t.work.unblocked("t6", ["t5", "t6"]), 700);
  await merge("t5", 5);
  await start("t7");
  await termSay(rec, "dot", t.work.unblocked("t7", ["t6", "t7"]), 700);
  await merge("t6", 6);
  await merge("t7", 7);
  await fastForward(false);
  await termSay(rec, "ok", t.work.finished, 600);
  // グラフを畳み、Done に並んだ行の Run の丸と回数を見せる
  await rec.moveTo(app.locator(".plan-line .plan-state").first(), 400);
  await rec.click();
  await rec.hold(1700);
}

/**
 * 履歴で閉じた Iteration の Retrospect を頼み、dg guide retro の流れで答える：数字の要約（20 秒に収めるため、工程ごとの割合は重い工程だけの 1 行）→
 * チームの観点（retro.perspectives）のうち定義のない観点にだけ推薦の指標を s2 の値と一緒に提案し（承認済みの cost · tokens-per-line には提案しない）、
 * 承認した stability · retries-per-ticket を dg retro metric で記録する → 結論（観点ごとの評価と一番悪い指標）→ 定義のある指標の s1 → s2 の推移 →
 * 指標の ID と数字を根拠にした Keep / Problem / Try（評価の悪い指標から並べるので、C の stability の Problem と Try が B の cost の Keep より先。
 * Problem と Try は stability · retries-per-ticket の数字でつなぎ、Try はねらう指標と向きを書く）→
 * 承認した Try を、ねらう指標の行（Target metric:）を概要に書いて起票。
 * 振り返りはチャットで答え、指標の結果もファイルも書かない（書くのは承認した指標の定義と起票だけ）
 */
async function retroFlow(rec, app, { work, t }) {
  await setupAgent(rec, { file: "claude", code: "", term: "auto" });
  await rec.hold(500);
  const row = app.locator("summary.history-row", { hasText: t.retro.sprints[1][0] });
  await askAndPaste(rec, app, row.locator(".ask-bubble").first(), t.menu.retro);
  await termSay(rec, "tool", "● Bash(<i>dg metrics show --iteration s2 --by step</i>)", 500);
  await termBlock(
    rec,
    [
      ["dot", t.retro.summary],
      ["prob", t.retro.heavy],
      ["dim", t.retro.counts],
    ],
    1100,
  );
  await termBlock(
    rec,
    [
      ["dot", t.retro.proposal],
      ["ask", t.retro.ask],
      ["sel", t.retro.pick[0]],
      ["sel", t.retro.pick[1]],
      ["dim", t.retro.others[0]],
      ["dim", t.retro.others[1]],
    ],
    1600,
  );
  await termChoose(rec, "1");
  await dgSteps(rec, work, [retroMetricArgs("stability", "retries-per-ticket")]);
  await termSay(rec, "tool", "● Bash(<i>dg retro metric stability retries-per-ticket …</i>)", 300);
  await termSay(rec, "ok", t.retro.recorded, 400);
  await termBlock(
    rec,
    [
      ["dot", t.retro.conclusion[0]],
      ["dim", t.retro.conclusion[1]],
      ["dot", t.retro.trend],
      ["dim", t.retro.trendRows[0]],
      ["dim", t.retro.trendRows[1]],
    ],
    1600,
  );
  await termBlock(
    rec,
    [
      ["prob", t.retro.problem[0]],
      ["prob", t.retro.problem[1]],
      ["try", t.retro.try[0]],
      ["try", t.retro.try[1]],
      ["keep", t.retro.keep],
    ],
    1600,
  );
  await termBlock(
    rec,
    [
      ["ask", t.retro.reflect],
      ["sel", `  ❯ 1. ${t.retro.file}`],
      ["dim", `    2. ${t.retro.skip}`],
    ],
    700,
  );
  await termChoose(rec, "1");
  await dgSteps(rec, work, [
    [
      "ticket",
      "create",
      t.retro.ticket,
      "--label",
      "retro-s2",
      // ねらう指標の行は、本文の言語によらずこの形で書く（次の振り返りが読む。dg guide retro の「Filing tickets」）
      "--summary",
      `${t.retro.ticketSummary}\n\nTarget metric: stability retries-per-ticket, lower`,
      "--acceptance",
      t.retro.ticketAccept,
    ],
  ]);
  await termSay(rec, "ok", t.retro.filed, 400);
  // 起票したチケットがバックログに並んだのを見せる
  await rec.moveTo(app.locator(".topbar nav a", { hasText: t.nav.backlog }), 500);
  await rec.click();
  await rec.hold(2200);
}

/**
 * 1 本を録る。左パネルは拡張ホストの代わりの仲立ちで Webview として動かし、外枠にターミナルを置く。
 * 台本は (rec, app, ctx) で、app は左パネルの FrameLocator、ctx は一時リポジトリ（work・tmp）と言語の文（t）
 */
async function record(browser, server, icon, job, ctx) {
  const side = job.side ?? SIDE;
  const width = gifWidth(job);
  const context = await browser.newContext({
    viewport: { width, height: HEIGHT },
    deviceScaleFactor: SCALE,
    colorScheme: "dark",
  });
  await context.grantPermissions(["clipboard-read", "clipboard-write"], {
    origin: new URL(server.url).origin,
  });
  await context.addInitScript(screenLanguage, job.lang);
  await context.addInitScript(vscodeShim);
  const page = await context.newPage();
  // 外枠も dg serve と同じオリジンから出す（iframe の画面と postMessage でやり取りするため）
  const frameUrl = `${server.url}__gif-frame.html`;
  const appUrl = `${server.url}?gif-host=sidebar${job.hash}`;
  await page.route(frameUrl, (route) =>
    route.fulfill({
      contentType: "text/html",
      body: frameHtml(appUrl, icon, side, job.lang, ctx.t),
    }),
  );
  await page.goto(frameUrl, { waitUntil: "networkidle" });
  const app = page.frameLocator(".side iframe");
  await app.locator(".topbar").waitFor();
  const rec = new Recorder(page, width, side);
  await job.script(rec, app, ctx);
  await context.close();
  return rec.frames;
}

/** 画面の幅（CSS の px）。左パネルを広げた分だけ広げ、エディタとターミナルの幅は変えない */
const gifWidth = (job) => WIDTH + (job.side ?? SIDE) - SIDE;

/** 5 本の台本。言語ごとに 1 本ずつ録る（英語は import.gif、日本語は import.ja.gif） */
const SCENES = [
  { base: "import", hash: "#/backlog", script: importFlow, repo: importRepo },
  { base: "assign", hash: "#/backlog", script: assignFlow, repo: assignRepo },
  { base: "plan", hash: "#/board", script: planFlow, repo: planRepo, side: PLAN_SIDE },
  { base: "work", hash: "#/board", script: workFlow, repo: workRepo, side: PLAN_SIDE },
  { base: "retro", hash: "#/history", script: retroFlow, repo: retroRepo },
];

/** fc-list の出力（フォントの名前の行）。fc-list が動かないとき（入っていない機械など）は null */
async function fcList(pattern) {
  try {
    return (await run("fc-list", [pattern, "family"])).stdout;
  } catch {
    return null;
  }
}

async function main() {
  const only = process.argv.slice(2);
  const jobs = SCENES.flatMap((scene) =>
    Object.keys(TEXT).map((lang) => ({
      ...scene,
      lang,
      name: `${scene.base}${lang === "en" ? "" : `.${lang}`}.gif`,
    })),
  );
  const unknown = only.filter((name) => !jobs.some((job) => job.name === name));
  if (unknown.length)
    throw new Error(
      `知らない GIF の名前: ${unknown.join("、")}（${jobs.map((j) => j.name).join("・")} から選ぶ）`,
    );
  if (only.length) jobs.splice(0, jobs.length, ...jobs.filter((job) => only.includes(job.name)));
  // 日本語のフォントがないと、.ja.gif の日本語が豆腐になる（t1281）。録画を始める前に止める（判定は record-env.mjs）
  if (jobs.some((job) => job.lang === "ja")) {
    const error = cjkFontError(
      jobs.map((job) => job.name),
      judgeCjkFont(await fcList(":lang=ja")),
    );
    if (error) throw new Error(error);
  }
  const tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), "deguboard-gifs-")));
  const servers = [];
  let browser;
  try {
    browser = await chromium.launch().catch((error) => {
      throw new Error(
        `Chromium を起動できない。mise run playwright:install を実行する（${error}）`,
      );
    });
    const icon = await readFile(
      path.join(root, "packages", "vscode", "media", "deguboard.svg"),
      "utf8",
    );
    await mkdir(outDir, { recursive: true });
    // 台本がデータを書き換えるので、見本のリポジトリは 1 本ごとに作る
    for (const job of jobs) {
      const t = TEXT[job.lang];
      const dir = path.join(tmp, job.name.replace(/\.gif$/, ""));
      await mkdir(dir);
      const work = await job.repo(dir, t);
      const server = await startServer({ cwd: work, port: 0, user: "Sample", staticDir: webDist });
      servers.push(server);
      const frames = await record(browser, server, icon, job, { work, tmp: dir, t });
      const bytes = encodeGif(frames);
      await writeFile(path.join(outDir, job.name), bytes);
      const seconds = frames.reduce((sum, f) => sum + f.delay, 0) / 1000;
      const kb = Math.round(bytes.length / 1024);
      const ok = checkGif({ seconds, bytes: bytes.length, range: [0, 20] });
      console.log(
        `${job.name}: ${gifWidth(job) * SCALE}x${HEIGHT * SCALE}、${seconds.toFixed(1)} 秒、${kb} KB、${frames.length} コマ${ok ? "" : "（20 秒以下・1MB 以下に収まらない）"}`,
      );
      if (!ok) process.exitCode = 1;
    }
  } finally {
    await browser?.close();
    for (const server of servers) await server.close();
    await rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

await main();
