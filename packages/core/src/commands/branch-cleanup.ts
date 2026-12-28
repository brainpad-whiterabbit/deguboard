// マージの後の片付け（作業ブランチの worktree・ローカルとリモートのブランチを消す）。
// dg pr merge（pr.ts。gh の --delete-branch の前後）と、dg merge（merge.ts。手元の squash の後）と、
// 照合がチケットを done にしたとき（setup.ts の sync）が使う。
// 積み上げた作業が base にしている作業ブランチは、マージでは消さずに、付け替えた後の sync に任せる（keptForStackedWork）。
// 統合チケットの元のブランチは、dg が作ったと記録したものだけ消す（branchDeletionFor）。dg pr merge・dg merge は、この 2 つを
// deletesBranchAfterMerge で合わせて決める。
// エージェントが git を直接呼んで片付けないように、消すのも、消せない理由と消し方を伝えるのも dg が行う（t849）

import path from "node:path";
import { firstLine } from "../errors.js";
import { baseTip, localTip } from "../git/facts.js";
import { onBase } from "../git/repo.js";
import { runGit } from "../git/run.js";
import { findBranchWorktree } from "../git/worktree.js";
import {
  decideBranchDeletion,
  promoteBranchKeptWarning,
  workHandlingOf,
  type BranchDeletion,
} from "../model/promote.js";
import type { Ticket } from "../model/ticket.js";
import { shellQuote as q } from "../shell-quote.js";
import type { CommandContext } from "./define.js";
import { sortedDocs } from "./helpers.js";
import { prBaseEditHow } from "./pr-base.js";
import {
  promoteBranchInUseWarning,
  remoteBranchKeptWarning,
  stackedBranchKeptWarning,
  ticketsStackedOn,
  type PrLeftOnBranch,
} from "./reconcile-judge.js";

/** 消したもの。消さなかった・もともとなかったものは null */
export interface RemovedWork {
  /** 消した worktree のパス */
  worktree: string | null;
  /** 消したローカルのブランチの名前 */
  local_branch: string | null;
  /** 消したリモートのブランチ（`<remote>/<branch>`） */
  remote_branch: string | null;
}

/** 照合が done にしたチケットの、片付けの対象 */
export interface MergedWork {
  id: string;
  branch: string;
  /** チケットの base のブランチ名（commands/ticket-base.ts の baseOfTicket）。先端がマージ済みかは、この base に入っているかで確かめる */
  base: string;
  /**
   * マージされた先端のコミット：マージされた PR の先端（gh の headRefOid）か、dg merge が手元で squash した作業ブランチの先端
   * （チケットの merged.head）。どちらもない・読めないときは undefined（base に入っているかだけで判定する）
   */
  mergedHead?: string | undefined;
}

/** 手で消すコマンド。どれも、名前とパスをシェルにそのまま打てる形に囲む */
const deleteLocalBranch = (branch: string): string => `git branch -D ${q(branch)}`;
const deleteRemoteBranch = (remote: string, branch: string): string =>
  `git push ${q(remote)} --delete ${q(branch)}`;

/** 作業ブランチの残りを手で消すコマンドの列（worktree・ローカル・リモートの順）。残っていないものは null を渡す */
export function cleanupByHand(left: {
  worktree: { dir: string; force: boolean } | null;
  localBranch: string | null;
  remoteBranch: { remote: string; branch: string } | null;
}): string {
  const { worktree, localBranch, remoteBranch } = left;
  return [
    ...(worktree
      ? [`git worktree remove ${worktree.force ? "--force " : ""}${q(worktree.dir)}`]
      : []),
    ...(localBranch !== null ? [deleteLocalBranch(localBranch)] : []),
    ...(remoteBranch ? [deleteRemoteBranch(remoteBranch.remote, remoteBranch.branch)] : []),
  ].join(", ");
}

/**
 * マージの後に、チケットの作業ブランチを消すか（dg pr merge・dg merge・照合が done にしたとき）。asked は消すように言われたか
 * （`--delete-branch`、省いたら config の merge.delete_branch）。決めるのは何も読まない model/promote.ts の decideBranchDeletion で、
 * ここは dg が作ったと記録したブランチ（Epic・Iteration の base_created）を索引から引いて渡す。統合チケット（TK-16）の元の
 * ブランチは、その記録があるものだけ消す
 */
