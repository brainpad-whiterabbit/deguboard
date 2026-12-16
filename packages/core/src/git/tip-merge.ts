// 作業ブランチのリモートの先端がマージコミットのときの事実を読む（RN-10）。base を取り込んだだけの更新（2 回以上の取り込みの
// 連なりも）では、取り込む前の先端の見直しを数える。決めるのは facts-judge.ts の読まない関数（baseMergeChain・
// nextInBaseMergeChain・mergedBaseOnto・autoMergeRoute・mergeTreeOutcome・worktreeMergeOutcome）で、ここは親・tree・自動マージの結果を git から集めるだけ

import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { firstLine } from "../errors.js";
import {
  autoMergeRoute,
  baseMergeChain,
  mergeTreeOutcome,
  nextInBaseMergeChain,
  worktreeMergeOutcome,
  type AutoMerge,
  type MergeParents,
  type TipMerge,
} from "./facts-judge.js";
import { baseRef, type BaseFetch, type BranchTip } from "./facts.js";
import type { BaseRepo, GitRepo } from "./repo.js";
import { runGit } from "./run.js";

type MergeRepo = Pick<GitRepo, "topLevel" | "localDir">;

/** 自動マージの git の呼び方。利用者の hooks は動かさない（空の hooksPath）。マージは時間がかかるので長めに待つ */
const mergeOpts = (repo: MergeRepo) =>
  ({ allowFailure: true, localDir: repo.localDir, timeoutMs: 120_000 }) as const;

/**
 * work に base を自動でマージした結果（facts-judge.ts の AutoMerge：tree・競合・git の失敗）。
 * 経路は呼ぶたびに `git --version` を読んで autoMergeRoute が選ぶ（結果は覚えない）：git 2.38 以上は作業ツリーのいらない
 * mergeTreeWriteTree、それより前（動かす条件の git 2.30 から）は一時の worktree の worktreeMergeTree。
 * どちらも rerere を切る（前に手で解いた競合を自動の結果に混ぜない）。競合か失敗かは、git の終了コードと出力から
 * facts-judge.ts の読まない関数（mergeTreeOutcome・worktreeMergeOutcome）が決める
 */
export async function autoMerge(repo: MergeRepo, work: string, base: string): Promise<AutoMerge> {
  let version: string;
  try {
    version = (await runGit(repo.topLevel, ["--version"], mergeOpts(repo))).stdout;
  } catch (error) {
    return failed(error);
  }
  return autoMergeRoute(version) === "merge-tree"
    ? mergeTreeWriteTree(repo, work, base)
    : worktreeMergeTree(repo, work, base);
}

/**
 * work に base を自動でマージした結果の tree。競合した・作れなかったときは null（どちらも、自動マージの結果がないとして
 * 数えない側に倒す呼び手が使う。競合と git の失敗を分ける呼び手は autoMerge）。readTipMerge が 1 回の判定に 1 回だけ呼ぶ
 */
export async function autoMergeTree(
  repo: MergeRepo,
  work: string,
  base: string,
): Promise<string | null> {
  const merged = await autoMerge(repo, work, base);
  return merged.kind === "tree" ? merged.tree : null;
}

/** git を呼べなかった（git がない・時間切れ）ときの結果 */
const failed = (error: unknown): AutoMerge => ({
  kind: "failed",
  reason: firstLine(error instanceof Error ? error.message : String(error)),
});

/**
 * `git merge-tree --write-tree`（git 2.38 から）で、作業ツリーも index も使わずに work と base のマージの結果を作る
 * （結果の読み方は facts-judge.ts の mergeTreeOutcome）
 */
export async function mergeTreeWriteTree(
  repo: MergeRepo,
  work: string,
  base: string,
): Promise<AutoMerge> {
  try {
    return mergeTreeOutcome(
      await runGit(
        repo.topLevel,
        ["-c", "rerere.enabled=false", "merge-tree", "--write-tree", work, base],
        mergeOpts(repo),
      ),
    );
  } catch (error) {
    return failed(error);
  }
}

/**
 * 一時の worktree を work に checkout してコミットなしのマージをし、index から tree を書く（git 2.38 より前の経路。
 * マージの結果の読み方は facts-judge.ts の worktreeMergeOutcome）。worktree は結果によらず消す
 */
export async function worktreeMergeTree(
  repo: MergeRepo,
  work: string,
  base: string,
): Promise<AutoMerge> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "dg-merge-"));
  const opts = mergeOpts(repo);
  const gitFailed = (command: string, r: { code: number; stderr: string }): AutoMerge => ({
    kind: "failed",
    reason: `${command} failed (exit ${r.code}): ${firstLine(r.stderr)}`,
  });
  try {
    const added = await runGit(
      repo.topLevel,
      ["worktree", "add", "--detach", "--", dir, work],
      opts,
    );
    if (added.code !== 0) return gitFailed("git worktree add", added);
    const merged = worktreeMergeOutcome(
      await runGit(
        dir,
        ["-c", "rerere.enabled=false", "merge", "--no-commit", "--no-ff", base],
        opts,
      ),
    );
    if (merged.kind !== "merged") return merged;
    const tree = await runGit(dir, ["write-tree"], opts);
    const out = tree.stdout.trim();
    return tree.code === 0 && out ? { kind: "tree", tree: out } : gitFailed("git write-tree", tree);
  } catch (error) {
    return failed(error);
  } finally {
    const removed = await runGit(repo.topLevel, ["worktree", "remove", "--force", "--", dir], {
      allowFailure: true,
    }).catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
    // worktree remove が消せなかったときも、ディレクトリを消した後の prune で登録を残さない
    if (removed?.code !== 0)
      await runGit(repo.topLevel, ["worktree", "prune"], { allowFailure: true }).catch(
        () => undefined,
      );
  }
}

