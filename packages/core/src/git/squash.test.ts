// 手元の squash マージの git の操作（squash.ts。dg merge、ADR-038）を、一時ディレクトリの bare リモート付きリポジトリで確かめる。
// マージしてよいか・止めるかの判定の組み合わせは commands/merge-judge.test.ts が git なしで確かめ、dg merge の流れの代表は
// commands/merge.test.ts が見る。ここは base を読む・squash のコミットを作る・ローカルの base を進める・戻す・push する経路を
// 1 つずつ通し、失敗と push の拒否で何も変えずに理由を返すことを見る
import { chmod, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createFixture, git, openRepo } from "../../test/helpers/git-fixture.js";
import {
  advanceLocalBase,
  createSquashCommit,
  isAncestor,
  pushBase,
  readSquash,
  restoreLocalBase,
  squashedSubjects,
} from "./squash.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((c) => c()));
});

const rev = async (cwd: string, ref = "HEAD") => (await git(cwd, ["rev-parse", ref])).stdout.trim();
const remoteMain = async (cwd: string) =>
  (await git(cwd, ["ls-remote", "origin", "refs/heads/main"])).stdout.split(/\s+/)[0];

async function commitFile(cwd: string, file: string, text: string, message: string) {
  await writeFile(path.join(cwd, file), text);
  await git(cwd, ["add", "--", file]);
  await git(cwd, ["commit", "-q", "-m", message]);
  return rev(cwd);
}

/**
 * main に shared.txt を置いて push し、clone A で作業ブランチ t1 に 2 コミットを積んだ形（clone A は t1 を checkout したまま、
 * main を checkout した worktree はない）。squash は t1 の先端を origin/main に squash したコミット（ref は動かさない）
 */
async function prepared() {
  const f = await createFixture();
  cleanups.push(f.cleanup);
  const a = f.cloneA;
  const main = await commitFile(a, "shared.txt", "共有\n", "共有のファイル");
  await git(a, ["push", "-q", "origin", "HEAD:main"]);
  const { repo } = await openRepo(a);
  await git(a, ["checkout", "-qb", "t1"]);
  await commitFile(a, "work.txt", "作業 1\n", "作業 1");
  const work = await commitFile(a, "work.txt", "作業 1\n作業 2\n", "作業 2");
  /** 別の clone で main を進めて push する */
  const advanceRemoteMain = async (file: string, text: string) => {
    await git(f.cloneB, ["fetch", "-q", "origin"]);
    await git(f.cloneB, ["checkout", "-q", "--detach", "origin/main"]);
    const sha = await commitFile(f.cloneB, file, text, `main を進める（${file}）`);
    await git(f.cloneB, ["push", "-q", "origin", "HEAD:main"]);
    return sha;
  };
  const squash = async () => {
    const created = await createSquashCommit(repo, {
      tree: await rev(a, `${work}^{tree}`),
      parent: main,
      message: "t1 を squash",
    });
    if (!("commit" in created)) throw new Error(created.reason);
    return created.commit;
  };
  return { f, a, repo, main, work, advanceRemoteMain, squash };
}

