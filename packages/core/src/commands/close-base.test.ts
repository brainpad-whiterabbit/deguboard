// dg iteration close と dg epic close が、dg の作った base に統合していない変更があれば拒む経路の代表（EP-4・IT-6）を、
// git を通して確かめる。拒むかの組み合わせは close-base-judge.test.ts が網羅するので、ここは経路だけを通す：
// 変更がある・squash で統合済み・消したブランチ・届かないリモート・もう閉じた・人が用意した base・エージェントの承認つきの close・
// squash で統合した後に既定の base が同じ行を変えた base（統合した先端の記録を読む）・終わっていないチケットと一緒のとき・
// 統合 PR を読む順と読めない PR・閉じる途中で別の clone が base を書いたとき・base が変わり続けたとき。
// dg が作った base を外す・変える update（EP-6・IT-5）も、Epic と Iteration で 1 つずつ通す

import { readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { git, type Fixture } from "../../test/helpers/git-fixture.js";
import {
  cleanups,
  fakeGh,
  initializedBothFixture,
  initializedFixture,
  reopenInitialized,
  runCleanups,
} from "../../test/helpers/commands-context.js";
import { readPromotion } from "../git/promotion.js";
import { withWrite } from "../git/write.js";
import { closeGroupOf, judgeMergedBase, readBoardPromotion, withCloseBase } from "./close-base.js";
import { openContext } from "./context.js";
import { runCommand, type CommandContext } from "./define.js";
import { epicClose, epicCreate, epicReopen, epicUpdate } from "./epic.js";
import { iterationClose, iterationCreate, iterationUpdate } from "./iteration.js";
import { next, type NextStep } from "./next.js";
import { configSet } from "./config.js";
import { sync } from "./sync.js";
import { ticketClaim } from "./ticket-claim.js";
import { ticketCreate, ticketMove, ticketUpdate } from "./ticket.js";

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

describe("squash で統合した後に、既定の base が同じ行を変えた base（EP-4・IT-6）", () => {
  /** feature の a.txt を main へ squash で入れた後、main が同じ行を書き換える（リリースの CHANGELOG・版と同じ形）。今の先端どうしのマージは競合する */
  async function squashThenEditSameLines(f: Fixture) {
    await pushFileOn(f, "main", "a.txt", "feature\n");
    await pushFileOn(f, "main", "a.txt", "release\n");
  }
  const tipOf = async (f: Fixture, branch: string) => {
    await git(f.cloneA, ["fetch", "-q", "origin"]);
    return (await git(f.cloneA, ["rev-parse", `origin/${branch}`])).stdout.trim();
  };

  it("PR を使う形：終わった統合チケットの、統合する先へマージされた PR の先端が base の先端のままなら、dg next は勧めず、close は拒まない。PR を読めない間（PR と理由を出す）・別のブランチへマージされた PR・統合の後に base へ積んだコミットは、統合していない変更として勧めて拒む", async () => {
    const f = await initializedFixture();
    const ctx = await reopenInitialized(f);
    // PR のない偽の gh：本物の gh を呼ばない
    let restore = await fakeGh(f.root, {});
    cleanups.push(async () => restore());
    await iterationWithCreatedBase(ctx);
    await pushFileOn(f, "feature/s1", "a.txt", "feature\n");
    const head = await tipOf(f, "feature/s1");
    await runCommand(ticketCreate, ctx, {
      title: "Merge feature/s1 into main",
      promote_from: "feature/s1",
      promote_to: "main",
      iteration: "s1",
    });
    await runCommand(ticketUpdate, ctx, { ticket: "t2", pr: 300 });
    await runCommand(ticketMove, ctx, { ticket: "t2", status: "done", override: "テスト" });
    await squashThenEditSameLines(f);
    const pair = { from: "feature/s1", to: "main" };
    const asked = async () =>
      ((await runCommand(next, ctx, { ticket: "t1" })).data as NextStep).ask_human;

    const unmerged = { kind: "read", commits: 1, changes: true, promoted: false };
    const refusal = async () => rejected(runCommand(iterationClose, ctx, { iteration: "s1" }));
    /** マージされた PR #300（先端は feature/s1 の先端）が、base へ入った形の gh */
    const mergedInto = async (base: string) => {
      restore();
      restore = await fakeGh(f.root, {
        "300": JSON.stringify({
          number: 300,
          state: "MERGED",
          isDraft: false,
          mergeable: "UNKNOWN",
          headRefOid: head,
          baseRefName: base,
        }),
      });
    };

    // PR を読めない（gh が見つけない）：統合した先端の事実がないので、今の先端どうしの比べ（競合）で決め、読めなかった
    // PR と理由を残す。勧めの文と拒む文が、同じ PR と理由を出す
    const unread =
      "dg could not read pull request #300 of the done promote ticket t2 (gh did not find the pull request), so it could not tell whether that merge already covered the current tip of feature/s1";
    expect(await readBoardPromotion(ctx, pair)).toEqual({
      ...unmerged,
      unread: [
        {
          source: "pull request #300 of the done promote ticket t2",
          reason: "gh did not find the pull request",
        },
      ],
    });
    expect(await asked()).toContain(unread);
    const unreadable = await refusal();
    expect(unreadable).toMatchObject({
      code: "REJECTED",
      message: `s1 cannot be closed: feature/s1, the base branch that dg created for Iteration s1, has changes that main does not have (1 commits). ${unread}`,
    });
    expect(unreadable?.detail).toMatch(/^If that pull request already merged feature\/s1, /);

    // マージされた PR #300 の向き先が統合する先（main）でない：別のブランチへ入れた PR は統合済みと読まない。
    // PR は読めているので、読めなかったとは言わずに、勧めて拒む
    await mergedInto("develop");
    expect(await readBoardPromotion(ctx, pair)).toEqual(unmerged);
    expect(await asked()).toContain("feature/s1 has changes that main does not have (1 commits");
    expect(await refusal()).toMatchObject({
      code: "REJECTED",
      message:
        "s1 cannot be closed: feature/s1, the base branch that dg created for Iteration s1, has changes that main does not have (1 commits)",
    });

    // main へマージされた PR #300 の先端が feature/s1 の先端のまま：統合済みと読む。勧めも拒否もしない
    await mergedInto("main");
    expect(await readBoardPromotion(ctx, pair)).toMatchObject({ changes: true, promoted: true });
    expect(await asked()).toBeNull();

    // 統合の後に feature/s1 へ積んだコミット：PR の先端に含まれないので、統合していない変更。勧めて、拒む
    await pushFileOn(f, "feature/s1", "b.txt", "後から\n");
    expect(await readBoardPromotion(ctx, pair)).toMatchObject({ commits: 2, promoted: false });
    expect(await asked()).toContain("feature/s1 has changes that main does not have (2 commits");
    expect(await rejected(runCommand(iterationClose, ctx, { iteration: "s1" }))).toMatchObject({
      code: "REJECTED",
      message: expect.stringContaining("has changes that main does not have (2 commits)"),
    });
  });

  it("PR を使わない形：dg merge が終わった統合チケットに記録した先端（merged.head）が base の先端のままなら、close は拒まずに閉じる", async () => {
    const f = await initializedFixture();
    await runCommand(configSet, await reopenInitialized(f), {
      key: "review.mode",
      value: "local",
    });
    const ctx = await reopenInitialized(f);
    await epicWithCreatedBase(ctx);
    await pushFileOn(f, "feature/x", "a.txt", "feature\n");
    const head = await tipOf(f, "feature/x");
    await runCommand(ticketCreate, ctx, {
      title: "Merge feature/x into main",
      promote_from: "feature/x",
      promote_to: "main",
      epic: "e1",
    });
    await squashThenEditSameLines(f);
    // 記録の前（終わっていない統合チケット）：拒んで、そのチケットを進める手順を返す
    expect((await rejected(runCommand(epicClose, ctx, { epic: "e1" })))?.detail).toContain(
      "advance the promote ticket t2 to done",
    );
    // dg merge の記録と、照合が done にした後の形を、dg の書き込みとして直に書く
    const merged = { commit: await tipOf(f, "main"), head, at: "2026-12-16T00:00:00Z", by: "eiki" };
    await withWrite(ctx, () => ctx.store.update("ticket", "t2", { status: "done", merged }), {
      message: "統合の記録を書く",
    });
    const closed = await runCommand(epicClose, ctx, { epic: "e1" });
    expect(closed.data.status).toBe("closed");
    expect(closed.warnings).toEqual([]);
  });
});

describe("終わった統合チケットの PR の読み方（EP-4・IT-6）", () => {
  it("新しい統合の PR から読み、統合した先端が合えばそこで止めて、古い統合の PR を読まない。合わなければ古い PR も読み、gh が失敗した PR と理由を残す", async () => {
    const f = await initializedFixture();
    const ctx = await reopenInitialized(f);
    const restore = await fakeGh(f.root, {});
    cleanups.push(async () => restore());
    await iterationWithCreatedBase(ctx);
    await pushFileOn(f, "feature/s1", "a.txt", "feature\n");
    await git(f.cloneA, ["fetch", "-q", "origin"]);
    const head = (await git(f.cloneA, ["rev-parse", "origin/feature/s1"])).stdout.trim();
    // 同じ組の終わった統合チケットが 2 枚：t2（PR #300。古い）と t3（PR #301。新しい）
    for (const pr of [300, 301]) {
      const made = await runCommand(ticketCreate, ctx, {
        title: "Merge feature/s1 into main",
        promote_from: "feature/s1",
        promote_to: "main",
        iteration: "s1",
      });
      await runCommand(ticketUpdate, ctx, { ticket: made.data.id, pr });
      await runCommand(ticketMove, ctx, {
        ticket: made.data.id,
        status: "done",
        override: "テスト",
      });
    }
    // main が同じ行を別の中身にした：今の先端どうしのマージは競合する（変更があると読む）
    await pushFileOn(f, "main", "a.txt", "release\n");
    // 読んだ PR の番号を記録する偽の gh。#301 はマージされた PR（先端は merged）、ほかは gh の失敗
    const log = path.join(f.root, "gh-calls.log");
    const ghReading = (merged: string) =>
      writeFile(
        path.join(f.root, "fake-bin", "gh"),
        [
          "#!/bin/sh",
          'case "$1" in --version) echo "gh version 0 (fake)"; exit 0;; esac',
          `echo "$3" >> '${log}'`,
          'case "$3" in',
          `  301) echo '${JSON.stringify({ number: 301, state: "MERGED", headRefOid: merged, baseRefName: "main" })}';;`,
          '  *) echo "HTTP 502: Bad Gateway" >&2; exit 1;;',
          "esac",
          "",
        ].join("\n"),
        { mode: 0o755 },
      );
    const calls = async () => {
      const read = (await readFile(log, "utf8").catch(() => "")).split("\n").filter(Boolean);
      await rm(log, { force: true });
      return read;
    };
    const pair = { from: "feature/s1", to: "main" };

    // 新しい統合（#301）の先端が feature/s1 の先端：そこで止め、古い #300 は読まない
    await ghReading(head);
    expect(await readBoardPromotion(ctx, pair)).toMatchObject({ changes: true, promoted: true });
    expect(await calls()).toEqual(["301"]);

    // #301 の先端が合わない：古い #300 も読む。gh が失敗したので、その PR と理由を残す
    await ghReading("0".repeat(40));
    expect(await readBoardPromotion(ctx, pair)).toEqual({
      kind: "read",
      commits: 1,
      changes: true,
      promoted: false,
      unread: [
        {
          source: "pull request #300 of the done promote ticket t2",
          reason: "Cannot read the PR with gh (HTTP 502: Bad Gateway)",
        },
      ],
    });
    expect(await calls()).toEqual(["301", "300"]);
  });
});

describe("閉じる途中で、別の clone が dg の作った base を書いたとき（EP-4・IT-6）", () => {
  /**
   * 閉じる側（b）が索引を読んだ後に、別の clone（a）がまとまりに base を書き、claim に作らせ、統合していないコミットを積む。
   * b は base のない索引で書き込みの前の事実を読む（比べる組がないので読まない）。commit.mode each の書き込みは、中で
   * リモートを取り込んで索引を読み直すので、そこで初めて base を見る
   */
  async function baseWrittenElsewhere(kind: "epic" | "iteration") {
    const f = await initializedBothFixture();
    await runCommand(configSet, await reopenInitialized(f), { key: "commit.mode", value: "each" });
    const a = await reopenInitialized(f);
    const id = kind === "epic" ? "e1" : "s1";
    const base = kind === "epic" ? "feature/x" : "feature/s1";
    if (kind === "epic") await runCommand(epicCreate, a, { title: "E" });
    else await runCommand(iterationCreate, a, { name: "S1" });
    await runCommand(ticketCreate, a, { title: "作業", [kind]: id });
    // b はここで索引を読む：まとまりに base はまだない
    await runCommand(sync, await reopenInitialized(f, { cwd: f.cloneB }), {});
    const b = await reopenInitialized(f, { cwd: f.cloneB });
    expect(b.store.config.commit.mode).toBe("each");
    expect(b.store.require(kind, id).data.base).toBeUndefined();
    if (kind === "epic") await runCommand(epicUpdate, a, { epic: id, base });
    else await runCommand(iterationUpdate, a, { iteration: id, base });
    const claimed = await runCommand(ticketClaim, a, { ticket: "t1", no_worktree: true });
    expect(claimed.data.base_created).toBe(base);
    await runCommand(ticketMove, a, { ticket: "t1", status: "done", override: "テスト" });
    await pushFileOn(f, base, "a.txt", "feature\n");
    expect(b.store.require(kind, id).data.base).toBeUndefined();
    return { f, b, id, base };
  }

  it("dg iteration close は、書き込みの中で取り込んだ base を見て、base の事実を読み直して拒む。何も書かない", async () => {
    const { f, b, id, base } = await baseWrittenElsewhere("iteration");
    expect(await rejected(runCommand(iterationClose, b, { iteration: id }))).toMatchObject({
      code: "REJECTED",
      message: `${id} cannot be closed: ${base}, the base branch that dg created for Iteration ${id}, has changes that main does not have (1 commits)`,
    });
    const fresh = await reopenInitialized(f, { cwd: f.cloneB });
    expect(fresh.store.require("iteration", id).data).toMatchObject({ status: "active", base });
    expect((await git(f.cloneB, ["status", "--porcelain"])).stdout).toBe("");
  });

  it("dg epic close も、同じに読み直して拒む。統合した後（既定の base に同じ中身が入った）は、読み直して閉じる", async () => {
    const { f, b, id, base } = await baseWrittenElsewhere("epic");
    expect(await rejected(runCommand(epicClose, b, { epic: id }))).toMatchObject({
      code: "REJECTED",
      message: `${id} cannot be closed: ${base}, the base branch that dg created for Epic ${id}, has changes that main does not have (1 commits)`,
    });
    expect(b.store.require("epic", id).data).toMatchObject({ status: "open", base });
    await pushFileOn(f, "main", "a.txt", "feature\n");
    const closed = await runCommand(epicClose, b, { epic: id });
    expect(closed.data.status).toBe("closed");
    expect(closed.warnings).toEqual([]);
  });

  it("base が読むたびに変わり続けても、読み直しは 2 回で止まり、最後の回は書き込みの中で読んだ今の base で決める。抜けた回の警告も結果に残る", async () => {
    const f = await initializedFixture();
    const ctx = await reopenInitialized(f);
    await runCommand(epicCreate, ctx, { title: "E" });
    // 最後の回の base だけに、統合していない変更を置く（ほかの base はリモートにない）
    await git(f.cloneA, ["push", "-q", "origin", "main:refs/heads/feature/3"]);
    await pushFileOn(f, "feature/3", "a.txt", "feature\n");
    const group = () => closeGroupOf("epic", ctx.store.require("epic", "e1").data);

    const inLocks: boolean[] = [];
    const result = await withCloseBase(ctx, group, async (before, inLock) => {
      inLocks.push(inLock);
      const round = inLocks.length;
      if (round > 5) throw new Error("読み直しが上限で止まらない");
      // 外で読んだ後、書き込みの前に base が変わる。まとめ待ちで書くので、次の書き込みが回ごとに警告を 1 つ出す
      const branch = `feature/${round}`;
      const base_created = { branch, at: "2026-12-16T00:00:00Z", by: "eiki", ticket: "t1" };
      await withWrite(ctx, () => ctx.store.update("epic", "e1", { base: branch, base_created }), {
        message: "base を変える",
      });
      return withWrite(ctx, () => judgeMergedBase(ctx, group(), before, inLock), {
        message: "閉じる",
        immediate: true,
      });
    });

    expect(inLocks).toEqual([false, false, true]);
    expect(result.value).toMatchObject({
      kind: "refuse",
      message: expect.stringContaining("e1 cannot be closed: feature/3,"),
    });
    expect(result.write.warnings).toEqual(Array(3).fill("Committed the pending changes first"));
  });
});

describe("終わっていないチケットと、統合していない base が両方あるときの close（EP-4・IT-6）", () => {
  it("dg epic close は、force がなければ終わっていないチケットを理由に拒み（base の統合を先に言わない）、force があれば base を理由に拒んで、そのチケットを統合の前に終えるか移すよう言う", async () => {
    const f = await initializedFixture();
    const ctx = await reopenInitialized(f);
    await epicWithCreatedBase(ctx);
    await pushFileOn(f, "feature/x", "a.txt", "feature\n");
    await runCommand(ticketCreate, ctx, { title: "残りの作業", epic: "e1" });

    const plain = await rejected(runCommand(epicClose, ctx, { epic: "e1" }));
    expect(plain).toMatchObject({
      code: "REJECTED",
      message: "t2 not finished. To close it anyway, add force",
    });
    const forced = await rejected(runCommand(epicClose, ctx, { epic: "e1", force: true }));
    expect(forced).toMatchObject({
      code: "REJECTED",
      message:
        "e1 cannot be closed: feature/x, the base branch that dg created for Epic e1, has changes that main does not have (1 commits), and t2 not finished",
    });
    expect(forced?.detail).toMatch(/^t2 of Epic e1 not finished: finish them, or have a person/);
    expect(ctx.store.require("epic", "e1").data.status).toBe("open");
  });

  it("dg iteration close は、base を理由に拒む文で、終わっていないチケット（リリースのチケットと統合チケットを除く）を名指しする。dg next の勧めが待つチケットと同じ", async () => {
    const f = await initializedFixture();
    const ctx = await reopenInitialized(f);
    await iterationWithCreatedBase(ctx);
    await pushFileOn(f, "feature/s1", "a.txt", "feature\n");
    await runCommand(ticketCreate, ctx, { title: "残りの作業", iteration: "s1" });
    await runCommand(ticketCreate, ctx, {
      title: "リリース",
      iteration: "s1",
      labels: ["release-s1"],
    });
    await runCommand(ticketCreate, ctx, {
      title: "Merge feature/s1 into main",
      promote_from: "feature/s1",
      promote_to: "main",
      iteration: "s1",
    });

    const refused = await rejected(runCommand(iterationClose, ctx, { iteration: "s1" }));
    expect(refused).toMatchObject({
      code: "REJECTED",
      message: expect.stringContaining("(1 commits), and t2 not finished"),
    });
    expect(refused?.detail).toMatch(/^t2 of Iteration s1 not finished: /);
    expect(refused?.detail).toContain("Then: Merge it first: advance the promote ticket t4");
    // 終わっていないチケットがある間は、dg next も勧めない（同じチケットを待つ）
    expect(((await runCommand(next, ctx, { ticket: "t1" })).data as NextStep).ask_human).toBeNull();
    expect(ctx.store.require("iteration", "s1").data.status).toBe("active");
  });
});

describe("dg が作った base を外す・変える update は、エージェントには人の承認を求め、通れば警告する（EP-6・IT-5）", () => {
  const subjectOf = async (ctx: CommandContext) =>
    (await git(ctx.repo.dataDir, ["log", "-1", "--format=%s"])).stdout.trim();
  const agentOf = async (f: Fixture, human: CommandContext): Promise<CommandContext> => {
    const opened = await openContext({ cwd: f.cloneA, actor: { kind: "agent", user: "claude" } });
    return { ...human, actor: opened.actor };
  };

  it("dg epic update：エージェントは承認なしでも --auto でも拒まれて何も書かない。承認があれば外れて、承認者をコミットに残し、残りうるブランチを警告する。base に触れない編集・同じ値・外した後に元へ戻すのは聞かない", async () => {
    const f = await initializedFixture();
    const human = await reopenInitialized(f);
    await epicWithCreatedBase(human);
    const agent = await agentOf(f, human);
    const baseOf = () => human.store.require("epic", "e1").data.base;

    const refused = await rejected(
      runCommand(epicUpdate, agent, { epic: "e1", title: "新しい題", base: null }),
    );
    expect(refused).toMatchObject({
      code: "TRANSITION_REJECTED",
      message:
        "dg asks for a person's approval for removing the base of e1 (feature/x, the branch that dg created for Epic e1) (fixed in Core, drop_created_base: always_ask)",
    });
    expect(refused?.detail).toContain("--approved-by human");
    expect(refused?.detail).toContain("--promote-from feature/x --promote-to main --epic e1");
    const auto = await rejected(
      runCommand(epicUpdate, agent, { epic: "e1", base: null, auto: true }),
    );
    expect(auto).toMatchObject({ code: "TRANSITION_REJECTED" });
    expect(auto?.detail).toContain("--auto never skips this approval");
    expect(auto?.detail).toContain("--promote-from feature/x");
    expect(human.store.require("epic", "e1").data).toMatchObject({ title: "E", base: "feature/x" });

    for (const input of [{ title: "E2" }, { base: "feature/x" }])
      expect((await runCommand(epicUpdate, agent, { epic: "e1", ...input })).warnings).toEqual([]);

    const removed = await runCommand(epicUpdate, agent, {
      epic: "e1",
      base: null,
      approved_by: "human",
    });
    expect(baseOf()).toBeUndefined();
    // 承認者を残すコミットはまとめ待ちにしないので、先にまとめ待ちの変更をコミットした知らせが付く
    expect(removed.warnings).toEqual([
      "Committed the pending changes first",
      expect.stringContaining(
        "feature/x, the branch that dg created for Epic e1, is no longer the base of e1. It may have changes that are not yet in main",
      ),
    ]);
    expect(await subjectOf(human)).toBe("Update e1: E2 (approved by claude)");

    const back = await runCommand(epicUpdate, agent, { epic: "e1", base: "feature/x" });
    expect(back.warnings).toEqual([]);
    expect(baseOf()).toBe("feature/x");
    // 何も判定しない update の --auto は、ほかのコマンドと同じに拒む
    expect(
      await rejected(runCommand(epicUpdate, agent, { epic: "e1", title: "E3", auto: true })),
    ).toMatchObject({
      code: "TRANSITION_REJECTED",
      message: expect.stringContaining("this update of e1 asks for no approval"),
    });
  });

  it("dg iteration update：エージェントが別の base に変えるのは拒まれ、人は聞かれずに変えられて、残りうるブランチを警告する。変えた後の base は dg の作ったものでないので、エージェントも変えられる", async () => {
    const f = await initializedFixture();
    const human = await reopenInitialized(f);
    await iterationWithCreatedBase(human);
    const agent = await agentOf(f, human);
    const change = { iteration: "s1", base: "release/1.x" };

    expect(await rejected(runCommand(iterationUpdate, agent, change))).toMatchObject({
      code: "TRANSITION_REJECTED",
      message:
        "dg asks for a person's approval for changing the base of s1 from feature/s1 (the branch that dg created for Iteration s1) to release/1.x (fixed in Core, drop_created_base: always_ask)",
    });
    expect(human.store.require("iteration", "s1").data.base).toBe("feature/s1");

    const changed = await runCommand(iterationUpdate, human, change);
    expect(changed.data.base).toBe("release/1.x");
    expect(changed.warnings).toEqual([
      expect.stringContaining(
        "feature/s1, the branch that dg created for Iteration s1, is no longer the base of s1",
      ),
    ]);
    const free = await runCommand(iterationUpdate, agent, { iteration: "s1", base: null });
    expect(free.data.base).toBeUndefined();
    expect(free.warnings).toEqual([]);
  });

  it("承認の要らない編集でも、エージェントの ID の --approved-by とエージェントの --override は、Epic も Iteration も書く前に拒む。人の承認者を付けた編集は通る", async () => {
    const f = await initializedFixture();
    const human = await reopenInitialized(f);
    await runCommand(epicCreate, human, { title: "E" });
    await runCommand(iterationCreate, human, { name: "S1" });
    const agent = await agentOf(f, human);
    const targets = [
      {
        update: (input: object) =>
          runCommand(epicUpdate, agent, { epic: "e1", title: "新", ...input }),
        current: (ctx: CommandContext) => ctx.store.require("epic", "e1").data.title,
        before: "E",
      },
      {
        update: (input: object) =>
          runCommand(iterationUpdate, agent, { iteration: "s1", name: "新", ...input }),
        current: (ctx: CommandContext) => ctx.store.require("iteration", "s1").data.name,
        before: "S1",
      },
    ];
    for (const { update, current, before } of targets) {
      expect(await rejected(update({ approved_by: "agent" }))).toMatchObject({
        code: "VALIDATION_FAILED",
        message: expect.stringContaining("claude/agent is an agent"),
      });
      expect(await rejected(update({ override: "急ぎ" }))).toMatchObject({
        code: "TRANSITION_REJECTED",
        message: "--override is for a person only, and an agent cannot use it",
      });
      // ファイルから読み直しても、変わっていない
      expect(current(await reopenInitialized(f))).toBe(before);

      await update({ approved_by: "human" });
      expect(current(await reopenInitialized(f))).toBe("新");
      expect(await subjectOf(human)).toContain("(approved by claude)");
    }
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