export function branchDeletionFor(
  ctx: Pick<CommandContext, "store">,
  ticket: Pick<Ticket, "promote">,
  asked: boolean,
): BranchDeletion {
  const createdByDg = [...ctx.store.epics.values(), ...ctx.store.iterations.values()].flatMap(
    (doc) => (doc.data.base_created ? [doc.data.base_created.branch] : []),
  );
  return decideBranchDeletion({ ticket, asked, createdByDg });
}

/**
 * 作業ブランチを base にしている終わっていないチケットがあって消さなかったときの警告を選ぶ（keptForStackedWork の warn）。
 * 普通のチケットは usual（マージでは stackedBranchKeptWarning、sync では stackedBranchNotRetargetedWarning）。
 * 統合チケットは、照合がその作業を付け替えないので、sync を待たせない文にする
 */
export function stackedWarningOf(
  ticket: Pick<Ticket, "promote">,
  usual: typeof stackedBranchKeptWarning = stackedBranchKeptWarning,
): typeof stackedBranchKeptWarning {
  return workHandlingOf(ticket).retargetsStackedWork ? usual : promoteBranchInUseWarning;
}

/**
 * マージするチケットの作業ブランチを、積み上げた作業（このブランチを base にしている、終わっていないチケット。TK-15）のために
 * 残すか。残すなら警告を足して true を返し、dg pr merge・dg merge は worktree もブランチも消さない（ST-11）：
 * 付け替えは、このチケットが done になった sync が行う。その前に消すと、後のチケットは base をなくし、PR は GitHub が閉じる。
 * 残したものは、付け替えた後に sync が消す（merge.delete_branch が true のとき。false なら警告のコマンドで人が消す）。
 * 手元のデータで決める（リモートを読まない）。決めるのは reconcile-judge.ts の ticketsStackedOn。
 * sync も、done にしたチケットの片付けの前に呼ぶ（warn は stackedBranchNotRetargetedWarning）：付け替えを書き込んだ後も
 * このブランチを base にしているチケットは、この sync が付け替えなかったもの
 */
export async function keptForStackedWork(
  ctx: CommandContext,
  ticket: { id: string; branch?: string | undefined },
  warnings: string[],
  warn: typeof stackedBranchKeptWarning = stackedBranchKeptWarning,
): Promise<boolean> {
  const { branch } = ticket;
  if (branch === undefined) return false;
  const stacked = ticketsStackedOn(
    ticket,
    sortedDocs(ctx.store.tickets.values()).map((doc) => doc.data),
  );
  if (stacked.length === 0) return false;
  const dir = await findBranchWorktree(ctx.repo, branch);
  const remote = ctx.repo.codeRemote;
  const byHand = cleanupByHand({
    worktree: dir !== null ? { dir, force: false } : null,
    localBranch: branch,
    remoteBranch: remote ? { remote, branch } : null,
  });
  warnings.push(warn(ticket.id, branch, stacked, byHand));
  return true;
}

/**
 * dg pr merge・dg merge が、マージの後に作業ブランチと worktree を消すか。asked は消すように言われたか（`--delete-branch`、省いたら
 * config の merge.delete_branch）。統合チケット（TK-16）の元のブランチで dg が作ったと記録していないもの（branchDeletionFor）と、
 * 積み上げた作業が base にしているもの（keptForStackedWork。ST-11）は消さず、残す理由の警告を warnings に足して false を返す
 */
export async function deletesBranchAfterMerge(
  ctx: CommandContext,
  ticket: Pick<Ticket, "id" | "branch" | "promote">,
  asked: boolean,
  warnings: string[],
): Promise<boolean> {
  const deletion = branchDeletionFor(ctx, ticket, asked);
  if (deletion.kept !== undefined)
    warnings.push(promoteBranchKeptWarning(ticket.id, deletion.kept));
  if (!deletion.delete) return false;
  return !(await keptForStackedWork(ctx, ticket, warnings, stackedWarningOf(ticket)));
}

/**
 * 作業ブランチを checkout した worktree を消す（gh がローカルのブランチを消せるように）。消したパスを返す（消さなかったら null）。
 * 呼んだ作業ツリーそのもの・未コミットの変更がある worktree は消さずに warnings に出す（作業を失わない。gh がローカルのブランチを
 * 消せなければ gh の警告になる）
 */
