// dg iteration close と dg epic close が、dg の作った base に統合していない変更があれば拒む経路の代表（EP-4・IT-6）を、
// git を通して確かめる。拒むかの組み合わせは close-base-judge.test.ts が網羅するので、ここは経路だけを通す：
// 変更がある・squash で統合済み・消したブランチ・届かないリモート・もう閉じた・人が用意した base・エージェントの承認つきの close

import { writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { git, type Fixture } from "../../test/helpers/git-fixture.js";
import {
  initializedFixture,
  reopenInitialized,
  runCleanups,
} from "../../test/helpers/commands-context.js";
import { readPromotion } from "../git/promotion.js";
import { openContext } from "./context.js";
import { runCommand, type CommandContext } from "./define.js";
import { epicClose, epicCreate, epicReopen, epicUpdate } from "./epic.js";
import { iterationClose, iterationCreate, iterationUpdate } from "./iteration.js";
import { ticketClaim, ticketCreate, ticketMove } from "./ticket.js";

afterEach(runCleanups);

const rejected = (p: Promise<unknown>) =>
  p.then(
    () => undefined,
    (e: unknown) => e as { code: string; message: string; detail?: string },
  );

/** branch の先端に、file を content にしたコミットを積んで origin へ push する（checkout は main に戻す） */
async function pushFileOn(f: Fixture, branch: string, file: string, content: string) {
  await git(f.cloneA, ["fetch", "-q", "origin"]);
  await git(f.cloneA, ["checkout", "-q", "--detach", `origin/${branch}`]);
  await writeFile(path.join(f.cloneA, file), content);
  await git(f.cloneA, ["add", file]);
  await git(f.cloneA, ["commit", "-q", "-m", `${branch}: ${file}`]);
  await git(f.cloneA, ["push", "-q", "origin", `HEAD:refs/heads/${branch}`]);
  await git(f.cloneA, ["checkout", "-q", "main"]);
}

/** Iteration s1 に base（feature/s1）を書き、最初の claim に作らせて記録させる（IT-5）。チケット t1 は done にする */
async function iterationWithCreatedBase(ctx: CommandContext) {
  await runCommand(iterationCreate, ctx, { name: "S1" });
  await runCommand(iterationUpdate, ctx, { iteration: "s1", base: "feature/s1" });
  await runCommand(ticketCreate, ctx, { title: "作業", iteration: "s1" });
  const claimed = await runCommand(ticketClaim, ctx, { ticket: "t1", no_worktree: true });
  expect(claimed.data.base_created).toBe("feature/s1");
  await runCommand(ticketMove, ctx, { ticket: "t1", status: "done", override: "テスト" });
}

/** Epic e1 に base（feature/x）を書き、最初の claim に作らせて記録させる（EP-6）。チケット t1 は done にする */
async function epicWithCreatedBase(ctx: CommandContext) {
  await runCommand(epicCreate, ctx, { title: "E" });
  await runCommand(epicUpdate, ctx, { epic: "e1", base: "feature/x" });
  await runCommand(ticketCreate, ctx, { title: "作業", epic: "e1" });
  const claimed = await runCommand(ticketClaim, ctx, { ticket: "t1", no_worktree: true });
  expect(claimed.data.base_created).toBe("feature/x");
  await runCommand(ticketMove, ctx, { ticket: "t1", status: "done", override: "テスト" });
}

describe("dg iteration close は、dg の作った base に統合していない変更があれば拒む（IT-6）", () => {
  it("既定の base にない変更がある間は拒んで理由と統合の手順を返し、何も書かない。起票した後はそのチケットを進める手順にし、squash で統合した後は閉じる。閉じた後の close は base を読まずに拒む", async () => {
    const f = await initializedFixture();
    const ctx = await reopenInitialized(f);
    await iterationWithCreatedBase(ctx);
    await pushFileOn(f, "feature/s1", "a.txt", "feature\n");
    const statusOf = () => ctx.store.require("iteration", "s1").data.status;

    const refused = await rejected(runCommand(iterationClose, ctx, { iteration: "s1" }));
    expect(refused).toMatchObject({
      code: "REJECTED",
      message:
        "s1 cannot be closed: feature/s1, the base branch that dg created for Iteration s1, has changes that main does not have (1 commits)",
    });
    expect(refused?.detail).toContain(
      "--promote-from feature/s1 --promote-to main --iteration s1 --created-by human",
    );
    expect(statusOf()).toBe("active");
    expect(ctx.store.require("ticket", "t1").data.iteration).toBe("s1");

    // 統合チケットを Iteration に入れて起票した後：終わっていないそのチケットは持ち越しの対象でも、閉じるのは拒んだまま
    await runCommand(ticketCreate, ctx, {
      title: "Merge feature/s1 into main",
      promote_from: "feature/s1",
      promote_to: "main",
      iteration: "s1",
    });
    const filed = await rejected(runCommand(iterationClose, ctx, { iteration: "s1" }));
    expect(filed?.detail).toContain("advance the promote ticket t2 to done");
    expect(ctx.store.require("ticket", "t2").data.iteration).toBe("s1");

    // main に同じ中身が入った（squash の統合）：feature/s1 にコミットは残るが、入れる変更はないので閉じる
    await pushFileOn(f, "main", "a.txt", "feature\n");
    const closed = await runCommand(iterationClose, ctx, { iteration: "s1" });
    expect(closed.data.status).toBe("closed");
    expect(closed.warnings).toEqual([]);

    // もう閉じた Iteration：feature/s1 がまた進んでいても、base を理由にせず「もう閉じている」と拒む
    await pushFileOn(f, "feature/s1", "b.txt", "後から\n");
    expect(await rejected(runCommand(iterationClose, ctx, { iteration: "s1" }))).toMatchObject({
      code: "REJECTED",
      message: "s1 is already closed",
    });
  });

  it("エージェントが人の承認を付けて閉じても（リリースの手順の close）、同じに拒む", async () => {
    const f = await initializedFixture();
    const human = await reopenInitialized(f);
    await iterationWithCreatedBase(human);
    await pushFileOn(f, "feature/s1", "a.txt", "feature\n");
    const opened = await openContext({ cwd: f.cloneA, actor: { kind: "agent", user: "claude" } });
    const agent = { ...human, actor: opened.actor };
    expect(
      await rejected(runCommand(iterationClose, agent, { iteration: "s1", approved_by: "human" })),
    ).toMatchObject({
      code: "REJECTED",
      message: expect.stringContaining("s1 cannot be closed: feature/s1"),
    });
    expect(human.store.require("iteration", "s1").data.status).toBe("active");
  });

  it("コードのリモートに届かず確かめられないときは、閉じて警告する", async () => {
    const f = await initializedFixture();
    const ctx = await reopenInitialized(f);
    await iterationWithCreatedBase(ctx);
    await pushFileOn(f, "feature/s1", "a.txt", "feature\n");
    // コードのリモートだけを、ない名前にする（データのリモートは届くまま）
    const offline = { ...ctx, repo: { ...ctx.repo, codeRemote: "nowhere" } };
    expect(await readPromotion(offline.repo, "feature/s1", "main")).toMatchObject({
      kind: "unreadable",
    });
    const closed = await runCommand(iterationClose, offline, { iteration: "s1" });
    expect(closed.data.status).toBe("closed");
    expect(closed.warnings).toEqual([
      expect.stringContaining(
        "Could not check whether feature/s1, the base branch that dg created for Iteration s1, has changes that main does not have",
      ),
    ]);
  });
});

describe("dg epic close は、dg の作った base に統合していない変更があれば拒む（EP-4）", () => {
  it("force を付けても拒む。統合の後に base のブランチを消してあれば閉じる。再開して閉じ直すときも、そのときの base で確かめる", async () => {
    const f = await initializedFixture();
    const ctx = await reopenInitialized(f);
    await epicWithCreatedBase(ctx);
    await pushFileOn(f, "feature/x", "a.txt", "feature\n");

    for (const input of [{ epic: "e1" }, { epic: "e1", force: true }]) {
      const refused = await rejected(runCommand(epicClose, ctx, input));
      expect(refused, JSON.stringify(input)).toMatchObject({
        code: "REJECTED",
        message:
          "e1 cannot be closed: feature/x, the base branch that dg created for Epic e1, has changes that main does not have (1 commits)",
      });
      expect(refused?.detail).toContain(
        "--promote-from feature/x --promote-to main --epic e1 --created-by human",
      );
    }
    expect(ctx.store.require("epic", "e1").data.status).toBe("open");

    // 統合の後に消した base：ブランチがないので、閉じる
    await git(f.cloneA, ["push", "-q", "origin", ":refs/heads/feature/x"]);
    expect(await readPromotion(ctx.repo, "feature/x", "main")).toEqual({ kind: "missing" });
    const closed = await runCommand(epicClose, ctx, { epic: "e1" });
    expect(closed.data.status).toBe("closed");
    expect(closed.warnings).toEqual([]);

    // 再開した後に base が戻って進んだ：閉じ直すときに、また拒む
    await runCommand(epicReopen, ctx, { epic: "e1" });
    await git(f.cloneA, ["push", "-q", "origin", "main:refs/heads/feature/x"]);
    await pushFileOn(f, "feature/x", "c.txt", "また\n");
    expect(await rejected(runCommand(epicClose, ctx, { epic: "e1" }))).toMatchObject({
      code: "REJECTED",
    });
  });

  it("人が用意した base（dg が作った記録がない）は、既定の base にない変更があっても拒まない", async () => {
    const f = await initializedFixture();
    const ctx = await reopenInitialized(f);
    // 先にリモートにある develop を Epic の base にする：claim は作らず、作った記録を書かない
    await git(f.cloneA, ["push", "-q", "origin", "main:refs/heads/develop"]);
    await runCommand(epicCreate, ctx, { title: "E" });
    await runCommand(epicUpdate, ctx, { epic: "e1", base: "develop" });
    await runCommand(ticketCreate, ctx, { title: "作業", epic: "e1" });
    const claimed = await runCommand(ticketClaim, ctx, { ticket: "t1", no_worktree: true });
    expect(claimed.data.base_created).toBeNull();
    await runCommand(ticketMove, ctx, { ticket: "t1", status: "done", override: "テスト" });
    await pushFileOn(f, "develop", "a.txt", "develop\n");
    const closed = await runCommand(epicClose, ctx, { epic: "e1" });
    expect(closed.data.status).toBe("closed");
    expect(closed.warnings).toEqual([]);
  });
});
