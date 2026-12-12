// 作業ブランチを base に手元で squash マージする git の操作（dg merge。commands/merge.ts、ADR-038）。
// ここは git を読んで書くだけで、マージしてよいか・止めるかは commands/merge-judge.ts の読まない関数が決める。
// squash のコミットは、作業ツリーを使わずに作る（マージの結果の tree を親が base の先端のコミットにする）：base を checkout した
// worktree がなくても、そこにコミットしていない変更があっても、同じ結果になる。base の ref を進めるのは、その後の早送りだけ

import { firstLine } from "../errors.js";
import { baseContainment, baseRefName, localTip, type BaseFetch } from "./facts.js";
import type { BaseRepo, GitRepo } from "./repo.js";
import { GitError, runGit } from "./run.js";
import { autoMergeTree } from "./tip-merge.js";
import { findBranchWorktree } from "./worktree.js";

/**
 * commit を base の今の先端に squash するための事実。base は base の今の先端（リモートがあれば取り込んだ追跡ブランチ）、
 * contained は commit がそれを含むか、tree はマージの結果の tree（衝突した・作れなかったときは null）。
 * unreadable は base を取り込めない・読めない
 */
export type SquashRead =
  | { kind: "unreadable"; reason: string }
  | { kind: "read"; base: string; contained: boolean; tree: string | null };

/**
 * commit を base の今の先端にマージした結果を読む（品質ゲートの mergeable と、dg merge が作る squash のコミットが同じ読み方をする）。
 * commit が base の先端を含めば、結果は commit の tree そのもの（マージしない）。含まなければ自動マージの tree（tip-merge.ts の
 * autoMergeTree。利用者の hooks と rerere を使わない）。fetch は同じ判定の中で base の取り込みを 1 回にまとめるもの（fetchBaseOnce）
 */
export async function readSquash(
  repo: BaseRepo,
  commit: string,
  fetch?: BaseFetch,
): Promise<SquashRead> {
  const read = await baseContainment(repo, commit, fetch);
  if ("reason" in read) return { kind: "unreadable", reason: read.reason };
  if (!read.contained)
    return {
      kind: "read",
      base: read.sha,
      contained: false,
      tree: await autoMergeTree(repo, commit, read.sha),
    };
  const tree = await runGit(
    repo.dataDir,
    ["rev-parse", "--verify", "--quiet", `${commit}^{tree}`],
    {
      allowFailure: true,
    },
  );
  const out = tree.stdout.trim();
  if (tree.code !== 0 || !out)
    return { kind: "unreadable", reason: `cannot read the tree of ${commit.slice(0, 8)}` };
  return { kind: "read", base: read.sha, contained: true, tree: out };
}

/** a が b の祖先か（同じコミットも真）。読めなければ undefined */
export async function isAncestor(
  repo: GitRepo,
  a: string,
  b: string,
): Promise<boolean | undefined> {
  const r = await runGit(repo.dataDir, ["merge-base", "--is-ancestor", a, b], {
    allowFailure: true,
  });
  return r.code === 0 ? true : r.code === 1 ? false : undefined;
}

/** squash のコミットの本文に並べる、base にない作業ブランチのコミットの件名（古い順。マージコミットは除く）。読めなければ空 */
export async function squashedSubjects(
  repo: GitRepo,
  base: string,
  head: string,
): Promise<string[]> {
  const r = await runGit(
    repo.dataDir,
    ["log", "--no-merges", "--reverse", "--format=%s", `${base}..${head}`],
    { allowFailure: true },
  );
  return r.code === 0 ? r.stdout.split("\n").filter((l) => l.trim() !== "") : [];
}

/**
 * tree を中身に、parent を親に持つコミットを作る（ref は動かさない）。作者とコミッタは呼んだ人の git の設定。
 * 作れなければ（名前とメールの設定がない など）理由を返す
 */
export function createSquashCommit(
  repo: GitRepo,
  input: { tree: string; parent: string; message: string },
): Promise<{ commit: string } | { reason: string }> {
  return createTreeCommit(repo, { ...input, parents: [input.parent] });
}

/**
 * tree を中身に、parents を親に持つコミットを作る（ref は動かさない）。親が 2 つならマージコミットになる：照合が、付け替えた base を
 * 作業ブランチへ取り込むコミット（commands/base-retarget.ts。親は作業の先端・base の先端の順で、git merge と同じ）を、
 * 作業ツリーを使わずに作る。作れなければ理由を返す
 */