describe("base の今の先端に squash する事実を読み、squash のコミットを作る", () => {
  it("先端が base を含めば、その tree を使う。base を親に squash のコミットを作り、本文に並べる件名は古い順でマージコミットを除く", async () => {
    const { a, repo, main, work } = await prepared();
    const read = await readSquash(repo, work);
    expect(read).toEqual({
      kind: "read",
      base: main,
      contained: true,
      tree: await rev(a, `${work}^{tree}`),
    });
    if (read.kind !== "read" || read.tree === null) throw new Error("読めていない");

    // 作業ブランチに base を取り込んだマージコミットがあっても、件名に入れない
    await git(a, ["merge", "-q", "--no-ff", "--no-edit", "main"]);
    expect(await squashedSubjects(repo, main, await rev(a))).toEqual(["作業 1", "作業 2"]);
    expect(await squashedSubjects(repo, main, "存在しない")).toEqual([]);

    const created = await createSquashCommit(repo, {
      tree: read.tree,
      parent: read.base,
      message: "t1 を squash\n\n- 作業 1",
    });
    if (!("commit" in created)) throw new Error(created.reason);
    expect(await rev(a, `${created.commit}^@`)).toBe(main);
    expect(await rev(a, `${created.commit}^{tree}`)).toBe(read.tree);
    // ref は動かさない
    expect(await rev(a, "refs/heads/main")).toBe(main);

    // 作れない tree は理由を返す
    const bad = await createSquashCommit(repo, {
      tree: "0".repeat(40),
      parent: main,
      message: "x",
    });
    expect(bad).toEqual({ reason: expect.any(String) });
  });

  it("base が進んでいれば、取り込んだ base の先端と自動マージの tree を読み、衝突すれば tree は null。base を取り込めない・見つからなければ unreadable", async () => {
    const { a, repo, work, advanceRemoteMain } = await prepared();
    const other = await advanceRemoteMain("other.txt", "main\n");
    const read = await readSquash(repo, work);
    expect(read).toMatchObject({ kind: "read", base: other, contained: false });
    if (read.kind !== "read" || read.tree === null) throw new Error("自動マージの tree がない");
    expect((await git(a, ["ls-tree", "--name-only", read.tree])).stdout.split("\n")).toEqual(
      expect.arrayContaining(["other.txt", "shared.txt", "work.txt"]),
    );

    await advanceRemoteMain("work.txt", "main の作業\n");
    expect(await readSquash(repo, work)).toMatchObject({
      kind: "read",
      contained: false,
      tree: null,
    });

    expect(await readSquash(repo, work, async () => ({ reason: "取り込めない" }))).toEqual({
      kind: "unreadable",
      reason: "取り込めない",
    });
    expect(await readSquash({ ...repo, baseBranch: "nope" }, work, async () => undefined)).toEqual({
      kind: "unreadable",
      reason: "base branch nope is not found",
    });
  });

  it("isAncestor は祖先なら true、そうでなければ false、読めなければ undefined", async () => {
    const { repo, main, work } = await prepared();
    expect(await isAncestor(repo, main, work)).toBe(true);
    expect(await isAncestor(repo, work, work)).toBe(true);
    expect(await isAncestor(repo, work, main)).toBe(false);
    expect(await isAncestor(repo, "f".repeat(40), work)).toBeUndefined();
  });
});

