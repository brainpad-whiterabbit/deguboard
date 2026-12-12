// 作業ブランチの worktree を作る（ST-3）。claim（core/commands）が呼ぶ git の手順なので git の層に置く（ADR-031）。
// git は引数配列で呼び、シェルを経由しない

import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { OperationError } from "../errors.js";
import type { GitRepo, RepoPaths } from "./repo.js";
import { runGit } from "./run.js";
import { findBranchWorktree } from "./worktree.js";
import { isSafeBranchName } from "../model/common.js";

export { isSafeBranchName };

/** worktree.root（`<repo>` を置き換え、メインの作業ツリーからの相対）にブランチ名をつないだ場所 */
export function defaultWorktreePath(
  repo: Pick<RepoPaths, "commonDir" | "topLevel">,
  root: string,
  branch: string,
): string {
  const main =
    path.basename(repo.commonDir) === ".git" ? path.dirname(repo.commonDir) : repo.topLevel;
  const resolvedRoot = path.resolve(main, root.replaceAll("<repo>", path.basename(main)));
  return path.join(resolvedRoot, branch);
}

/** 作業ブランチの起点。リモートがあれば取り込んでから <remote>/<base>、なければローカルの <base> */
export async function branchStartPoint(
  cwd: string,
  repo: Pick<GitRepo, "codeRemote">,
  base: string,
): Promise<string> {
  // base は config（Git で共有される）から来るので、ここでも検査する
  if (!isSafeBranchName(base)) {
    throw new OperationError("REJECTED", `Cannot be used as the base branch name: ${base}`);
  }
  if (!repo.codeRemote) return base;
  await runGit(cwd, ["fetch", "--", repo.codeRemote, base], { timeoutMs: 120_000 });
  return `${repo.codeRemote}/${base}`;
}

/**
 * base から作業ブランチ branch を切り、dir に checkout した worktree を作る。上流は付けない（--no-track）。
 * start（コミットの SHA）を渡すと取り込まずにそこから切る（claim が `branch_base` に記録した起点と同じにする。ST-4）
 */
export async function createBranchWorktree(
  cwd: string,
  repo: Pick<GitRepo, "codeRemote">,
  input: { branch: string; base: string; dir: string; start?: string | undefined },
): Promise<{ branch: string; path: string; base: string }> {
  if (!isSafeBranchName(input.branch)) {
    throw new OperationError("REJECTED", `Cannot be used as a branch name: ${input.branch}`);
  }
  if (input.start !== undefined && !/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(input.start)) {
    throw new OperationError("REJECTED", `Cannot be used as a start commit: ${input.start}`);
  }
  const start = input.start ?? (await branchStartPoint(cwd, repo, input.base));
  await runGit(cwd, ["worktree", "add", "--no-track", "-b", input.branch, "--", input.dir, start]);
  return { branch: input.branch, path: input.dir, base: start };
}

/**
 * コミット sha を HEAD を外して checkout した一時の worktree を root の下に作り、その場所で use を回して、終わったら消す
 * （use が失敗しても投げても消す）。ブランチを checkout しないので、同じブランチのほかの worktree とぶつからない。
 * 場所は root の下の `<prefix><乱数>`：worktree.root と同じ場所に置き、準備のコマンド（依存の導入など）が
 * 作業ブランチの worktree と同じ条件で動くようにする。作れなければ投げる。
 * dg が殺されて finally に届かなかった一時の worktree（登録とディレクトリ）は、次の実行でも片付けずに残す：
 * 同じ prefix の別の dg（同じチケットの検査を別の端末で回している）が使っている最中のものと、外から見分けられないため。
 * 残ったものは HEAD を外しているのでブランチの checkout とぶつからず、次の実行は mkdtemp で別の場所に作るので妨げない
 * （branch-worktree.test.ts が確かめる）。消すのは人が `git worktree remove --force <dir>` で行う
 */
export async function withTemporaryWorktree<T>(
  repo: Pick<RepoPaths, "topLevel">,
  input: { sha: string; root: string; prefix: string },
  use: (dir: string) => Promise<T>,
): Promise<T> {
  if (!/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(input.sha)) {
    throw new OperationError("REJECTED", `Cannot be used as a commit: ${input.sha}`);
  }
  await mkdir(input.root, { recursive: true });
  const dir = await mkdtemp(path.join(input.root, input.prefix));
  try {
    await runGit(repo.topLevel, ["worktree", "add", "--detach", "--", dir, input.sha]);
    return await use(dir);
  } finally {
    // 検査や準備が作ったファイル（node_modules など）ごと消す。git が消せなくても、ディレクトリを消して登録を片付ける
    await runGit(repo.topLevel, ["worktree", "remove", "--force", "--", dir], {
      allowFailure: true,
    });
    await rm(dir, { recursive: true, force: true });
    await runGit(repo.topLevel, ["worktree", "prune"], { allowFailure: true });
  }
}

/**
 * ブランチ branch の worktree を用意して場所を返す（claim。ST-3）。既にそのブランチの worktree があればそれを返し、
 * ローカルにブランチだけ残っていれば（unclaim の後など）そのブランチを dir に checkout し、なければ base から切って dir に作る。
 * created は今作ったかどうか（既存のものは false）。worktree.setup を回すかの判断に使う（t621）
 */
export async function ensureBranchWorktree(
  repo: GitRepo,
  input: { branch: string; base: string; dir: string; start?: string | undefined },
): Promise<{ path: string; created: boolean }> {
  const existing = await findBranchWorktree(repo, input.branch);
  if (existing) return { path: existing, created: false };
  const local = await runGit(
    repo.topLevel,
    ["show-ref", "--verify", "--quiet", `refs/heads/${input.branch}`],
    { allowFailure: true },
  );
  if (local.code === 0) {
    await runGit(repo.topLevel, ["worktree", "add", "--", input.dir, input.branch]);
    return { path: input.dir, created: true };
  }
  return { path: (await createBranchWorktree(repo.topLevel, repo, input)).path, created: true };
}