export async function createTreeCommit(
  repo: GitRepo,
  input: { tree: string; parents: readonly string[]; message: string },
): Promise<{ commit: string } | { reason: string }> {
  try {
    const r = await runGit(
      repo.topLevel,
      ["commit-tree", input.tree, ...input.parents.flatMap((p) => ["-p", p]), "-m", input.message],
      { allowFailure: true },
    );
    const out = r.stdout.trim();
    return r.code === 0 && out
      ? { commit: out }
      : { reason: firstLine(r.stderr) || "git commit-tree failed" };
  } catch (error) {
    if (error instanceof GitError) return { reason: firstLine(error.message) };
    throw error;
  }
}

/** ローカルの base を進めた結果。before は進める前の先端（なかったら undefined）、worktree は base を checkout していた worktree */
export interface AdvancedBase {
  before: string | undefined;
  worktree: string | null;
}

/**
 * ローカルの base を commit へ早送りする（dg merge の squash のコミットと、PR のマージを見た後のリモートの base の先端。
 * commands/base-update.ts）。base を checkout した worktree があれば、そこで git merge --ff-only を回す
 * （作業ツリーも進める。コミットしていない変更は、進むファイルと重ならなければ残り、重なれば git が拒む）。なければ ref だけを
 * 前の値と比べて進める（その間に動いていれば拒まれる）。早送りにならない・拒まれたときは理由を返し、何も変えない
 */
export async function advanceLocalBase(
  repo: BaseRepo,
  commit: string,
): Promise<AdvancedBase | { reason: string }> {
  const ref = baseRefName(repo, true);
  const before = await localTip(repo, repo.baseBranch);
  const worktree = await findBranchWorktree(repo, repo.baseBranch);
  if (before !== undefined && (await isAncestor(repo, before, commit)) !== true)
    return {
      reason: `local ${repo.baseBranch} (${before.slice(0, 8)}) cannot be fast-forwarded to ${commit.slice(0, 8)}`,
    };
  const r = worktree
    ? await runGit(worktree, ["merge", "--ff-only", "--quiet", commit], {
        allowFailure: true,
        timeoutMs: 120_000,
      })
    : await runGit(repo.topLevel, ["update-ref", ref, commit, before ?? ""], {
        allowFailure: true,
      });
  return r.code === 0
    ? { before, worktree }
    : { reason: firstLine(r.stderr) || `could not advance local ${repo.baseBranch}` };
}

/**
 * advanceLocalBase で進めたローカルの base を、進める前に戻す（マージの記録を書けなかったとき）。base が commit のままのときだけ戻す。
 * worktree では git reset --keep で戻す（コミットしていない変更を残す）。戻せなければ理由を返す
 */
export async function restoreLocalBase(
  repo: BaseRepo,
  commit: string,
  advanced: AdvancedBase,
): Promise<{ reason: string } | undefined> {
  const ref = baseRefName(repo, true);
  const { before, worktree } = advanced;
  if ((await localTip(repo, repo.baseBranch)) !== commit)
    return { reason: `local ${repo.baseBranch} moved on after the merge` };
  const r =
    worktree && before !== undefined
      ? await runGit(worktree, ["reset", "--keep", "--quiet", before], { allowFailure: true })
      : before !== undefined
        ? await runGit(repo.topLevel, ["update-ref", ref, before, commit], { allowFailure: true })
        : await runGit(repo.topLevel, ["update-ref", "-d", ref, commit], { allowFailure: true });
  return r.code === 0 ? undefined : { reason: firstLine(r.stderr) || "git could not reset it" };
}

/**
 * ローカルの base をコードのリモートへ push する（強制しない。リモートの base が進んでいれば拒まれる）。利用者の pre-push の
 * フックは回す（base への push を止めるフックは、その意図のとおりに止める）。リモートがなければ呼ばない。拒まれたら理由を返す
 */
export async function pushBase(repo: BaseRepo): Promise<{ reason: string } | undefined> {
  if (!repo.codeRemote) return undefined;
  const ref = baseRefName(repo, true);
  try {
    const r = await runGit(repo.topLevel, ["push", repo.codeRemote, `${ref}:${ref}`], {
      allowFailure: true,
      timeoutMs: 120_000,
    });
    if (r.code === 0) return undefined;
    // 拒まれた理由は 1 行に収まらない（フックの文・「! [rejected]」・hint の行に分かれる）ので、hint を除いた終わりの数行を返す
    const lines = r.stderr
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l !== "" && !l.startsWith("hint:"));
    return { reason: lines.slice(-6).join("\n") || "git push failed" };
  } catch (error) {
    if (error instanceof GitError) return { reason: firstLine(error.message) };
    throw error;
  }
}
