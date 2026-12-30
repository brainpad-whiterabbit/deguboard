import { readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openForInit } from "../../test/helpers/commands-context.js";
import { createFixture, git } from "../../test/helpers/git-fixture.js";
import { openContext, openContextFor } from "../commands/context.js";
import { runCommand, type CommandContext } from "../commands/define.js";
import { hook, type HookView } from "../commands/hook.js";
import { adopt, commit, init } from "../commands/setup.js";
import { sync } from "../commands/sync.js";
import { ticketCreate, ticketList, ticketShow, ticketUpdate } from "../commands/ticket.js";
import { readDataTarget } from "../storage/remote-name.js";
import { Store } from "../storage/store.js";
import { checkOutside, DG_COMMIT_TRAILER } from "./outside.js";
import { markRebase, rebaseInProgress } from "./rebase.js";
import { runGit } from "./run.js";
import { withWriteLock } from "./write.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((c) => c()));
});

const actor = { kind: "agent" as const, user: "eiki" };

/** init して t1 を起票した文脈（commit.mode は既定の batch） */
async function prepared(cwd?: string) {
  const f = await createFixture();
  cleanups.push(f.cleanup);
  await runCommand(init, await openForInit({ cwd: f.cloneA, actor }), {});
  const ctx = await openContext({ cwd: cwd ?? f.cloneA, actor });
  await runCommand(ticketCreate, ctx, { title: "A", approved_by: "human" });
  return { f, ctx };
}

const ticketFile = (ctx: CommandContext, id = "t1") =>
  path.join(ctx.repo.dataDir, "tickets", `${id}.md`);

/** dg の外でチケットのファイルを書き換える（エージェントがエディタや python で書いた形） */
async function editOutside(ctx: CommandContext, id = "t1") {
  const text = await readFile(ticketFile(ctx, id), "utf8");
  await writeFile(ticketFile(ctx, id), text.replace("title: A", "title: 書き換えた"));
}

