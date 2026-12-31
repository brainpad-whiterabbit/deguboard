// 既定のブランチが main でないリポジトリと、コミットのないリポジトリでの init と最初の claim の、経路の代表
// （決定の組み合わせは base-missing-judge.test.ts と git/default-branch.test.ts が確かめる）

import { existsSync } from "node:fs";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { cleanups, openForInit, runCleanups } from "../../test/helpers/commands-context.js";
import { createLocalOnlyRepo, git } from "../../test/helpers/git-fixture.js";
import { openContext } from "./context.js";
import { runCommand, type CommandContext } from "./define.js";
import { init } from "./setup.js";
import { ticketClaim } from "./ticket-claim.js";
import { ticketCreate } from "./ticket.js";

afterEach(runCleanups);

const human = { kind: "human", user: "eiki" } as const;

/** 既定のブランチが master の bare リモートと、その clone（最初のコミットを push 済み）。main はどこにもない */
async function masterRemoteClone(): Promise<string> {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "deguboard-master-")));
  cleanups.push(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const remote = path.join(root, "remote.git");
  const clone = path.join(root, "a");
  await git(root, ["init", "--quiet", "--bare", "-b", "master", remote]);
  await git(remote, ["config", "receive.autogc", "false"]);
  await git(root, ["clone", "--quiet", remote, clone]);
  await git(clone, ["config", "user.name", "テスト"]);
  await git(clone, ["config", "user.email", "test@example.com"]);
  await git(clone, ["commit", "--quiet", "--allow-empty", "-m", "最初のコミット"]);
  await git(clone, ["push", "--quiet", "origin", "master"]);
  return clone;
}

/** リモートのないリポジトリ。branch に最初のコミットを置く（null ならコミットしない） */
async function localRepo(branch: string, commit: boolean): Promise<string> {
  const local = await createLocalOnlyRepo();
  cleanups.push(local.cleanup);
  await git(local.dir, ["symbolic-ref", "HEAD", `refs/heads/${branch}`]);
  if (commit) await git(local.dir, ["commit", "--quiet", "--allow-empty", "-m", "最初のコミット"]);
  return local.dir;
}

/** init して、その結果の warnings と init の後の文脈を返す */
async function initIn(
  cwd: string,
  input: Parameters<typeof init.run>[1] = {},
): Promise<{ warnings: string[]; ctx: CommandContext }> {
  const first = await openForInit({
    cwd,
    actor: human,
    initialize: {
      newBoard: input.new_board,
      noDataRemote: input.no_data_remote,
      dataRemote: input.data_remote,
      dataBranch: input.data_branch,
    },
  });
  const r = await runCommand(init, first, input);
  return { warnings: r.warnings, ctx: await openContext({ cwd, actor: human }) };
}

