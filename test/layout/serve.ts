// test/layout の検査に共通の準備と後始末。一時リポジトリを init した dg serve と Chromium を、検査のファイルごとに 1 つずつ立てる。
// server などは let のまま export する。import した側からは今の値が見えるので、検査は beforeAll の後にそのまま使える
// （vitest はファイルごとにモジュールを読み直すので、ほかのファイルの値は混ざらない）

import { access } from "node:fs/promises";
import path from "node:path";
import { chromium, type Browser } from "playwright-core";
import { afterAll, beforeAll } from "vitest";
import { init, openContext, runCommand } from "../../packages/core/src/index.js";
import { createFixture, type Fixture } from "../../packages/core/test/helpers/git-fixture.js";
import { startServer } from "../../packages/server/src/index.js";

const WEB_DIST = path.resolve(import.meta.dirname, "../../packages/web/dist");

export let fixture: Fixture;
export let server: { url: string; close(): Promise<void> };
export let browser: Browser;

/** 一時リポジトリの dg serve でコマンドを呼ぶ */
export async function call<O = unknown>(name: string, input: Record<string, unknown>): Promise<O> {
  const res = await fetch(`${server.url}api/commands/${name}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ input }),
  });
  const body = (await res.json()) as { ok: boolean; data: O; error?: unknown };
  if (!body.ok) throw new Error(`${name} が失敗した: ${JSON.stringify(body.error)}`);
  return body.data;
}

/** dg serve と Chromium を立てて終わりに片付けるフックを登録する。prepare は dg serve を立てた後に、画面に出すデータを作る */
export function setupServe(prepare?: () => Promise<void>): void {
  beforeAll(async () => {
    await access(path.join(WEB_DIST, "index.html")).catch(() => {
      throw new Error("packages/web/dist がない。先に mise run build を実行する");
    });
    fixture = await createFixture();
    await runCommand(init, await openContext({ cwd: fixture.cloneA, initialize: {} }), {
      template: "software-development",
    });
    server = await startServer({
      cwd: fixture.cloneA,
      port: 0,
      user: "layout",
      staticDir: WEB_DIST,
    });
    await prepare?.();
    browser = await chromium.launch().catch((error: unknown) => {
      throw new Error(
        `Chromium を起動できない。mise run playwright:install を実行する（${String(error)}）`,
      );
    });
  }, 120_000);

  afterAll(async () => {
    await browser?.close();
    await server?.close();
    await fixture?.cleanup();
  });
}
