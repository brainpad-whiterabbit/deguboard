// backport チケット（TK-17）をコマンドに通す経路の代表：backport_of・backport_to・起票のときの base の読み書きと拒否、
// claim が入れ先から作業ブランチを切ること、done の元のチケットの dg next の勧め、指標の元のデータ（origin と別）。
// 勧めるかの組み合わせは backport-next.test.ts が網羅する

import { writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { git } from "../../test/helpers/git-fixture.js";
import {
  initializedFixture,
  initializedLocalFixture,
  reopenInitialized,
  runCleanups,
} from "../../test/helpers/commands-context.js";
import { runCommand } from "./define.js";
import { metricsSources } from "./metrics.js";
import { next, nextOf, type NextStep, type StageFacts } from "./next.js";
import {
  ticketClaim,
  ticketCreate,
  ticketImport,
  ticketMove,
  ticketShow,
  ticketUpdate,
} from "./ticket.js";

afterEach(runCleanups);

const localContext = async () => reopenInitialized(await initializedLocalFixture());

describe("backport_of・backport_to の読み書き（TK-17）", () => {
  it("create・import・update で付き、backport チケットは指定の base を持つ。update の null と空の配列で外れる", async () => {
    const ctx = await localContext();
    // 元のチケット。入れ先の宣言は、同じ値を 1 回にまとめる
    const original = await runCommand(ticketCreate, ctx, {
      title: "直し",
      backport_to: ["release/1.x", "release/2.x", "release/1.x"],
    });
    expect(original.data).toMatchObject({ id: "t1", backport_to: ["release/1.x", "release/2.x"] });
    expect(original.data).not.toHaveProperty("backport_of");

    // backport チケット。ID は番号だけでも受け、base はチケットの指定として記録する
    const created = await runCommand(ticketCreate, ctx, {
      title: "Backport t1 to release/1.x",
      backport_of: "1",
      base: "release/1.x",
    });
    expect(created.data).toMatchObject({
      id: "t2",
      backport_of: "t1",
      base: "release/1.x",
      base_from: "ticket",
    });
    // origin には書かない（手戻りの指標が数える欄）
    expect(created.data).not.toHaveProperty("origin");

    const imported = await runCommand(ticketImport, ctx, {
      source: "- title: Backport t1 to release/2.x\n  backport_of: t1\n  base: release/2.x\n",
    });
    expect(imported.data).toMatchObject([{ id: "t3", backport_of: "t1", base: "release/2.x" }]);

    // update：base を付けてから（か同時に）backport_of を付ける。ほかの項目だけの update は変えない
    await runCommand(ticketCreate, ctx, { title: "後から backport にする" });
    const updated = await runCommand(ticketUpdate, ctx, {
      ticket: "t4",
      backport_of: "t1",
      base: "release/3.x",
    });
    expect(updated.data).toMatchObject({ backport_of: "t1", base: "release/3.x" });
    const kept = await runCommand(ticketUpdate, ctx, { ticket: "t4", priority: "high" });
    expect(kept.data).toMatchObject({ backport_of: "t1", base: "release/3.x" });
    const removed = await runCommand(ticketUpdate, ctx, { ticket: "t4", backport_of: null });
    expect(removed.data).not.toHaveProperty("backport_of");

    const replaced = await runCommand(ticketUpdate, ctx, {
      ticket: "t1",
      backport_to: ["release/3.x"],
    });
    expect(replaced.data).toMatchObject({ backport_to: ["release/3.x"] });
    const cleared = await runCommand(ticketUpdate, ctx, { ticket: "t1", backport_to: [] });
    expect(cleared.data).not.toHaveProperty("backport_to");
  });

  it("ないチケット・自分自身・base のない backport_of・統合チケット・ブランチ名に使えない入れ先を拒む", async () => {
    const ctx = await localContext();
    await runCommand(ticketCreate, ctx, { title: "直し" });
    await expect(
      runCommand(ticketCreate, ctx, { title: "B", backport_of: "t9", base: "release/1.x" }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    // base のない backport は、claim が既定の base から切ってしまう
    await expect(
      runCommand(ticketCreate, ctx, { title: "B", backport_of: "t1" }),
    ).rejects.toMatchObject({ code: "REJECTED", message: expect.stringContaining("needs the") });
    await expect(
      runCommand(ticketCreate, ctx, {
        title: "B",
        backport_of: "t1",
        promote_from: "develop",
        promote_to: "main",
      }),
    ).rejects.toMatchObject({ code: "REJECTED", message: expect.stringContaining("promote") });
    await expect(
      runCommand(ticketCreate, ctx, { title: "B", backport_to: ["a..b"] }),
    ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    await expect(runCommand(ticketCreate, ctx, { title: "B", base: "a..b" })).rejects.toMatchObject(
      { code: "VALIDATION_FAILED" },
    );

    await runCommand(ticketCreate, ctx, { title: "B", backport_of: "t1", base: "release/1.x" });
    await expect(
      runCommand(ticketUpdate, ctx, { ticket: "t2", backport_of: "t2" }),
    ).rejects.toMatchObject({ code: "REJECTED", message: expect.stringContaining("itself") });
    // backport チケットの base の指定は外せない（外すなら backport_of と一緒に）
    await expect(runCommand(ticketUpdate, ctx, { ticket: "t2", base: null })).rejects.toMatchObject(
      { code: "REJECTED" },
    );
    const both = await runCommand(ticketUpdate, ctx, {
      ticket: "t2",
      base: null,
      backport_of: null,
    });
    expect(both.data).not.toHaveProperty("backport_of");
    expect(both.data).not.toHaveProperty("base");
    // base の指定のないチケットには付けられない
    await expect(
      runCommand(ticketUpdate, ctx, { ticket: "t2", backport_of: "t1" }),
    ).rejects.toMatchObject({ code: "REJECTED" });
    // 何も書いていない
    expect((await runCommand(ticketShow, ctx, { ticket: "t2" })).data).not.toHaveProperty(
      "backport_of",
    );
  });
});

describe("backport チケットの claim（TK-17）", () => {
  it("base は入れ先で、作業ブランチを入れ先の先端から切る", async () => {
    const f = await initializedFixture();
    const ctx = await reopenInitialized(f);
    // main と違う先端の release/1.x をリモートに置く
    await git(f.cloneA, ["checkout", "-q", "--detach", "origin/main"]);
    await writeFile(path.join(f.cloneA, "release.txt"), "1.x\n");
    await git(f.cloneA, ["add", "release.txt"]);
    await git(f.cloneA, ["commit", "-q", "-m", "release/1.x"]);
    await git(f.cloneA, ["push", "-q", "origin", "HEAD:refs/heads/release/1.x"]);
    const release = (await git(f.cloneA, ["rev-parse", "HEAD"])).stdout.trim();
    await git(f.cloneA, ["checkout", "-q", "main"]);
    const main = (await git(f.cloneA, ["rev-parse", "origin/main"])).stdout.trim();
    expect(release).not.toBe(main);

    await runCommand(ticketCreate, ctx, { title: "直し", backport_to: ["release/1.x"] });
    await runCommand(ticketCreate, ctx, {
      title: "Backport t1 to release/1.x",
      backport_of: "t1",
      base: "release/1.x",
    });
    const claimed = await runCommand(ticketClaim, ctx, {
      ticket: "t2",
      branch: "backport",
      no_worktree: true,
    });
    expect(claimed.data).toMatchObject({
      branch: "t2-backport",
      base: "release/1.x",
      base_from: "ticket",
      branch_base: release,
      backport_of: "t1",
    });
  });
});

describe("dg next が done のチケットで backport チケットの起票を勧める（EX-13・TK-17）", () => {
  it("done のチケットの宣言した入れ先のうち、backport チケットのないものを勧め、起票した入れ先は勧めない", async () => {
    const ctx = await localContext();
    await runCommand(ticketCreate, ctx, {
      title: "直し",
      backport_to: ["release/1.x", "release/2.x"],
    });
    const of = async () => (await runCommand(next, ctx, { ticket: "t1" })).data as NextStep;
    // 終わっていないチケットの手には載せない
    const todo = await of();
    expect(todo.kind).toBe("implement");
    expect(todo.commands.join("\n")).not.toContain("--backport-of");

    await runCommand(ticketMove, ctx, { ticket: "t1", status: "done", override: "テスト" });
    const suggested = await of();
    expect(suggested.kind).toBe("done");
    expect(suggested.ask_human).toContain("backports (backport_to) to release/1.x, release/2.x");
    expect(suggested.commands).toEqual([
      expect.stringContaining("--backport-of t1 --base release/1.x --created-by human"),
      expect.stringContaining("--backport-of t1 --base release/2.x --created-by human"),
    ]);

    // 人の承認で起票した入れ先は、もう勧めない
    await runCommand(ticketCreate, ctx, {
      title: "Backport t1 to release/1.x",
      backport_of: "t1",
      base: "release/1.x",
    });
    const rest = await of();
    expect(rest.commands).toEqual([expect.stringContaining("--base release/2.x")]);
    await runCommand(ticketCreate, ctx, {
      title: "Backport t1 to release/2.x",
      backport_of: "t1",
      base: "release/2.x",
    });
    expect(await of()).toMatchObject({ kind: "done", ask_human: null, commands: [] });
    // backport チケット自身は宣言を持たないので、done になっても勧めない
    await runCommand(ticketMove, ctx, { ticket: "t2", status: "done", override: "テスト" });
    expect((await runCommand(next, ctx, { ticket: "t2" })).data).toMatchObject({
      kind: "done",
      ask_human: null,
    });
  });

  it("統合チケットの勧めと同じ done の手に、後ろに並べて載せる", async () => {
    const ctx = await localContext();
    const done = {
      waiting: [],
      runs: [],
      ticket: { id: "t1", status: "done" },
    } as unknown as StageFacts;
    const promote = { commands: ["p"], ask: "promote" };
    const backport = { commands: ["b"], ask: "backport" };
    expect(
      nextOf(ctx, done, { promoteSuggestion: promote, backportSuggestion: backport }),
    ).toMatchObject({ kind: "done", commands: ["p", "b"], ask_human: "promote. Also: backport" });
    expect(nextOf(ctx, done, { backportSuggestion: backport })).toMatchObject({
      kind: "done",
      commands: ["b"],
      ask_human: "backport",
    });
  });
});

describe("指標の元のデータ（metrics sources。MT-8）", () => {
  it("backport_of は origin と別に返し、backport チケットを元のチケットの手戻り（origin）に数えない", async () => {
    const ctx = await localContext();
    await runCommand(ticketCreate, ctx, { title: "直し", backport_to: ["release/1.x"] });
    await runCommand(ticketCreate, ctx, {
      title: "Backport t1 to release/1.x",
      backport_of: "t1",
      base: "release/1.x",
    });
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
