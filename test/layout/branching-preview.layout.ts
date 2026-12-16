// 設定画面で選んだモードの図の下見（t1449）。Epic も Iteration もない新しいボードの dg serve を Chromium で開き、feature を選ぶと、
// 保存の前に図が例のブランチと git.base_branch への統合の線に変わり、やめると今の図に戻って、設定が変わっていないことを、
// 左パネルの幅と広い幅、ライトとダーク、日本語と英語で確かめる。図を core が作り画面が描くところまでを通す代表で、
// グラフの組み合わせは branching-graph.test.ts、答えの順序と断られたときは config-branching-set.test.tsx が見る。
// PR に載せられるよう、節の画像を .playwright-mcp/ に出す。
// ブラウザが要るので mise run test には入れず、mise run test:layout で回す（先に mise run build と mise run playwright:install）

import { access } from "node:fs/promises";
import path from "node:path";
import { chromium, type Browser } from "playwright-core";
import { afterAll, beforeAll, expect, it } from "vitest";
import { init, openContext, runCommand } from "../../packages/core/src/index.js";
import { createFixture, type Fixture } from "../../packages/core/test/helpers/git-fixture.js";
import { startServer } from "../../packages/server/src/index.js";
import { useLanguage } from "./language.js";

const WEB_DIST = path.resolve(import.meta.dirname, "../../packages/web/dist");

let fixture: Fixture;
let server: { url: string; close(): Promise<void> };
let browser: Browser;

beforeAll(async () => {
  await access(path.join(WEB_DIST, "index.html")).catch(() => {
    throw new Error("packages/web/dist がない。先に mise run build を実行する");
  });
  fixture = await createFixture();
  await runCommand(init, await openContext({ cwd: fixture.cloneA, initialize: {} }), {
    template: "software-development",
  });
  server = await startServer({ cwd: fixture.cloneA, port: 0, user: "layout", staticDir: WEB_DIST });
  browser = await chromium.launch();
}, 120_000);

afterAll(async () => {
  await browser?.close();
  await server?.close();
  await fixture?.cleanup();
});

/** 今のブランチ戦略のモードを dg serve に聞く */
async function savedMode(): Promise<unknown> {
  const res = await fetch(`${server.url}api/commands/config.branching`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ input: {} }),
  });
  return ((await res.json()) as { data: { mode: unknown } }).data.mode;
}

it.each([
  { surface: "sidebar", width: 300, scheme: "light", language: "ja" },
  { surface: "sidebar", width: 300, scheme: "dark", language: "en" },
  { surface: "panel", width: 960, scheme: "light", language: "en" },
  { surface: "panel", width: 960, scheme: "dark", language: "ja" },
] as const)(
  "$surface の幅 $width（$scheme・$language）で、feature を選ぶと例のブランチと統合の線を下見に出し、やめると今の図に戻る",
  async ({ surface, width, scheme, language }) => {
    const context = await browser.newContext({
      viewport: { width, height: 900 },
      colorScheme: scheme,
    });
    await useLanguage(context, language);
    const page = await context.newPage();
    try {
      await page.goto(`${server.url}?surface=${surface}#/config`, { waitUntil: "networkidle" });
      await page.locator(".config-fold > summary").first().waitFor();
      await page.evaluate(() => {
        for (const d of document.querySelectorAll<HTMLDetailsElement>(
          ".config-fold:not(.config-subfold)",
        ))
          d.open = true;
      });
      const section = page.locator(".config-branching");
      const merges = section.locator(".config-branching-merges li");
      const shoot = (name: string) =>
        section.screenshot({
          path: `.playwright-mcp/branching-${name}-${surface}-${scheme}-${language}.png`,
        });
      await merges.first().waitFor();
      expect(await merges.count(), "今の図の合流").toBe(1);
      await shoot("current");

      await page.locator("#config-branching-set-mode").selectOption("feature");
      await section.locator(".config-branching-unsaved").waitFor();
      expect(await merges.count(), "下見の合流").toBe(3);
      expect(await section.locator('[data-lane="<ID>-<value>"]').count(), "例のブランチ").toBe(1);
      expect(await section.locator(".config-branching-merge.promote.dot").count(), "統合の線").toBe(
        1,
      );
      const sizes = await section.evaluate((el) => ({
        overflow: el.scrollWidth - el.clientWidth,
        page: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      }));
      expect(sizes, "節と文書の横のはみ出し").toEqual({ overflow: 0, page: 0 });
      await shoot("preview");

      await section.locator(".config-confirm-actions button:not(.primary)").click();
      expect(await section.locator(".config-branching-unsaved").count(), "下見の印").toBe(0);
      expect(await merges.count(), "やめた後の合流").toBe(1);
      expect(await savedMode(), "保存されている値").toEqual({ mode: "github-flow", base: "main" });
    } finally {
      await context.close();
    }
  },
);
