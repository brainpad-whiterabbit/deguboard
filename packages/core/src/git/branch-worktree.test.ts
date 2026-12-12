// 一時の worktree（withTemporaryWorktree）を本物の git で確かめる：use が投げても登録とディレクトリを残さない・
// コミットの SHA でない値を拒む・殺されて残った一時の worktree は片付けずに残し、次の実行を妨げない。
// 統合チケットの検査として通す経路は commands/promote.test.ts が確かめる

import { access, readdir } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createLocalOnlyRepo, git } from "../../test/helpers/git-fixture.js";
import { OperationError } from "../errors.js";
import { withTemporaryWorktree } from "./branch-worktree.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((c) => c()));
});

/** コミットを 1 つ持つリモートのないリポジトリと、一時の worktree を置く場所 */
async function repoWithCommit() {
  const local = await createLocalOnlyRepo();
  cleanups.push(local.cleanup);
  await git(local.dir, ["commit", "-q", "--allow-empty", "-m", "最初"]);
  const sha = (await git(local.dir, ["rev-parse", "HEAD"])).stdout.trim();
  const root = path.join(path.dirname(local.dir), "worktrees");
  const repo = { topLevel: local.dir };
  const registered = async () =>
    (await git(local.dir, ["worktree", "list", "--porcelain"])).stdout
      .split("\n")
      .filter((line) => line.startsWith("worktree "));
  return { repo, sha, root, registered };
}

describe("withTemporaryWorktree", () => {
  it("use が投げると、その例外をそのまま投げ、worktree の登録もディレクトリも残さない", async () => {
    const { repo, sha, root, registered } = await repoWithCommit();
    const before = await registered();
    let used: string | undefined;
    const thrown = new Error("検査の途中で投げる");
    await expect(
      withTemporaryWorktree(repo, { sha, root, prefix: ".dg-check-t1-" }, async (dir) => {
        used = dir;
        // 使っている間は HEAD を外して sha を checkout している
        expect((await git(dir, ["rev-parse", "HEAD"])).stdout.trim()).toBe(sha);
        throw thrown;
      }),
    ).rejects.toBe(thrown);
    expect(path.basename(used!)).toMatch(/^\.dg-check-t1-/);
    await expect(access(used!)).rejects.toThrow();
    expect(await readdir(root)).toEqual([]);
    expect(await registered()).toEqual(before);
  });

  it.each(["main", "HEAD", "-x", "abc1234", `${"0".repeat(39)}g`])(
    "コミットの SHA でない値（%s）は REJECTED で拒み、場所も作らず use も呼ばない",
    async (sha) => {
      const { repo, root } = await repoWithCommit();
      let called = false;
      const error = await withTemporaryWorktree(
        repo,
        { sha, root, prefix: ".dg-check-t1-" },
        () => {
          called = true;
          return Promise.resolve();
        },
      ).then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(error).toBeInstanceOf(OperationError);
      expect(error).toMatchObject({ code: "REJECTED" });
      expect(called).toBe(false);
      await expect(access(root)).rejects.toThrow();
    },
  );

  it("殺されて残った一時の worktree は片付けずに残し、次の実行は別の場所に作って回る", async () => {
    const { repo, sha, root, registered } = await repoWithCommit();
    // dg が finally の前に殺された跡：登録とディレクトリが残る
    const stale = path.join(root, ".dg-check-t1-stale");
    await git(repo.topLevel, ["worktree", "add", "-q", "--detach", "--", stale, sha]);
    const before = await registered();

    const ran = await withTemporaryWorktree(repo, { sha, root, prefix: ".dg-check-t1-" }, (dir) =>
      Promise.resolve(dir),
    );
    expect(ran).not.toBe(stale);
    await expect(access(ran)).rejects.toThrow();
    // 残った方は、同じ prefix の別の dg が使っている最中のものと見分けられないので触らない
    await access(stale);
    expect(await registered()).toEqual(before);
    expect(await readdir(root)).toEqual([".dg-check-t1-stale"]);
  });
});
