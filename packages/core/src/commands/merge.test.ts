// dg merge（PR を使わない形の手元のマージ。t1242）の、git を通す経路の代表。止めるか進めるかの組み合わせは merge-judge.test.ts、
// ゲートの条件の組み合わせは gate-judge.test.ts、記録による branch_merged の判定は facts-judge.test.ts が git なしで確かめる
import { existsSync } from "node:fs";
import { chmod, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { asHuman, openForInit } from "../../test/helpers/commands-context.js";
import {
  createFixtureFrom,
  git,
  removeRemotes,
  type Layout,
} from "../../test/helpers/git-fixture.js";
import { OperationError } from "../errors.js";
import type { MergeRecord } from "../model/ticket.js";
import { openContext } from "./context.js";
import { runCommand, type CommandContext } from "./define.js";
import { merge, type MergeView } from "./merge.js";
import { next, type NextStep } from "./next.js";
import { ready } from "./ready.js";
import { runReviewResult } from "./run.js";
import { configSet, init, sync } from "./setup.js";
import { ticketCheck, ticketClaim, ticketCreate, ticketUpdate } from "./ticket.js";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

const actor = { kind: "agent" as const, user: "eiki" };

/**
 * 雛形の準備：init・review.mode を local にする・t1 を t1 で claim して、work.txt を足すコミットを 2 つ積んで push する。
 * 土台の Workflow（helpers/workflow.ts）の review → done は ask_unless_auto で、エージェントのマージには人の承認か --auto が要る
 */
async function prepareRepo(f: Layout): Promise<void> {
  const first = await openForInit({ cwd: f.cloneA, actor });
  await runCommand(init, first, {});
  await runCommand(configSet, asHuman(first), { key: "review.mode", value: "local" });
  const ctx: CommandContext = await openContext({ cwd: f.cloneA, actor });
  await runCommand(ticketCreate, ctx, {
    title: "作業の題",
    body: "## 受け入れ条件\n\n- [ ] 1 つめ\n",
    approved_by: "human",
  });
  await runCommand(ticketClaim, ctx, {
    no_worktree: true,
    ticket: "t1",
    branch: "t1",
    no_run: true,
    approved_by: "human",
  });
  await git(f.cloneA, ["checkout", "-qb", "t1"]);
  await writeFile(path.join(f.cloneA, "work.txt"), "1\n");
  await git(f.cloneA, ["add", "work.txt"]);
  await git(f.cloneA, ["commit", "-q", "-m", "作業 1"]);
  await writeFile(path.join(f.cloneA, "work.txt"), "1\n2\n");
  await git(f.cloneA, ["commit", "-qam", "作業 2"]);
  await git(f.cloneA, ["push", "-q", "origin", "t1"]);
}

/**
 * 準備を済ませた雛形から写した文脈。gate は t1 の段（既定は low：見直しを判定せず、受け入れ条件・mergeable・base・check を判定する）。
 * 受け入れ条件には印を付ける。remote が false ならコードのリモートを外す
 */
async function prepared(opts: { gate?: "high" | "low" | "free"; remote?: boolean } = {}) {
  const remote = opts.remote ?? true;
  const f = await createFixtureFrom(remote ? "local-merge" : "local-merge-no-remote", async (l) => {
    await prepareRepo(l);
    if (!remote) await removeRemotes(l.cloneA);
  });
  cleanups.push(f.cleanup);
  const first = await openContext({ cwd: f.cloneA, actor });
  const level = opts.gate ?? "low";
  if (level !== "high")
    await runCommand(ticketUpdate, asHuman(first), { ticket: "t1", gate: level });
  await runCommand(ticketCheck, first, { ticket: "t1", items: [1] });
  const ctx = await openContext({ cwd: f.cloneA, actor });
  expect(ctx.repo.reviewMode).toBe("local");
  const rev = async (ref: string, cwd = f.cloneA) =>
    (await git(cwd, ["rev-parse", ref])).stdout.trim();
  const ticket = async () => {
    await ctx.store.rescan();
    return ctx.store.require("ticket", "t1").data;
  };
  /** リモートの main の今の先端（追跡 ref でなく、リモートに聞く） */
  const remoteMain = async () =>
    (await git(f.cloneA, ["ls-remote", "origin", "refs/heads/main"])).stdout.split(/\s+/)[0];
  const dataSubject = async () =>
    (await git(ctx.repo.dataDir, ["log", "-1", "--format=%s"])).stdout.trim();
  return { f, ctx, rev, ticket, remoteMain, dataSubject, tip: await rev("refs/heads/t1") };
}

const rejection = (p: Promise<unknown>) =>
  p.then(
    () => undefined,
    (e: unknown) => (e instanceof OperationError ? e : Promise.reject(e)),
  );
const mergeOf = async (ctx: CommandContext, input: Record<string, unknown> = {}) =>
  (await runCommand(merge, ctx, { ticket: "t1", ...input })).data as MergeView;

describe("PR を使わない形の dg merge（review.mode: local。t1242）", () => {
  it("pr の形のボードでは、ゲートを判定する前に REJECTED で拒み、dg pr merge を案内する", async () => {
    const { ctx, rev } = await prepared();
    await runCommand(configSet, asHuman(ctx), { key: "review.mode", value: "pr" });
    const pr = await openContext({ cwd: ctx.repo.topLevel, actor });
    const before = await rev("refs/heads/main");
    const err = await rejection(runCommand(merge, pr, { ticket: "t1", approved_by: "human" }));
    expect(err!.code).toBe("REJECTED");
    expect(err!.message).toContain("use dg pr merge t1");
    expect(await rev("refs/heads/main")).toBe(before);
  });

  it("merge.base_methods がチケットの base に squash 以外を言えば、ゲートを判定する前に REJECTED で拒む。決まりに当たらないときの merge.method は見ずに squash する（t1336）", async () => {
    const { ctx, rev } = await prepared();
    await runCommand(configSet, asHuman(ctx), {
      key: "merge.base_methods",
      value: "feature/*=squash,main=merge",
    });
    const ruled = await openContext({ cwd: ctx.repo.topLevel, actor });
    const before = await rev("refs/heads/main");
    const err = await rejection(runCommand(merge, ruled, { ticket: "t1", approved_by: "human" }));
    expect(err!.code).toBe("REJECTED");
    expect(err!.message).toBe(
      "config's merge.base_methods says merge for the base main of t1 (main=merge), and dg merge only squashes",
    );
    expect(err!.detail).toContain("main=squash");
    expect(await rev("refs/heads/main")).toBe(before);

    // 決まりに当たらなければ、merge.method が squash 以外でも squash する
    await runCommand(configSet, asHuman(ruled), {
      key: "merge.base_methods",
      value: "feature/*=merge",
    });
    await runCommand(configSet, asHuman(ruled), { key: "merge.method", value: "rebase" });
    const fallback = await openContext({ cwd: ctx.repo.topLevel, actor });
    const view = await mergeOf(fallback, { approved_by: "human" });
    expect(view.base).toBe("main");
    expect(
      (await git(ctx.repo.topLevel, ["rev-list", "--parents", "-n", "1", view.commit])).stdout
        .trim()
        .split(" "),
    ).toHaveLength(2);
  });

  it("品質ゲートを満たさなければ GATE_FAILED でマージせず、人の承認があれば越えられる条件を越えて、判定した先端を base に squash する。squash のコミット・承認者・越えた条件をチケットに記録して base を push し、照合がその記録で done にする", async () => {
    const { ctx, rev, ticket, remoteMain, dataSubject, tip } = await prepared({ gate: "high" });
    const base = await rev("refs/remotes/origin/main");
    // high で見直しがない：承認がなければ、満たさない条件と承認を得る道を返して何も変えない
    const failed = await rejection(runCommand(merge, ctx, { ticket: "t1" }));
    expect(failed!.code).toBe("GATE_FAILED");
    expect(failed!.message).toBe(
      "t1 does not meet the quality gate (dg gate t1 --for merge), so the work branch is not merged",
    );
    expect(failed!.detail).toContain("review:");
    expect(failed!.detail).toContain("run dg merge t1 --approved-by human");
    expect(await remoteMain()).toBe(base);
    expect((await ticket()).merged).toBeUndefined();

    // 見直しの片付いていない指摘がデータのブランチにあっても、squash のコミットの文には写さない（下の件名と本文。t1247）
    await runCommand(runReviewResult, ctx, {
      ticket: "t1",
      findings: [
        {
          severity: "heavy",
          category: "不具合",
          cause: "implementation",
          reason: "直していない重い指摘",
        },
      ],
    });
    const list = path.join(ctx.repo.dataDir, "reviews", "t1.yaml");
    expect(existsSync(list)).toBe(true);

    const view = await mergeOf(ctx, { approved_by: "human" });
    expect(view).toMatchObject({
      ticket: "t1",
      base: "main",
      head: tip,
      gate: { for: "merge", passed: false, sha: tip },
      overridden: ["review"],
      approved_by: "eiki",
      pushed: true,
      resumed: false,
    });
    expect(view.removed).toBeUndefined();
    // squash のコミット：親は判定した base の先端だけ、中身は作業ブランチの先端と同じ、件名はチケットの題と ID、本文にまとめたコミット
    const { commit } = view;
    expect(await rev(`${commit}^@`)).toBe(base);
    expect(await rev(`${commit}^{tree}`)).toBe(await rev(`${tip}^{tree}`));
    expect((await git(ctx.repo.topLevel, ["log", "-1", "--format=%B", commit])).stdout.trim()).toBe(
      "作業の題 (t1)\n\n* 作業 1\n* 作業 2",
    );
    // ローカルの base を進め、リモートへ push した。作業ブランチの先端は base の祖先でない
    expect(await rev("refs/heads/main")).toBe(commit);
    expect(await remoteMain()).toBe(commit);
    // マージの記録：squash のコミット・マージした先端・承認者・越えた条件。記録のコミットの文にも承認者と越えた条件が残る
    const recorded = await ticket();
    expect(recorded.status).toBe("in_progress");
    expect(recorded.merged).toEqual({
      commit,
      head: tip,
      at: recorded.merged!.at,
      by: "eiki/agent",
      approved_by: "eiki",
      overridden: ["review"],
    } satisfies MergeRecord);
    expect(await dataSubject()).toBe(
      `Record the merge of t1 into main at ${commit.slice(0, 8)} (dg merge) (approved by eiki); overrode unmet quality gate conditions: review`,
    );
    // 照合は、記録のコミットが base に入っているのを見て done にする（先端は祖先でないので、記録がなければ進まない）
    const synced = await runCommand(sync, ctx, {});
    expect(synced.data.reconciled).toContainEqual(
      expect.objectContaining({ id: "t1", to: "done", when: ["branch_merged"] }),
    );
    expect((await ticket()).status).toBe("done");
    // done にした照合が、チケットの見直しの一覧を消す（t1247）
    expect(existsSync(list)).toBe(false);
    // done のチケットはもうマージしない
    const again = await rejection(runCommand(merge, ctx, { ticket: "t1", approved_by: "human" }));
    expect(again!.code).toBe("REJECTED");
    expect(again!.message).toContain("t1 is done");
    expect(await remoteMain()).toBe(commit);
  });

  it("review → done の decide を dg pr merge と同じ規則で判定する：承認がなければ TRANSITION_REJECTED でマージせず、--auto は承認者にエージェントを記録する。コードのリモートがなければ push せず、ローカルの base で照合が done にする", async () => {
    const { ctx, rev, ticket, tip } = await prepared({ remote: false });
    expect(ctx.repo.codeRemote).toBeNull();
    const base = await rev("refs/heads/main");
    // dg ready で review に進めてからマージする（PR を使わない形の流れ）
    await runCommand(ready, ctx, { ticket: "t1" });
    const asked = await rejection(runCommand(merge, ctx, { ticket: "t1" }));
    expect(asked!.code).toBe("TRANSITION_REJECTED");
    expect(asked!.message).toContain("merging the work branch of t1");
    expect(await rev("refs/heads/main")).toBe(base);
    expect((await ticket()).merged).toBeUndefined();

    const view = await mergeOf(ctx, { auto: true, message: "作業をまとめる（t1）" });
    expect(view).toMatchObject({
      head: tip,
      gate: { passed: true },
      overridden: [],
      approved_by: "eiki/agent",
      pushed: null,
      resumed: false,
    });
    expect(await rev("refs/heads/main")).toBe(view.commit);
    expect((await git(ctx.repo.topLevel, ["log", "-1", "--format=%s", view.commit])).stdout).toBe(
      "作業をまとめる（t1）\n",
    );
    const recorded = await ticket();
    expect(recorded.merged).toMatchObject({
      commit: view.commit,
      approved_by: "eiki/agent",
      auto: true,
    });
    expect(recorded.merged!.overridden).toBeUndefined();
    await runCommand(sync, ctx, {});
    expect((await ticket()).status).toBe("done");
  });

  it("merge.delete_branch が true なら、マージの後に作業ブランチ（ローカルとリモート）を消す。base を checkout した worktree があればそこを早送りし、ブランチが消えた後も照合は記録で done にする", async () => {
    const { f, ctx, rev, ticket, remoteMain } = await prepared();
    await runCommand(configSet, asHuman(ctx), { key: "merge.delete_branch", value: "true" });
    // 呼ぶ作業ツリーを base にする（作業ブランチの worktree から呼ぶと消さない。main の worktree から呼ぶ運用）
    await git(f.cloneA, ["checkout", "-q", "main"]);
    expect(existsSync(path.join(f.cloneA, "work.txt"))).toBe(false);
    const fresh = await openContext({ cwd: f.cloneA, actor });
    const view = await mergeOf(fresh, { approved_by: "human" });
    expect(view.removed).toEqual({
      worktree: null,
      local_branch: "t1",
      remote_branch: "origin/t1",
    });
    expect(view.pushed).toBe(true);
    // base の worktree も進んでいる（早送りで作業ツリーにファイルが入る）
    expect(await rev("HEAD")).toBe(view.commit);
    expect(existsSync(path.join(f.cloneA, "work.txt"))).toBe(true);
    expect(await remoteMain()).toBe(view.commit);
    expect((await git(f.cloneA, ["branch", "--list", "t1"])).stdout.trim()).toBe("");
    expect((await git(f.cloneA, ["ls-remote", "origin", "refs/heads/t1"])).stdout.trim()).toBe("");
    // ブランチが消えていても、記録のコミットが base にあるので done になり、消えたブランチの警告は出ない
    const synced = await runCommand(sync, await openContext({ cwd: f.cloneA, actor }), {});
    expect(synced.warnings.filter((w) => w.startsWith("t1:"))).toEqual([]);
    expect((await ticket()).status).toBe("done");
  });

  it("終わっていないチケットが作業ブランチを base にしている（積み上げた作業）うちは、merge.delete_branch が true でも作業ブランチを消さずに警告し、次の照合が base を付け替えてから消す（t1341）", async () => {
    const { f, ctx, ticket } = await prepared();
    await runCommand(configSet, asHuman(ctx), { key: "merge.delete_branch", value: "true" });
    // t2 は t1 の作業ブランチを base にする
    await runCommand(ticketCreate, ctx, { title: "後の作業", approved_by: "human" });
    await runCommand(ticketUpdate, asHuman(ctx), { ticket: "t2", base: "t1" });
    await git(f.cloneA, ["checkout", "-q", "main"]);
    const fresh = await openContext({ cwd: f.cloneA, actor });
    const merged = await runCommand(merge, fresh, { ticket: "t1", approved_by: "human" });
    expect((merged.data as MergeView).removed).toEqual({
      worktree: null,
      local_branch: null,
      remote_branch: null,
    });
    expect(merged.warnings.filter((w) => w.startsWith("t1:"))).toEqual([
      expect.stringContaining(
        "work branch t1 and its worktree were not deleted, because the branch is the base of t2 (work stacked on t1)",
      ),
    ]);
    expect((await git(f.cloneA, ["branch", "--list", "t1"])).stdout.trim()).not.toBe("");
    expect((await git(f.cloneA, ["ls-remote", "origin", "refs/heads/t1"])).stdout.trim()).not.toBe(
      "",
    );
    // 照合が t1 を done にし、t2 の base を t1 の base へ付け替えてから、残した作業ブランチを消す
    const synced = await runCommand(sync, await openContext({ cwd: f.cloneA, actor }), {});
    expect((await ticket()).status).toBe("done");
    expect(synced.data.retargeted).toMatchObject([{ id: "t2", from: "t1", to: "main" }]);
    expect(ctx.store.require("ticket", "t2").data.base).toBe("main");
    expect(synced.data.reconciled.find((r) => r.id === "t1")?.removed).toEqual({
      worktree: null,
      local_branch: "t1",
      remote_branch: "origin/t1",
    });
  });

  it("統合チケット（TK-16）の記録のない from（develop）は、--delete-branch でもマージの後に消さずに警告する", async () => {
    const { f, ctx, rev } = await prepared();
    await git(f.cloneA, ["checkout", "-q", "main"]);
    // 長く続く develop：dg が作ったと記録していない（Epic・Iteration の base_created にない）
    await git(f.cloneA, ["checkout", "-qb", "develop"]);
    await writeFile(path.join(f.cloneA, "develop.txt"), "統合する変更\n");
    await git(f.cloneA, ["add", "develop.txt"]);
    await git(f.cloneA, ["commit", "-q", "-m", "develop の変更"]);
    await git(f.cloneA, ["push", "-q", "origin", "develop"]);
    await git(f.cloneA, ["checkout", "-q", "main"]);
    const developTip = await rev("refs/heads/develop");
    const id = (
      await runCommand(ticketCreate, asHuman(ctx), {
        title: "Promote develop",
        promote_from: "develop",
        promote_to: "main",
        gate: "free",
      })
    ).data.id;
    await runCommand(ticketClaim, ctx, { ticket: id, no_run: true, approved_by: "human" });
    const fresh = await openContext({ cwd: f.cloneA, actor });
    const merged = await runCommand(merge, fresh, {
      ticket: id,
      delete_branch: true,
      approved_by: "human",
    });
    // マージはする（main を squash のコミットへ進める）が、develop は消さない
    expect(await rev("refs/heads/main")).toBe((merged.data as MergeView).commit);
    expect((merged.data as MergeView).removed).toEqual({
      worktree: null,
      local_branch: null,
      remote_branch: null,
    });
    expect(merged.warnings.filter((w) => w.startsWith(`${id}:`))).toEqual([
      `${id}: branch develop was not deleted, because it is the source branch of a promote ticket and is not recorded as created by dg (base_created of an Epic or an Iteration). Do not delete it by hand unless a person asks`,
    ]);
    expect(await rev("refs/heads/develop")).toBe(developTip);
    expect(
      (await git(f.cloneA, ["ls-remote", "origin", "refs/heads/develop"])).stdout.split(/\s+/)[0],
    ).toBe(developTip);
  });

  it("merge.delete_branch が true なら、作業ブランチを checkout した別の worktree も消す（squash した先端は base の祖先でないので、記録した先端で確かめる）。コミットしていない変更のある worktree は消さずに警告し、変更を除いてもう一度呼ぶと片付ける", async () => {
    const { f, ctx, ticket } = await prepared();
    await runCommand(configSet, asHuman(ctx), { key: "merge.delete_branch", value: "true" });
    // t1 を cloneA から外し、別の worktree に checkout する。dg merge は main の worktree から呼ぶ
    await git(f.cloneA, ["checkout", "-q", "main"]);
    const wt = path.join(path.dirname(f.cloneA), "wt-t1");
    await git(f.cloneA, ["worktree", "add", "-q", wt, "t1"]);
    const fresh = await openContext({ cwd: f.cloneA, actor });
    const merged = await runCommand(merge, fresh, { ticket: "t1", approved_by: "human" });
    // 片付けの警告（`t1:` で始まる）は出ない
    expect(merged.warnings.filter((w) => w.startsWith("t1:"))).toEqual([]);
    expect((merged.data as MergeView).removed).toEqual({
      worktree: wt,
      local_branch: "t1",
      remote_branch: "origin/t1",
    });
    expect(existsSync(wt)).toBe(false);
    expect((await git(f.cloneA, ["worktree", "list"])).stdout).not.toContain("wt-t1");
    expect((await git(f.cloneA, ["branch", "--list", "t1"])).stdout.trim()).toBe("");
    await runCommand(sync, await openContext({ cwd: f.cloneA, actor }), {});
    expect((await ticket()).status).toBe("done");

    // 別の雛形：worktree にコミットしていない変更があれば、マージはするが、worktree もブランチも消さない
    const other = await prepared();
    await runCommand(configSet, asHuman(other.ctx), { key: "merge.delete_branch", value: "true" });
    await git(other.f.cloneA, ["checkout", "-q", "main"]);
    const dirty = path.join(path.dirname(other.f.cloneA), "wt-t1");
    await git(other.f.cloneA, ["worktree", "add", "-q", dirty, "t1"]);
    await writeFile(path.join(dirty, "note.txt"), "まだコミットしていない\n");
    const main = await openContext({ cwd: other.f.cloneA, actor });
    const kept = await runCommand(merge, main, { ticket: "t1", approved_by: "human" });
    expect((kept.data as MergeView).removed).toEqual({
      worktree: null,
      local_branch: null,
      remote_branch: null,
    });
    expect(kept.warnings.join("\n")).toContain(
      `t1: the worktree and work branch t1 were not deleted, because worktree ${dirty} has uncommitted changes`,
    );
    expect(existsSync(path.join(dirty, "note.txt"))).toBe(true);
    expect(await other.rev("refs/heads/t1")).toBe(other.tip);
    // 変更を除いてもう一度呼ぶと、マージはやり直さずに、worktree とブランチを消す
    await rm(path.join(dirty, "note.txt"));
    await main.store.rescan();
    const resumed = await runCommand(merge, main, { ticket: "t1" });
    expect(resumed.warnings.filter((w) => w.startsWith("t1:"))).toEqual([]);
    expect(resumed.data as MergeView).toMatchObject({
      commit: (kept.data as MergeView).commit,
      resumed: true,
      removed: { worktree: dirty, local_branch: "t1", remote_branch: "origin/t1" },
    });
    expect(existsSync(dirty)).toBe(false);
  });

  it("base の push を拒まれたら、手元のマージと記録を残して GIT_ERROR で止まり、続け方を返す。照合は done にせず、dg next は続きの手を返し、もう一度の dg merge は判定もマージもせずに push して片付ける", async () => {
    const { f, ctx, rev, ticket, remoteMain, tip } = await prepared();
    await runCommand(configSet, asHuman(ctx), { key: "merge.delete_branch", value: "true" });
    await git(f.cloneA, ["checkout", "-q", "main"]);
    const fresh = await openContext({ cwd: f.cloneA, actor });
    const base = await remoteMain();
    // main への push だけを拒む pre-push のフック（データのブランチと作業ブランチの push は通す）
    const hook = path.join(f.cloneA, ".git", "hooks", "pre-push");
    await writeFile(
      hook,
      '#!/bin/sh\nwhile read local_ref local_sha remote_ref remote_sha; do\n  if [ "$remote_ref" = refs/heads/main ]; then echo "main への push は止めている" >&2; exit 1; fi\ndone\nexit 0\n',
    );
    await chmod(hook, 0o755);
    const refused = await rejection(
      runCommand(merge, fresh, { ticket: "t1", approved_by: "human" }),
    );
    expect(refused!.code).toBe("GIT_ERROR");
    expect(refused!.message).toContain("is merged into local main (");
    expect(refused!.message).toContain("but pushing main to origin was refused");
    expect(refused!.detail).toContain(
      "run dg merge t1 again, which only pushes main and cleans up",
    );
    expect(refused!.detail).toContain("git pull --no-rebase origin main");
    // 拒んだ理由（フックの文）も返す
    expect(refused!.detail).toContain("main への push は止めている");
    // 手元のマージと記録は残り、リモートの base は変わらず、作業ブランチも消していない
    const recorded = (await ticket()).merged!;
    expect(recorded).toMatchObject({ head: tip, approved_by: "eiki" });
    expect(await rev("refs/heads/main")).toBe(recorded.commit);
    expect(await remoteMain()).toBe(base);
    expect(await rev("refs/heads/t1")).toBe(tip);
    // 記録のコミットがリモートの base にまだないので、照合は done にしない
    await runCommand(sync, ctx, {});
    expect((await ticket()).status).toBe("in_progress");
    // dg next は、人に聞かずに続きの手（dg merge と sync）を返す
    await fresh.store.rescan();
    const step = (await runCommand(next, fresh, { ticket: "t1" })).data as NextStep;
    expect(step).toMatchObject({ kind: "wait_merge", ask_human: null });
    expect(step.commands[0]).toContain("do not merge it again");
    // 原因を除いてもう一度呼ぶと、承認を渡さなくても、同じコミットを push して片付ける
    await rm(hook);
    const resumed = await mergeOf(fresh);
    expect(resumed).toMatchObject({
      commit: recorded.commit,
      head: tip,
      gate: null,
      approved_by: "eiki",
      pushed: true,
      resumed: true,
      removed: { worktree: null, local_branch: "t1", remote_branch: "origin/t1" },
    });
    expect(await remoteMain()).toBe(recorded.commit);
    expect((await ticket()).merged).toEqual(recorded);
    await runCommand(sync, ctx, {});
    expect((await ticket()).status).toBe("done");
  });

  it("free でも mergeable は手元で判定する：base と衝突する先端は、承認があっても GATE_FAILED でマージしない。衝突しなければ、base の今の先端を親に、マージした結果を squash する", async () => {
    const { f, ctx, rev, ticket, remoteMain, tip } = await prepared({ gate: "free" });
    // 別の clone が main に、作業と重ならない変更を入れる（free は base を含むことを条件にしない）
    await git(f.cloneB, ["fetch", "-q", "origin"]);
    await git(f.cloneB, ["checkout", "-q", "--detach", "origin/main"]);
    await writeFile(path.join(f.cloneB, "other.txt"), "main の変更\n");
    await git(f.cloneB, ["add", "other.txt"]);
    await git(f.cloneB, ["commit", "-q", "-m", "main を進める"]);
    await git(f.cloneB, ["push", "-q", "origin", "HEAD:main"]);
    const moved = await remoteMain();
    const view = await mergeOf(ctx, { approved_by: "human" });
    expect(view.gate!.conditions.map((c) => c.id)).toEqual(["mergeable"]);
    expect(view).toMatchObject({ head: tip, pushed: true, overridden: [] });
    expect(await rev(`${view.commit}^@`)).toBe(moved);
    const files = (await git(f.cloneA, ["ls-tree", "--name-only", view.commit])).stdout;
    expect(files).toContain("work.txt");
    expect(files).toContain("other.txt");
    expect(await remoteMain()).toBe(view.commit);

    // 衝突する先端：別の雛形で、main が同じファイルを別の中身で持つ
    const other = await prepared({ gate: "free" });
    await git(other.f.cloneB, ["fetch", "-q", "origin"]);
    await git(other.f.cloneB, ["checkout", "-q", "--detach", "origin/main"]);
    await writeFile(path.join(other.f.cloneB, "work.txt"), "main の別の中身\n");
    await git(other.f.cloneB, ["add", "work.txt"]);
    await git(other.f.cloneB, ["commit", "-q", "-m", "main が同じファイルを変える"]);
    await git(other.f.cloneB, ["push", "-q", "origin", "HEAD:main"]);
    const conflicted = await other.remoteMain();
    const err = await rejection(
      runCommand(merge, other.ctx, { ticket: "t1", approved_by: "human" }),
    );
    expect(err!.code).toBe("GATE_FAILED");
    expect(err!.detail).toContain("mergeable: The latest commit of the work branch");
    expect(err!.detail).toContain("A person's approval does not override mergeable");
    expect(await other.remoteMain()).toBe(conflicted);
    expect((await other.ticket()).merged).toBeUndefined();
    expect((await ticket()).merged).toBeDefined();
  });

  it("全体の検査（actions.test）を回して通ったら、その 1 回の秒数・コミット・時刻を、マージの記録と別にチケットの full_check に記録する（TK-18。t1357）", async () => {
    const { f, ctx: first, ticket, tip } = await prepared();
    const script = path.join(f.root, "full-check.sh");
    await writeFile(script, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    await runCommand(configSet, asHuman(first), { key: "actions.test", value: `sh, ${script}` });
    const ctx = await openContext({ cwd: f.cloneA, actor });
    // 呼ぶたびに 9 秒進む時計。検査のコマンドの前後で 1 回ずつ読むので、測った秒数は 9 になる。
    // 記録の時刻は、Date.now() を別に読まず、この時計が渡した値と比べる。始まりは作業ブランチの先端のコミットの時刻から取る
    const tipSeconds = Number((await git(f.cloneA, ["log", "-1", "--format=%ct", tip])).stdout);
    const handed: string[] = [];
    let n = 0;
    ctx.now = () => {
      const at = new Date((tipSeconds + 120 + 9 * n++) * 1000);
      handed.push(at.toISOString().replace(".000Z", "Z"));
      return at;
    };
    const view = await mergeOf(ctx, { approved_by: "human" });
    expect(view.gate!.conditions.find((c) => c.id === "check")).toMatchObject({ ok: true });
    const recorded = await ticket();
    expect(recorded.full_check).toEqual({ seconds: 9, commit: tip, at: expect.any(String) });
    expect(handed).toContain(recorded.full_check!.at);
    expect(recorded.merged).toMatchObject({ commit: view.commit, head: tip });
  });

  // 出力の warnings は返す書き込み（マージの記録）の警告しか拾わないので、秒数の書き込みの警告を落とさない
  it("full_check の書き込みの警告は、返すマージの記録の書き込みに入らなくても出力の warnings に出る（t1374）", async () => {
    const { f, ctx: first, ticket } = await prepared();
    const script = path.join(f.root, "full-check.sh");
    await writeFile(script, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    await runCommand(configSet, asHuman(first), { key: "actions.test", value: `sh, ${script}` });
    // 秒数の書き込みにだけ警告を出させる：まとめ待ちの変更を作り、書き込みのたびにコミットする文脈で呼ぶ。
    // 先の書き込み（full_check）がまとめ待ちの変更を先にコミットして警告し、後の書き込み（マージの記録）は警告しない
    const local = async (value: string) =>
      runCommand(configSet, asHuman(first), { key: "commit.mode", value, local: true });
    await local("batch");
    const batch = await openContext({ cwd: f.cloneA, actor });
    await runCommand(ticketUpdate, asHuman(batch), { ticket: "t1", priority: "high" });
    await local("each");
    const ctx = await openContext({ cwd: f.cloneA, actor });
    const result = await runCommand(merge, ctx, { ticket: "t1", approved_by: "human" });
    expect(result.warnings.filter((w) => w === "Committed the pending changes first")).toHaveLength(
      1,
    );
    const recorded = await ticket();
    expect(recorded.full_check).toBeDefined();
    expect(recorded.merged).toMatchObject({ commit: (result.data as MergeView).commit });
  });

  // 検査はほかの条件をすべて満たすか越えるときだけ回るので、検査が通った後に落ちるのは、検査の後に読み直す base が進んだとき
  it("全体の検査が通った後に、検査の間に進んだ base で GATE_FAILED になっても、回して通った回を full_check に記録し、マージはしない（TK-18。t1371）", async () => {
    const { f, ctx: first, ticket, remoteMain, tip } = await prepared();
    // 検査の間に main を進めるコミットを、別の clone に用意しておく（台本が検査の中で push する）
    await git(f.cloneB, ["fetch", "-q", "origin"]);
    await git(f.cloneB, ["checkout", "-q", "--detach", "origin/main"]);
    await git(f.cloneB, ["commit", "-q", "--allow-empty", "-m", "main を進める"]);
    const moved = (await git(f.cloneB, ["rev-parse", "HEAD"])).stdout.trim();
    const script = path.join(f.root, "full-check.sh");
    await writeFile(script, `#!/bin/sh\ngit -C '${f.cloneB}' push -q origin HEAD:main\nexit 0\n`, {
      mode: 0o755,
    });
    await runCommand(configSet, asHuman(first), { key: "actions.test", value: `sh, ${script}` });
    const ctx = await openContext({ cwd: f.cloneA, actor });
    // 呼ぶたびに 6 秒進む時計（上の件と同じ。始まりは作業ブランチの先端のコミットの時刻から取る）
    const tipSeconds = Number((await git(f.cloneA, ["log", "-1", "--format=%ct", tip])).stdout);
    const handed: string[] = [];
    let n = 0;
    ctx.now = () => {
      const at = new Date((tipSeconds + 120 + 6 * n++) * 1000);
      handed.push(at.toISOString().replace(".000Z", "Z"));
      return at;
    };
    const err = await rejection(runCommand(merge, ctx, { ticket: "t1", approved_by: "human" }));
    expect(err!.code).toBe("GATE_FAILED");
    expect(err!.detail).toContain("base: ");
    expect(err!.detail).not.toContain("check: ");
    expect(await remoteMain()).toBe(moved);
    const recorded = await ticket();
    expect(recorded.merged).toBeUndefined();
    expect(recorded.full_check).toEqual({ seconds: 6, commit: tip, at: expect.any(String) });
    expect(handed).toContain(recorded.full_check!.at);
  });
});
