// 前の版が記録した backport_of・backport_to（TK-17）の扱い。dg はこの 2 つの欄をもう書かず、勧めにも使わないが、
// 記録のあるチケットは読め、ほかの書き込みで欄を失わない。記録のあるチケットは、ほかは普通のチケットと同じに扱う。
// 前の版が書いた形は、チケットのファイルに欄を足して模す

import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { recordBaseline } from "../git/outside.js";
import {
  initializedLocalFixture,
  reopenInitialized,
  runCleanups,
} from "../../test/helpers/commands-context.js";
import { runCommand, type CommandContext } from "./define.js";
import { metricsSources } from "./metrics.js";
import { next, type NextStep } from "./next.js";
import { ticketCreate, ticketImport, ticketMove, ticketShow, ticketUpdate } from "./ticket.js";

afterEach(runCleanups);

const localContext = async () => reopenInitialized(await initializedLocalFixture());

const fileOf = (ctx: CommandContext, id: string) => path.join(ctx.repo.dataDir, `tickets/${id}.md`);

/** チケットのファイルの frontmatter に、前の版が書いた欄を足す */
async function record(ctx: CommandContext, id: string, lines: string): Promise<void> {
  const text = await readFile(fileOf(ctx, id), "utf8");
  expect(text).toContain("status: todo\n");
  await writeFile(fileOf(ctx, id), text.replace("status: todo\n", `status: todo\n${lines}\n`));
}

/** t1 が入れ先を宣言した元のチケット、t2 が release/1.x への backport チケット、という前の版の記録を作る */
async function recordedContext(): Promise<CommandContext> {
  const ctx = await localContext();
  await runCommand(ticketCreate, ctx, { title: "直し" });
  await runCommand(ticketCreate, ctx, { title: "Backport t1 to release/1.x", base: "release/1.x" });
  await record(ctx, "t1", "backport_to:\n  - release/1.x\n  - release/2.x");
  await record(ctx, "t2", "backport_of: t1");
  // 前の版の dg が書いた形を模すので、検査の基準をここに置く（SY-8）
  await recordBaseline(ctx.repo);
  await ctx.store.rescan();
  return ctx;
}

describe("記録済みの backport_of・backport_to（TK-17）", () => {
  it("ticket show で読め、ほかの項目の update で消えない", async () => {
    const ctx = await recordedContext();
    expect((await runCommand(ticketShow, ctx, { ticket: "t1" })).data).toMatchObject({
      backport_to: ["release/1.x", "release/2.x"],
    });
    expect((await runCommand(ticketShow, ctx, { ticket: "t2" })).data).toMatchObject({
      backport_of: "t1",
      base: "release/1.x",
      base_from: "ticket",
    });

    const original = await runCommand(ticketUpdate, ctx, { ticket: "t1", priority: "high" });
    expect(original.data).toMatchObject({
      priority: "high",
      backport_to: ["release/1.x", "release/2.x"],
    });
    const backport = await runCommand(ticketUpdate, ctx, { ticket: "t2", priority: "high" });
    expect(backport.data).toMatchObject({ priority: "high", backport_of: "t1" });
    expect(await readFile(fileOf(ctx, "t1"), "utf8")).toContain("backport_to:");
    expect(await readFile(fileOf(ctx, "t2"), "utf8")).toContain("backport_of: t1");
  });

  it("backport_of のあるチケットの base の指定は、普通のチケットと同じに外せる（欄は残る）", async () => {
    const ctx = await recordedContext();
    const dropped = await runCommand(ticketUpdate, ctx, { ticket: "t2", base: null });
    expect(dropped.data).not.toHaveProperty("base");
    expect(dropped.data).toMatchObject({ backport_of: "t1" });
  });

  it("dg next は、入れ先を宣言した done のチケットでも backport の起票を勧めない", async () => {
    const ctx = await recordedContext();
    await runCommand(ticketMove, ctx, { ticket: "t1", status: "done", override: "テスト" });
    const step = (await runCommand(next, ctx, { ticket: "t1" })).data as NextStep;
    expect(step).toMatchObject({ kind: "done", ask_human: null, commands: [] });
  });

  it("metrics sources は、記録した backport_of を origin と別に返す（MT-8）", async () => {
    const ctx = await recordedContext();
    const r = await runCommand(metricsSources, ctx, {});
    expect(
      r.data.tickets.map((t) => [t.id, t.origin, t.origin_cause, t.backport_of, t.refs]),
    ).toEqual([
      ["t1", [], null, null, []],
      // 題に書かれた t1 は refs に出るが、origin には入らない
      ["t2", [], null, "t1", ["t1"]],
    ]);
  });
});

describe("backport_of・backport_to はもう書けない", () => {
  it("create・import・update の入力にあっても、チケットに書かない", async () => {
    const ctx = await localContext();
    await runCommand(ticketCreate, ctx, { title: "直し" });
    // コマンドの入力に欄がないので、HTTP・MCP・下書きの知らない鍵と同じに読み捨てる（CLI は知らないオプションとして拒む。
    // packages/cli の suggested-create.test.ts）
    const stale = { backport_of: "t1", backport_to: ["release/1.x"] };
    const created = await runCommand(ticketCreate, ctx, {
      title: "B",
      base: "release/1.x",
      ...stale,
    } as never);
    expect(created.data).toMatchObject({ id: "t2", base: "release/1.x" });
    const imported = await runCommand(ticketImport, ctx, {
      source: "- title: C\n  backport_of: t1\n  backport_to: [release/1.x]\n  base: release/2.x\n",
    });
    expect(imported.data).toMatchObject([{ id: "t3", base: "release/2.x" }]);
    const updated = await runCommand(ticketUpdate, ctx, {
      ticket: "t1",
      priority: "high",
      ...stale,
    } as never);
    for (const data of [created.data, imported.data[0], updated.data]) {
      expect(data).not.toHaveProperty("backport_of");
      expect(data).not.toHaveProperty("backport_to");
    }
  });
});
