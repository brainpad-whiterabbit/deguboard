// VS Code の実機で左パネルの Webview を確かめる（t439）。bare リモート付きの一時リポジトリを dg init し、
// 拡張開発ホストを Xvfb 上に起動して（host.ts）、Activity Bar の deguboard からサイドバーのビューを開き：
// - カンバンにチケットの行が出て、タブ（バックログ）に切り替えても戻しても行が出ること
// - 行を押すとエディタ領域のパネルに詳細が開くこと（Webview → 拡張ホストのやり取り）
// - ウィンドウ全体（ワークベンチと Webview）に CSP 違反と捕まえていない例外が 1 つもないこと（検出が効くことは、Webview の中でわざと違反と例外を起こして確かめる）
// - 未 push のコミットがある間はタイトル行の同期のボタンが点付きになり、押して同期すると元に戻ること（UI-6）
// - ライトとダークのテーマでスクリーンショット（カンバン・バックログ・「表示」のメニュー・行のラベルで絞ったところ・統合済みの名前で絞ったところ・詳細のラベルの語彙の選択・更新日で並べたメニューと行・選んだ行の帯と ID のコピーの形のメニューとコピーした後の帯・頼む小窓とコピーした後のボタン・Epic の札に触れて光らせた行・選んでいる Epic の見出し・Run の丸と回数を出した Done の行・実行計画の依存グラフ・設定画面と見直しとマージの進め方の選択欄と models の表とブランチ戦略の節とそのグラフを統合の線まで横に送ったところと選んだモードの図の下見と書き先を出した確かめと保存の通知と「自分だけ変える」と「チームの値を変える」で開いた欄と「自分だけ変える」で空にしたときの知らせと振り返りの節と Workflow のタブ・履歴の見方の切り替え・Walkthrough の「エージェントの指示を書く」ステップ）を test/vscode/screenshots/ に出すこと
// - 導入のチェックリストの「アンインストール」の節で、消すものを確かめてから一時リポジトリを外せること（閉じた節・開いた節・確認・外した後の知らせを撮る。
//   ボードを消すので、ボードの要る検査の後に置く。HOME は一時ディレクトリなので、手元の個人の設定には触れない）
// VS Code 本体のダウンロードと画面が要るので mise run test には入れず、mise run screen:vscode で回す（先に mise run build）

import { access, appendFile } from "node:fs/promises";
import path from "node:path";
import type { FrameLocator } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from "vitest";
import {
  configSet,
  configUnset,
  epicCreate,
  init,
  iterationCreate,
  iterationStart,
  iterationUpdate,
  labelAdd,
  labelAxisSet,
  openContext,
  planApprove,
  planCreate,
  RECOMMENDED_RETRO_METRICS,
  retroMetric,
  retroPerspective,
  runCommand,
  runFinish,
  runStart,
  syncStatus,
  ticketClaim,
  ticketCreate,
  ticketMove,
  ticketUpdate,
  uninstallRouteOf,
  workflowSet,
} from "../../packages/core/src/index.js";
import { withWrite } from "../../packages/core/src/git/write.js";
import { createFixture, type Fixture } from "../../packages/core/test/helpers/git-fixture.js";
import {
  ensureDisplay,
  launchHost,
  ROOT,
  SCREENSHOT_DIR,
  type Display,
  type Host,
} from "./host.js";

const TITLES = [
  "実機で確かめるチケット 1：カンバンの行",
  "実機で確かめるチケット 2：バックログの行",
  "実機で確かめるチケット 3：作業中",
] as const;

/** 画面を撮る準備で、PR を作らずにチケットを done にする理由（境目の requires の pr_merged を人が外す。t1039） */
const DONE_OVERRIDE = "preparing the VS Code screen test without a PR";

let fixture: Fixture;
let display: Display;
let host: Host;
let sidebar: FrameLocator;

beforeAll(async () => {
  await access(path.join(ROOT, "packages/vscode/dist/web/index.html")).catch(() => {
    throw new Error("packages/vscode/dist がない。先に mise run build を実行する");
  });
  fixture = await createFixture();
  const ctx = await openContext({ cwd: fixture.cloneA, initialize: {} });
  await runCommand(init, ctx, { template: "software-development" });
  // 目標はカンバンの見出しで 3 行を超えて「…」で切れる長さにし、中の ID（e1・t1）はリンクにして撮る。
  // 実機の表示言語は英語で、日本語のフォントがない環境もあるので英語で書く
  await runCommand(iterationCreate, ctx, {
    name: "実機の週",
    goal: "Ship the first version of e1. Check how rows look with t1, move the claimed ticket to review this week, return the rest to the backlog, and write down what is left for the next Iteration",
  });
  await runCommand(iterationStart, ctx, { iteration: "s1" });
  await runCommand(epicCreate, ctx, { title: "実機の Epic" });
  // t1・t2 は s1 のカンバン、t3 はカンバンの作業中。バックログ（Iteration なし）にも行が出るよう 2 件目は入れない。
  // t1 だけ Epic e1 に入れ、札に触れて光らせる行と薄くする行を撮る。
  // 行のラベル（UI-2・UI-3）を撮るため、t1 は 4 つ（3 つと「+1」）のラベルと PR（ラベルは PR の右）、t2 は 1 つのラベル、
  // t3 は 1 つのラベルと手順のラベル（audit-s1。目立たない見た目）を持つ。
  // 札の色を軸ごとに分けて撮るため、軸 area（web・ui）と kind（docs・gate）の語彙を置き、cli と release は語彙にない名前（「?」の印）にする。
  await runCommand(labelAxisSet, ctx, {
    name: "area",
    description: "Which part the ticket touches",
  });
  await runCommand(labelAxisSet, ctx, { name: "kind", description: "What kind of change it is" });
  const vocabulary: Array<[string, string, string]> = [
    ["web", "area", "The screens of the web package"],
    ["ui", "area", "How the screens look and behave"],
    ["docs", "kind", "Documents for users and contributors"],
    ["gate", "kind", "The quality gate and its checks"],
  ];
  for (const [name, axis, description] of vocabulary)
    await runCommand(labelAdd, ctx, { name, axis, description });
  await runCommand(ticketCreate, ctx, {
    title: TITLES[0],
    acceptance: ["行が出る"],
    iteration: "s1",
    epic: "e1",
    labels: ["web", "docs", "ui", "cli"],
  });
  // 詳細のパネルの右の列の base の行（UI-4）を撮るため、t1 に base の指定（base_from ticket）を付ける
  await runCommand(ticketUpdate, ctx, { ticket: "t1", pr: 12, base: "main" });
  await runCommand(ticketCreate, ctx, {
    title: TITLES[1],
    acceptance: ["行が出る"],
    labels: ["release", "frontend"],
  });
  await runCommand(ticketCreate, ctx, {
    title: TITLES[2],
    acceptance: ["行が出る"],
    iteration: "s1",
    labels: ["gate", "audit-s1"],
  });
  await runCommand(ticketClaim, ctx, { ticket: "t3", without_branch: true });
  // 統合済みの名前で絞ったところを撮るため、frontend を web に統合した記録だけを labels.yaml に書き、t2 に統合の前の名前 frontend を残す。
  // dg label merge はチケットも書き換えるので、統合の後に残った古い名前（lint が指摘する）を作るために記録を直接書く
  await withWrite(
    ctx,
    () =>
      appendFile(
        path.join(ctx.repo.dataDir, "labels.yaml"),
        [
          "frontend:",
          "  axis: area",
          "  description: The old name of web",
          "  created_at: 2026-01-01T00:00:00Z",
          "  merged_into: web",
          "  merged_at: 2026-01-02T00:00:00Z",
          "",
        ].join("\n"),
      ),
    { message: "frontend を web に統合した記録を書く" },
  );
  // 設定画面の振り返りの節を撮るため、review に推薦の指標を 2 つ記録し、cost の問いを書き換え（変更あり）、既定にない観点 flow を足す（変更あり・指標なし）
  for (const id of ["heavy-per-reviewed", "escaped-defect-rate"] as const) {
    const metric = RECOMMENDED_RETRO_METRICS["review"]![id]!;
    await runCommand(retroMetric, ctx, { perspective: "review", id, ...metric });
  }
  await runCommand(retroPerspective, ctx, {
    id: "cost",
    question: "Where did the time and the tokens go, by ticket and by step?",
  });
  await runCommand(retroPerspective, ctx, {
    id: "flow",
    name: "Flow",
    question: "Did the work move from claim to merge without waiting for people?",
  });
  // 設定画面のブランチ戦略のグラフに、Iteration の base から既定の base への統合の線を撮るため、s1 に base を書き、
  // その base を dg が作った記録（最初の claim が書く base_created。IT-5）を、dg の書き込みとして直に書く。
  // ブランチを切る claim を足すとほかの画面の行が変わるので、記録だけを書く（グラフは記録から描き、git は読まない）
  // 名前は、feature モードの claim が付ける形（<ID>-<値>）にする
  await runCommand(iterationUpdate, ctx, { iteration: "s1", base: "s1-search" });
  await withWrite(
    ctx,
    () =>
      ctx.store.update("iteration", "s1", {
        base_created: {
          branch: "s1-search",
          at: "2026-01-03T00:00:00Z",
          by: ctx.actor.user,
          ticket: "t3",
        },
      }),
    { message: "s1 の base を dg が作った記録を書く" },
  );
  // 設定画面に検証のコマンド（verify.<名前>。名前ごとに 1 行出る）を出して撮るため、名前を 2 つ書く
  await runCommand(configSet, ctx, { key: "verify.fast", value: ["mise", "run", "verify:fast"] });
  await runCommand(configSet, ctx, { key: "verify.scan", value: ["mise", "run", "scan"] });
  // 設定画面の Workflow のタブを撮るため、既定と違う値（WIP の上限・リリースの段階）と独自の段階と、検証が 1 つの場面と 2 つの場面を
  // workflow.yaml に書く（ほかの場面は割り当てなし）。
  // リリースの段階は既定（packages/core/src/workflow/resolve.ts）と違う決め方にし、行に変更ありの印を出す。
  // 既定が変わってこの値と同じになると印が出ず、設定画面のテストが待ち続けるので、そのときはここを直す。
  // ほかの画面を変えないよう、Status の表示名と境目は既定のままにする
  await runCommand(workflowSet, ctx, {
    definition: {
      wip: { in_progress: 3 },
      flow: {
        release: "ask_unless_auto",
        "deploy-staging": {
          decide: "always_ask",
          after: "audit",
          guide: "docs/flow/deploy-staging.md",
        },
      },
      verify: { push: "fast", publish: ["fast", "scan"] },
    },
  });
  display = await ensureDisplay();
  host = await launchHost(fixture.cloneA, display);
  sidebar = await host.openSidebar();
}, 300_000);

