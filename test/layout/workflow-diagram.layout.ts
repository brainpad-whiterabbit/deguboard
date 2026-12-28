// 設定画面の Workflow のタブの図と、その下の行（t1480・t1481）。独自の段階・外した段階・変えた値のある Workflow の dg serve を
// Chromium で開き、左パネルの幅と広い幅、ライトとダーク、日本語と英語で、行をすべて閉じたときとすべて開いたときに横へはみ出さないこと、
// 線が途切れず、チケットの線が流れの線の右に分かれること、広い画面で図の幅が上限で止まること、検索で行を薄くしても線は薄くならず
// 途切れないことを確かめる。
// 並びと文言・開け閉めの組み合わせは packages/web/src/pages/config-workflow.test.tsx が見る。
// 節の画像を .playwright-mcp/ に出す。
// ブラウザが要るので mise run test には入れず、mise run test:layout で回す（先に mise run build と mise run playwright:install）

import { access } from "node:fs/promises";
import path from "node:path";
import { chromium, type Browser, type Page } from "playwright-core";
import { afterAll, beforeAll, expect, it } from "vitest";
import { init, openContext, runCommand, workflowSet } from "../../packages/core/src/index.js";
import { createFixture, type Fixture } from "../../packages/core/test/helpers/git-fixture.js";
import { startServer } from "../../packages/server/src/index.js";
import { useLanguage } from "./language.js";

const WEB_DIST = path.resolve(import.meta.dirname, "../../packages/web/dist");

/** 広い画面での図の幅の上限（styles.css の .config-flow の max-width） */
const MAX_WIDTH = 640;

let fixture: Fixture;
let server: { url: string; close(): Promise<void> };
let browser: Browser;

beforeAll(async () => {
  await access(path.join(WEB_DIST, "index.html")).catch(() => {
    throw new Error("packages/web/dist がない。先に mise run build を実行する");
  });
  fixture = await createFixture();
  const ctx = await openContext({ cwd: fixture.cloneA, initialize: {} });
  await runCommand(init, ctx, { template: "software-development" });
  // 5 つの権限の値・長い条件・長い名前と guide の独自の段階・外した段階を 1 つの図に出す
  await runCommand(workflowSet, ctx, {
    definition: {
      states: { review: { label: "Waiting for the client review" } },
      boundaries: [
        {
          from: "in_progress",
          to: "review",
          requires: ["branch_pushed", "!pr_draft"],
          decide: "agent_only",
        },
        { from: "review", to: "done", requires: ["pr_merged"], decide: "human_only" },
      ],
      wip: { in_progress: 5 },
      flow: {
        assign: { enter: "anyone", decide: "always_ask" },
        check: { enter: "anyone", decide: "ask_unless_auto" },
        "deploy-to-the-staging-environment": {
          decide: "always_ask",
          after: "audit",
          guide: "docs/flow/deploy-to-the-staging-environment.md",
        },
        skip: ["retro"],
      },
    },
  });
  server = await startServer({ cwd: fixture.cloneA, port: 0, user: "layout", staticDir: WEB_DIST });
  browser = await chromium.launch();
}, 120_000);

afterAll(async () => {
  await browser?.close();
  await server?.close();
  await fixture?.cleanup();
});

/** 図と文書の横のはみ出しと、線の位置を測る */
async function measure(page: Page) {
  return page.evaluate(() => {
    const flow = document.querySelector<HTMLElement>(".config-flow")!;
    const main = document.querySelector<HTMLElement>("main.page")!;
    const right = flow.getBoundingClientRect().right;
    const rect = (el: Element) => el.getBoundingClientRect();
    // 流れの線は、行（と分かれる・戻る行）ごとに引く。隣の行の線と 1px を超えて離れたら途切れている
    const trunks = [...flow.querySelectorAll(".config-flow-stages .config-flow-trunk")].map(rect);
    const tickets = [...flow.querySelectorAll(".config-flow-ticket")].map(rect);
    const gaps = (lines: DOMRect[]) =>
      lines.filter((r, i) => i > 0 && Math.abs(r.top - lines[i - 1]!.bottom) > 1).length;
    return {
      width: rect(flow).width,
      pageScroll: main.scrollWidth - main.clientWidth,
      docScroll: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      flowScroll: flow.scrollWidth - flow.clientWidth,
      // 図の下端が、縦に送らずに見える範囲から出た長さ。出た分は画像に写らない
      below: Math.max(0, rect(flow).bottom - Math.min(rect(main).bottom, window.innerHeight)),
      // 読み上げにだけ渡す文は見た目の幅を持たないので除く
      outside: [...flow.querySelectorAll("*:not(.config-flow-sr)")]
        .filter((el) => rect(el).right > right + 0.5)
        .map((el) => `${el.getAttribute("class") ?? el.tagName}: ${el.textContent?.slice(0, 20)}`),
      // 右の列の言葉が、隣の列や行の外にはみ出していないか
      cramped: [...flow.querySelectorAll<HTMLElement>(".config-flow-cell, .config-flow-name")]
        .filter((el) => el.scrollWidth > el.clientWidth + 1)
        .map((el) => el.textContent),
      // はみ出さなくても、名前の列が狭すぎると 1 字ずつ折れて読めない
      nameWidth: Math.min(
        ...[...flow.querySelectorAll(".config-flow-name")].map((el) => rect(el).width),
      ),
      trunks: trunks.map((r) => [r.top, r.bottom]),
      trunkGaps: gaps(trunks),
      ticketGaps: gaps(tickets),
      // 分かれる・戻る曲線は高さが決まっているので、行がそれより高いとチケットの線との間が空く
      curveGaps: [...flow.querySelectorAll(".config-flow-curve")].filter(
        (el) => rect(el.closest(".config-flow-row")!).height > rect(el.closest("svg")!).height + 1,
      ).length,
      ticketRight: tickets.every((t) => t.left > trunks[0]!.right),
      values: flow.querySelectorAll(".config-flow-value").length,
      dashed: [...flow.querySelectorAll(".config-flow-trunk.cut")].map((el) =>
        el.closest("[data-stage]")?.getAttribute("data-stage"),
      ),
    };
  });
}