/**
 * sha がマージコミットなら、親・そのうち base（の先端かその祖先）のコミットであるもの・tree を読む。
 * マージコミットでない・読めないときは undefined。base は比べる base の ref（なければどの親も base のコミットとしない）
 */
async function readMergeCommit(
  repo: GitRepo,
  sha: string,
  base: () => Promise<string | undefined>,
): Promise<(MergeParents & { tree: string }) | undefined> {
  const read = await runGit(repo.dataDir, ["log", "-1", "--format=%P %T", sha], {
    allowFailure: true,
  });
  const fields = read.stdout.trim().split(" ").filter(Boolean);
  const tree = fields.pop();
  const parents = fields;
  if (read.code !== 0 || !tree || parents.length < 2) return undefined;
  const ref = await base();
  const onBase: string[] = [];
  if (ref)
    for (const parent of parents) {
      const r = await runGit(repo.dataDir, ["merge-base", "--is-ancestor", parent, ref], {
        allowFailure: true,
      });
      if (r.code === 0) onBase.push(parent);
    }
  return { parents, onBase, tree };
}

/**
 * 先端（sha）がマージコミットなら、その事実を読む。マージコミットでない・読めないときは undefined。
 * 先端が base を取り込んだだけの形なら、base でない親を辿って、見直した SHA（reviewed）に着くかマージコミットでなくなるまで
 * マージコミットを読む（どこまで辿るかは nextInBaseMergeChain が決める）。
 * 自動マージの結果（autoTree）は時間がかかるので、連なりの先が見直した SHA にあるときだけ、取り込みの回数によらず 1 回だけ作る
 * （見直した SHA に、先端の base の親をマージする）。fetch（base の取り込み）を渡せば、親が base のコミットかを比べる前に呼ぶ。
 * autoMerge は自動マージを作る関数の差し替え（テストが呼んだ回数と引数を見る）
 */
export async function readTipMerge(
  repo: BaseRepo,
  sha: string,
  reviewed: readonly string[],
  opts: { fetch?: BaseFetch | undefined; autoMerge?: typeof autoMergeTree } = {},
): Promise<TipMerge | undefined> {
  let ref: Promise<string | undefined> | undefined;
  // base の ref は、先端がマージコミットと分かってから（fetch の後に）1 回だけ引く。取り込めなくても手元の ref と比べる
  const base = () =>
    (ref ??= (async () => {
      await opts.fetch?.();
      return baseRef(repo);
    })());
  const tip = await readMergeCommit(repo, sha, base);
  if (!tip) return undefined;
  const earlier: Array<MergeParents & { sha: string }> = [];
  const chain = { parents: tip.parents, onBase: tip.onBase, earlier };
  for (let next = nextInBaseMergeChain(chain, reviewed); next !== undefined;) {
    const commit = await readMergeCommit(repo, next, base);
    if (!commit) break;
    earlier.push({ sha: next, parents: commit.parents, onBase: commit.onBase });
    next = nextInBaseMergeChain(chain, reviewed);
  }
  const end = baseMergeChain(chain);
  const autoTree =
    end && reviewed.includes(end.work)
      ? await (opts.autoMerge ?? autoMergeTree)(repo, end.work, end.base)
      : null;
  return { ...chain, tree: tip.tree, autoTree };
}

/**
 * リモートの先端に、マージコミットのときの事実を足す（dg gate の review と dg next の段階が同じ読み方をする）。
 * runs は見直しの Run（見直した SHA を head に持つ）。先端を見直した見直しがあれば、取り込みを調べるまでもないので読まない。
 * fetch は base の取り込み（同じ判定の base の今の先端の読み取りと 1 回にまとめる fetchBaseOnce。facts.ts）。渡さなければ取り込まない
 */
export async function withTipMerge(
  repo: BaseRepo,
  tip: BranchTip,
  runs: ReadonlyArray<{ head?: string | undefined }>,
  opts: { fetch?: BaseFetch | undefined } = {},
): Promise<BranchTip> {
  const reviewed = runs.map((r) => r.head).filter((h): h is string => h !== undefined);
  if (reviewed.length === 0 || reviewed.includes(tip.sha)) return tip;
  const merge = await readTipMerge(repo, tip.sha, reviewed, opts).catch(() => undefined);
  return merge ? { ...tip, merge } : tip;
}