afterAll(async () => {
  await host?.close();
  await display?.close();
  await fixture?.cleanup();
});

/**
 * 行の選択・頼む小窓・開いた一覧を片付ける。選択や小窓が残ると、選択の帯や小窓が出たままになり、続くテストが出ないボタンを
 * 待って時間切れになる（t1594）。行を選ぶか小窓を開くテストは、初めに onTestFinished に渡し、途中で落ちても（時間切れでも）片付ける。
 * 片付いているときは何もしない
 */
async function clearAsk(): Promise<void> {
  // 小窓の形式は閉じても見た目の状態に残るので、Skill の形に切り替えたままなら文章の形に戻してから閉じる
  const composer = sidebar.locator(".ask-composer");
  const skillFormat = composer.getByRole("button", { name: "Format: Skill" });
  if (await skillFormat.isVisible()) {
    await skillFormat.click();
    await composer.getByRole("button", { name: "Format: Text" }).waitFor();
  }
  // 一覧と小窓は、外を押し始めると閉じる。本物のクリックは一覧に覆われた所や行を押しうるので、出来事だけを送る
  await sidebar.locator("body").dispatchEvent("pointerdown");
  await expect.poll(() => sidebar.locator(".ask-menu, .ask-composer").count()).toBe(0);
  // 選択の帯は小窓を開いている間は隠れるので、小窓を閉じた後に見る
  const clear = sidebar.locator(".selection-bar .selection-clear");
  if (await clear.isVisible()) await clear.click();
  await expect.poll(() => sidebar.locator(".selection-bar, [data-selected]").count()).toBe(0);
}

/** 少しの間だけ出る知らせの時間（ミリ秒）。packages/web の COPY_NOTICE_MS（選択の帯の知らせ）と ASK_DONE_MS（小窓の ✓） */
const NOTICE_MS = [1500, 2000];

/**
 * run の間、NOTICE_MS で消える知らせを消さずに置く。混んだマシンでは 2 枚撮る間に知らせが消えるので、撮影にかかる時間に
 * 左右されないよう、Webview の中のその時間のタイマーを止め、run が終わったら（落ちても）動かして消す。
 * 実際の時間で消えることは packages/web の単体テストが見る
 */
async function whileNoticeStays(run: () => Promise<void>): Promise<void> {
  const release = await sidebar.locator("body").evaluateHandle((_, noticeMs) => {
    const { setTimeout: set, clearTimeout: clear } = window;
    const held = new Map<number, () => void>();
    // 本物のタイマーの ID（正の数）と重ならないよう、負の数を使う
    let next = -1;
    window.setTimeout = ((fn: () => void, ms?: number, ...args: unknown[]) => {
      if (ms === undefined || !noticeMs.includes(ms)) return set(fn, ms, ...args);
      held.set(next, fn);
      return next--;
    }) as typeof window.setTimeout;
    window.clearTimeout = ((id?: number) => {
      if (id === undefined || !held.delete(id)) clear(id);
    }) as typeof window.clearTimeout;
    return () => {
      window.setTimeout = set;
      window.clearTimeout = clear;
      for (const fn of held.values()) fn();
      return held.size;
    };
  }, NOTICE_MS);
  let held = 0;
  try {
    await run();
  } finally {
    held = await release.evaluate((fn) => fn());
  }
  // 1 つも止めていなければ、知らせの時間が NOTICE_MS と違う（製品の値を変えたらここも直す）
  expect(held, "止めた知らせのタイマーの数").toBeGreaterThan(0);
}

