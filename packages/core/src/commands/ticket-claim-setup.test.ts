// claim に付く準備（Iteration への追加と開始・リモートにない Epic と Iteration の base の作成・作業ブランチの worktree の作成）と、作業中のチケットの Iteration を active に保つ規則の
// 経路の代表（claim・ticket move・done / abandoned からの戻し・iteration add と ticket update --iteration・照合。IT-4）を、bare リモート付きの一時リポジトリで確かめる（ST-3）

import { existsSync } from "node:fs";
import { mkdir, realpath, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { git, type Fixture } from "../../test/helpers/git-fixture.js";
import { recordBaseline } from "../git/outside.js";
import { runGit } from "../git/run.js";
import { toIsoDateTime } from "../model/common.js";
import {
  initializedFixture,
  reopenInitialized,
  runCleanups,
} from "../../test/helpers/commands-context.js";
import { iterationTargetFor } from "./claim-setup.js";
import { openContext } from "./context.js";
import { runCommand, type CommandContext } from "./define.js";
import { epicClose, epicCreate, epicShow, epicUpdate } from "./epic.js";
import {
  iterationAdd,
  iterationClose,
  iterationCreate,
  iterationShow,
  iterationStart,
  iterationUpdate,
} from "./iteration.js";
import { next, type NextStep } from "./next.js";
import { planCreate } from "./plan.js";
import { configSet } from "./config.js";
import { sync } from "./sync.js";
import { ticketClaim, ticketUnclaim } from "./ticket-claim.js";
import { ticketCreate, ticketMove, ticketShow, ticketUpdate } from "./ticket.js";

afterEach(runCleanups);

const NOW = new Date("2026-11-09T03:00:00Z");

describe("承認待ちの Plan に入ったチケットの claim（PL-5）", () => {
  it("承認待ちの Plan に入った todo の claim は成功し、承認を待つよう警告する。Plan の外のチケットは警告しない", async () => {
    const f = await initializedFixture();
    const human = await reopenInitialized(f, { now: () => NOW });
    await runCommand(ticketCreate, human, { title: "A" });
    await runCommand(ticketCreate, human, { title: "B" });
    await runCommand(planCreate, human, { tickets: ["t1"] });
    const inPlan = await runCommand(ticketClaim, human, { ticket: "t1", no_worktree: true });
    expect(inPlan.data).toMatchObject({ status: "in_progress" });
    expect(inPlan.warnings).toContain(
      "t1 is in Plan p1, which is awaiting approval. Ask a person to approve it before starting, as dg next says (wait_human)",
    );
    const outside = await runCommand(ticketClaim, human, { ticket: "t2", no_worktree: true });
    expect(outside.data).toMatchObject({ status: "in_progress" });
    expect(outside.warnings.join("\n")).not.toContain("awaiting approval");
  });
});

/** require_iteration を true にした文脈（config を読み直すため開き直す） */
async function requiringIteration(f: Fixture): Promise<CommandContext> {
  const ctx = await reopenInitialized(f, { now: () => NOW });
  await runCommand(configSet, ctx, { key: "lint.require_iteration", value: "true" });
  return reopenInitialized(f, { now: () => NOW });
}

/** git の標準出力（前後の空白を除く） */
const out = async (dir: string, args: string[]) => (await git(dir, args)).stdout.trim();

const iterationOf = async (ctx: CommandContext, id: string) =>
  (await runCommand(ticketShow, ctx, { ticket: id })).data.iteration;

describe("claim の Iteration の準備", () => {
  it("require_iteration が true なら、Iteration の空いたチケットを active の Iteration に入れる", async () => {
    const f = await initializedFixture();
    const ctx = await requiringIteration(f);
    await runCommand(iterationCreate, ctx, { name: "S1" });
    await runCommand(iterationCreate, ctx, { name: "S2" });
    await runCommand(iterationStart, ctx, { iteration: "s1" });
    await runCommand(ticketCreate, ctx, { title: "A" });
    const claimed = await runCommand(ticketClaim, ctx, { ticket: "t1", no_worktree: true });
    // planned（s2）より active（s1）を選ぶ
    expect(claimed.data.iteration).toBe("s1");
    expect(claimed.warnings).toContain("Added t1 to s1");
    // claim と同じ書き込みで push され、別の clone からも見える
    const other = await openContext({
      cwd: f.cloneB,
      initialize: {},
      actor: { kind: "human", user: "b" },
    });
    expect(await iterationOf(other, "t1")).toBe("s1");
  });

  it("active がなく planned が 1 つなら、そこに入れて開始する。started_at だけを書き、予定の日付は書かない（IT-1）", async () => {
    const f = await initializedFixture();
    const ctx = await requiringIteration(f);
    await runCommand(iterationCreate, ctx, { name: "S1" });
    await runCommand(ticketCreate, ctx, { title: "A" });
    const claimed = await runCommand(ticketClaim, ctx, { ticket: "t1", no_worktree: true });
    expect(claimed.data.iteration).toBe("s1");
    expect(claimed.warnings).toEqual(
      expect.arrayContaining(["Added t1 to s1", "Started s1 (active)"]),
    );
    const s1 = (await runCommand(iterationShow, ctx, { iteration: "s1" })).data;
    expect(s1).toMatchObject({ status: "active", started_at: "2026-11-09T03:00:00Z" });
    expect(s1).not.toHaveProperty("start");
    expect(s1).not.toHaveProperty("end");
    // 規則だけの確かめ：閉じたものは数えず、残る planned が 1 つならそれ。active があればそれ
    const doc = (id: string, data: object) => ({ id, data }) as never;
    expect(
      iterationTargetFor([doc("s9", { status: "planned" }), doc("s2", { status: "closed" })]),
    ).toMatchObject({ target: { id: "s9" } });
    expect(
      iterationTargetFor([doc("s9", { status: "planned" }), doc("s1", { status: "active" })]),
    ).toMatchObject({ target: { id: "s1" } });
  });

  it("active がなく planned が複数なら、どれにも入れず開始もせず、warnings で入れる先を人に頼む", async () => {
    const f = await initializedFixture();
    const ctx = await requiringIteration(f);
    await runCommand(iterationCreate, ctx, { name: "S1" });
    await runCommand(iterationCreate, ctx, { name: "S2" });
    await runCommand(ticketCreate, ctx, { title: "A" });
    const claimed = await runCommand(ticketClaim, ctx, { ticket: "t1", no_worktree: true });
    expect(claimed.data).toMatchObject({ status: "in_progress" });
    expect(claimed.data.iteration).toBeUndefined();
    expect(claimed.warnings.join("\n")).toContain(
      "There is no active Iteration, and 2 are planned (s1, s2), so t1 was not added to any. Ask the human which Iteration to add it to",
    );
    for (const id of ["s1", "s2"])
      expect((await runCommand(iterationShow, ctx, { iteration: id })).data.status).toBe("planned");
  });

  it("入れ先がなければ Iteration は空のまま claim し、warnings で人に頼むよう伝える。require_iteration が false なら入れない", async () => {
    const f = await initializedFixture();
    const ctx = await requiringIteration(f);
    await runCommand(ticketCreate, ctx, { title: "A" });
    const claimed = await runCommand(ticketClaim, ctx, { ticket: "t1", no_worktree: true });
    expect(claimed.data).toMatchObject({ status: "in_progress" });
    expect(claimed.data.iteration).toBeUndefined();
    expect(claimed.warnings.join("\n")).toContain(
      "There is no Iteration (active or planned) to add t1 to",
    );

    const g = await initializedFixture();
    const plain = await reopenInitialized(g, { now: () => NOW });
    await runCommand(iterationCreate, plain, { name: "S1" });
    await runCommand(ticketCreate, plain, { title: "B" });
    const free = await runCommand(ticketClaim, plain, { ticket: "t1", no_worktree: true });
    expect(free.data.iteration).toBeUndefined();
    expect((await runCommand(iterationShow, plain, { iteration: "s1" })).data.status).toBe(
      "planned",
    );
  });

  it("チケットの Iteration が planned なら開始し、ほかに active があれば claim を拒否する（--without-branch も、--override でも）", async () => {
    const f = await initializedFixture();
    const ctx = await reopenInitialized(f, { now: () => NOW });
    await runCommand(iterationCreate, ctx, { name: "S1" });
    await runCommand(iterationCreate, ctx, { name: "S2" });
    await runCommand(ticketCreate, ctx, { title: "A", iteration: "s1" });
    await runCommand(ticketCreate, ctx, { title: "B", iteration: "s2" });
    const first = await runCommand(ticketClaim, ctx, { ticket: "t1", no_worktree: true });
    expect(first.warnings).toContain("Started s1 (active)");
    expect((await runCommand(iterationShow, ctx, { iteration: "s1" })).data.status).toBe("active");
    // 出口の 2 つ（チケットを active に移す・今の active を閉じる）を案内して拒否する。組み合わせは work-iteration-judge.test.ts
    for (const extra of [
      { no_worktree: true },
      { without_branch: true },
      { no_worktree: true, override: "急ぎ" },
    ]) {
      const error = await runCommand(ticketClaim, ctx, { ticket: "t2", ...extra }).catch(
        (e: unknown) => e,
      );
      expect(error).toMatchObject({ code: "REJECTED" });
      expect((error as Error).message).toContain("t2 is in s2 (planned, and s1 is active)");
      expect((error as Error).message).toContain("move t2 into s1 (dg iteration add s1 t2)");
      expect((error as Error).message).toContain("close s1 (dg iteration close s1)");
    }
    // 拒否した claim は何も書かない
    expect((await runCommand(ticketShow, ctx, { ticket: "t2" })).data).toMatchObject({
      status: "todo",
      iteration: "s2",
    });
    expect((await runCommand(iterationShow, ctx, { iteration: "s2" })).data.status).toBe("planned");
    // 出口：チケットを active の Iteration に移せば claim できる
    await runCommand(iterationAdd, ctx, { iteration: "s1", tickets: ["t2"] });
    const moved = await runCommand(ticketClaim, ctx, { ticket: "t2", no_worktree: true });
    expect(moved.data).toMatchObject({ status: "in_progress", iteration: "s1" });
  });

  it("ticket move で todo から前へ進めるとき、planned の Iteration を開始して別の clone からも見え、ほかに active があれば拒否する", async () => {
    const f = await initializedFixture();
    const ctx = await reopenInitialized(f, { now: () => NOW });
    await runCommand(iterationCreate, ctx, { name: "S1" });
    await runCommand(iterationCreate, ctx, { name: "S2" });
    await runCommand(ticketCreate, ctx, { title: "A", iteration: "s1" });
    await runCommand(ticketCreate, ctx, { title: "B", iteration: "s2" });
    const first = await runCommand(ticketMove, ctx, { ticket: "t1", status: "in_progress" });
    expect(first.data.status).toBe("in_progress");
    expect(first.warnings).toContain("Started s1 (active)");
    // 開始は iteration start と同じく即座に push する（active を 1 つに保つ排他）
    expect(first.write).toMatchObject({ committed: true, pushed: true });
    const other = await openContext({
      cwd: f.cloneB,
      initialize: {},
      actor: { kind: "human", user: "b" },
    });
    expect((await runCommand(iterationShow, other, { iteration: "s1" })).data).toMatchObject({
      status: "active",
      started_at: "2026-11-09T03:00:00Z",
    });
    for (const status of ["in_progress", "review"] as const) {
      const error = await runCommand(ticketMove, ctx, {
        ticket: "t2",
        status,
        override: "急ぎ",
      }).catch((e: unknown) => e);
      expect(error).toMatchObject({ code: "REJECTED" });
      expect((error as Error).message).toContain("t2 is in s2 (planned, and s1 is active)");
    }
    expect((await runCommand(ticketShow, ctx, { ticket: "t2" })).data.status).toBe("todo");
    expect((await runCommand(iterationShow, ctx, { iteration: "s2" })).data.status).toBe("planned");
  });

  it("require_iteration が true なら、ticket move で todo から進める Iteration のないチケットを claim と同じ入れ先に入れ、planned を開始して即座に push する", async () => {
    const f = await initializedFixture();
    const ctx = await requiringIteration(f);
    await runCommand(iterationCreate, ctx, { name: "S1" });
    await runCommand(ticketCreate, ctx, { title: "A" });
    await runCommand(ticketCreate, ctx, { title: "B" });
    // active がなく planned が 1 つ：入れて開始する
    const first = await runCommand(ticketMove, ctx, { ticket: "t1", status: "in_progress" });
    expect(first.data).toMatchObject({ status: "in_progress", iteration: "s1" });
    expect(first.warnings).toEqual(
      expect.arrayContaining(["Added t1 to s1", "Started s1 (active)"]),
    );
    expect(first.write).toMatchObject({ committed: true, pushed: true });
    // active があれば、それに入れる（開始はない）。review への前進も同じ。開始のない追加も即座に push する
    await runCommand(iterationCreate, ctx, { name: "S2" });
    const second = await runCommand(ticketMove, ctx, { ticket: "t2", status: "review" });
    expect(second.data).toMatchObject({ status: "review", iteration: "s1" });
    expect(second.warnings).toContain("Added t2 to s1");
    expect(second.write).toMatchObject({ committed: true, pushed: true });
    const other = await openContext({
      cwd: f.cloneB,
      initialize: {},
      actor: { kind: "human", user: "b" },
    });
    expect(await iterationOf(other, "t1")).toBe("s1");
    expect(await iterationOf(other, "t2")).toBe("s1");
    expect((await runCommand(iterationShow, other, { iteration: "s1" })).data.status).toBe(
      "active",
    );
  });

  it("ticket move で入れ先が決まらなければ Iteration に入れずに進め、claim と同じ warnings で頼む。require_iteration が false・done からの戻しは入れない", async () => {
    const f = await initializedFixture();
    const ctx = await requiringIteration(f);
    await runCommand(ticketCreate, ctx, { title: "A" });
    await runCommand(ticketCreate, ctx, { title: "B" });
    const none = await runCommand(ticketMove, ctx, { ticket: "t1", status: "in_progress" });
    expect(none.data.status).toBe("in_progress");
    expect(none.data.iteration).toBeUndefined();
    expect(none.warnings.join("\n")).toContain(
      "There is no Iteration (active or planned) to add t1 to",
    );
    await runCommand(iterationCreate, ctx, { name: "S1" });
    await runCommand(iterationCreate, ctx, { name: "S2" });
    const several = await runCommand(ticketMove, ctx, { ticket: "t2", status: "review" });
    expect(several.data.status).toBe("review");
    expect(several.data.iteration).toBeUndefined();
    expect(several.warnings.join("\n")).toContain(
      "There is no active Iteration, and 2 are planned (s1, s2), so t2 was not added to any",
    );
    for (const id of ["s1", "s2"])
      expect((await runCommand(iterationShow, ctx, { iteration: id })).data.status).toBe("planned");
    // done から作業中への戻しは、入れ先があっても入れない
    await runCommand(iterationStart, ctx, { iteration: "s1" });
    await runCommand(ticketMove, ctx, { ticket: "t1", status: "done", override: "テスト" });
    const back = await runCommand(ticketMove, ctx, { ticket: "t1", status: "in_progress" });
    expect(back.data.iteration).toBeUndefined();
    expect(back.warnings.join("\n")).not.toContain("Added");
    // abandoned から作業中への戻しも入れない
    await runCommand(ticketMove, ctx, { ticket: "t2", status: "abandoned", override: "テスト" });
    const revived = await runCommand(ticketMove, ctx, { ticket: "t2", status: "in_progress" });
    expect(revived.data.status).toBe("in_progress");
    expect(revived.data.iteration).toBeUndefined();
    expect(revived.warnings.join("\n")).not.toContain("Added");

    const g = await initializedFixture();
    const plain = await reopenInitialized(g, { now: () => NOW });
    await runCommand(iterationCreate, plain, { name: "S1" });
    await runCommand(ticketCreate, plain, { title: "C" });
    const free = await runCommand(ticketMove, plain, { ticket: "t1", status: "in_progress" });
    expect(free.data.iteration).toBeUndefined();
    expect((await runCommand(iterationShow, plain, { iteration: "s1" })).data.status).toBe(
      "planned",
    );
  });

  it("ticket move の前にほかの active が別の clone で閉じられていても、開始は排他の書き込みで行い、同時の start に負けたら判定し直して拒否する", async () => {
    const f = await initializedFixture();
    // commit.mode each：排他でない書き込みも取り込むので、手元の索引の見込み（拒否）と取り込んだ後の判定（開始）が食い違う
    await runCommand(configSet, await reopenInitialized(f, { now: () => NOW }), {
      key: "commit.mode",
      value: "each",
    });
    const a = await reopenInitialized(f, { now: () => NOW });
    for (const name of ["S1", "S2", "S3"]) await runCommand(iterationCreate, a, { name });
    await runCommand(ticketCreate, a, { title: "A", iteration: "s2" });
    await runCommand(iterationStart, a, { iteration: "s1" });
    // b の手元の索引では s1 が active。この後に a が s1 を閉じる
    const hooks = {
      beforePush: async () => {
        hooks.beforePush = async () => {};
        // b が s2 の開始を push する直前に、a が s3 を開始して push する
        await runCommand(iterationStart, a, { iteration: "s3" });
      },
    };
    const b = await openContext({
      cwd: f.cloneB,
      initialize: {},
      actor: { kind: "human", user: "b" },
      now: () => NOW,
      hooks,
    });
    expect((await runCommand(iterationShow, b, { iteration: "s1" })).data.status).toBe("active");
    const closed = await runCommand(iterationClose, a, { iteration: "s1" });
    expect(closed.write).toMatchObject({ pushed: true });
    // 取り込んだ後は s2 を開始できるが、push が a の s3 の開始に負けるので、判定からやり直して拒否する（active は 1 つのまま）
    const error = await runCommand(ticketMove, b, { ticket: "t1", status: "in_progress" }).catch(
      (e: unknown) => e,
    );
    expect(error).toMatchObject({ code: "REJECTED" });
    expect((error as Error).message).toContain("t1 is in s2 (planned, and s3 is active)");
    const fresh = await reopenInitialized(f, { cwd: f.cloneB, now: () => NOW });
    expect((await runCommand(iterationShow, fresh, { iteration: "s2" })).data.status).toBe(
      "planned",
    );
    expect((await runCommand(iterationShow, fresh, { iteration: "s3" })).data.status).toBe(
      "active",
    );
    expect((await runCommand(ticketShow, fresh, { ticket: "t1" })).data.status).toBe("todo");
    expect((await git(b.repo.dataDir, ["status", "--porcelain"])).stdout).toBe("");
    // 競合がなければ、同じ食い違いからの移動は s2 を開始して即座に push する
    await runCommand(iterationClose, a, { iteration: "s3" });
    const moved = await runCommand(ticketMove, b, { ticket: "t1", status: "in_progress" });
    expect(moved.warnings).toContain("Started s2 (active)");
    expect(moved.write).toMatchObject({ committed: true, pushed: true });
  });

  it("ticket move の手元の索引に入れ先がなく、取り込んだ後に別の clone が作った入れ先が現れても、排他の書き込みで入れて即座に push し、同時の start に負けたら入れ先を決め直して active を 1 つに保つ", async () => {
    const f = await initializedFixture();
    // commit.mode each：排他でない書き込みも取り込むので、手元の見込み（入れ先なし）と取り込んだ後の判定（s1 に入れる）が食い違う
    const a = await requiringIteration(f);
    await runCommand(configSet, a, { key: "commit.mode", value: "each" });
    await runCommand(ticketCreate, a, { title: "A" });
    const hooks = {
      beforePush: async () => {
        hooks.beforePush = async () => {};
        // b が s1 への追加と開始を push する直前に、a が s2 を作って開始し、push する
        await runCommand(iterationCreate, a, { name: "S2" });
        await runCommand(iterationStart, a, { iteration: "s2" });
      },
    };
    const b = await openContext({
      cwd: f.cloneB,
      initialize: {},
      actor: { kind: "human", user: "b" },
      now: () => NOW,
      hooks,
    });
    // b の手元の索引には Iteration がない。この後に a が s1 を作る
    expect(b.store.iterations.size).toBe(0);
    const created = await runCommand(iterationCreate, a, { name: "S1" });
    expect(created.write).toMatchObject({ pushed: true });
    // 取り込んだ後は s1 に入れて開始する見込みだが、push が a の s2 の開始に負けるので、判定からやり直して active の s2 に入れる
    const moved = await runCommand(ticketMove, b, { ticket: "t1", status: "in_progress" });
    expect(moved.data).toMatchObject({ status: "in_progress", iteration: "s2" });
    expect(moved.warnings).toContain("Added t1 to s2");
    expect(moved.warnings.join("\n")).not.toContain("Started");
    expect(moved.write).toMatchObject({ committed: true, pushed: true });
    // a の clone で取り込んでも、チケットは s2 に入り、active は s2 だけ
    await runCommand(sync, a, {});
    const fresh = await reopenInitialized(f, { now: () => NOW });
    expect(await iterationOf(fresh, "t1")).toBe("s2");
    expect((await runCommand(iterationShow, fresh, { iteration: "s1" })).data.status).toBe(
      "planned",
    );
    expect((await runCommand(iterationShow, fresh, { iteration: "s2" })).data.status).toBe(
      "active",
    );
    expect((await git(b.repo.dataDir, ["status", "--porcelain"])).stdout).toBe("");
  });

  it("done・abandoned から作業中へ戻すとき、チケットの Iteration が active でなければ拒否し、active なら戻せる。閉じた Iteration から todo へ戻すと Iteration から外す", async () => {
    const f = await initializedFixture();
    const ctx = await reopenInitialized(f, { now: () => NOW });
    await runCommand(iterationCreate, ctx, { name: "S1" });
    await runCommand(ticketCreate, ctx, { title: "A", iteration: "s1" });
    await runCommand(ticketCreate, ctx, { title: "B", iteration: "s1" });
    await runCommand(ticketClaim, ctx, { ticket: "t1", without_branch: true });
    await runCommand(ticketMove, ctx, { ticket: "t1", status: "done", override: "テスト" });
    await runCommand(ticketMove, ctx, { ticket: "t2", status: "abandoned", override: "テスト" });
    // active のうちは戻せる
    const back = await runCommand(ticketMove, ctx, { ticket: "t1", status: "review" });
    expect(back.data.status).toBe("review");
    await runCommand(ticketMove, ctx, { ticket: "t1", status: "done", override: "テスト" });
    await runCommand(iterationClose, ctx, { iteration: "s1" });
    for (const [ticket, status] of [
      ["t1", "in_progress"],
      ["t1", "review"],
      ["t2", "in_progress"],
    ] as const) {
      const error = await runCommand(ticketMove, ctx, {
        ticket,
        status,
        override: "急ぎ",
      }).catch((e: unknown) => e);
      expect(error).toMatchObject({ code: "REJECTED" });
      expect((error as Error).message).toContain(
        `${ticket} is in s1 (closed), so it cannot go back to work`,
      );
    }
    // todo へ戻すのは作業中に入らないので拒否しないが、閉じた Iteration からは外す（IT-2）。done の t1 は s1 に残る
    const todo = await runCommand(ticketMove, ctx, { ticket: "t2", status: "todo" });
    expect(todo.data.status).toBe("todo");
    expect(todo.data.iteration).toBeUndefined();
    expect(todo.warnings).toContainEqual(
      expect.stringContaining("t2 left s1, because s1 is closed"),
    );
    expect((await runCommand(ticketShow, ctx, { ticket: "t1" })).data.iteration).toBe("s1");
  });

  it("閉じた Iteration の作業中のチケットを unclaim で todo に戻すと、ticket move と同じく Iteration から外して知らせる。active の Iteration には残す（IT-2）", async () => {
    const f = await initializedFixture();
    const ctx = await reopenInitialized(f, { now: () => NOW });
    await runCommand(iterationCreate, ctx, { name: "S1" });
    await runCommand(ticketCreate, ctx, { title: "A", iteration: "s1" });
    await runCommand(ticketCreate, ctx, { title: "B", iteration: "s1" });
    await runCommand(ticketClaim, ctx, { ticket: "t1", no_worktree: true });
    await runCommand(ticketClaim, ctx, { ticket: "t2", no_worktree: true });
    // active の Iteration のチケットは、unclaim しても Iteration に残る
    const kept = await runCommand(ticketUnclaim, ctx, { ticket: "t2" });
    expect(kept.data).toMatchObject({ status: "todo", iteration: "s1" });
    expect(kept.warnings.join("\n")).not.toContain("left s1");
    // 規則より前のデータのように、閉じた Iteration に作業中のチケットが残った状態を作る
    await ctx.store.update("iteration", "s1", { status: "closed" });
    await recordBaseline(ctx.repo);
    const left = await runCommand(ticketUnclaim, ctx, { ticket: "t1" });
    expect(left.data.status).toBe("todo");
    expect(left.data.iteration).toBeUndefined();
    expect(left.warnings).toContainEqual(
      expect.stringContaining("t1 left s1, because s1 is closed"),
    );
    expect((await runCommand(ticketShow, ctx, { ticket: "t1" })).data.iteration).toBeUndefined();
  });

  it("iteration add と ticket update --iteration は、作業中のチケットを active でない Iteration に入れるのを拒否し、何も書かない", async () => {
    const f = await initializedFixture();
    const ctx = await reopenInitialized(f, { now: () => NOW });
    await runCommand(iterationCreate, ctx, { name: "S1" });
    await runCommand(iterationCreate, ctx, { name: "S2" });
    await runCommand(ticketCreate, ctx, { title: "A", iteration: "s1" });
    await runCommand(ticketCreate, ctx, { title: "B", iteration: "s1" });
    await runCommand(ticketClaim, ctx, { ticket: "t1", without_branch: true });
    // 1 件でも拒否なら、todo の t2 も入れない（書く前にすべて確かめる）。組み合わせは work-iteration-judge.test.ts
    const added = await runCommand(iterationAdd, ctx, {
      iteration: "s2",
      tickets: ["t2", "t1"],
    }).catch((e: unknown) => e);
    expect(added).toMatchObject({ code: "REJECTED" });
    expect((added as Error).message).toContain(
      "t1 is in_progress and s2 is planned, so t1 cannot be added to s2",
    );
    const updated = await runCommand(ticketUpdate, ctx, { ticket: "t1", iteration: "s2" }).catch(
      (e: unknown) => e,
    );
    expect(updated).toMatchObject({ code: "REJECTED" });
    expect((updated as Error).message).toContain("add it to s1, the active Iteration");
    for (const ticket of ["t1", "t2"])
      expect((await runCommand(ticketShow, ctx, { ticket })).data.iteration).toBe("s1");
    // todo のチケットは planned の Iteration にも入れられ、作業中のチケットも Iteration から外すのは規則の外
    await runCommand(iterationAdd, ctx, { iteration: "s2", tickets: ["t2"] });
    const removed = await runCommand(ticketUpdate, ctx, { ticket: "t1", iteration: null });
    expect(removed.data.iteration).toBeUndefined();
  });

  it("照合は、Iteration が active でない todo のチケットを、作業ブランチがあっても in_progress に進めず warnings で知らせる", async () => {
    const f = await initializedFixture();
    const ctx = await reopenInitialized(f, { now: () => NOW });
    await runCommand(iterationCreate, ctx, { name: "S1" });
    await runCommand(ticketCreate, ctx, { title: "A", iteration: "s1" });
    await runCommand(ticketUpdate, ctx, { ticket: "t1", branch: "wip" });
    await git(f.cloneA, ["branch", "t1-wip"]);
    const synced = await runCommand(sync, ctx, {});
    expect(synced.warnings.join("\n")).toContain(
      "t1: the facts (branch_exists) point from todo to in_progress, but reconcile does not advance it, because t1 is in s1 (planned)",
    );
    expect((await runCommand(ticketShow, ctx, { ticket: "t1" })).data.status).toBe("todo");
    expect((await runCommand(iterationShow, ctx, { iteration: "s1" })).data.status).toBe("planned");
    // Iteration を開始すれば、次の照合で進む
    await runCommand(iterationStart, ctx, { iteration: "s1" });
    await runCommand(sync, ctx, {});
    expect((await runCommand(ticketShow, ctx, { ticket: "t1" })).data.status).toBe("in_progress");
  });

  it("agent の claim も Iteration への追加と開始を行う", async () => {
    const f = await initializedFixture();
    const human = await requiringIteration(f);
    await runCommand(iterationCreate, human, { name: "S1" });
    await runCommand(ticketCreate, human, { title: "A" });
    const agent = await openContext({ cwd: f.cloneA, actor: { kind: "agent", user: "eiki" } });
    const a = await runCommand(ticketClaim, agent, {
      ticket: "t1",
      no_worktree: true,
      no_run: true,
      approved_by: "human",
    });
    expect(a.data.iteration).toBe("s1");
    expect(a.warnings.join("\n")).toContain("Added t1 to s1");
    expect(a.warnings.join("\n")).toContain("Started s1 (active)");
    expect((await runCommand(iterationShow, agent, { iteration: "s1" })).data.status).toBe(
      "active",
    );
  });
});

describe("claim の worktree の作成", () => {
  it("claim は作業ブランチを base から切って worktree.root/<ブランチ名> に worktree を作り、ticket show も同じ場所を返す", async () => {
    const f = await initializedFixture();
    const ctx = await reopenInitialized(f);
    await runCommand(ticketCreate, ctx, { title: "A" });
    const claimed = await runCommand(ticketClaim, ctx, { ticket: "t1", branch: "t1" });
    // 既定の worktree.root は ../<repo>.worktrees
    const expected = path.join(
      path.dirname(f.cloneA),
      `${path.basename(f.cloneA)}.worktrees`,
      "t1",
    );
    expect(claimed.data.worktree).toBe(expected);
    expect((await runCommand(ticketShow, ctx, { ticket: "t1" })).data.worktree).toBe(
      await realpath(expected),
    );
    // リモートの base から切り、上流は付けない
    const head = await out(expected, ["rev-parse", "HEAD"]);
    expect(head).toBe(await out(f.cloneA, ["rev-parse", "origin/main"]));
    // 切った起点の SHA をチケットに記録する（照合が作業のないブランチをマージ済みにしないため。ST-4・t764）
    expect(claimed.data.branch_base).toBe(head);
    expect(await out(expected, ["rev-parse", "--abbrev-ref", "HEAD"])).toBe("t1");
    const upstream = await runGit(expected, ["config", "--get", "branch.t1.merge"], {
      allowFailure: true,
    });
    expect(upstream).toMatchObject({ code: 1, stdout: "" });
  });

  it("--worktree-path で場所を変えられ、no_worktree・without_branch では作らない。worktree_path と同時の指定は使い方の誤り", async () => {
    const f = await initializedFixture();
    const ctx = await reopenInitialized(f);
    for (const title of ["A", "B", "C", "D"]) await runCommand(ticketCreate, ctx, { title });
    const custom = path.join(f.root, "custom-wt");
    const a = await runCommand(ticketClaim, ctx, {
      ticket: "t1",
      branch: "t1-a",
      worktree_path: custom,
    });
    expect(a.data.worktree).toBe(custom);
    const b = await runCommand(ticketClaim, ctx, {
      ticket: "t2",
      branch: "t2-b",
      no_worktree: true,
    });
    expect(b.data.worktree).toBeNull();
    expect(await out(f.cloneA, ["branch", "--list", "t2-b"])).toBe("");
    const c = await runCommand(ticketClaim, ctx, { ticket: "t3", without_branch: true });
    expect(c.data.worktree).toBeNull();
    // ブランチのない作業は起点も記録しない。worktree を作らない claim も起点は記録する
    expect(c.data.branch_base).toBeUndefined();
    expect(b.data.branch_base).toBe(await out(f.cloneA, ["rev-parse", "origin/main"]));
    await expect(
      runCommand(ticketClaim, ctx, { ticket: "t4", no_worktree: true, worktree_path: custom }),
    ).rejects.toMatchObject({ name: "UsageError" });
  });

  it("unclaim の後にローカルに残ったブランチはそのまま checkout し、作れなければ warnings に出して claim は成功する", async () => {
    const f = await initializedFixture();
    const ctx = await reopenInitialized(f);
    await runCommand(ticketCreate, ctx, { title: "A" });
    await runCommand(ticketCreate, ctx, { title: "B" });
    const first = await runCommand(ticketClaim, ctx, { ticket: "t1", branch: "t1-again" });
    const dir = first.data.worktree!;
    // 作業のコミットを残したまま worktree だけ消し、unclaim して claim し直す
    await git(dir, ["commit", "-q", "--allow-empty", "-m", "途中"]);
    const tip = await out(dir, ["rev-parse", "HEAD"]);
    await git(f.cloneA, ["worktree", "remove", dir]);
    await runCommand(ticketUnclaim, ctx, { ticket: "t1" });
    const again = await runCommand(ticketClaim, ctx, { ticket: "t1", branch: "t1-again" });
    expect(again.data.worktree).toBe(dir);
    expect(await out(dir, ["rev-parse", "HEAD"])).toBe(tip);
    // 場所がふさがっていれば作れない。claim は済み、理由は warnings
    const blocked = await runCommand(ticketClaim, ctx, {
      ticket: "t2",
      branch: "t2-blocked",
      worktree_path: dir,
    });
    expect(blocked.data).toMatchObject({ status: "in_progress", worktree: null });
    // 警告は手で作る場所（依頼の path）も書く。作れなかったときに場所が分かるように（t617）
    expect(blocked.warnings.join("\n")).toContain(
      `Could not create the worktree of branch t2-blocked`,
    );
    expect(blocked.warnings.join("\n")).toContain(
      `create the worktree in ${dir} by hand and continue`,
    );
  });
});

describe("claim の worktree の準備のコマンド（worktree.setup）", () => {
  // node で印のファイルを書くだけの準備のコマンド。シェルを通さず、引数配列のまま呼ばれることを使う
  const marker = ["node", "-e", "require('node:fs').writeFileSync('setup-ran.txt', 'ok')"];

  /** worktree.setup を書いたあと、読み直した文脈を返す（claim は開いたときの config で回る） */
  async function withSetup(f: Fixture, value: unknown): Promise<CommandContext> {
    const ctx = await reopenInitialized(f);
    await runCommand(configSet, ctx, { key: "worktree.setup", value });
    return reopenInitialized(f);
  }

  it("既定の空のままなら何も回さず、印のファイルも準備の警告も出ない", async () => {
    const f = await initializedFixture();
    const ctx = await reopenInitialized(f);
    await runCommand(ticketCreate, ctx, { title: "A" });
    const claimed = await runCommand(ticketClaim, ctx, { ticket: "t1", branch: "t1-empty" });
    const dir = claimed.data.worktree!;
    expect(claimed.data.status).toBe("in_progress");
    expect(existsSync(path.join(dir, "setup-ran.txt"))).toBe(false);
    expect(claimed.warnings.join("\n")).not.toContain("worktree setup command");
  });

  it("終了コードで止まったときは、警告に stderr の末尾を添える", async () => {
    const f = await initializedFixture();
    const ctx = await withSetup(f, ["node", "-e", "console.error('原因の行'); process.exit(4)"]);
    await runCommand(ticketCreate, ctx, { title: "A" });
    const claimed = await runCommand(ticketClaim, ctx, { ticket: "t1", branch: "t1-stderr" });
    expect(claimed.warnings.join("\n")).toContain("exit code 4");
    expect(claimed.warnings.join("\n")).toContain("end of stderr: 原因の行");
  });

  it("claim が作った worktree で、引数配列のコマンドを worktree の中で回す（元のクローンでは回さない）", async () => {
    const f = await initializedFixture();
    const ctx = await withSetup(f, marker);
    await runCommand(ticketCreate, ctx, { title: "A" });
    const claimed = await runCommand(ticketClaim, ctx, { ticket: "t1", branch: "t1-setup" });
    const dir = claimed.data.worktree!;
    expect(existsSync(path.join(dir, "setup-ran.txt"))).toBe(true);
    expect(existsSync(path.join(f.cloneA, "setup-ran.txt"))).toBe(false);
    expect(claimed.warnings).toEqual([]);
  });

  it("準備が失敗しても claim は成功し、warnings に失敗と手で回すコマンドを出す", async () => {
    const f = await initializedFixture();
    const ctx = await withSetup(f, ["node", "-e", "process.exit(3)"]);
    await runCommand(ticketCreate, ctx, { title: "A" });
    const claimed = await runCommand(ticketClaim, ctx, { ticket: "t1", branch: "t1-exit" });
    expect(claimed.data).toMatchObject({ status: "in_progress" });
    expect(claimed.data.worktree).toBeTruthy();
    const text = claimed.warnings.join("\n");
    expect(text).toContain("exit code 3");
    expect(text).toContain("node -e process.exit(3)");
    expect(text).toContain(`Run node -e process.exit(3) by hand in ${claimed.data.worktree}`);
  });

  it("起動できないコマンドも claim は成功し、回せなかったことと手で回すコマンドを warnings に出す", async () => {
    const f = await initializedFixture();
    const ctx = await withSetup(f, ["deguboard-no-such-command-t621"]);
    await runCommand(ticketCreate, ctx, { title: "A" });
    const claimed = await runCommand(ticketClaim, ctx, { ticket: "t1", branch: "t1-missing" });
    expect(claimed.data).toMatchObject({ status: "in_progress" });
    expect(claimed.warnings.join("\n")).toContain(
      "worktree setup command (deguboard-no-such-command-t621) could not be run",
    );
  });
});

describe("claim がリモートにない Epic・Iteration の base を作る（EP-6・IT-5）", () => {
  const remoteHead = async (f: Fixture, branch: string) =>
    (
      await runGit(f.remoteDir, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], {
        allowFailure: true,
      })
    ).stdout.trim();

  it("Epic の base がリモートになければ、既定の base の先端から作って push し、Epic に記録して結果に出す。2 枚目の claim は作らない", async () => {
    const f = await initializedFixture();
    const ctx = await reopenInitialized(f, { now: () => NOW });
    await runCommand(epicCreate, ctx, { title: "E" });
    await runCommand(epicUpdate, ctx, { epic: "e1", base: "feature/pay" });
    await runCommand(ticketCreate, ctx, { title: "A", epic: "e1" });
    await runCommand(ticketCreate, ctx, { title: "B", epic: "e1" });
    const main = await out(f.cloneA, ["rev-parse", "origin/main"]);

    const first = await runCommand(ticketClaim, ctx, { ticket: "t1", branch: "t1" });
    expect(first.data).toMatchObject({
      base: "feature/pay",
      base_from: "epic",
      base_created: "feature/pay",
      branch_base: main,
    });
    expect(first.warnings).toContain(
      `Created base branch feature/pay from main (${main.slice(0, 8)}) and pushed it to origin, and recorded it on e1 (base_created)`,
    );
    expect(await remoteHead(f, "feature/pay")).toBe(main);
    // 作業ブランチは作った base の先端から切る
    expect(await out(first.data.worktree!, ["rev-parse", "HEAD"])).toBe(main);
    const recorded = (await runCommand(epicShow, ctx, { epic: "e1" })).data.base_created;
    expect(recorded).toEqual({
      branch: "feature/pay",
      at: toIsoDateTime(NOW),
      by: ctx.actor.id,
      ticket: "t1",
    });

    // 既にある base は作らず、記録も書き換えない
    const second = await runCommand(ticketClaim, ctx, { ticket: "t2", no_worktree: true });
    expect(second.data).toMatchObject({ base: "feature/pay", base_created: null });
    expect(second.warnings.join("\n")).not.toContain("Created base branch");
    expect((await runCommand(epicShow, ctx, { epic: "e1" })).data.base_created).toEqual(recorded);
  });

  it("Iteration の base も作って Iteration に記録し、人が先に push したブランチと --without-branch の claim では作らず記録しない", async () => {
    const f = await initializedFixture();
    const ctx = await reopenInitialized(f, { now: () => NOW });
    await runCommand(iterationCreate, ctx, { name: "S" });
    await runCommand(iterationUpdate, ctx, { iteration: "s1", base: "release/1.2" });
    await runCommand(ticketCreate, ctx, { title: "A", iteration: "s1" });
    await runCommand(ticketCreate, ctx, { title: "B", iteration: "s1" });
    // 作業ブランチを持たない claim は、切る元が要らないので作らない
    const bare = await runCommand(ticketClaim, ctx, { ticket: "t1", without_branch: true });
    expect(bare.data).toMatchObject({ base: "release/1.2", base_created: null });
    expect(await remoteHead(f, "release/1.2")).toBe("");

    const claimed = await runCommand(ticketClaim, ctx, { ticket: "t2", no_worktree: true });
    expect(claimed.data.base_created).toBe("release/1.2");
    expect(await remoteHead(f, "release/1.2")).toBe(
      await out(f.cloneA, ["rev-parse", "origin/main"]),
    );
    expect((await runCommand(iterationShow, ctx, { iteration: "s1" })).data).toMatchObject({
      status: "active",
      base_created: { branch: "release/1.2", ticket: "t2" },
    });

    // 人が先に用意したブランチは使うだけで、作った記録を書かない
    await git(f.cloneB, ["push", "-q", "origin", "HEAD:refs/heads/feature/ready"]);
    await runCommand(epicCreate, ctx, { title: "E" });
    await runCommand(epicUpdate, ctx, { epic: "e1", base: "feature/ready" });
    await runCommand(ticketCreate, ctx, { title: "C", epic: "e1", iteration: "s1" });
    const ready = await runCommand(ticketClaim, ctx, { ticket: "t3", no_worktree: true });
    expect(ready.data).toMatchObject({ base: "feature/ready", base_created: null });
    expect((await runCommand(epicShow, ctx, { epic: "e1" })).data.base_created).toBeUndefined();
  });

  // 拒む判定（requireIterationForClaim）は、base を作って push する前に要る。後ろへ動くと、拒まれた claim がブランチを残す。
  // Epic の base・Iteration の base・feature モードが導く base（base もこの claim が書く）の 3 つの経路を通す
  it.each([
    { name: "人が Epic に書いた base", unit: "epic", mode: "github-flow", branch: "feature/pay" },
    {
      name: "人が Iteration に書いた base",
      unit: "iteration",
      mode: "github-flow",
      branch: "release/1.2",
    },
    { name: "feature モードが Epic に導く base", unit: "epic", mode: "feature", branch: "e1" },
    {
      name: "feature モードが Iteration に導く base",
      unit: "iteration",
      mode: "feature",
      branch: "s2",
    },
  ] as const)(
    "Iteration を active にできずに拒まれた claim は、リモートにブランチを作らず、Epic・Iteration に base の記録を残さない：$name",
    async ({ unit, mode, branch }) => {
      const f = await initializedFixture();
      const ctx = await reopenInitialized(f, { now: () => NOW });
      await runCommand(iterationCreate, ctx, { name: "S1" });
      await runCommand(iterationCreate, ctx, { name: "S2" });
      await runCommand(iterationStart, ctx, { iteration: "s1" });
      await runCommand(epicCreate, ctx, { title: "E" });
      if (mode === "feature") {
        await runCommand(configSet, ctx, { key: "git.branching.mode", value: "feature" });
        await runCommand(configSet, ctx, { key: "git.branching.unit", value: unit });
      } else if (unit === "epic") await runCommand(epicUpdate, ctx, { epic: "e1", base: branch });
      else await runCommand(iterationUpdate, ctx, { iteration: "s2", base: branch });
      await runCommand(ticketCreate, ctx, { title: "A", epic: "e1", iteration: "s2" });
      await runCommand(sync, ctx, {});
      const groupsOf = async (c: CommandContext) => ({
        epic: (await runCommand(epicShow, c, { epic: "e1" })).data,
        iteration: (await runCommand(iterationShow, c, { iteration: "s2" })).data,
      });
      const written = mode === "feature" ? undefined : branch;
      const before = await groupsOf(ctx);
      expect(before[unit].base).toBe(written);
      const remoteRefs = () =>
        out(f.remoteDir, ["for-each-ref", "--format=%(refname) %(objectname)"]);
      const refs = await remoteRefs();

      await expect(
        runCommand(ticketClaim, ctx, { ticket: "t1", no_worktree: true }),
      ).rejects.toMatchObject({
        code: "REJECTED",
        message: expect.stringContaining("t1 is in s2 (planned, and s1 is active)"),
      });

      // リモートは ref が 1 つも増えず、動かない（base のブランチも、データのブランチへの記録の push もない）
      expect(await remoteRefs()).toBe(refs);
      // 手元は、開き直して読んでも Epic・Iteration が前のまま
      const fresh = await reopenInitialized(f, { now: () => NOW });
      const after = await groupsOf(fresh);
      expect(after).toEqual(before);
      for (const group of [after.epic, after.iteration]) expect(group.base_created).toBeUndefined();
      expect(after[unit].base).toBe(written);
      expect((await git(fresh.repo.dataDir, ["status", "--porcelain"])).stdout).toBe("");

      // 同じ claim は、Iteration の都合がなくなれば、このブランチを作って記録する（上の確かめが空振りでない）
      await runCommand(iterationClose, fresh, { iteration: "s1" });
      const claimed = await runCommand(ticketClaim, fresh, { ticket: "t1", no_worktree: true });
      expect(claimed.data.base_created).toBe(branch);
      expect(await remoteHead(f, branch)).not.toBe("");
      expect((await groupsOf(fresh))[unit]).toMatchObject({
        base: branch,
        base_created: { branch, ticket: "t1" },
      });
    },
  );

  it("作れないとき（push を拒まれた・既定の base がない・既定の base を取り込めない）は claim を止め、理由と原因に合う直し方を示す。チケットは todo のまま", async () => {
    const f = await initializedFixture();
    const ctx = await reopenInitialized(f);
    await runCommand(epicCreate, ctx, { title: "E" });
    await runCommand(epicUpdate, ctx, { epic: "e1", base: "feature/pay" });
    await runCommand(ticketCreate, ctx, { title: "A", epic: "e1" });

    // リモートが feature/ の下のブランチを拒む
    const hook = path.join(f.remoteDir, "hooks", "pre-receive");
    await mkdir(path.dirname(hook), { recursive: true });
    await writeFile(
      hook,
      '#!/bin/sh\nwhile read old new ref; do case "$ref" in refs/heads/feature/*) echo "feature branches are locked" >&2; exit 1;; esac; done\n',
      { mode: 0o755 },
    );
    const refused = await runCommand(ticketClaim, ctx, { ticket: "t1", branch: "t1" }).catch(
      (e: unknown) => e,
    );
    expect(refused).toMatchObject({
      code: "REJECTED",
      detail:
        "Create the branch yourself (git push origin origin/main:refs/heads/feature/pay), or give e1 another base (dg epic update e1 --base <branch>), then claim again",
    });
    expect((refused as Error).message).toContain(
      "Could not create branch feature/pay (the base of e1) from main (",
    );
    expect((refused as Error).message).toContain("feature branches are locked");
    await rm(hook);

    // 既定の base がリモートにない
    await runCommand(configSet, ctx, { key: "git.base_branch", value: "develop" });
    const again = await reopenInitialized(f);
    await expect(
      runCommand(ticketClaim, again, { ticket: "t1", branch: "t1" }),
    ).rejects.toMatchObject({
      code: "REJECTED",
      message:
        "Branch feature/pay (the base of e1) is not on origin, and dg could not create it, because the branch of config's git.base_branch (develop), which it would start from, is not on origin either",
      detail:
        "Set config's git.base_branch to the branch that work starts from, a branch that is on origin (dg config set git.base_branch <branch>; this checkout is on main), or give e1 a branch that is on origin as its base (dg epic update e1 --base <branch>), then claim again: dg creates the base if it is still missing then",
    });

    // 既定の base はリモートにあるが、その取り込みだけが失敗する（追跡ブランチの名前を、下の階層の ref がふさぐ）
    await git(f.cloneA, ["push", "-q", "origin", "HEAD:refs/heads/develop"]);
    await git(f.cloneA, ["update-ref", "-d", "refs/remotes/origin/develop"]);
    await git(f.cloneA, ["update-ref", "refs/remotes/origin/develop/x", "HEAD"]);
    await expect(
      runCommand(ticketClaim, again, { ticket: "t1", branch: "t1" }),
    ).rejects.toMatchObject({
      code: "REJECTED",
      message: expect.stringContaining(
        "which it would start from, could not be read on origin (git fetch origin develop failed: ",
      ),
      detail:
        "Claim again when origin is reachable: dg creates the branch if it is still missing then",
    });

    expect(await remoteHead(f, "feature/pay")).toBe("");
    expect((await runCommand(ticketShow, again, { ticket: "t1" })).data).toMatchObject({
      status: "todo",
    });
    expect((await runCommand(epicShow, again, { epic: "e1" })).data.base_created).toBeUndefined();
  });
});