describe("dg の外の変更（SY-7・SY-8）", () => {
  it("dg が書いたコミットは印を持ち、まとめ待ちの dg の変更も dg の外の変更とみなさない", async () => {
    const { ctx } = await prepared();
    // batch：t1 の更新は作業ツリーに残る
    await runCommand(ticketUpdate, ctx, { ticket: "t1", priority: "high" });
    expect((await git(ctx.repo.dataDir, ["status", "--porcelain"])).stdout).not.toBe("");
    expect(await checkOutside(ctx.repo)).toEqual({ kind: "clean", initial: false });
    await runCommand(commit, ctx, {});
    const body = (await git(ctx.repo.dataDir, ["log", "-1", "--format=%B"])).stdout;
    expect(body.trim().split("\n").at(-1)).toBe(DG_COMMIT_TRAILER);
    expect((await runCommand(ticketList, ctx, {})).warnings).toEqual([]);
  });

  it("未コミットの dg の外の変更は、読むコマンドは警告し、書くコマンドは OUTSIDE_CHANGES でファイルを示して止める", async () => {
    const { ctx } = await prepared();
    await editOutside(ctx);
    const shown = await runCommand(ticketShow, ctx, { ticket: "t1" });
    expect(shown.warnings).toEqual([
      expect.stringContaining("changes made outside dg (Uncommitted changes: tickets/t1.md)"),
    ]);
    expect(shown.warnings[0]).toContain("dg adopt");
    const refused = await runCommand(ticketUpdate, ctx, { ticket: "t1", priority: "high" }).then(
      () => null,
      (e: unknown) => e,
    );
    expect(refused).toMatchObject({
      code: "OUTSIDE_CHANGES",
      detail: "Uncommitted changes: tickets/t1.md",
    });
    // 戻し方の文は、ステージした変更も戻す git restore のフラグを示す（guide から細部を消したので、ここで文言を確かめる）
    expect((refused as Error).message).toContain("git restore --staged --worktree");
    expect((refused as Error).message).toContain("git reset --keep");
    // dg のまとめ待ちの変更を外で戻したときも見つける
    await runCommand(adopt, ctx, {});
    await runCommand(ticketUpdate, ctx, { ticket: "t1", priority: "high" });
    await git(ctx.repo.dataDir, ["checkout", "--", "."]);
    const reverted = await checkOutside(ctx.repo);
    expect(reverted.kind === "found" && reverted.changes.files).toContainEqual({
      path: "tickets/t1.md",
      change: "reverted",
    });
  });

  it("印のないコミットを、短い SHA・件名・ファイルで示して書き込みを止める。リモートから取り込んだ dg のコミットは見つけない", async () => {
    const { f, ctx } = await prepared();
    await runCommand(sync, ctx, {});
    // 別の clone の dg が書いて push したものは、取り込んでも dg の外の変更ではない
    await runCommand(init, await openContext({ cwd: f.cloneB, initialize: {}, actor }), {});
    const other = await openContext({ cwd: f.cloneB, actor });
    await runCommand(ticketCreate, other, { title: "B", approved_by: "human" });
    await runCommand(sync, other, {});
    await runCommand(sync, ctx, {});
    expect(await checkOutside(ctx.repo)).toEqual({ kind: "clean", initial: false });

    await editOutside(ctx);
    await git(ctx.repo.dataDir, ["commit", "-qam", "外で直した"]);
    const sha = (await git(ctx.repo.dataDir, ["rev-parse", "--short=7", "HEAD"])).stdout.trim();
    await expect(runCommand(sync, ctx, {})).rejects.toMatchObject({
      code: "OUTSIDE_CHANGES",
      detail: `Commit ${sha} "外で直した": tickets/t1.md`,
    });
  });

  it("dg adopt は検査を通してから今の状態を基準にし、エラーがあれば VALIDATION_FAILED で取り込まない", async () => {
    const { ctx } = await prepared();
    await writeFile(ticketFile(ctx), "---\n: [壊れた\n");
    await expect(runCommand(adopt, ctx, {})).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
    });
    expect((await checkOutside(ctx.repo)).kind).toBe("found");

    await git(ctx.repo.dataDir, ["checkout", "--", "tickets/t1.md"]);
    await editOutside(ctx);
    const adopted = await runCommand(adopt, ctx, {});
    expect(adopted.data).toMatchObject({
      adopted: true,
      files: [{ path: "tickets/t1.md", change: "changed" }],
    });
    // 取り込んだ後は書ける。取り込んだ変更はまとめ待ちの変更として dg のコミットに入る
    await runCommand(ticketUpdate, ctx, { ticket: "t1", priority: "high" });
    await runCommand(commit, ctx, {});
    expect((await runCommand(ticketShow, ctx, { ticket: "t1" })).data.title).toBe("書き換えた");
    expect((await runCommand(adopt, ctx, {})).data).toMatchObject({ adopted: false });
  });

  it("初めて確かめるとき（基準がない）は今の状態を基準にし、それより前の印のないコミットを見つけない", async () => {
    const { ctx } = await prepared();
    await editOutside(ctx);
    await git(ctx.repo.dataDir, ["commit", "-qam", "古い版の dg のコミット"]);
    await rm(path.join(ctx.repo.localDir, "outside-baseline.json"));
    expect(await checkOutside(ctx.repo)).toEqual({ kind: "clean", initial: true });
    expect((await runCommand(ticketList, ctx, {})).warnings).toEqual([]);
    await runCommand(ticketUpdate, ctx, { ticket: "t1", priority: "high" });
  });

  it("dg adopt の説明は、捨てる手順にステージした変更を戻す git restore のフラグを示し、エージェントの扱いは guide に送る", () => {
    expect(adopt.summary).toContain("git restore --staged --worktree");
    expect(adopt.summary).toContain("dg guide overview");
  });

  it("同じマシンで並べて動く dg の書きかけを、dg の外の変更と取り違えない", async () => {
    const { f, ctx } = await prepared();
    await runCommand(ticketCreate, ctx, { title: "B", approved_by: "human" });
    const other = await openContext({ cwd: f.cloneA, actor });
    const reader = await openContext({ cwd: f.cloneA, actor });
    const priorities = ["high", "low", "medium"] as const;
    const writes = (c: CommandContext, ticket: string) =>
      (async () => {
        for (let i = 0; i < 15; i++)
          await runCommand(ticketUpdate, c, { ticket, priority: priorities[i % 3]! });
      })();
    const warnings: string[] = [];
    const reads = (async () => {
      for (let i = 0; i < 15; i++)
        warnings.push(...(await runCommand(ticketList, reader, {})).warnings);
    })();
    await Promise.all([writes(ctx, "t1"), writes(other, "t2"), reads]);
    expect(warnings.filter((w) => w.includes("changes made outside dg"))).toEqual([]);
    expect(await checkOutside(ctx.repo)).toEqual({ kind: "clean", initial: false });
  });

  it("落ちた dg が残した古いロックがあっても、作業ツリーの dg の外の変更を見つける", async () => {
    const { ctx } = await prepared();
    await editOutside(ctx);
    // 持ち主の pid がいないロック（落ちた dg の残り）
    await writeFile(path.join(ctx.repo.localDir, "locks", "write"), `999999999 ${os.hostname()}`);
    const found = await checkOutside(ctx.repo);
    expect(found.kind === "found" && found.changes.files).toEqual([
      { path: "tickets/t1.md", change: "changed" },
    ]);
  });

  it("書き込みのロックの中で外の変更を見つけたら書かず、外の変更を dg のコミットに入れない（検査を自分で扱う hook の書き込みも）", async () => {
    const { ctx } = await prepared();
    await editOutside(ctx);
    const head = (await git(ctx.repo.dataDir, ["rev-parse", "HEAD"])).stdout;
    let ran = false;
    await expect(
      withWriteLock(ctx.repo, async () => {
        ran = true;
      }),
    ).rejects.toMatchObject({
      code: "OUTSIDE_CHANGES",
      detail: "Uncommitted changes: tickets/t1.md",
    });
    expect(ran).toBe(false);
    expect((await git(ctx.repo.dataDir, ["rev-parse", "HEAD"])).stdout).toBe(head);
    expect((await checkOutside(ctx.repo)).kind).toBe("found");
  });

  it("dg のコミットを dg の外で捨てた・書き換えたら、基準のコミットが HEAD の祖先でないことを示す", async () => {
    const { ctx } = await prepared();
    await runCommand(ticketUpdate, ctx, { ticket: "t1", priority: "high" });
    await runCommand(commit, ctx, {});
    await git(ctx.repo.dataDir, ["reset", "-q", "--hard", "HEAD~1"]);
    const found = await checkOutside(ctx.repo);
    expect(found.kind === "found" && found.changes.rewritten).toBe(true);
    await expect(
      runCommand(ticketUpdate, ctx, { ticket: "t1", priority: "low" }),
    ).rejects.toMatchObject({
      code: "OUTSIDE_CHANGES",
      detail: expect.stringContaining("is not an ancestor of the current HEAD"),
    });
  });

  it("Stop のフックは dg の外の変更を、止まらずに続けさせる形でエージェントに返し、続けさせた後の Stop では返さない（AG-10）", async () => {
    const { ctx } = await prepared();
    const stop = async (active: boolean) =>
      (
        await runCommand(hook, ctx, {
          event: "Stop",
          payload: { session_id: "s", stop_hook_active: active },
        })
      ).data as HookView;
    expect((await stop(false)).output).toBeUndefined();
    await editOutside(ctx);
    const out = JSON.parse((await stop(false)).output!) as { decision: string; reason: string };
    expect(out.decision).toBe("block");
    expect(out.reason).toContain("tickets/t1.md");
    expect(out.reason).toContain("dg adopt");
    expect((await stop(true)).output).toBeUndefined();
    // ほかのイベントのフックは、dg の外の変更があっても止まらない
    const started = await runCommand(hook, ctx, {
      event: "SessionStart",
      payload: { session_id: "s" },
    });
    expect(started.warnings.filter((w) => w.includes("changes made outside dg"))).toEqual([]);
  });

  it("Stop はストアを開かず、config のリモートの名前だけを読んで dg の外の変更を返す（t770）", async () => {
    const { ctx } = await prepared();
    const opts = { cwd: ctx.repo.topLevel, actor };
    const stopInput = (active: boolean) => ({
      event: "Stop",
      payload: { session_id: "s", stop_hook_active: active },
    });
    const openSpy = vi.spyOn(Store, "open");
    try {
      const light = await openContextFor(hook, stopInput(false), opts);
      expect(light.storeless).toBe(true);
      expect(light.repo.dataRemote).toBe("origin");
      expect(() => light.store).toThrow("storeless");
      expect(() => light.config).toThrow("storeless");
      expect(() => light.repo.codeRemote).toThrow("storeless");
      expect(((await runCommand(hook, light, stopInput(false))).data as HookView).output).toBe(
        undefined,
      );
      await editOutside(ctx);
      const found = await runCommand(hook, light, stopInput(false));
      const out = JSON.parse((found.data as HookView).output!) as {
        decision: string;
        reason: string;
      };
      expect(out.decision).toBe("block");
      expect(out.reason).toContain("tickets/t1.md");
      const continued = await openContextFor(hook, stopInput(true), opts);
      const again = await runCommand(hook, continued, stopInput(true));
      expect((again.data as HookView).output).toBeUndefined();
      expect(openSpy).not.toHaveBeenCalled();
    } finally {
      openSpy.mockRestore();
    }
  });

  it("config のリモートの名前は、個人の設定を重ね、スキーマに合わない個人の値は無視する（t770）", async () => {
    const { ctx } = await prepared();
    expect((await readDataTarget(ctx.repo.dataDir, ctx.repo.localDir)).remote).toBe("origin");
    await writeFile(path.join(ctx.repo.localDir, "config.yaml"), "git:\n  remote: [不正]\n");
    expect((await readDataTarget(ctx.repo.dataDir, ctx.repo.localDir)).remote).toBe("origin");
    await writeFile(path.join(ctx.repo.localDir, "config.yaml"), "git:\n  remote: upstream\n");
    expect((await readDataTarget(ctx.repo.dataDir, ctx.repo.localDir)).remote).toBe("upstream");
  });

  it("dg が残した rebase の途中は、読むコマンドは外の変更でなく途中と警告し、書くコマンドは取り消してから書く（t753）", async () => {
    const { ctx } = await prepared();
    await runCommand(commit, ctx, {});
    const head = (await git(ctx.repo.dataDir, ["rev-parse", "HEAD"])).stdout.trim();
    // 1 コミットを積み直した後の exec で止まった rebase を、落ちた dg の残りとして印を付けて置く
    await runGit(ctx.repo.dataDir, ["rebase", "--no-keep-empty", "-x", "false", "HEAD~1"], {
      allowFailure: true,
      env: { GIT_SEQUENCE_EDITOR: "true" },
    });
    expect(await rebaseInProgress(ctx.repo)).toBe(true);
    await markRebase(ctx.repo);

    const shown = await runCommand(ticketShow, ctx, { ticket: "t1" });
    expect(shown.warnings).toEqual([expect.stringContaining("A rebase that an earlier dg left")]);
    const stop = (await runCommand(hook, ctx, { event: "Stop", payload: { session_id: "s" } }))
      .data as HookView;
    expect(stop.output).toBeUndefined();

    await runCommand(ticketUpdate, ctx, { ticket: "t1", priority: "high" });
    expect(await rebaseInProgress(ctx.repo)).toBe(false);
    expect((await git(ctx.repo.dataDir, ["rev-parse", "HEAD"])).stdout.trim()).toBe(head);
    expect((await runCommand(ticketList, ctx, {})).warnings).toEqual([]);
  });

  it("人が始めた rebase の途中は、書くコマンドが取り消さずに直し方を示して止まり、外の変更とは報告しない（t753）", async () => {
    const { ctx } = await prepared();
    await runCommand(commit, ctx, {});
    await runGit(ctx.repo.dataDir, ["rebase", "--no-keep-empty", "-x", "false", "HEAD~1"], {
      allowFailure: true,
      env: { GIT_SEQUENCE_EDITOR: "true" },
    });
    expect(await rebaseInProgress(ctx.repo)).toBe(true);
    const refused = await runCommand(ticketUpdate, ctx, { ticket: "t1", priority: "high" }).then(
      () => null,
      (e: unknown) => e,
    );
    expect(refused).toMatchObject({
      code: "SYNC_CONFLICT",
      message: expect.stringContaining("A rebase started outside dg is in progress"),
    });
    await expect(runCommand(adopt, ctx, {})).rejects.toMatchObject({ code: "SYNC_CONFLICT" });
    expect(await rebaseInProgress(ctx.repo)).toBe(true);
  });
});