describe("既定のブランチが main でないリポジトリの init と最初の claim", () => {
  it("main がなくリモートの既定のブランチが master なら、init は master を git.base_branch に書いて知らせ、最初の claim は master から作業ブランチと worktree を切る", async () => {
    const clone = await masterRemoteClone();
    const { warnings, ctx } = await initIn(clone);
    expect(await ctx.store.readTeamConfigRaw()).toEqual({
      git: { remote: "origin", base_branch: "master" },
    });
    expect(warnings).toContain(
      "Neither this repository nor origin has a branch named main, so config's git.base_branch is master, the default branch of origin: work branches are cut from it and merged into it. To use another branch (for example, when master holds the kanban data of a dg board, not code), run dg config set git.base_branch <branch>",
    );
    await runCommand(ticketCreate, ctx, { title: "A" });
    const claimed = await runCommand(ticketClaim, ctx, { ticket: "t1", branch: "first" });
    expect(claimed.warnings.join("\n")).not.toContain("Could not create the worktree");
    expect(claimed.data).toMatchObject({ base: "master", base_from: "default" });
    const tip = (await git(clone, ["rev-parse", "origin/master"])).stdout.trim();
    expect(claimed.data.branch_base).toBe(tip);
    expect(existsSync(claimed.data.worktree!)).toBe(true);
    expect((await git(claimed.data.worktree!, ["rev-parse", "HEAD"])).stdout.trim()).toBe(tip);
  });

  it("main がなくリモートに届かないときは、手元に残るリモートの既定のブランチの記録（origin/HEAD）を読んで git.base_branch に書く", async () => {
    const clone = await masterRemoteClone();
    // 空のリモートの clone は origin/HEAD を記録しないことがあるので、明示して書く
    await git(clone, ["remote", "set-head", "origin", "master"]);
    await git(clone, ["remote", "set-url", "origin", path.join(clone, "..", "missing.git")]);
    // 届かないリモートのボードの有無はわからないので、new_board がないと init はボードを作らずに止まる
    const { warnings, ctx } = await initIn(clone, { new_board: true });
    expect(await ctx.store.readTeamConfigRaw()).toEqual({
      git: { remote: "origin", base_branch: "master" },
    });
    expect(warnings.join("\n")).toContain(
      "config's git.base_branch is master, the default branch of origin",
    );
  });

  it("main がなくリモートの既定のブランチが --data-branch のブランチなら、init はそれを書かずに main を書き、直し方を知らせる", async () => {
    const clone = await masterRemoteClone();
    await git(clone, ["push", "--quiet", "origin", "master:kanban"]);
    await git(path.join(clone, "..", "remote.git"), ["symbolic-ref", "HEAD", "refs/heads/kanban"]);
    const { warnings, ctx } = await initIn(clone, { no_data_remote: true, data_branch: "kanban" });
    expect(ctx.store.teamConfig.git.base_branch).toBe("main");
    expect(warnings).toContain(
      "Config's git.base_branch is main, the branch that work branches are cut from and merged into, but there is no branch named main in this repository or on origin, and the default branch of origin, kanban, is a branch for kanban data. Before the first claim, set it to the branch that work starts from: dg config set git.base_branch <branch> (this checkout is on master)",
    );
  });

  it("データを別のリポジトリの master に置くボードでも、main がなくコードのリモートの既定のブランチが master なら、init は master を書く", async () => {
    const clone = await masterRemoteClone();
    const data = path.join(clone, "..", "data.git");
    await git(clone, ["init", "--quiet", "--bare", data]);
    const { warnings, ctx } = await initIn(clone, { data_remote: data, data_branch: "master" });
    expect(ctx.store.teamConfig.git).toMatchObject({
      base_branch: "master",
      data_branch: "master",
    });
    expect(warnings.join("\n")).not.toContain("is a branch for kanban data");
  });

  it("--base-branch を渡したときは、main のないリポジトリでも渡した値を書き、base のことは知らせない。リモートにない base の claim は、原因と直し方を警告する", async () => {
    const clone = await masterRemoteClone();
    const { warnings, ctx } = await initIn(clone, { base_branch: "trunk" });
    expect(ctx.store.teamConfig.git.base_branch).toBe("trunk");
    expect(warnings.join("\n")).not.toContain("git.base_branch");
    // リモートのあるリポジトリで base がない（前の版で作ったボードの main など）ときの claim
    await runCommand(ticketCreate, ctx, { title: "A" });
    const claimed = await runCommand(ticketClaim, ctx, { ticket: "t1", branch: "first" });
    expect(claimed.data).toMatchObject({ status: "in_progress", worktree: null });
    const warning = claimed.warnings.find((w) => w.startsWith("Could not create the worktree"));
    expect(warning).toContain("because the ticket's base branch trunk does not exist on origin");
    expect(warning).toContain(
      "(dg config set git.base_branch <branch>; this checkout is on master), then run dg ticket unclaim t1 and claim t1 again",
    );
  });

  it("main がなく既定のブランチもわからない（リモートがない）と、init は main を書いて直し方を警告し、claim の警告は原因と git.base_branch の直し方を示す", async () => {
    const dir = await localRepo("master", true);
    const { warnings, ctx } = await initIn(dir);
    expect(ctx.store.teamConfig.git.base_branch).toBe("main");
    expect(warnings).toContain(
      "Config's git.base_branch is main, the branch that work branches are cut from and merged into, but there is no branch named main in this repository. Before the first claim, set it to the branch that work starts from: dg config set git.base_branch <branch> (this checkout is on master)",
    );
    await runCommand(ticketCreate, ctx, { title: "A" });
    const claimed = await runCommand(ticketClaim, ctx, { ticket: "t1", branch: "first" });
    expect(claimed.data).toMatchObject({ status: "in_progress", worktree: null });
    const warning = claimed.warnings.find((w) => w.startsWith("Could not create the worktree"));
    expect(warning).toContain(
      "because the ticket's base branch main does not exist in this repository",
    );
    expect(warning).toContain(
      "The base came from config's git.base_branch, so set it to the branch that work starts from (dg config set git.base_branch <branch>; this checkout is on master), then run dg ticket unclaim t1 and claim t1 again",
    );
    // 何も切っていない
    expect((await git(dir, ["branch", "--list", "t1-first"])).stdout.trim()).toBe("");
  });

  it("コミットが 1 つもないリポジトリは、init が最初のコミットを先にするよう警告し、claim の警告も次にすること（最初のコミットと claim のし直し）を示す", async () => {
    const dir = await localRepo("main", false);
    const { warnings, ctx } = await initIn(dir);
    expect(ctx.store.teamConfig.git.base_branch).toBe("main");
    expect(warnings).toContain(
      "Config's git.base_branch is main, the branch that work branches are cut from and merged into, but this repository has no commits yet. Before the first claim, make the first commit",
    );
    await runCommand(ticketCreate, ctx, { title: "A" });
    const claimed = await runCommand(ticketClaim, ctx, { ticket: "t1", branch: "first" });
    expect(claimed.data).toMatchObject({ status: "in_progress", worktree: null });
    const warning = claimed.warnings.find((w) => w.startsWith("Could not create the worktree"));
    expect(warning).toContain(
      "because this repository has no commits yet, so the ticket's base branch main does not exist",
    );
    expect(warning).toContain(
      "Make the first commit on main, then run dg ticket unclaim t1 and claim t1 again",
    );
  });
});