export async function removeBranchWorktree(
  ctx: CommandContext,
  branch: string,
  warnings: string[],
): Promise<string | null> {
  const dir = await findBranchWorktree(ctx.repo, branch);
  if (!dir) return null;
  if (path.resolve(dir) === path.resolve(ctx.repo.topLevel)) {
    warnings.push(
      `Called from the worktree of branch ${branch}, so the worktree is not deleted (the local branch remains. Call it from the main worktree)`,
    );
    return null;
  }
  const removed = await runGit(ctx.repo.topLevel, ["worktree", "remove", "--", dir], {
    allowFailure: true,
  });
  if (removed.code !== 0) {
    warnings.push(
      `Could not delete worktree ${dir} (${firstLine(removed.stderr)}). Move anything you need out, then delete it`,
    );
    return null;
  }
  return dir;
}

/**
 * リモートにある作業ブランチの先端の SHA（追跡 ref は古いことがあるので ls-remote で読む）。
 * ブランチがなければ null、リモートがない・読めないときは undefined（不明）
 */
async function remoteBranchTip(
  ctx: CommandContext,
  branch: string,
): Promise<string | null | undefined> {
  if (!ctx.repo.codeRemote) return undefined;
  const listed = await runGit(
    ctx.repo.topLevel,
    ["ls-remote", "--heads", ctx.repo.codeRemote, `refs/heads/${branch}`],
    { allowFailure: true, timeoutMs: 30_000 },
  );
  if (listed.code !== 0) return undefined;
  const sha = listed.stdout.trim().split(/\s+/)[0];
  return sha ? sha : null;
}

/** 作業ブランチの今の先端（ローカルとリモート）。dg pr merge が gh の前後で比べて、消えたものを結果に出す */
export interface BranchTips {
  local: string | undefined;
  remote: string | null | undefined;
}

export async function branchTips(ctx: CommandContext, branch: string): Promise<BranchTips> {
  return {
    local: await localTip(ctx.repo, branch),
    remote: await remoteBranchTip(ctx, branch),
  };
}

/** gh pr merge --delete-branch の前後の先端から、消えたブランチを求める（worktree は removeBranchWorktree が消したパス） */
export function removedByMerge(
  ctx: CommandContext,
  branch: string,
  worktree: string | null,
  before: BranchTips,
  after: BranchTips,
): RemovedWork {
  return {
    worktree,
    local_branch: before.local !== undefined && after.local === undefined ? branch : null,
    remote_branch:
      typeof before.remote === "string" && after.remote === null
        ? `${ctx.repo.codeRemote}/${branch}`
        : null,
  };
}

/**
 * 照合が done にしたチケットの、残っている worktree・ローカルとリモートのブランチを消す（config の merge.delete_branch が true のとき。ST-4）。
 * 人が GitHub の画面でマージしたときや、dg pr merge が消せなかったときの残りを拾う。消したものを返す。
 * 作業を失わないよう、次のどれかに当たれば何も消さず、理由と手で消すコマンドを warnings に出す：
 *   - 呼んだ作業ツリーがそのブランチの worktree
 *   - worktree にコミットしていない変更がある（追跡していないファイルを含む。無視されたファイルは見ない）
 *   - ローカルかリモートの先端が、マージされた PR の先端と違い、チケットの base にも入っていない（マージされていないコミットがある）
 * leftPrs（このブランチを向いたままの PR。sync が向き先を変えられなかった、積み上げた作業の PR。ST-11）があれば、リモートのブランチ
 * だけは消さずに warnings に出す（消すと GitHub がその PR を閉じる）。worktree とローカルのブランチは消す。
 * 書き込みのロックの外で呼ぶ（リモートを待つ間、ほかの書き込みを止めない）
 */
