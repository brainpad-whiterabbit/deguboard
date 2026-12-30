// 既定の base（config の git.base_branch）のブランチがあるかと、コードのリモートの既定のブランチを読む。
// dg init が新しいボードに書く base を決める事実と、base がなくて worktree を作れなかった claim の警告に要る事実
// （決めるのは commands/base-missing-judge.ts。ここは読むだけで、何も書かず、fetch もしない）

import type { GitRepo } from "./repo.js";
import { GitError, runGit } from "./run.js";

type HeadRepo = Pick<GitRepo, "topLevel">;

async function refExists(repo: HeadRepo, ref: string): Promise<boolean> {
  return (
    (await runGit(repo.topLevel, ["show-ref", "--verify", "--quiet", ref], { allowFailure: true }))
      .code === 0
  );
}

/**
 * git ls-remote --symref <remote> HEAD refs/heads/<fallback> の出力から、リモートの既定のブランチ（HEAD が指すブランチ）と、
 * fallback のブランチがあるかを読む。HEAD の symref の行がなければ（空のリモート・HEAD を外したリモート）既定は undefined
 */
export function parseRemoteHead(
  stdout: string,
  fallback: string,
): { remoteDefault: string | undefined; fallbackExists: boolean } {
  let remoteDefault: string | undefined;
  let fallbackExists = false;
  for (const line of stdout.split("\n")) {
    const [left, name] = line.trim().split("\t");
    if (name === "HEAD" && left?.startsWith("ref: refs/heads/"))
      remoteDefault = left.slice("ref: refs/heads/".length) || undefined;
    if (name === `refs/heads/${fallback}`) fallbackExists = true;
  }
  return { remoteDefault, fallbackExists };
}

/**
 * メインの作業ツリーの HEAD：今いるブランチ（HEAD を外していれば undefined）と、コミットがまだないか（最初のコミットの前）
 */
export async function readHead(
  repo: HeadRepo,
): Promise<{ current: string | undefined; unborn: boolean }> {
  const branch = await runGit(repo.topLevel, ["symbolic-ref", "--quiet", "--short", "HEAD"], {
    allowFailure: true,
  });
  const commit = await runGit(
    repo.topLevel,
    ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"],
    {
      allowFailure: true,
    },
  );
  return {
    current: branch.code === 0 ? branch.stdout.trim() || undefined : undefined,
    unborn: commit.code !== 0,
  };
}

/** dg init が新しいボードの base を決めるのに読む事実（commands/base-missing-judge.ts の InitBaseFacts の、git から読む分） */
export interface InitBaseRead {
  fallbackExists: boolean;
  remote?: string;
  remoteDefault?: string;
  current?: string;
  unborn: boolean;
}

/**
 * fallback（main）のブランチが手元かコードのリモートにあるかと、ないときのリモートの既定のブランチを読む。
 * 手元のブランチか追跡ブランチがあれば、リモートには聞かない（main のあるリポジトリの init を遅くしない）。なければ
 * git ls-remote --symref でリモートに聞く：clone の時に書かれた手元の <remote>/HEAD は、リモートで既定のブランチを変えても
 * 古いままなので、届かないときの代わりにだけ読む。リモートに届かず手元にも記録がなければ、既定はわからない（undefined）
 */
export async function readInitBaseFacts(
  repo: Pick<GitRepo, "topLevel" | "codeRemote">,
  fallback: string,
): Promise<InitBaseRead> {
  const remote = repo.codeRemote ?? undefined;
  if (
    (await refExists(repo, `refs/heads/${fallback}`)) ||
    (remote !== undefined && (await refExists(repo, `refs/remotes/${remote}/${fallback}`)))
  )
    return { fallbackExists: true, ...(remote ? { remote } : {}), unborn: false };
  const head = await readHead(repo);
  const read: InitBaseRead = {
    fallbackExists: false,
    unborn: head.unborn,
    ...(head.current ? { current: head.current } : {}),
  };
  if (remote === undefined) return read;
  read.remote = remote;
  let asked: Awaited<ReturnType<typeof runGit>> | undefined;
  try {
    asked = await runGit(
      repo.topLevel,
      ["ls-remote", "--symref", "--", remote, "HEAD", `refs/heads/${fallback}`],
      { allowFailure: true, timeoutMs: 30_000 },
    );
  } catch (error) {
    // 時間切れ・git を起動できない：届かないときと同じに、手元の記録を読む
    if (!(error instanceof GitError)) throw error;
  }
  if (asked?.code === 0) {
    const parsed = parseRemoteHead(asked.stdout, fallback);
    if (parsed.fallbackExists) return { ...read, fallbackExists: true };
    if (parsed.remoteDefault !== undefined) read.remoteDefault = parsed.remoteDefault;
    return read;
  }
  const local = await runGit(
    repo.topLevel,
    ["symbolic-ref", "--quiet", "--short", `refs/remotes/${remote}/HEAD`],
    { allowFailure: true },
  );
  const lead = `${remote}/`;
  const name = local.stdout.trim();
  if (local.code === 0 && name.startsWith(lead) && name.length > lead.length)
    read.remoteDefault = name.slice(lead.length);
  return read;
}