describe("VS Code の実機の左パネル", () => {
  it("カンバンにチケットの行が出て、バックログに切り替えても行が出る", async () => {
    await sidebar.locator(".ticket-row", { hasText: TITLES[0] }).waitFor({ timeout: 60_000 });
    await sidebar.locator(".ticket-row", { hasText: TITLES[2] }).waitFor();
    // タブは href で選ぶ（表示言語は VS Code の既定の英語なので文言に頼らない）
    await sidebar.locator('nav a[href="#/backlog"]').click();
    await sidebar.locator(".ticket-row", { hasText: TITLES[1] }).waitFor();
    await sidebar.locator('nav a[href="#/board"]').click();
    await sidebar.locator(".ticket-row", { hasText: TITLES[0] }).waitFor();
  });

  it("行を押すとエディタ領域のパネルに詳細が開く", async () => {
    await sidebar.locator(".ticket-row", { hasText: TITLES[0] }).click();
    await host.panelFrame().locator("h1", { hasText: TITLES[0] }).waitFor({ timeout: 60_000 });
    // パネルの題はチケットの ID だけ（t1。t726）。ID の完全一致で待ち、ほかのタブの文字に当たらないようにする
    await host.page.locator(".part.editor .tab", { hasText: /^t1$/ }).waitFor();
  });

  it("ライトとダークのテーマのスクリーンショットを出す", async () => {
    for (const theme of ["dark", "light"] as const) {
      await host.setTheme(theme);
      const shot = await host.screenshot("board", theme);
      await access(shot.window);
      await access(shot.sidebar);
    }
    console.log(`スクリーンショット: ${SCREENSHOT_DIR}`);
  });

  it("「表示」のメニューを開いたところと、行のラベルで絞ったところをライトとダークで撮る", async () => {
    const toggle = sidebar.locator(".board-head .view-toggle");
    await toggle.click();
    await sidebar.locator(".view-menu-list").waitFor();
    for (const theme of ["dark", "light"] as const) {
      await host.setTheme(theme);
      const shot = await host.screenshot("view-menu", theme);
      await access(shot.sidebar);
    }
    await host.page.keyboard.press("Escape");
    await sidebar.locator(".view-menu-list").waitFor({ state: "detached" });

    // 行のラベルを押すとそのラベルで絞り、見出しの下に × の札を出す。札の × で外す
    await sidebar.locator(".row-labels .row-label", { hasText: "docs" }).click();
    const chip = sidebar.locator(".filter-chips .filter-chip", { hasText: "docs" });
    await chip.waitFor();
    for (const theme of ["dark", "light"] as const) {
      await host.setTheme(theme);
      const shot = await host.screenshot("label-filter", theme);
      await access(shot.sidebar);
    }
    await chip.locator("button").click();
    await chip.waitFor({ state: "detached" });
    await sidebar.locator(".ticket-row", { hasText: TITLES[2] }).waitFor();
  });

  it("統合済みの名前で絞ると、カンバンの札に統合先で絞っていることを添え、バックログのラベルの選択に統合先を出すところをライトとダークで撮る", async () => {
    // 前の URL の統合済みの名前（frontend）で開くと、統合先の web で絞る
    await sidebar.locator("body").evaluate(() => {
      location.hash = "#/board?label=frontend";
    });
    const chip = sidebar.locator(".filter-chips .filter-chip", { hasText: "frontend" });
    await chip.waitFor();
    await sidebar.locator(".ticket-row", { hasText: TITLES[0] }).waitFor();
    for (const theme of ["dark", "light"] as const) {
      await host.setTheme(theme);
      const shot = await host.screenshot("label-merged", theme);
      await access(shot.sidebar);
    }
    await chip.locator("button").click();
    await chip.waitFor({ state: "detached" });

    // バックログは統合の前の名前が残った行（t2）の札を押して絞る。条件の札は一覧を送ったときの帯にだけ出るので、
    // 絞り込みの欄を開き、ラベルの選択に統合先の web が選ばれているところを撮る
    await sidebar.locator('nav a[href="#/backlog"]').click();
    await sidebar.locator(".ticket-row", { hasText: TITLES[1] }).waitFor();
    await sidebar.locator(".row-labels .row-label", { hasText: "frontend" }).click();
    const toggle = sidebar.locator(".filter-toggle.active");
    await toggle.click();
    const labelSelect = sidebar.locator("#backlog-filters select").nth(2);
    await expect.poll(() => labelSelect.inputValue()).toBe("web");
    for (const theme of ["dark", "light"] as const) {
      await host.setTheme(theme);
      const shot = await host.screenshot("label-merged-backlog", theme);
      await access(shot.sidebar);
    }
    await labelSelect.selectOption("");
    await sidebar.locator(".filter-toggle.open").click();
    await sidebar.locator("#backlog-filters").waitFor({ state: "detached" });
    await sidebar.locator('nav a[href="#/board"]').click();
    await sidebar.locator(".ticket-row", { hasText: TITLES[0] }).waitFor();
  });

  it("詳細の属性の欄でラベルを直すとき、入力欄の下に軸ごとの語彙と説明が出たところをライトとダークで撮り、Esc で閉じる", async () => {
    const panel = host.panelFrame();
    // テーマを切り替えるとフォーカスが欄の外へ出て閉じるので、テーマごとに開き直す。表示言語は英語（「ラベルを変える」は Change Labels）
    for (const theme of ["dark", "light"] as const) {
      await host.setTheme(theme);
      await panel.locator('[aria-label="Change Labels"]').click();
      await panel.locator(".label-picker").waitFor();
      const shot = await host.screenshot("label-picker", theme);
      await access(shot.window);
      await host.page.keyboard.press("Escape");
      await panel.locator(".label-picker").waitFor({ state: "detached" });
    }
  });

  it("「表示」の並び順で更新日を選んだメニューと、並びの札と行の相対の更新時刻をライトとダークで撮り、札の × で既定に戻す", async () => {
    await sidebar.locator(".board-head .view-toggle").click();
    await sidebar.locator(".view-menu-list").waitFor();
    // 実機の画面は英語なので、更新日は英語の名前（l10n-en.ts の 更新日）で引く。押す前の既定（優先度）も
    // 選ばれた印を持つので、押した項目そのものが選ばれるまで待つ
    const updated = sidebar.locator('.view-menu-group [role="menuitemradio"]', {
      hasText: "Updated",
    });
    await updated.click();
    await expect.poll(() => updated.getAttribute("aria-checked")).toBe("true");
    for (const theme of ["dark", "light"] as const) {
      await host.setTheme(theme);
      const shot = await host.screenshot("sort-menu", theme);
      await access(shot.sidebar);
    }
    await host.page.keyboard.press("Escape");
    await sidebar.locator(".view-menu-list").waitFor({ state: "detached" });

    const chip = sidebar.locator(".filter-chips .sort-chip");
    await chip.waitFor();
    await sidebar.locator(".row-sub .row-updated").first().waitFor();
    for (const theme of ["dark", "light"] as const) {
      await host.setTheme(theme);
      const shot = await host.screenshot("sort-updated", theme);
      await access(shot.sidebar);
    }
    await chip.locator("button").click();
    await chip.waitFor({ state: "detached" });
    expect(await sidebar.locator(".row-updated").count()).toBe(0);
  });

  it("カンバンの Epic の札に触れるとその Epic の行を光らせ、ほかを薄くするところをライトとダークで撮る", async () => {
    const chip = sidebar.locator(".epic-chips .epic-chip", { hasText: "e1" });
    for (const theme of ["dark", "light"] as const) {
      await host.setTheme(theme);
      await chip.hover();
      await sidebar.locator(".ticket-row.epic-hit", { hasText: TITLES[0] }).waitFor();
      await sidebar.locator(".ticket-row.epic-dim", { hasText: TITLES[2] }).waitFor();
      const shot = await host.screenshot("epic-highlight", theme);
      await access(shot.sidebar);
    }
    // 札から離れると戻る
    await sidebar.locator(".head-line.sub").hover();
    await sidebar.locator(".ticket-row.epic-hit, .ticket-row.epic-dim").first().waitFor({
      state: "detached",
    });
  });

  it("Epic で絞ると選んでいる Epic の見出しが出て、触れると吹き出しが出るところを、カンバンとバックログのライトとダークで撮る", async () => {
    const chip = sidebar.locator(".epic-chips .epic-chip", { hasText: "e1" });
    const head = sidebar.locator(".epic-head");
    await chip.click();
    await head.waitFor();
    for (const theme of ["dark", "light"] as const) {
      await host.setTheme(theme);
      await head.hover();
      const shot = await host.screenshot("epic-head", theme);
      await access(shot.sidebar);
    }
    // × で絞り込みを外すと見出しが消え、ほかの Epic の行が戻る
    await head.locator(".epic-head-clear").click();
    await head.waitFor({ state: "detached" });
    await sidebar.locator(".ticket-row", { hasText: TITLES[2] }).waitFor();

    // バックログは絞る前に区画の見出し（期間と、目標の中の ID のリンク）を撮り、そのあと「なし」で絞る（Iteration に入っていない t2 は Epic がない）
    await sidebar.locator('nav a[href="#/backlog"]').click();
    await sidebar.locator(".ticket-row", { hasText: TITLES[1] }).waitFor();
    for (const theme of ["dark", "light"] as const) {
      await host.setTheme(theme);
      const shot = await host.screenshot("backlog", theme);
      await access(shot.sidebar);
    }
    await sidebar.locator(".epic-chips .epic-chip.loose").click();
    await head.waitFor();
    for (const theme of ["dark", "light"] as const) {
      await host.setTheme(theme);
      await head.hover();
      const shot = await host.screenshot("epic-head-backlog", theme);
      await access(shot.sidebar);
    }
    await head.locator(".epic-head-clear").click();
    await head.waitFor({ state: "detached" });
    await sidebar.locator('nav a[href="#/board"]').click();
    await sidebar.locator(".ticket-row", { hasText: TITLES[0] }).waitFor();
  });

  it("カンバンで行を 2 件選ぶと、帯におすすめの主ボタンと ▾、コピーのアイコンと ▾ と × が 1 行に並び、主ボタンの名前は省略されず、▾ のメニューとコピーした後の帯をライトとダークで撮る", async () => {
    onTestFinished(clearAsk);
    // 実機の画面は英語なので、名前は英語の訳（l10n-en.ts）で引く
    await sidebar.locator('nav a[href="#/board"]').click();
    for (const title of [TITLES[0], TITLES[2]]) {
      await sidebar.getByRole("link", { name: new RegExp(title) }).click({
        modifiers: ["ControlOrMeta"],
      });
    }
    const bar = sidebar.getByRole("region", { name: "Selected rows" });
    await bar.getByText("2 selected").waitFor();
    // 主ボタンは候補が届くと「Ask」からおすすめの名前に替わる。替わってから並びを測って撮る
    const ask = bar.locator(".selection-ask");
    await expect.poll(() => ask.textContent()).not.toBe("Ask");
    const askMore = bar.getByRole("button", { name: "Choose another request" });
    // コピーはアイコンだけ（名前は aria-label と title）
    const copyIds = bar.getByRole("button", { name: /^Copy the IDs of 2 selected tickets/ });
    const formats = bar.getByRole("button", { name: "Choose what to copy" });
    const clear = bar.getByRole("button", { name: "Clear selection" });
    // 左パネルの幅で 1 行に収まる（ボタンの縦の位置がそろう）
    const tops = await Promise.all(
      [ask, askMore, copyIds, formats, clear].map(async (b) => (await b.boundingBox())!.y),
    );
    expect(Math.max(...tops) - Math.min(...tops)).toBeLessThan(4);
    // × は帯の中に収まり、件数（2 selected）も切れない
    const barBox = (await bar.boundingBox())!;
    const clearBox = (await clear.boundingBox())!;
    expect(clearBox.x + clearBox.width).toBeLessThanOrEqual(barBox.x + barBox.width);
    const count = bar.getByText("2 selected");
    expect(await count.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    // 既定の幅の左パネルでも、主ボタンのおすすめの名前は省略されない
    const askName = ask.locator(".selection-ask-name");
    expect(await askName.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    for (const theme of ["dark", "light"] as const) {
      await host.setTheme(theme);
      const shot = await host.screenshot("selection-bar", theme);
      await access(shot.sidebar);
    }
    await formats.click();
    const menu = sidebar.getByRole("menu", { name: "Copy as" });
    await menu.getByRole("menuitem", { name: /IDs and titles/ }).waitFor();
    for (const theme of ["dark", "light"] as const) {
      await host.setTheme(theme);
      if (!(await menu.isVisible())) await formats.click();
      await menu.waitFor();
      const shot = await host.screenshot("copy-formats", theme);
      await access(shot.sidebar);
    }
    // ▾ をもう一度押して閉じる（テーマを替えた後はフォーカスが Webview の外にあり、Esc が届かないことがある）
    await formats.click();
    await menu.waitFor({ state: "detached" });
    // コピーした後は、ボタンの下の行に何件の何をコピーしたかを少しの間出す（テーマごとに押し直す）
    const copied = bar.getByText("Copied 2 IDs");
    for (const theme of ["dark", "light"] as const) {
      await host.setTheme(theme);
      await whileNoticeStays(async () => {
        await copyIds.click();
        await copied.waitFor();
        const shot = await host.screenshot("ids-copied", theme);
        await access(shot.sidebar);
        // 撮り終えた後もまだ出ていれば、撮った絵にも写っている
        expect(await copied.isVisible()).toBe(true);
      });
      await copied.waitFor({ state: "detached" });
    }
    await clear.click();
    await bar.waitFor({ state: "detached" });
  });

  it("行の吹き出しから頼む小窓を開き、見出しの行・Skill の札・下の段のボタンと、コピーした後のボタンの ✓ をライトとダークで撮る。✓ で小窓の高さは変わらない（t1160）", async () => {
    onTestFinished(clearAsk);
    await sidebar.locator('nav a[href="#/board"]').click();
    const row = sidebar.locator(".ticket-row", { hasText: TITLES[2] });
    await row.hover();
    await sidebar.getByRole("button", { name: "Ask Agent (Row t3)" }).click();
    await sidebar.getByRole("menuitem").first().click();
    const composer = sidebar.getByRole("region", { name: "Ask Agent" });
    await composer.locator(".ask-heading").getByText(TITLES[2]).waitFor();
    // 選んで開くと同時にコピーするので、ボタンの ✓ が出て戻ってから撮る
    const copy = composer.getByRole("button", { name: "Copy" });
    const done = composer.locator("button.ask-copy.ask-done");
    await done.waitFor();
    await done.waitFor({ state: "detached" });
    // 一時リポジトリには dg の Skill がなく既定は文章の形なので、Skill の形に切り替えて Skill の札を出す（撮った後に戻す）
    const format = composer.getByRole("button", { name: "Format: Text" });
    await format.click();
    await composer.locator(".ask-meaning .ask-skill").waitFor();
    const height = (await composer.boundingBox())!.height;
    for (const theme of ["dark", "light"] as const) {
      await host.setTheme(theme);
      const shot = await host.screenshot("ask-composer", theme);
      await access(shot.sidebar);
    }
    for (const theme of ["dark", "light"] as const) {
      await host.setTheme(theme);
      await whileNoticeStays(async () => {
        await copy.click();
        await done.waitFor();
        // boundingBox は小数を返し、描き直しで端数が揺れることがあるので、1px 未満の差は同じ高さとみなす
        expect(Math.abs((await composer.boundingBox())!.height - height)).toBeLessThan(1);
        const shot = await host.screenshot("ask-copied", theme);
        await access(shot.sidebar);
        // 撮り終えた後もまだ ✓ なら、撮った絵にも写っている
        expect(await done.isVisible()).toBe(true);
      });
      await done.waitFor({ state: "detached" });
    }
    await composer.getByRole("button", { name: "Format: Skill" }).click();
    await composer.getByRole("button", { name: "Format: Text" }).waitFor();
    await composer.getByRole("button", { name: "Close" }).click();
    await composer.waitFor({ state: "detached" });
  });

  it("行の吹き出しの一覧のおすすめの青い点と、小窓の候補の行（おすすめ・選んでいる候補・「ほか N ▾」）と開いた一覧をライトとダークで撮る（t1161）", async () => {
    onTestFinished(clearAsk);
    await sidebar.locator('nav a[href="#/board"]').click();
    const row = sidebar.locator(".ticket-row", { hasText: TITLES[2] });
    await row.hover();
    await sidebar.getByRole("button", { name: "Ask Agent (Row t3)" }).click();
    const menu = sidebar.getByRole("menu");
    await menu.locator(".ask-rec").waitFor();
    for (const theme of ["dark", "light"] as const) {
      await host.setTheme(theme);
      const shot = await host.screenshot("ask-menu-rec", theme);
      await access(shot.sidebar);
    }
    // おすすめでない候補（2 番目）を選んで開くと、行はおすすめ・その候補・「ほか N ▾」になる
    await menu.getByRole("menuitem").nth(1).click();
    const composer = sidebar.getByRole("region", { name: "Ask Agent" });
    await composer.locator(".ask-heading").getByText(TITLES[2]).waitFor();
    const done = composer.locator("button.ask-copy.ask-done");
    await done.waitFor();
    await done.waitFor({ state: "detached" });
    const suggestions = composer.locator(".ask-suggestions > button");
    expect(await suggestions.count()).toBe(3);
    await composer.locator(".ask-more").click();
    await composer.getByRole("menu").waitFor();
    for (const theme of ["dark", "light"] as const) {
      await host.setTheme(theme);
      const shot = await host.screenshot("ask-more", theme);
      await access(shot.sidebar);
    }
    // Esc は一覧だけを閉じ、小窓は残る。テーマの切り替えで窓の大きさが変わると一覧は閉じるので、開き直してから押す
    if (!(await composer.getByRole("menu").isVisible()))
      await composer.locator(".ask-more").click();
    await composer.getByRole("menuitem").first().press("Escape");
    await composer.getByRole("menu").waitFor({ state: "detached" });
    await composer.waitFor();
    await composer.getByRole("button", { name: "Close" }).click();
    await composer.waitFor({ state: "detached" });
  });

  it("設定画面に並列の上限（work.parallel）の数の欄が出て、ライトとダークで撮る", async () => {
    // 画面の中の歯車は文言に頼らず、ハッシュで設定画面に移る
    await sidebar.locator("body").evaluate(() => {
      location.hash = "#/config";
    });
    const input = sidebar.locator("#config-work-parallel");
    await input.waitFor({ state: "attached", timeout: 60_000 });
    // 節は変えた項目のある節と「コミットと push」だけが初めから開く（t1387）。見出しに項目の数と変えた数を出した初めの姿を撮り、
    // 後の検査が閉じた節の中の項目を見られるよう、すべての節を開く（開け閉めは見た目の状態に残り、開き直しても開いたまま）
    await sidebar.locator(".config-fold > summary").first().waitFor();
    for (const theme of ["dark", "light"] as const) {
      await host.setTheme(theme);
      const shot = await host.screenshot("config-sections", theme);
      await access(shot.sidebar);
    }
    await sidebar.locator("body").evaluate(() => {
      for (const d of document.querySelectorAll<HTMLDetailsElement>(".config-fold")) d.open = true;
    });
    await input.waitFor();
    expect(await input.getAttribute("type")).toBe("number");
    expect(await input.inputValue()).toBe("3");
    await input.scrollIntoViewIfNeeded();
    for (const theme of ["dark", "light"] as const) {
      await host.setTheme(theme);
      const shot = await host.screenshot("config", theme);
      await access(shot.sidebar);
    }
    // 検証のコマンド（verify.fast）：既定がないので、変更ありの印と既定に戻すボタンを出さない。行を真ん中に出して撮る
    const verify = sidebar.locator('[data-key="verify.fast"]');
    expect(await verify.locator(".config-list-item").count()).toBe(3);
    await verify.evaluate((el) => el.scrollIntoView({ block: "center" }));
    for (const theme of ["dark", "light"] as const) {
      await host.setTheme(theme);
      const shot = await host.screenshot("config-verify", theme);
      await access(shot.sidebar);
    }
    // 見直しとマージの進め方（review.mode）の選択欄：行を真ん中に出して撮る
    const mode = sidebar.locator('[data-key="review.mode"]');
    expect(await mode.locator("select").inputValue()).toBe("pr");
    await mode.evaluate((el) => el.scrollIntoView({ block: "center" }));
    for (const theme of ["dark", "light"] as const) {
      await host.setTheme(theme);
      const shot = await host.screenshot("config-review-mode", theme);
      await access(shot.sidebar);
    }
    // models の表：行は全体の 3 段階（light・standard・heavy）だけで、agent ごとの列はない（t1465）
    const models = sidebar.locator(".config-models");
    expect(await models.locator("tbody tr[data-tier]").count()).toBe(3);
    expect(await models.locator("td.config-model-cell").count()).toBe(3);
    await models.evaluate((el) => el.scrollIntoView({ block: "center" }));
    for (const theme of ["dark", "light"] as const) {
      await host.setTheme(theme);
      const shot = await host.screenshot("config-models", theme);
      await access(shot.sidebar);
    }
    // ブランチ戦略の節の先頭：config.branching が値から読み取ったモードと git のグラフ（描くだけ）。節の見出しから撮る
    const branching = sidebar.locator(".config-branching");
    await branching.locator(".config-branching-graph").waitFor();
    expect(await branching.locator(".config-branching-mode-name").count()).toBe(1);
    // dg が作った Iteration の base（準備で記録した s1-search）は、既定の base への統合の線を持つ
    expect(await branching.locator(".config-branching-merge.promote").count()).toBeGreaterThan(0);
    // モードを選んで書く欄は図の上に出し（t1449）、merge.* の項目は「マージの設定」に畳む（t1395・t1450）。上で開いた
    // 「マージの設定」を閉じて、畳んだ見出しを撮る
    expect(
      await branching
        .locator(".config-branching-set")
        .evaluate((el) => el.nextElementSibling?.classList.contains("config-branching-overview")),
    ).toBe(true);
    const more = sidebar.locator('[data-group="branching-more"]');
    await more.evaluate((el) => {
      (el as HTMLDetailsElement).open = false;
    });
    expect(await more.locator('[data-key="merge.method"]').count()).toBe(1);
    expect(await more.locator("[data-key]").count()).toBe(3);
    expect(await sidebar.locator('[data-key="git.branching.mode"]').count()).toBe(0);
    // 範囲の説明は上に貼り付かない（一覧の先頭の 1 行。t1390）ので、見出しを上端に出すだけでよい
    await sidebar.locator("#config-group-branching").evaluate((el) => {
      el.scrollIntoView({ block: "start" });
    });
    for (const theme of ["dark", "light"] as const) {
      await host.setTheme(theme);
      const shot = await host.screenshot("config-branching", theme);
      await access(shot.sidebar);
    }
    // 統合の線は図の右の端にあり、左パネルの幅では横に送らないと見えないので、右の端まで送って撮り、戻す
    const scroll = branching.locator(".config-branching-scroll");
    await scroll.evaluate((el) => {
      el.scrollLeft = el.scrollWidth;
    });
    for (const theme of ["dark", "light"] as const) {
      await host.setTheme(theme);
      const shot = await host.screenshot("config-branching-promote", theme);
      await access(shot.sidebar);
    }
    await scroll.evaluate((el) => {
      el.scrollLeft = 0;
    });
    // モードを選んで書く欄：github-flow を選んで中の値の欄を出し、core（config.branching.set の dry_run）が返した
    // ブランチ戦略の値の変更前と変更後を確かめの枠に出したところを撮る。保存はしない（後の検査が今の設定を読む）
    const setForm = sidebar.locator(".config-branching-set");
    await setForm.locator("#config-branching-set-mode").selectOption("github-flow");
    expect(await setForm.locator("[data-mode-value]").count()).toBe(1);
    await setForm.locator(".config-confirm-actions button.primary").click();
    const confirm = setForm.locator(".config-branching-confirm");
    await confirm.waitFor();
    // 前後は、変わらないモードと単位も並べる
    expect(await confirm.locator("tbody tr").count()).toBe(3);
    await setForm.evaluate((el) => el.scrollIntoView({ block: "center" }));
    for (const theme of ["dark", "light"] as const) {
      await host.setTheme(theme);
      const shot = await host.screenshot("config-branching-set", theme);
      await access(shot.sidebar);
    }
    await confirm.locator(".config-confirm-actions button:not(.primary)").click();
    // feature を選ぶと単位の選択欄が加わる。Iteration を選んだところと、その前後の確かめの枠を撮る（ここも保存はしない）
    await setForm.locator("#config-branching-set-mode").selectOption("feature");
    expect(await setForm.locator("[data-mode-value]").count()).toBe(2);
    // 選ぶと、保存の前に図がその値の下見に変わる。単位が epic なら、base のない開いている Epic（e1）のブランチと統合の線が出る
    const unsaved = branching.locator(".config-branching-unsaved");
    await unsaved.waitFor();
    await branching.locator('[data-lane="e1-<value>"]').waitFor({ state: "attached" });
    await sidebar.locator("#config-group-branching").evaluate((el) => {
      el.scrollIntoView({ block: "start" });
    });
    for (const theme of ["dark", "light"] as const) {
      await host.setTheme(theme);
      const shot = await host.screenshot("config-branching-preview", theme);
      await access(shot.sidebar);
    }
    // 下見の図の右の端（統合の線）と、下の合流の一覧
    await branching.locator(".config-branching-overview").evaluate((el) => {
      el.scrollIntoView({ block: "start" });
    });
    await scroll.evaluate((el) => {
      el.scrollLeft = el.scrollWidth;
    });
    for (const theme of ["dark", "light"] as const) {
      await host.setTheme(theme);
      const shot = await host.screenshot("config-branching-preview-promote", theme);
      await access(shot.sidebar);
    }
    await scroll.evaluate((el) => {
      el.scrollLeft = 0;
    });
    await setForm.locator("#config-branching-set-unit").selectOption("iteration");
    await branching.locator('[data-lane="e1-<value>"]').waitFor({ state: "detached" });
    await setForm.evaluate((el) => el.scrollIntoView({ block: "center" }));
    for (const theme of ["dark", "light"] as const) {
      await host.setTheme(theme);
      const shot = await host.screenshot("config-branching-set-feature", theme);
      await access(shot.sidebar);
    }
    await setForm.locator(".config-confirm-actions button.primary").click();
    await confirm.waitFor();
    // 変わるのはモードと単位（base は今のまま）
    expect(
      await confirm
        .locator("tbody tr.changed")
        .evaluateAll((rows) => rows.map((row) => row.getAttribute("data-change"))),
    ).toEqual(["git.branching.mode", "git.branching.unit"]);
    await setForm.evaluate((el) => el.scrollIntoView({ block: "center" }));
    for (const theme of ["dark", "light"] as const) {
      await host.setTheme(theme);
      const shot = await host.screenshot("config-branching-set-feature-confirm", theme);
      await access(shot.sidebar);
    }
    await confirm.locator(".config-confirm-actions button:not(.primary)").click();
    await setForm.locator("#config-branching-set-mode").selectOption("");
    // やめると今の値の図に戻る
    await unsaved.waitFor({ state: "detached" });
    // リモートの欄（git.remote・git.data_remote）の下に、欄の値が指すリモートの URL を出す（UI-14）。一時リポジトリの origin は手元の bare リポジトリのパス
    const remote = sidebar.locator('[data-key="git.remote"]');
    expect(await remote.locator(".config-remote-url-value").textContent()).toContain(".git");
    expect(await sidebar.locator('[data-key="git.data_remote"] .config-remote-url').count()).toBe(
      1,
    );
    await remote.evaluate((el) => el.scrollIntoView({ block: "center" }));
    for (const theme of ["dark", "light"] as const) {
      await host.setTheme(theme);
      const shot = await host.screenshot("config-remote", theme);
      await access(shot.sidebar);
    }
    // データのリモートの欄に URL を打つと（保存の前の下書き）、欄の下の行が、保存すると指すリモートを出すという知らせに変わる
    // （リモートの名前と URL の <code> を持たない行。指すリモートは保存してから core が決める）。撮ったら Esc で下書きを捨て、元の行に戻す
    const dataRemote = sidebar.locator('[data-key="git.data_remote"]');
    const dataRemoteInput = dataRemote.locator("input.config-text");
    await dataRemoteInput.fill("git@github.com:acme/kanban.git");
    await dataRemote.locator(".config-remote-url:not(:has(code))").waitFor();
    for (const theme of ["dark", "light"] as const) {
      await host.setTheme(theme);
      const shot = await host.screenshot("config-remote-url", theme);
      await access(shot.sidebar);
    }
    await dataRemoteInput.press("Escape");
    await dataRemote.locator(".config-remote-url:has(code)").waitFor();
    // 個人で上書きしている行を撮る：欄は自分の値（origin）で、2 段目に「自分」の印・チームの値（URL）・「外す」が出て、
    // 左の線の色がチームで変えた行と違う。欄の下のリモートは効いている値（自分の値）が指すもの（t1388）。
    // チームの値はすぐ今の置き場所へ push するので、先に自分の値で置き場所を origin に保つ。途中で落ちても後のテストに残さないよう finally で戻す
    // 設定画面は開いたときに読むので、外で書き換えたらカンバンに移ってから開き直す
    const reopenConfig = async (): Promise<void> => {
      await sidebar.locator("body").evaluate(() => {
        location.hash = "#/board";
      });
      await input.waitFor({ state: "detached" });
      await sidebar.locator("body").evaluate(() => {
        location.hash = "#/config";
      });
      await input.waitFor({ timeout: 60_000 });
    };
    const ctx = await openContext({ cwd: fixture.cloneA });
    await runCommand(configSet, ctx, { key: "git.data_remote", value: "origin", local: true });
    try {
      await runCommand(configSet, await openContext({ cwd: fixture.cloneA }), {
        key: "git.data_remote",
        value: "git@github.com:acme/kanban.git",
      });
      await reopenConfig();
      const own = dataRemote.locator(".config-own");
      await own.waitFor();
      expect(await dataRemote.getAttribute("class")).toContain("own");
      expect(await dataRemoteInput.inputValue()).toBe("origin");
      expect(await own.textContent()).toContain("git@github.com:acme/kanban.git");
      expect(await own.locator("button.config-unset").count()).toBe(1);
      expect(await dataRemote.locator(".config-remote-url:has(code)").count()).toBe(1);
      await dataRemote.evaluate((el) => el.scrollIntoView({ block: "center" }));
      for (const theme of ["dark", "light"] as const) {
        await host.setTheme(theme);
        const shot = await host.screenshot("config-own", theme);
        await access(shot.sidebar);
      }
      // 上書き中の行の「チームの値を変える」は、チームの値を入れた欄を行の下に開き、書き先（全員）を 1 行で出す（t1389）。
      // 撮ったら書かずに閉じる
      await own.locator("button.config-team-edit").click();
      const teamEdit = dataRemote.locator(".config-opened");
      await teamEdit.waitFor();
      expect(await teamEdit.locator("input.config-text").inputValue()).toBe(
        "git@github.com:acme/kanban.git",
      );
      expect(await teamEdit.locator(".config-opened-target").textContent()).toContain(
        "Applies to everyone",
      );
      await dataRemote.evaluate((el) => el.scrollIntoView({ block: "center" }));
      for (const theme of ["dark", "light"] as const) {
        await host.setTheme(theme);
        const shot = await host.screenshot("config-team-edit", theme);
        await access(shot.sidebar);
      }
      await teamEdit.locator("button.config-unset").click();
      await teamEdit.waitFor({ state: "detached" });
      // 上書きしていない上書きできる行（git.remote）の「自分だけ変える」は、チームの値を入れた欄を開き、書き先（この clone だけ）を出す。
      // 開いただけでは書かず、撮ったら閉じる
      await remote.locator("button.config-own-start").click();
      const ownStart = remote.locator(".config-opened");
      await ownStart.waitFor();
      expect(await ownStart.locator("input.config-text").inputValue()).toBe("origin");
      expect(await ownStart.locator(".config-opened-target").textContent()).toContain(
        "Applies to this clone only",
      );
      await remote.evaluate((el) => el.scrollIntoView({ block: "center" }));
      for (const theme of ["dark", "light"] as const) {
        await host.setTheme(theme);
        const shot = await host.screenshot("config-own-start", theme);
        await access(shot.sidebar);
      }
      // 空にすると既定に戻る項目を空にして確定すると、書かずに欄をチームの値に戻し、理由を欄の下に出す（t1404）
      const ownStartInput = ownStart.locator("input.config-text");
      await ownStartInput.fill("");
      await ownStartInput.press("Enter");
      const notice = remote.locator(".config-notice");
      await notice.waitFor();
      expect(await ownStartInput.inputValue()).toBe("origin");
      await remote.evaluate((el) => el.scrollIntoView({ block: "center" }));
      for (const theme of ["dark", "light"] as const) {
        await host.setTheme(theme);
        const shot = await host.screenshot("config-own-start-empty", theme);
        await access(shot.sidebar);
      }
      await ownStart.locator("button.config-unset").click();
      await notice.waitFor({ state: "detached" });
      await ownStart.waitFor({ state: "detached" });
      expect(await remote.locator(".config-own").count()).toBe(0);
      // 確かめの文と保存の後の通知の頭に書き先を出す（t1391）。チームの欄（git.remote）を変えると全員に効くと確かめ、
      // 撮ったらやめる（保存しない）。上書き中の行の「外す」は、この clone だけに効くと確かめ、外した後の通知は自分の設定に保存したと出す
      const teamRemote = remote.locator("input.config-text");
      await teamRemote.fill("upstream");
      await teamRemote.press("Enter");
      const teamConfirm = remote.locator(".config-confirm");
      await teamConfirm.waitFor();
      expect(await teamConfirm.locator("p").textContent()).toContain("applies to everyone");
      await remote.evaluate((el) => el.scrollIntoView({ block: "center" }));
      for (const theme of ["dark", "light"] as const) {
        await host.setTheme(theme);
        const shot = await host.screenshot("config-confirm-team", theme);
        await access(shot.sidebar);
      }
      await teamConfirm.locator(".config-confirm-actions button:not(.primary)").click();
      await teamConfirm.waitFor({ state: "detached" });
      await own.locator("button.config-unset").click();
      const ownConfirm = dataRemote.locator(".config-confirm");
      await ownConfirm.waitFor();
      expect(await ownConfirm.locator("p").textContent()).toContain("this clone only");
      await dataRemote.evaluate((el) => el.scrollIntoView({ block: "center" }));
      for (const theme of ["dark", "light"] as const) {
        await host.setTheme(theme);
        const shot = await host.screenshot("config-confirm-own", theme);
        await access(shot.sidebar);
      }
      await ownConfirm.locator(".config-confirm-actions button.primary").click();
      const saved = sidebar.locator(".config-saved");
      await saved
        .filter({ hasText: "Saved to your own settings (this clone only)" })
        .waitFor({ timeout: 60_000 });
      // 通知は一覧の頭にあるので、スクロールする箱ごと先頭に戻して見せる
      await saved.evaluate((el) => {
        for (let box = el.parentElement; box; box = box.parentElement) box.scrollTop = 0;
        document.scrollingElement?.scrollTo(0, 0);
      });
      for (const theme of ["dark", "light"] as const) {
        await host.setTheme(theme);
        const shot = await host.screenshot("config-saved-own", theme);
        await access(shot.sidebar);
      }
    } finally {
      const restore = await openContext({ cwd: fixture.cloneA });
      await runCommand(configUnset, restore, { key: "git.data_remote" });
      await runCommand(configUnset, restore, { key: "git.data_remote", local: true });
    }
    await reopenConfig();
    await dataRemote.locator(".config-remote-url:has(code)").waitFor();
    // 振り返りの節：観点の行と指標の ID のチップ（1 つのチップを押して定義を開く）、下の方の変更ありの観点（問いを書き換えた cost・足した flow）を撮る。
    // 観点の行の頭を上端に出す
    const review = sidebar.locator('[data-perspective="review"]');
    await review.locator('button[data-metric="review.heavy-per-reviewed"]').click();
    await review.locator('[data-metric-detail="review.heavy-per-reviewed"]').waitFor();
    await sidebar.locator('[data-perspective="flow"].modified').waitFor();
    for (const [name, id] of [
      ["config-retro", "review"],
      ["config-retro-modified", "cost"],
    ] as const) {
      await sidebar.locator(`[data-perspective="${id}"]`).evaluate((el) => {
        el.scrollIntoView({ block: "start" });
      });
      for (const theme of ["dark", "light"] as const) {
        await host.setTheme(theme);
        const shot = await host.screenshot(name, theme);
        await access(shot.sidebar);
      }
    }
    // ガイドの差し込みの節（t1393）：値のある差し込み先だけを行に出し、ほかは説明の下の「差し込み先を足す」で選ぶ。
    // 一時リポジトリはどの差し込み先も空なので行はなく、選んで「足す」で確定するとその行の欄が開いてフォーカスが移る
    // （選んだだけでは足さず、足しただけでは書かない。t1402）。足した行は書かないので、Workflow のタブに移ると消える
    const notes = sidebar.locator('section[data-group="guide"]');
    await notes.locator("details.config-fold").evaluate((d: HTMLDetailsElement) => {
      d.open = true;
    });
    const notesAdd = notes.locator("#config-notes-add");
    await notesAdd.waitFor();
    expect(await notes.locator("tr.config-field").count()).toBe(0);
    await notes.evaluate((el) => el.scrollIntoView({ block: "start" }));
    for (const theme of ["dark", "light"] as const) {
      await host.setTheme(theme);
      const shot = await host.screenshot("config-guide-notes", theme);
      await access(shot.sidebar);
    }
    await notesAdd.selectOption("guide.notes.work");
    expect(await notes.locator("tr.config-field").count()).toBe(0);
    await notes.locator(".config-notes-add button").click();
    const workNote = notes.locator("#config-guide-notes-work");
    await workNote.waitFor();
    expect(await workNote.evaluate((el) => el === document.activeElement)).toBe(true);
    expect(await notes.locator("tr.config-field").count()).toBe(1);
    await notes.evaluate((el) => el.scrollIntoView({ block: "start" }));
    for (const theme of ["dark", "light"] as const) {
      await host.setTheme(theme);
      const shot = await host.screenshot("config-guide-notes-add", theme);
      await access(shot.sidebar);
    }
    // Workflow のタブ（読むだけ）：図の頭と、既定と違う行と独自の段階のある図の下の方と、行を開いたところと、
    // 図の下の流れの外の動きとカンバンの管理の行と、検索で当たった行の数を出して当たらない行を薄くしたところと、
    // 検証の場面の行（割り当てのない場面と、2 つの場面）を撮る。入力欄は検索だけ
    await sidebar.locator("#config-tab-workflow").click();
    const flow = sidebar.locator('section[data-section="flow"]');
    await flow.locator('[data-row="stage-deploy-staging"] .config-custom-stage').waitFor();
    await flow.locator('[data-row="stage-release"].modified').waitFor();
    expect(await sidebar.locator("#config-panel input, #config-panel select").count()).toBe(1);
    // 左パネルの幅でも、図の下の行は操作の名前と決める人の印が横に並ぶ
    const who = sidebar.locator(
      'section[data-section="governance"] [data-row="governance-delete"]',
    );
    const [op, by] = await Promise.all([
      who.locator(".config-flow-name").boundingBox(),
      who.locator(".config-flow-cell").boundingBox(),
    ]);
    expect(op!.y).toBe(by!.y);
    expect(by!.x).toBeGreaterThan(op!.x);
    const search = sidebar.locator('#config-panel input[type="search"]');
    for (const [name, selector, block, open, query] of [
      ["config-workflow", 'section[data-section="flow"]', "start", null, ""],
      ["config-workflow-flow", '[data-row="skip"]', "end", null, ""],
      ["config-workflow-verify", '[data-row="scene-ready"]', "center", null, ""],
      ["config-workflow-verify-publish", '[data-row="scene-publish"]', "center", null, ""],
      ["config-workflow-open", '[data-row="stage-deploy-staging"]', "center", "stage-release", ""],
      ["config-workflow-governance", 'section[data-section="governance"]', "end", null, ""],
      ["config-workflow-search", ".config-tools", "start", null, "release"],
    ] as const) {
      const target = sidebar.locator(selector);
      await search.fill(query);
      if (query) await sidebar.locator('[data-row="status-done"].dim').waitFor();
      if (open) {
        await target.locator("button.config-flow-head").click();
        await flow.locator(`[data-row="${open}"] button.config-flow-head`).click();
        // 独自の段階とリリースの、入る値と終わりの値
        expect(await flow.locator(".config-flow-value").count()).toBe(4);
      }
      await target.evaluate((el, at) => el.scrollIntoView({ block: at }), block);
      for (const theme of ["dark", "light"] as const) {
        await host.setTheme(theme);
        const shot = await host.screenshot(name, theme);
        await access(shot.sidebar);
      }
    }
    // 検証のコマンドを押すと、検索を外して設定のタブへ移り、その検証の欄が見える場所に出てフォーカスが移る
    await flow.locator('[data-row="scene-publish"] [data-check="scan"] button').click();
    const scan = sidebar.locator('.config-field[data-key="verify.scan"]');
    await expect.poll(() => scan.evaluate((el) => el.contains(document.activeElement))).toBe(true);
    const [row, view] = await Promise.all([
      scan.boundingBox(),
      sidebar.locator("main.page").boundingBox(),
    ]);
    expect(row!.y).toBeGreaterThanOrEqual(view!.y);
    expect(row!.y + row!.height).toBeLessThanOrEqual(view!.y + view!.height);
    for (const theme of ["dark", "light"] as const) {
      await host.setTheme(theme);
      const shot = await host.screenshot("config-workflow-to-field", theme);
      await access(shot.sidebar);
    }
    await sidebar.locator("body").evaluate(() => {
      location.hash = "#/board";
    });
  });

  it("実行計画の依存グラフを開き、待ちの状態と由来の 4 種類の辺と段を飛ぶ辺をライトとダークで撮る", async () => {
    // t4 は done。t5 は depends_on で t4 を（待ち終わり）、t6 は after で t4 を（待ち終わり）、
    // t7 は after で t5 を（待ち中）と t4 を（待ち終わり。段 1 を飛ぶので行の間の溝を通る）、t8 は depends_on で t6 を（待ち中）待つ。
    // Plan の順（t8 が t7 の前）のままだと t5→t7 と t6→t8 が交差するので、段 2 は t7・t8 の順に並べ替わる
    // 実行計画はカンバンに出るので、前のテストがどの画面で終わっても（失敗して設定画面に残っても）自分でカンバンに移る
    await sidebar.locator("body").evaluate(() => {
      location.hash = "#/board";
    });
    const ctx = await openContext({ cwd: fixture.cloneA });
    for (const [i, depends_on] of [[], ["t4"], [], [], ["t6"]].entries()) {
      await runCommand(ticketCreate, ctx, {
        title: `実行計画のチケット ${i + 1}`,
        acceptance: ["辺が出る"],
        iteration: "s1",
        depends_on,
      });
    }
    await runCommand(planCreate, ctx, {
      tickets: ["t4", "t5", "t6", "t8", "t7"],
      after: { t6: ["t4"], t7: ["t5", "t4"] },
    });
    await runCommand(planApprove, ctx, { plan: "p1" });
    // 既定の Workflow は done に pr_merged を求めるので、準備は人（openContext の既定の主体）の --override で done にする（製品の既定は緩めない。t1039）
    await runCommand(ticketMove, ctx, { ticket: "t4", status: "done", override: DONE_OVERRIDE });
    const toggle = sidebar.locator(".plan-item button.plan-toggle");
    await toggle.waitFor({ timeout: 60_000 });
    await toggle.click();
    const graph = sidebar.locator(".plan-graph");
    await graph.waitFor();
    // ticketMove（t4 → done）が画面に届く前の描画では 5 本とも待ち中に見えるので、t4 の箱が done になった描画を待ってから、
    // 待ちの線が 2 本になるまで画面を見て数える（t873）
    await sidebar
      .locator(".plan-graph-canvas .plan-node.status-done", { hasText: /^t4$/ })
      .waitFor({ timeout: 60_000 });
    expect(await sidebar.locator(".plan-graph-canvas .plan-graph-edge").count()).toBe(5);
    await expect
      .poll(() => sidebar.locator(".plan-graph-canvas .plan-graph-edge-pending").count())
      .toBe(2);
    await graph.scrollIntoViewIfNeeded();
    for (const theme of ["dark", "light"] as const) {
      await host.setTheme(theme);
      const shot = await host.screenshot("plan", theme);
      await access(shot.sidebar);
    }
  });

  it("履歴のチケットの見方を開き、見方の切り替えと結果の絞り込みの間隔をライトとダークで撮る", async () => {
    // 単独実行でも履歴が空にならないよう、このテスト専用の完了チケットを作る（t892）。
    const ctx = await openContext({ cwd: fixture.cloneA });
    const ticket = await runCommand(ticketCreate, ctx, {
      title: "履歴の切り替えを確かめる完了チケット",
      acceptance: ["履歴に行が出る"],
      iteration: "s1",
    });
    await runCommand(ticketMove, ctx, {
      ticket: ticket.data.id,
      status: "done",
      override: DONE_OVERRIDE,
    });
    await sidebar.locator("body").evaluate(() => {
      location.hash = "#/history?view=ticket";
    });
    await sidebar.locator(".result-switch").waitFor({ timeout: 60_000 });
    await sidebar
      .locator(".ticket-row", { hasText: ticket.data.title })
      .waitFor({ timeout: 60_000 });
    expect(await sidebar.locator(".view-switch:not(.result-switch) button").count()).toBe(3);
    for (const theme of ["dark", "light"] as const) {
      await host.setTheme(theme);
      const shot = await host.screenshot("history", theme);
      await access(shot.sidebar);
    }
    await sidebar.locator("body").evaluate(() => {
      location.hash = "#/board";
    });
  });

  it("カンバンの Done の節を開き、Run の丸の並びと Run の回数を出した Done の行をライトとダークで撮る（UI-2）", async () => {
    // 5 回の Run（新しい 3 件のうち最後は失敗）を閉じてから done にする。Done の行は「+n」と地の色を出さず、最後の丸の横に「5 runs」を出す
    const ctx = await openContext({ cwd: fixture.cloneA });
    const ticket = await runCommand(ticketCreate, ctx, {
      title: "Done row with five runs",
      acceptance: ["丸と回数が出る"],
      iteration: "s1",
    });
    const id = ticket.data.id;
    const steps = [
      ["implement", "success"],
      ["review", "success"],
      ["fix", "success"],
      ["review", "success"],
      ["merge", "failure"],
    ] as const;
    for (const [step, result] of steps) {
      const run = await runCommand(runStart, ctx, { ticket: id, step, agent: "claude-code" });
      await runCommand(runFinish, ctx, { run: run.data.id, result });
    }
    await runCommand(ticketMove, ctx, { ticket: id, status: "done", override: DONE_OVERRIDE });
    const done = sidebar.locator("details.column.status-done");
    await done.waitFor({ timeout: 60_000 });
    // Done の節は既定で畳む。見出しを押すとポインタとフォーカスが残り、頼むボタンが出て行を隠すので、押さずに開く（onToggle が開いたことを覚える）
    const setOpen = (open: boolean) =>
      done.evaluate((el, open) => {
        (el as HTMLDetailsElement).open = open;
      }, open);
    await setOpen(true);
    const row = done.locator(".ticket-row", { hasText: "Done row with five runs" });
    await row.locator(".run-pips-caption", { hasText: "5 runs" }).waitFor({ timeout: 60_000 });
    expect(await row.locator(".run-pip").count()).toBe(3);
    expect(await row.locator(".run-pips-more").count()).toBe(0);
    // done に動いた行の点滅（.changed）が終わってから撮る
    await expect
      .poll(() => row.evaluate((el) => !!el.closest(".changed") || !!el.querySelector(".changed")))
      .toBe(false);
    await row.scrollIntoViewIfNeeded();
    for (const theme of ["dark", "light"] as const) {
      await host.setTheme(theme);
      const shot = await host.screenshot("board-done-runs", theme);
      await access(shot.sidebar);
    }
    // 後のテストの画面を変えないよう、Done の節を畳み直す
    await setOpen(false);
  });

  it("未 push のコミットがある間はタイトル行の同期のボタンが点付きになって件数をツールチップに出し、押して同期すると元のアイコンに戻る（UI-6。ライトとダークで撮る）", async () => {
    const dotted = host.page
      .locator('.part.sidebar a.action-label[aria-label^="Sync ("]')
      .locator("visible=true");
    const plain = host.page
      .locator(".part.sidebar a.action-label.codicon-sync")
      .locator("visible=true");
    // ここまでの書き込みは push 済みなので点はない。個人の設定で書き込みごとにコミットし、push は同期のときだけにして、未 push のコミットを 1 つ作る
    // （テンプレートの commit.mode は batch で、コミットしない）
    await plain.waitFor({ timeout: 60_000 });
    const ctx = await openContext({ cwd: fixture.cloneA });
    const personal = [
      ["commit.mode", "each"],
      ["push.mode", "manual"],
    ] as const;
    // 途中で落ちても、個人の設定を後のテストに残さないよう finally で戻す
    try {
      for (const [key, value] of personal)
        await runCommand(configSet, ctx, { key, value, local: true });
      // 設定は開いたときに読むので、書き換えた設定で開き直して書く。起票はすぐ push するので、題の書き換えで作る
      const manual = await openContext({ cwd: fixture.cloneA });
      await runCommand(ticketUpdate, manual, { ticket: "t2", title: `${TITLES[1]}（未 push）` });
      expect((await syncStatus(manual.repo)).ahead).toBe(1);
      // 左パネルが間を空けて読む同期の状態から差し替わる
      await dotted.waitFor({ timeout: 60_000 });
      expect(await dotted.getAttribute("aria-label")).toBe("Sync (1 unpushed)");
      expect(await plain.count()).toBe(0);
      for (const theme of ["dark", "light"] as const) {
        await host.setTheme(theme);
        const shot = await host.screenshot("sync-title-dot", theme);
        await access(shot.sidebar);
      }
      // 点付きのアイコンも、元と同じく同期する。push して点が消える
      await dotted.click();
      await plain.waitFor({ timeout: 60_000 });
      expect(await dotted.count()).toBe(0);
    } finally {
      for (const [key] of personal) await runCommand(configUnset, ctx, { key, local: true });
    }
  });

  it("Walkthrough（deguboard.start）の最後の「エージェントの指示を書く」ステップを開き、雛形の出たところをライトとダークで撮って閉じる（t1278）", async () => {
    const page = host.page;
    const input = page.locator(".quick-input-widget input");
    const pick = async (text: string): Promise<void> => {
      await input.fill(text);
      await page
        .locator(".quick-input-list .monaco-list-row", { hasText: text.replace(/^>/, "") })
        .first()
        .click();
    };
    /** コマンドパレットからコマンドを名前で選んで実行する */
    const command = async (name: string): Promise<void> => {
      await page.keyboard.press("F1");
      await input.waitFor();
      await pick(`>${name}`);
    };
    // コマンドパレットの「Welcome: Open Walkthrough...」から、この拡張の Walkthrough を選ぶ
    await command("Welcome: Open Walkthrough");
    await pick("Get Started with deguboard");
    const step = page.locator(".getting-started-step", { hasText: "Write the agent instructions" });
    await step.waitFor({ timeout: 60_000 });
    await step.click();
    // 右に出るステップの markdown（Webview）に雛形が描かれるまで待つ
    await expect
      .poll(
        async () => {
          for (const frame of page.frames()) {
            const found = await frame
              .getByText("Read and write tickets with")
              .count()
              .catch(() => 0);
            if (found > 0) return true;
          }
          return false;
        },
        { timeout: 60_000 },
      )
      .toBe(true);
    // エディタ領域が狭いと右の markdown を隠すので、撮る間だけ左パネルを畳む
    const sidebarPart = page.locator(".part.sidebar");
    await command("View: Toggle Primary Side Bar Visibility");
    await sidebarPart.waitFor({ state: "hidden" });
    for (const theme of ["dark", "light"] as const) {
      await host.setTheme(theme);
      await page.screenshot({
        path: path.join(SCREENSHOT_DIR, `walkthrough-instructions-${theme}.png`),
      });
    }
    // 後の検査のために左パネルを戻し、エディタ領域の Webview（panelFrame）と重ならないよう Walkthrough のタブを閉じる
    await command("View: Toggle Primary Side Bar Visibility");
    await sidebarPart.waitFor();
    await page.locator(".part.editor .tab.active", { hasText: "Welcome" }).click();
    await page.keyboard.press("Control+W");
    await step.waitFor({ state: "detached" });
  });

  it("導入のチェックリストの「アンインストール」で、消すものを確かめてからこのクローンから外し、外した後の知らせを出す（ライトとダークで撮る）", async () => {
    const shoot = async (name: string): Promise<void> => {
      for (const theme of ["dark", "light"] as const) {
        await host.setTheme(theme);
        const shot = await host.screenshot(name, theme);
        await access(shot.sidebar);
      }
    };
    // 閉じた節：タイトル行のセットアップのアイコンと同じルート
    await sidebar.locator("body").evaluate(() => {
      location.hash = "#/setup";
    });
    const section = sidebar.locator(".setup-uninstall");
    await section.waitFor({ timeout: 60_000 });
    expect(await section.locator(".setup-uninstall-body").count()).toBe(0);
    await section.scrollIntoViewIfNeeded();
    await shoot("setup-uninstall-closed");
    // コマンドパレットの「このリポジトリからアンインストール」と同じルート（実行のたびに変わる印つき）。節を開いて出し、dg uninstall --dry-run の結果を並べる
    await sidebar.locator("body").evaluate((_, hash) => {
      location.hash = hash;
    }, uninstallRouteOf(1));
    await section.locator(".setup-uninstall-list.removes").waitFor({ timeout: 60_000 });
    const remove = section.locator(".setup-uninstall-buttons .setup-danger");
    await remove.scrollIntoViewIfNeeded();
    await shoot("setup-uninstall-open");
    // 1 段階目（外す…）で確認を出し、2 段階目（外す）で deguboard のターミナルが dg uninstall を実行する
    await remove.click();
    const confirm = section.locator(".setup-uninstall-confirm");
    await confirm.waitFor();
    await confirm.scrollIntoViewIfNeeded();
    await shoot("setup-uninstall-confirm");
    await confirm.locator(".setup-danger").click();
    // ボードがなくなり、導入のチェックリストに戻って、その上に知らせが出る。待つのはテストの上限（120 秒）より短くし、
    // 外れなかったとき（dg が断った）に、時間切れではなくこの行で落ちるようにする
    const notice = sidebar.locator(".setup-uninstalled");
    await notice.waitFor({ timeout: 60_000 });
    expect(await sidebar.locator(".setup-uninstall").count()).toBe(0);
    // dg uninstall が実際にボードの worktree を消している。知らせは消している途中にも出るので、消え終わるまで見る
    // （知らせが出るのはボードがなくなった時点で、dg はその後にブランチ・マージドライバ・deguboard-local を消す）
    await expect
      .poll(() =>
        access(path.join(fixture.cloneA, ".git", "deguboard")).then(
          () => true,
          () => false,
        ),
      )
      .toBe(false);
    await notice.scrollIntoViewIfNeeded();
    await shoot("setup-uninstalled");
  });

  it("ワークベンチと Webview に CSP 違反と捕まえていない例外がない", () => {
    expect(host.watch.cspViolations).toEqual([]);
    expect(host.watch.errors).toEqual([]);
  });

  it("Webview の中でわざと起こした CSP 違反と例外を検出する", async () => {
    const before = { csp: host.watch.cspViolations.length, errors: host.watch.errors.length };
    // style-src に 'unsafe-inline' がないので <style> は拒否される。例外は setTimeout の中で投げて pageerror にする
    await sidebar.locator("body").evaluate((body) => {
      const style = document.createElement("style");
      style.textContent = "body { outline: 1px solid red }";
      body.append(style);
      setTimeout(() => {
        throw new Error("わざと投げた例外（t439）");
      }, 0);
    });
    await expect
      .poll(() => host.watch.cspViolations.length, { timeout: 10_000 })
      .toBeGreaterThan(before.csp);
    await expect
      .poll(() => host.watch.errors.length, { timeout: 10_000 })
      .toBeGreaterThan(before.errors);
    expect(host.watch.cspViolations.at(-1)).toMatch(/style/);
    expect(host.watch.errors.at(-1)).toMatch(/わざと投げた例外/);
    // 検出を確かめたので元に戻す（まとめの検査で落とさない）
    host.watch.cspViolations.length = before.csp;
    host.watch.errors.length = before.errors;
  });
});