export async function removeMergedWork(
  ctx: CommandContext,
  work: MergedWork,
  warnings: string[],
  leftPrs: readonly PrLeftOnBranch[] = [],
): Promise<RemovedWork> {
  const { id, branch } = work;
  const remote = ctx.repo.codeRemote;
  const removed: RemovedWork = { worktree: null, local_branch: null, remote_branch: null };
  const dir = await findBranchWorktree(ctx.repo, branch);
  const tips = await branchTips(ctx, branch);
  // PR が向いたままのリモートのブランチは、ないものとして扱う（消さず、手で消すコマンドにも入れず、先端も確かめない）
  const keepRemote = leftPrs.length > 0 && typeof tips.remote === "string" && !!remote;
  if (keepRemote)
    warnings.push(
      remoteBranchKeptWarning(
        id,
        `${remote}/${branch}`,
        leftPrs.map(({ pr, to }) => ({ pr, how: prBaseEditHow(pr, to) })),
        deleteRemoteBranch(remote, branch),
      ),
    );
  const remoteTip = typeof tips.remote === "string" && !keepRemote ? tips.remote : undefined;
  // リモートを読めなかったときは、残っているかもしれないことを伝える（リモートのないリポジトリでは言わない）。手元の分は続けて片付ける
  if (remote && tips.remote === undefined) {
    warnings.push(
      `${id}: could not read the remote to see whether work branch ${branch} remains. If it does, delete it with ${deleteRemoteBranch(remote, branch)}`,
    );
  }
  if (dir === null && tips.local === undefined && remoteTip === undefined) return removed;

  // 手で消すコマンド（残っているものだけ）
  const byHand = cleanupByHand({
    worktree: dir !== null ? { dir, force: true } : null,
    localBranch: tips.local !== undefined ? branch : null,
    remoteBranch: remoteTip !== undefined && remote ? { remote, branch } : null,
  });

  const base = await baseTip(onBase(ctx.repo, work.base));
  /** 先端がマージ済みか（マージされた PR の先端と同じか、base に入っている）。消しても失うコミットがない */
  const merged = async (tip: string): Promise<boolean> => {
    if (work.mergedHead !== undefined && tip === work.mergedHead) return true;
    if (base === undefined) return false;
    const r = await runGit(ctx.repo.topLevel, ["merge-base", "--is-ancestor", tip, base], {
      allowFailure: true,
    });
    return r.code === 0;
  };
  const unmerged = (where: string, tip: string) =>
    work.mergedHead !== undefined
      ? `the tip of the ${where} branch (${tip.slice(0, 7)}) differs from the commit that was merged (${work.mergedHead.slice(0, 7)})`
      : `the tip of the ${where} branch (${tip.slice(0, 7)}) is not in ${work.base}`;

  const reasons: string[] = [];
  if (dir !== null && path.resolve(dir) === path.resolve(ctx.repo.topLevel)) {
    reasons.push(`it was called from the worktree of the branch (${dir})`);
  } else if (dir !== null) {
    const status = await runGit(dir, ["status", "--porcelain"], { allowFailure: true });
    if (status.code !== 0) reasons.push(`the state of worktree ${dir} could not be read`);
    else if (status.stdout.trim() !== "") reasons.push(`worktree ${dir} has uncommitted changes`);
  }
  if (tips.local !== undefined && !(await merged(tips.local)))
    reasons.push(unmerged("local", tips.local));
  if (remoteTip !== undefined && !(await merged(remoteTip)))
    reasons.push(unmerged("remote", remoteTip));
  if (reasons.length > 0) {
    warnings.push(
      `${id}: the worktree and work branch ${branch} were not deleted, because ${reasons.join(", and ")}. Move anything you need out, then delete them by hand: ${byHand}`,
    );
    return removed;
  }

  if (dir !== null) {
    const r = await runGit(ctx.repo.topLevel, ["worktree", "remove", "--", dir], {
      allowFailure: true,
    });
    if (r.code !== 0) {
      // worktree が残るとローカルのブランチは消せないので、ここで止める
      warnings.push(
        `${id}: could not delete worktree ${dir} (${firstLine(r.stderr)}), so work branch ${branch} was not deleted either. Delete them by hand: ${byHand}`,
      );
      return removed;
    }
    removed.worktree = dir;
  }
  if (tips.local !== undefined) {
    // squash マージの先端は base の祖先でないので -D で消す（マージ済みかは上で確かめた）
    const r = await runGit(ctx.repo.topLevel, ["branch", "-D", "--", branch], {
      allowFailure: true,
    });
    if (r.code === 0) removed.local_branch = branch;
    else
      warnings.push(
        `${id}: could not delete local branch ${branch} (${firstLine(r.stderr)}). Delete it by hand: ${deleteLocalBranch(branch)}`,
      );
  }
  if (remoteTip !== undefined && remote) {
    // 確かめた先端のままのときだけ消す（確かめた後に push されたコミットを失わない）。消すだけなので pre-push のフックは回さない
    const r = await runGit(
      ctx.repo.topLevel,
      [
        "push",
        "--no-verify",
        `--force-with-lease=refs/heads/${branch}:${remoteTip}`,
        remote,
        `:refs/heads/${branch}`,
      ],
      { allowFailure: true, timeoutMs: 60_000 },
    );
    if (r.code === 0) removed.remote_branch = `${remote}/${branch}`;
    else
      warnings.push(
        `${id}: could not delete remote branch ${remote}/${branch} (${firstLine(r.stderr)}). Delete it by hand: ${deleteRemoteBranch(remote, branch)}`,
      );
  }
  return removed;
}