describe("ローカルの base を進めて戻す（advanceLocalBase・restoreLocalBase）", () => {
  it("base を checkout した worktree がなければ ref だけを進め、戻すときは前の先端に戻す。進めた後に base が動いていれば戻さない", async () => {
    const { a, repo, main, squash } = await prepared();
    const commit = await squash();
    const advanced = await advanceLocalBase(repo, commit);
    expect(advanced).toEqual({ before: main, worktree: null });
    expect(await rev(a, "refs/heads/main")).toBe(commit);
    if ("reason" in advanced) throw new Error(advanced.reason);

    expect(await restoreLocalBase(repo, commit, advanced)).toBeUndefined();
    expect(await rev(a, "refs/heads/main")).toBe(main);

    // 進めた後に base が別のコミットへ動いたら、戻さずに理由を返す
    await advanceLocalBase(repo, commit);
    await git(a, ["update-ref", "refs/heads/main", main]);
    expect(await restoreLocalBase(repo, commit, advanced)).toEqual({
      reason: "local main moved on after the merge",
    });
    expect(await rev(a, "refs/heads/main")).toBe(main);
  });

  it("ローカルの base がなければ作り、戻すときは消す", async () => {
    const { a, repo, squash } = await prepared();
    const commit = await squash();
    await git(a, ["branch", "-q", "-D", "main"]);
    const advanced = await advanceLocalBase(repo, commit);
    expect(advanced).toEqual({ before: undefined, worktree: null });
    expect(await rev(a, "refs/heads/main")).toBe(commit);
    if ("reason" in advanced) throw new Error(advanced.reason);
    expect(await restoreLocalBase(repo, commit, advanced)).toBeUndefined();
    expect((await git(a, ["branch", "--list", "main"])).stdout.trim()).toBe("");
  });

  it("base を checkout した worktree では作業ツリーごと早送りし、重ならないコミットしていない変更を残す。戻すときも変更を残す", async () => {
    const { a, f, repo, main, squash } = await prepared();
    const commit = await squash();
    const wt = path.join(f.root, "wt-main");
    await git(a, ["worktree", "add", "-q", wt, "main"]);
    await writeFile(path.join(wt, "shared.txt"), "共有\n手元の変更\n");

    const advanced = await advanceLocalBase(repo, commit);
    expect(advanced).toEqual({ before: main, worktree: wt });
    expect(await rev(wt)).toBe(commit);
    expect((await git(wt, ["status", "--porcelain"])).stdout.trim()).toBe("M shared.txt");
    if ("reason" in advanced) throw new Error(advanced.reason);

    expect(await restoreLocalBase(repo, commit, advanced)).toBeUndefined();
    expect(await rev(wt)).toBe(main);
    // 戻したコミットのファイルは消え、手元の変更は残る
    expect((await git(wt, ["status", "--porcelain"])).stdout.trim()).toBe("M shared.txt");
  });

  it("早送りにならない・worktree の変更と重なるときは、理由を返して base を変えない", async () => {
    const { a, f, repo, main, squash } = await prepared();
    const commit = await squash();
    const wt = path.join(f.root, "wt-main");
    await git(a, ["worktree", "add", "-q", wt, "main"]);

    // 進むファイル（work.txt）と重なる手元のファイルがあれば、git が拒む
    await writeFile(path.join(wt, "work.txt"), "手元\n");
    const refused = await advanceLocalBase(repo, commit);
    expect(refused).toEqual({ reason: expect.any(String) });
    expect(await rev(wt)).toBe(main);

    // ローカルの base に squash のコミットにないコミットがあれば、早送りにならない
    const local = await commitFile(wt, "local.txt", "手元のコミット\n", "手元のコミット");
    expect(await advanceLocalBase(repo, commit)).toEqual({
      reason: `local main (${local.slice(0, 8)}) cannot be fast-forwarded to ${commit.slice(0, 8)}`,
    });
    expect(await rev(a, "refs/heads/main")).toBe(local);
  });
});

describe("ローカルの base を push する（pushBase）", () => {
  it("リモートの base を進め、リモートの base が先に進んでいれば強制せずに拒まれた理由（hint を除く）を返す。コードのリモートがなければ push しない", async () => {
    const { a, repo, main, squash, advanceRemoteMain } = await prepared();
    const commit = await squash();
    await advanceLocalBase(repo, commit);

    expect(await pushBase({ ...repo, codeRemote: null })).toBeUndefined();
    expect(await remoteMain(a)).toBe(main);

    const other = await advanceRemoteMain("other.txt", "main\n");
    const rejected = await pushBase(repo);
    expect(rejected?.reason).toContain("[rejected]");
    expect(rejected?.reason).not.toContain("hint:");
    expect(await remoteMain(a)).toBe(other);

    // リモートの base を戻すと、早送りの push は通る
    await git(a, ["push", "-q", "--force", "origin", `${main}:refs/heads/main`]);
    expect(await pushBase(repo)).toBeUndefined();
    expect(await remoteMain(a)).toBe(commit);
  });

  it("利用者の pre-push のフックが止めれば、その文を理由に入れて返す", async () => {
    const { a, repo, main, squash } = await prepared();
    const commit = await squash();
    await advanceLocalBase(repo, commit);
    const hook = path.join(repo.commonDir, "hooks", "pre-push");
    await mkdir(path.dirname(hook), { recursive: true });
    await writeFile(hook, "#!/bin/sh\necho 'base への push は止める' >&2\nexit 1\n");
    await chmod(hook, 0o755);
    const refused = await pushBase(repo);
    expect(refused?.reason).toContain("base への push は止める");
    expect(await remoteMain(a)).toBe(main);
  });
});