// 導くか・何を書くかの組み合わせは model/ticket-base.test.ts（derivedBaseOf・decideTicketBase）と base-create-judge.test.ts
// （decideGroupBaseWrite）が git なしで確かめる。ここは git を通す経路の代表だけ
describe("feature モードの claim が、Epic・Iteration ごとの feature ブランチを base に書いて作る（EP-6・IT-5）", () => {
  const remoteHead = async (f: Fixture, branch: string) =>
    (
      await runGit(f.remoteDir, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], {
        allowFailure: true,
      })
    ).stdout.trim();
  const featureMode = async (ctx: CommandContext, unit?: "epic" | "iteration") => {
    await runCommand(configSet, ctx, { key: "git.branching.mode", value: "feature" });
    if (unit) await runCommand(configSet, ctx, { key: "git.branching.unit", value: unit });
  };
  /** Epic の base と作った記録（ほかの欄は見ない） */
  const epicOf = async (ctx: CommandContext, epic: string) => {
    const { base, base_created } = (await runCommand(epicShow, ctx, { epic })).data;
    return { base, base_created };
  };

  it("単位が epic（unit を書かないときの既定）：値を渡さない Epic のチケットの claim が ID だけの名前（e1）を Epic の base に書いて作り、Epic の外のチケットは既定の base から切る。github-flow に戻しても、後のチケットは書いた base に集まる", async () => {
    const f = await initializedFixture();
    const ctx = await reopenInitialized(f, { now: () => NOW });
    await featureMode(ctx);
    await runCommand(epicCreate, ctx, { title: "E" });
    await runCommand(ticketCreate, ctx, { title: "A", epic: "e1" });
    await runCommand(ticketCreate, ctx, { title: "B", epic: "e1" });
    await runCommand(ticketCreate, ctx, { title: "C" });
    await runCommand(ticketCreate, ctx, { title: "D", epic: "e1" });
    const main = await out(f.cloneA, ["rev-parse", "origin/main"]);

    const first = await runCommand(ticketClaim, ctx, { ticket: "t1", branch: "t1" });
    expect(first.data).toMatchObject({
      base: "e1",
      base_from: "epic",
      base_created: "e1",
      branch_base: main,
    });
    expect(first.warnings).toContain(
      "Wrote e1 as the base of e1 (config's git.branching.mode is feature): later tickets of e1 take it, also after the mode changes. To gather them elsewhere, write another base (dg epic update e1 --base <branch>), which is a person's decision (an agent's call needs a person's approval): the changes already on e1 then stay unmerged unless a promote ticket merges them; --base none lasts only when the mode is github-flow or git.branching.unit is not epic, because while the feature mode has the unit epic the next claim writes e1 again",
    );
    expect(first.warnings.join("\n")).not.toContain("was already there");
    expect(first.warnings).toContain(
      `Created base branch e1 from main (${main.slice(0, 8)}) and pushed it to origin, and recorded it on e1 (base_created)`,
    );
    expect(await remoteHead(f, "e1")).toBe(main);
    expect(await out(first.data.worktree!, ["rev-parse", "HEAD"])).toBe(main);
    const written = await epicOf(ctx, "e1");
    expect(written).toMatchObject({
      base: "e1",
      base_created: { branch: "e1", at: toIsoDateTime(NOW), ticket: "t1" },
    });

    // Epic の 2 枚目は、書いてある base として読む：書き直さず、作らない
    const second = await runCommand(ticketClaim, ctx, { ticket: "t2", no_worktree: true });
    expect(second.data).toMatchObject({
      base: "e1",
      base_from: "epic",
      base_created: null,
    });
    expect(second.warnings.join("\n")).not.toContain("Wrote e1");
    expect(await epicOf(ctx, "e1")).toEqual(written);

    // base のある Epic の claim に値を渡しても、書いてある base をそのまま使い、値が使われなかったと知らせる（別のブランチを作らない）
    await runCommand(ticketCreate, ctx, { title: "E", epic: "e1" });
    const named = await runCommand(ticketClaim, ctx, {
      ticket: "t5",
      no_worktree: true,
      feature_branch: "login",
    });
    expect(named.data).toMatchObject({ base: "e1", base_from: "epic", base_created: null });
    expect(named.warnings).toContain(
      "--feature-branch login was not used: e1 already has the base e1, which is used as it is. The value names only the branch that a claim writes as the base of an Epic or an Iteration with no base in the feature mode (dg ticket claim --help)",
    );
    expect(await remoteHead(f, "e1-login")).toBe("");
    expect(await epicOf(ctx, "e1")).toEqual(written);

    // Epic の外のチケットは既定の base
    const outside = await runCommand(ticketClaim, ctx, { ticket: "t3", no_worktree: true });
    expect(outside.data).toMatchObject({ base: "main", base_from: "default", base_created: null });

    // github-flow に戻しても、claim が書いた Epic の base は残り、後のチケットはそこに集まる
    await runCommand(configSet, ctx, { key: "git.branching.mode", value: "github-flow" });
    const later = await runCommand(ticketClaim, ctx, { ticket: "t4", no_worktree: true });
    expect(later.data).toMatchObject({ base: "e1", base_from: "epic" });
    expect(await epicOf(ctx, "e1")).toEqual(written);
  });

  it("単位が iteration：claim が、渡した値で <ID>-<値>（s1-search）を Iteration の base に書いて作り、Epic には書かない。値の誤りと --without-branch との併用は使い方の誤り", async () => {
    const f = await initializedFixture();
    const ctx = await reopenInitialized(f, { now: () => NOW });
    await featureMode(ctx, "iteration");
    await runCommand(epicCreate, ctx, { title: "E" });
    await runCommand(iterationCreate, ctx, { name: "S" });
    await runCommand(ticketCreate, ctx, { title: "A", epic: "e1", iteration: "s1" });
    await runCommand(ticketCreate, ctx, { title: "B", epic: "e1" });

    // 別の ID で始まる値は、何も作らずに使い方の誤りで止める
    await expect(
      runCommand(ticketClaim, ctx, { ticket: "t1", no_worktree: true, feature_branch: "e1-x" }),
    ).rejects.toThrow(
      'The feature branch value "e1-x" starts with another ID (e1). Leave the ID out: dg puts s1- in front of the value',
    );
    expect(await remoteHead(f, "s1-e1-x")).toBe("");

    // 作業ブランチを切らない claim は feature ブランチに名前を付けないので、併用は使い方の誤りで、チケットは todo のまま
    await expect(
      runCommand(ticketClaim, ctx, {
        ticket: "t1",
        without_branch: true,
        feature_branch: "search",
      }),
    ).rejects.toMatchObject({
      name: "UsageError",
      message: "feature_branch and without_branch cannot be given together",
    });
    expect(ctx.store.require("ticket", "t1").data.status).toBe("todo");

    const claimed = await runCommand(ticketClaim, ctx, {
      ticket: "t1",
      no_worktree: true,
      feature_branch: "search",
    });
    expect(claimed.warnings.join("\n")).not.toContain("was not used");
    expect(claimed.data).toMatchObject({
      base: "s1-search",
      base_from: "iteration",
      base_created: "s1-search",
    });
    expect(await remoteHead(f, "s1-search")).toBe(
      await out(f.cloneA, ["rev-parse", "origin/main"]),
    );
    expect((await runCommand(iterationShow, ctx, { iteration: "s1" })).data).toMatchObject({
      status: "active",
      base: "s1-search",
      base_created: { branch: "s1-search", ticket: "t1" },
    });
    expect((await epicOf(ctx, "e1")).base).toBeUndefined();
    // Iteration の外のチケットは、Epic に入っていても既定の base
    const outside = await runCommand(ticketClaim, ctx, { ticket: "t2", no_worktree: true });
    expect(outside.data).toMatchObject({ base: "main", base_from: "default" });
    expect(await remoteHead(f, "e1")).toBe("");
  });

  it("人が書いた base は先に使い、書き換えない：Epic の base と、単位が epic で Epic に base がないときの Iteration の base", async () => {
    const f = await initializedFixture();
    const ctx = await reopenInitialized(f, { now: () => NOW });
    await featureMode(ctx, "epic");
    await runCommand(epicCreate, ctx, { title: "書いてある" });
    await runCommand(epicCreate, ctx, { title: "書いていない" });
    await runCommand(iterationCreate, ctx, { name: "S" });
    await runCommand(epicUpdate, ctx, { epic: "e1", base: "feature/pay" });
    await runCommand(iterationUpdate, ctx, { iteration: "s1", base: "release/1.2" });
    await runCommand(ticketCreate, ctx, { title: "A", epic: "e1" });
    await runCommand(ticketCreate, ctx, { title: "B", epic: "e2", iteration: "s1" });

    const byEpic = await runCommand(ticketClaim, ctx, { ticket: "t1", no_worktree: true });
    expect(byEpic.data).toMatchObject({ base: "feature/pay", base_from: "epic" });
    expect((await epicOf(ctx, "e1")).base).toBe("feature/pay");
    expect(await remoteHead(f, "e1")).toBe("");

    // Epic e2 に base はないが、Iteration に人が書いた base があるので、そちらを使う。e2 には何も書かない
    const byIteration = await runCommand(ticketClaim, ctx, { ticket: "t2", no_worktree: true });
    expect(byIteration.data).toMatchObject({ base: "release/1.2", base_from: "iteration" });
    expect(byIteration.warnings.join("\n")).not.toContain("Wrote ");
    expect((await epicOf(ctx, "e2")).base).toBeUndefined();
    expect(await remoteHead(f, "e2")).toBe("");
  });

  it("リモートに既にある feature ブランチ（導いた名前と同じブランチ）は使うだけで base に書き（作った記録は書かない）、--without-branch の claim と閉じた Epic には導かない", async () => {
    const f = await initializedFixture();
    const ctx = await reopenInitialized(f, { now: () => NOW });
    await featureMode(ctx, "epic");
    for (const title of ["既にある", "ブランチなし", "閉じた"])
      await runCommand(epicCreate, ctx, { title });
    await runCommand(ticketCreate, ctx, { title: "A", epic: "e1" });
    await runCommand(ticketCreate, ctx, { title: "B", epic: "e2" });
    await runCommand(ticketCreate, ctx, { title: "C", epic: "e3" });
    await runCommand(epicClose, ctx, { epic: "e3", force: true });
    await git(f.cloneB, ["push", "-q", "origin", "HEAD:refs/heads/e1"]);

    const existing = await runCommand(ticketClaim, ctx, { ticket: "t1", no_worktree: true });
    expect(existing.data).toMatchObject({
      base: "e1",
      base_from: "epic",
      base_created: null,
    });
    expect(existing.warnings.join("\n")).toContain("Wrote e1 as the base of e1");
    expect(existing.warnings.join("\n")).not.toContain("Created base branch");
    // 作った記録のないブランチは、外す・変えるのに人の承認が要らない（close-base-judge.ts の judgeBaseChange）ので、要ると言わない
    expect(existing.warnings.join("\n")).not.toContain("a person's decision");
    expect(existing.warnings).toContain(
      "Branch e1 was already there, so this claim used it as it is and did not record it as created by dg: dg next does not suggest promoting it, closing e1 is not rejected while it has unmerged changes, and dg does not delete it after it is merged",
    );
    const e1 = await epicOf(ctx, "e1");
    expect(e1.base).toBe("e1");
    expect(e1.base_created).toBeUndefined();

    // 作業ブランチを持たない claim は、書いてある値だけで決める（ないブランチを base に記録しない）
    const bare = await runCommand(ticketClaim, ctx, { ticket: "t2", without_branch: true });
    expect(bare.data).toMatchObject({ base: "main", base_from: "default", base_created: null });
    expect((await epicOf(ctx, "e2")).base).toBeUndefined();
    expect(await remoteHead(f, "e2")).toBe("");

    // 閉じた Epic のチケットは既定の base
    const closed = await runCommand(ticketClaim, ctx, { ticket: "t3", no_worktree: true });
    expect(closed.data).toMatchObject({ base: "main", base_from: "default" });
    expect((await epicOf(ctx, "e3")).base).toBeUndefined();
  });

  it.each(["epic", "iteration"] as const)(
    "dg が作った後に人が %s の base を none にしても作った記録は残るので、次の claim は別の値を渡しても記録のブランチに戻り（別のブランチを作らず、記録を上書きしない）、dg next は値を渡させない",
    async (unit) => {
      const f = await initializedFixture();
      const ctx = await reopenInitialized(f, { now: () => NOW });
      await featureMode(ctx, unit);
      const id = unit === "epic" ? "e1" : "s1";
      const branch = `${id}-login`;
      if (unit === "epic") await runCommand(epicCreate, ctx, { title: "E" });
      else await runCommand(iterationCreate, ctx, { name: "S" });
      for (const title of ["A", "B", "C"])
        await runCommand(ticketCreate, ctx, { title, [unit]: id });
      const groupOf = async () =>
        unit === "epic"
          ? (await runCommand(epicShow, ctx, { epic: id })).data
          : (await runCommand(iterationShow, ctx, { iteration: id })).data;

      const claimCommandOf = async () =>
        ((await runCommand(next, ctx, { ticket: "t2" })).data as NextStep).commands.join("\n");
      expect(await claimCommandOf()).toContain("--feature-branch");
      await runCommand(ticketClaim, ctx, {
        ticket: "t1",
        no_worktree: true,
        feature_branch: "login",
      });
      const recorded = (await groupOf()).base_created;
      expect(recorded).toMatchObject({ branch, ticket: "t1" });
      if (unit === "epic") await runCommand(epicUpdate, ctx, { epic: id, base: null });
      else await runCommand(iterationUpdate, ctx, { iteration: id, base: null });
      expect((await groupOf()).base).toBeUndefined();

      // 名前は記録のブランチに決まっているので、dg next は値を渡させない
      expect(await claimCommandOf()).not.toContain("--feature-branch");
      const again = await runCommand(ticketClaim, ctx, {
        ticket: "t2",
        no_worktree: true,
        feature_branch: "auth",
      });
      expect(again.data).toMatchObject({ base: branch, base_from: unit, base_created: null });
      expect(again.warnings).toContain(
        `Wrote ${branch} as the base of ${id} (config's git.branching.mode is feature): later tickets of ${id} take it, also after the mode changes. To gather them elsewhere, write another base (dg ${unit} update ${id} --base <branch>), which is a person's decision (an agent's call needs a person's approval): the changes already on ${branch} then stay unmerged unless a promote ticket merges them; --base none lasts only when the mode is github-flow or git.branching.unit is not ${unit}, because while the feature mode has the unit ${unit} the next claim writes ${branch} again`,
      );
      expect(again.warnings).toContain(
        `--feature-branch auth was not used: ${id} has a feature branch that dg created before (${branch}, its base_created), and this claim writes that branch as its base again (dg ticket claim --help)`,
      );
      expect(again.warnings.join("\n")).not.toContain("was already there");
      expect(await remoteHead(f, `${id}-auth`)).toBe("");
      const after = await groupOf();
      expect(after.base).toBe(branch);
      expect(after.base_created).toEqual(recorded);

      // 記録のブランチがリモートからなくなっていたら（統合の後に消えた）、同じ名前で作り直し、記録を同じ名前で書き直す
      await git(f.cloneB, ["push", "-q", "origin", `:refs/heads/${branch}`]);
      if (unit === "epic") await runCommand(epicUpdate, ctx, { epic: id, base: null });
      else await runCommand(iterationUpdate, ctx, { iteration: id, base: null });
      const recreated = await runCommand(ticketClaim, ctx, { ticket: "t3", no_worktree: true });
      expect(recreated.data).toMatchObject({ base: branch, base_from: unit, base_created: branch });
      expect(await remoteHead(f, branch)).toBe(await out(f.cloneA, ["rev-parse", "origin/main"]));
      expect(await groupOf()).toMatchObject({
        base: branch,
        base_created: { branch, ticket: "t3" },
      });
    },
  );

  it("作業中のチケットの ticket update --base none は導かず、書いてある値で決め直す（Epic に base がなければ既定）", async () => {
    const f = await initializedFixture();
    const ctx = await reopenInitialized(f, { now: () => NOW });
    await featureMode(ctx, "epic");
    await runCommand(epicCreate, ctx, { title: "E" });
    await runCommand(ticketCreate, ctx, { title: "A", epic: "e1", base: "main" });
    await runCommand(ticketCreate, ctx, { title: "B", epic: "e1" });
    // チケットの指定があるので、claim は Epic に何も書かない
    const own = await runCommand(ticketClaim, ctx, { ticket: "t1", no_worktree: true });
    expect(own.data).toMatchObject({ base: "main", base_from: "ticket" });
    expect((await epicOf(ctx, "e1")).base).toBeUndefined();

    const cleared = await runCommand(ticketUpdate, ctx, { ticket: "t1", base: null });
    expect(cleared.data).toMatchObject({ base: "main", base_from: "default" });
    expect((await epicOf(ctx, "e1")).base).toBeUndefined();
    expect(await remoteHead(f, "e1")).toBe("");

    // 別のチケットの claim が Epic に base を書いた後は、書いてある base として決まる
    await runCommand(ticketClaim, ctx, { ticket: "t2", no_worktree: true });
    await runCommand(ticketUpdate, ctx, { ticket: "t1", base: "main" });
    const again = await runCommand(ticketUpdate, ctx, { ticket: "t1", base: null });
    expect(again.data).toMatchObject({ base: "e1", base_from: "epic" });
  });

  it("ブランチを作れないときは claim を止め、Epic に base を書かない。チケットは todo のままで、Iteration も開始しない", async () => {
    const f = await initializedFixture();
    const ctx = await reopenInitialized(f, { now: () => NOW });
    await featureMode(ctx, "epic");
    await runCommand(epicCreate, ctx, { title: "E" });
    await runCommand(iterationCreate, ctx, { name: "S" });
    await runCommand(ticketCreate, ctx, { title: "A", epic: "e1", iteration: "s1" });
    const hook = path.join(f.remoteDir, "hooks", "pre-receive");
    await mkdir(path.dirname(hook), { recursive: true });
    await writeFile(
      hook,
      '#!/bin/sh\nwhile read old new ref; do case "$ref" in refs/heads/e1) echo "feature branches are locked" >&2; exit 1;; esac; done\n',
      { mode: 0o755 },
    );

    const refused = await runCommand(ticketClaim, ctx, { ticket: "t1", branch: "t1" }).catch(
      (e: unknown) => e,
    );
    expect(refused).toMatchObject({
      code: "REJECTED",
      detail:
        "Create the branch yourself (git push origin origin/main:refs/heads/e1), or give e1 another base (dg epic update e1 --base <branch>), then claim again",
    });
    expect((refused as Error).message).toContain(
      "Could not create branch e1 (the base of e1) from main (",
    );

    // 開き直して、ファイルに何も残っていないことを確かめる
    const fresh = await reopenInitialized(f, { now: () => NOW });
    const epic = await epicOf(fresh, "e1");
    expect(epic.base).toBeUndefined();
    expect(epic.base_created).toBeUndefined();
    expect((await runCommand(ticketShow, fresh, { ticket: "t1" })).data).toMatchObject({
      status: "todo",
    });
    expect((await runCommand(ticketShow, fresh, { ticket: "t1" })).data.base).toBeUndefined();
    expect((await runCommand(iterationShow, fresh, { iteration: "s1" })).data.status).toBe(
      "planned",
    );
    expect(await remoteHead(f, "e1")).toBe("");
    expect((await git(fresh.repo.dataDir, ["status", "--porcelain"])).stdout).toBe("");
  });

  it("同じ Epic を 2 人が同時に claim しても、後に push した側はやり直して書いてある base を読み、先に書いた base を上書きしない。ブランチを作った側が作った記録を書く", async () => {
    const f = await initializedFixture();
    const a = await reopenInitialized(f, { now: () => NOW });
    await featureMode(a, "epic");
    await runCommand(epicCreate, a, { title: "E" });
    await runCommand(ticketCreate, a, { title: "A", epic: "e1" });
    await runCommand(ticketCreate, a, { title: "B", epic: "e1" });
    await runCommand(sync, a, {});
    const main = await out(f.cloneA, ["rev-parse", "origin/main"]);
    let raced: unknown;
    const hooks = {
      beforePush: async () => {
        hooks.beforePush = async () => {};
        // b が e1 を作って claim を push する直前に、a が同じ Epic の別のチケットを claim して先に push する
        raced = (await runCommand(ticketClaim, a, { ticket: "t1", no_worktree: true })).data;
      },
    };
    const b = await openContext({
      cwd: f.cloneB,
      initialize: {},
      actor: { kind: "human", user: "b" },
      now: () => NOW,
      hooks,
    });

    const claimed = await runCommand(ticketClaim, b, { ticket: "t2", no_worktree: true });

    // a は、b が作ったブランチを既にあるものとして使い、Epic に base だけを書いた
    expect(raced).toMatchObject({
      base: "e1",
      base_from: "epic",
      base_created: null,
    });
    // b はやり直しの回で、a が書いた base を読む（書き直さない）。ブランチを作ったのは b なので、作った記録は b が書く
    expect(claimed.data).toMatchObject({
      status: "in_progress",
      base: "e1",
      base_from: "epic",
      base_created: "e1",
      branch_base: main,
    });
    expect(claimed.warnings.join("\n")).not.toContain("Wrote e1");
    expect(claimed.warnings.join("\n")).toContain("recorded it on e1 (base_created)");
    const fresh = await reopenInitialized(f, { now: () => NOW });
    await runCommand(sync, fresh, {});
    expect(await epicOf(fresh, "e1")).toMatchObject({
      base: "e1",
      base_created: { branch: "e1", ticket: "t2" },
    });
    for (const ticket of ["t1", "t2"])
      expect((await runCommand(ticketShow, fresh, { ticket })).data, ticket).toMatchObject({
        status: "in_progress",
        base: "e1",
        base_from: "epic",
      });
    expect(await remoteHead(f, "e1")).toBe(main);
  });

  // 名前が値で決まるので、同時の 2 人が別の値を渡すと 2 本とも push できる。負けたかの組み合わせは base-create-judge.test.ts
  // （supersededCreatedBase）が確かめ、ここは git を通す 1 件だけ
  it("同じ Epic を 2 人が別の値で同時に claim すると、ブランチは 2 本とも残り、先に書いた名前だけが base と作った記録に残る。後に push した側はその base を使い、自分が作ったブランチを残したと警告する", async () => {
    const f = await initializedFixture();
    const a = await reopenInitialized(f, { now: () => NOW });
    await featureMode(a, "epic");
    await runCommand(epicCreate, a, { title: "E" });
    await runCommand(ticketCreate, a, { title: "A", epic: "e1" });
    await runCommand(ticketCreate, a, { title: "B", epic: "e1" });
    await runCommand(sync, a, {});
    const main = await out(f.cloneA, ["rev-parse", "origin/main"]);
    let raced: Awaited<ReturnType<typeof claimLogin>> | undefined;
    const claimLogin = () =>
      runCommand(ticketClaim, a, { ticket: "t1", no_worktree: true, feature_branch: "login" });
    const hooks = {
      beforePush: async () => {
        hooks.beforePush = async () => {};
        // b が e1-auth を作って claim を push する直前に、a が同じ Epic の別のチケットを e1-login で claim して先に push する
        expect(await remoteHead(f, "e1-auth")).toBe(main);
        raced = await claimLogin();
      },
    };
    const b = await openContext({
      cwd: f.cloneB,
      initialize: {},
      actor: { kind: "human", user: "b" },
      now: () => NOW,
      hooks,
    });

    const claimed = await runCommand(ticketClaim, b, {
      ticket: "t2",
      no_worktree: true,
      feature_branch: "auth",
    });

    // a は自分の名前のブランチを作り、Epic の base と作った記録を書いた
    expect(raced?.data).toMatchObject({
      base: "e1-login",
      base_from: "epic",
      base_created: "e1-login",
    });
    // b はやり直しの回で a が書いた base を読み、それを使う。b が作った e1-auth は消さずに残し（使われていないことを確かめられない）、
    // 残したことを警告で知らせる。消し方は案内しない
    expect(claimed.data).toMatchObject({
      status: "in_progress",
      base: "e1-login",
      base_from: "epic",
      base_created: "e1-auth",
      branch_base: main,
    });
    expect(claimed.warnings).toContain(
      "This claim created branch e1-auth for e1, but the base of e1 became e1-login while the claim was retried, so this ticket uses e1-login. Branch e1-auth was left on origin, and is not recorded as created by dg (base_created)",
    );
    const all = claimed.warnings.join("\n");
    expect(all).not.toContain("Wrote e1-auth");
    expect(all).not.toContain("Created base branch");
    expect(all).not.toContain("was not used");
    expect(all).not.toContain("--delete");
    expect(await remoteHead(f, "e1-auth")).toBe(main);
    expect(await remoteHead(f, "e1-login")).toBe(main);
    const fresh = await reopenInitialized(f, { now: () => NOW });
    await runCommand(sync, fresh, {});
    expect(await epicOf(fresh, "e1")).toMatchObject({
      base: "e1-login",
      base_created: { branch: "e1-login", ticket: "t1" },
    });
    for (const ticket of ["t1", "t2"])
      expect((await runCommand(ticketShow, fresh, { ticket })).data, ticket).toMatchObject({
        status: "in_progress",
        base: "e1-login",
        base_from: "epic",
      });
  });
});