it.each([
  // 240 は VS Code の既定の幅の左パネルで Webview の中身が使える幅
  { surface: "sidebar", width: 240, scheme: "light", language: "en" },
  { surface: "sidebar", width: 240, scheme: "dark", language: "ja" },
  // 300 は、名前と 2 つの列を 1 行に並べる幅の下限の近く
  { surface: "sidebar", width: 300, scheme: "light", language: "en" },
  { surface: "sidebar", width: 320, scheme: "light", language: "ja" },
  { surface: "sidebar", width: 320, scheme: "dark", language: "en" },
  { surface: "panel", width: 960, scheme: "light", language: "en" },
  { surface: "panel", width: 960, scheme: "dark", language: "ja" },
] as const)(
  "$surface の幅 $width（$scheme, $language）で、Workflow の図は行を閉じても開いても横にはみ出さず、線がつながる",
  async ({ surface, width, scheme, language }) => {
    const context = await browser.newContext({
      // 開いた図の全体が 1 枚の画像に入る高さにする（いちばん長いのは幅 240。収まらなくなると check の「下端」で落ちる）
      viewport: { width, height: 6_500 },
      colorScheme: scheme,
    });
    await useLanguage(context, language);
    const page = await context.newPage();
    try {
      await page.goto(`${server.url}?surface=${surface}#/config`, { waitUntil: "networkidle" });
      await page.locator("#config-tab-workflow").click();
      const flow = page.locator(".config-flow");
      await flow.waitFor();
      const shoot = (name: string) =>
        flow.screenshot({
          path: `.playwright-mcp/workflow-${name}-${surface}-${width}-${scheme}-${language}.png`,
        });
      const check = (m: Awaited<ReturnType<typeof measure>>, state: string) => {
        expect(m.outside, `${state}：図からはみ出した部品`).toEqual([]);
        expect(m.cramped, `${state}：列からはみ出した文`).toEqual([]);
        expect(
          { page: m.pageScroll, doc: m.docScroll, flow: m.flowScroll },
          `${state}：横スクロール`,
        ).toEqual({ page: 0, doc: 0, flow: 0 });
        expect(m.below, `${state}：画像に写らない図の下端`).toBe(0);
        expect(m.width, `${state}：図の幅の上限`).toBeLessThanOrEqual(MAX_WIDTH);
        expect(m.nameWidth, `${state}：いちばん狭い名前の列`).toBeGreaterThanOrEqual(80);
        expect(m.trunkGaps, `${state}：流れの線の途切れ`).toBe(0);
        expect(m.ticketGaps, `${state}：チケットの線の途切れ`).toBe(0);
        expect(m.curveGaps, `${state}：分かれる・戻る曲線とチケットの線の途切れ`).toBe(0);
        expect(m.ticketRight, `${state}：チケットの線は流れの線の右`).toBe(true);
        expect(m.dashed, `${state}：破線の段階`).toEqual(["retro"]);
      };

      await shoot("closed");
      const closed = await measure(page);
      check(closed, "閉じた図");
      expect(closed.values, "閉じた図の値").toBe(0);
      if (surface === "panel") expect(closed.width, "広い画面の図の幅").toBe(MAX_WIDTH);

      // キーボードだけで開け閉めできる
      const row = flow.locator('[data-row="stage-assign"] > button');
      await row.focus();
      await page.keyboard.press("Enter");
      expect(await row.getAttribute("aria-expanded")).toBe("true");
      await page.keyboard.press("Space");
      expect(await row.getAttribute("aria-expanded")).toBe("false");

      // 検索：当たらない行も同じ場所に残り、文字だけが薄くなる
      const search = page.locator('.config-tools input[type="search"]');
      await search.fill("flow.release");
      await flow.locator('[data-row="stage-assign"].dim').waitFor();
      // 当たった行の数の文が出ても、図は下がらない（下の線の場所の比べ方が確かめる）
      expect(await flow.getByRole("status").textContent()).toBe(
        language === "ja" ? "1 行が当たった" : "1 row matches",
      );
      await shoot("search");
      const searched = await measure(page);
      check(searched, "検索した図");
      expect(searched.trunks, "検索しても流れの線の場所は同じ").toEqual(closed.trunks);
      const opacity = (row: string, part: string) =>
        flow
          .locator(`[data-row="${row}"] > ${part}`)
          .evaluate((el) => Number(getComputedStyle(el).opacity));
      expect(await opacity("stage-release", ".config-flow-head")).toBe(1);
      expect(await opacity("stage-audit", ".config-flow-head")).toBeLessThan(1);
      expect(await opacity("stage-audit", ".config-flow-rail")).toBe(1);
      await search.fill("");

      await flow.locator(".config-flow-legend > summary").click();
      await flow.locator(".config-flow-all").click();
      await shoot("open");
      const open = await measure(page);
      check(open, "開いた図");
      expect(open.values, "開いた図の値").toBeGreaterThan(20);
    } finally {
      await context.close();
    }
  },
);
