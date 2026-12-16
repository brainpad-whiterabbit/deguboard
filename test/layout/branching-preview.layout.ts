// 設定画面で選んだモードの図の下見（t1449）。Epic も Iteration もない新しいボードの dg serve を Chromium で開き、feature を選ぶと、
// 保存の前に図が例のブランチと git.base_branch への統合の線に変わり、やめると今の図に戻って、設定が変わっていないことを、
// 左パネルの幅と広い幅、ライトとダーク、日本語と英語で確かめる。図を core が作り画面が描くところまでを通す代表で、
// 続けて、開いている Epic が 2 つある feature モードで、統合の線が 2 本の図の文字が線に重ならないことと、先頭の欄の印・検索の当たり・
// 「マージの設定」の中身を確かめる（t1450）。
// グラフの組み合わせは branching-graph.test.ts、答えの順序と断られたときは config-branching-set.test.tsx が見る。
// PR に載せられるよう、節の画像を .playwright-mcp/ に出す。
// ブラウザが要るので mise run test には入れず、mise run test:layout で回す（先に mise run build と mise run playwright:install）

import { access } from "node:fs/promises";
import path from "node:path";
import { chromium, type Browser } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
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

/** 一時リポジトリの dg serve でコマンドを呼ぶ */
async function call(name: string, input: Record<string, unknown>): Promise<unknown> {
  const res = await fetch(`${server.url}api/commands/${name}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ input }),
  });
  const body = (await res.json()) as { ok: boolean; data?: unknown; error?: unknown };
  if (!body.ok) throw new Error(`${name} が失敗した: ${JSON.stringify(body.error)}`);
  return body.data;
}

/** 今のブランチ戦略のモードを dg serve に聞く */
async function savedMode(): Promise<unknown> {
  return ((await call("config.branching", {})) as { mode: unknown }).mode;
}

const VIEWS = [
  { surface: "sidebar", width: 300, scheme: "light", language: "ja" },
  { surface: "sidebar", width: 300, scheme: "dark", language: "en" },
  { surface: "panel", width: 960, scheme: "light", language: "en" },
  { surface: "panel", width: 960, scheme: "dark", language: "ja" },
] as const;

it.each(VIEWS)(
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

describe("feature モードで、開いている Epic が 2 つ", () => {
  beforeAll(async () => {
    await call("epic.create", { title: "ログイン" });
    await call("epic.create", { title: "検索" });
    await call("config.branching.set", { mode: "feature", base: "main", unit: "epic" });
  });

  it.each(VIEWS)(
    "$surface の幅 $width（$scheme・$language）で、統合の線が 2 本あっても方法の文字に線が重ならず、モードは先頭の欄だけに出る",
    async ({ surface, width, scheme, language }) => {
      const context = await browser.newContext({
        viewport: { width, height: 2000 },
        colorScheme: scheme,
      });
      await useLanguage(context, language);
      const page = await context.newPage();
      try {
        await page.goto(`${server.url}?surface=${surface}#/config`, { waitUntil: "networkidle" });
        const group = page.locator('.config-group[data-group="branching"]');
        const section = page.locator(".config-branching");
        const shoot = (name: string) =>
          group.screenshot({
            path: `.playwright-mcp/branching-${name}-${surface}-${scheme}-${language}.png`,
          });
        // モードが既定と違うので、節は初めから開いている
        await section.locator(".config-branching-merge.promote.dot").first().waitFor();

        // 文字の枠（描いた字の大きさ）に、レーンの線・合流の線・点のどれも入らない
        const graph = await section.locator(".config-branching-graph").evaluate((svg) => {
          const promotes = [...svg.querySelectorAll("path.config-branching-merge.promote")];
          const lines = [...svg.querySelectorAll<SVGGeometryElement>("path, circle")];
          const hits: string[] = [];
          for (const path of promotes) {
            const text = path.parentElement!.querySelector<SVGTextElement>("text")!;
            const box = text.getBBox();
            for (const line of lines) {
              const reach = parseFloat(getComputedStyle(line).strokeWidth) / 2 || 0;
              const total = line.getTotalLength();
              for (let d = 0; d <= total; d += 1) {
                const p = line.getPointAtLength(d);
                if (
                  p.x > box.x - reach &&
                  p.x < box.x + box.width + reach &&
                  p.y > box.y - reach &&
                  p.y < box.y + box.height + reach
                ) {
                  hits.push(`${text.textContent} と ${line.getAttribute("class")}`);
                  break;
                }
              }
            }
          }
          return { promotes: promotes.length, hits };
        });
        expect(graph.promotes, "統合の線").toBe(2);
        expect(graph.hits, "文字に重なる線").toEqual([]);

        // モードは既定と違うので、先頭の欄に印と「既定に戻す」が出る。行はない
        expect(await section.locator('[data-changed="git.branching.mode"] button').count()).toBe(1);
        expect(await page.locator('[data-key^="git.branching."]').count(), "モードの行").toBe(0);
        // 図の右の端（統合の線）が見えるよう横に送って撮る
        await section.locator(".config-branching-scroll").evaluate((el) => {
          el.scrollLeft = el.scrollWidth;
        });
        await shoot("two-promotes");

        const more = group.locator('[data-group="branching-more"]');
        await more.locator("summary").first().click();
        expect(
          await more
            .locator("[data-key]")
            .evaluateAll((rows) => rows.map((r) => r.getAttribute("data-key"))),
        ).toEqual(["merge.method", "merge.delete_branch", "merge.update_base"]);
        await more.screenshot({
          path: `.playwright-mcp/branching-merge-settings-${surface}-${scheme}-${language}.png`,
        });

        // モードを既定に戻す：前後を確かめる枠が開く（保存はしない）
        await section.locator('[data-changed="git.branching.mode"] button').click();
        await section.locator(".config-branching-confirm").waitFor();
        await section.locator(".config-branching-unsaved").waitFor();
        await section.locator(".config-branching-set").screenshot({
          path: `.playwright-mcp/branching-reset-${surface}-${scheme}-${language}.png`,
        });
        await page.locator("#config-branching-set-mode").selectOption("");

        // 検索がモードに当たると、先頭の欄の「詳しく」が開く
        await page.locator('.config-tools input[type="search"]').fill("git.branching.mode");
        await section.locator(".config-branching-set .config-field-more[open]").waitFor();
        const overflow = await page.evaluate(
          () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
        );
        expect(overflow, "文書の横のはみ出し").toBe(0);
        await shoot("search");
        expect(await savedMode()).toEqual({ mode: "feature", base: "main", unit: "epic" });
      } finally {
        await context.close();
      }
    },
  );
});
