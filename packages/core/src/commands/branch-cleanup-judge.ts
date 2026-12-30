// 照合が done にしたチケットの、残った worktree・ローカルとリモートのブランチを消してよいかの判定（ST-4。removeMergedWork）と、
// 手で消すコマンドの文。未コミットの変更と、マージされていないコミットを失わないための守り。
// git もファイルも読まない：branch-cleanup.ts が読んだ事実（worktree のパスと状態・ローカルとリモートの先端・先端が base に
// 入っているか）を受けて決める。2 段に分ける：片付けの対象（cleanupTargetsOf）を決めてから、呼び手がその対象の事実だけを読み、
// 消すか残すか（judgeMergedCleanup）を決める。組み合わせは branch-cleanup-judge.test.ts が網羅し、git を通す経路の代表は
// merge.test.ts・commands-flow-reconcile.test.ts・base-retarget.test.ts

import path from "node:path";
import { shellQuote as q } from "../shell-quote.js";
import { prBaseEditHow } from "./pr-base.js";
import { remoteBranchKeptWarning, type PrLeftOnBranch } from "./reconcile-judge.js";

/** 手で消すコマンド。どれも、名前とパスをシェルにそのまま打てる形に囲む */
export const deleteLocalBranch = (branch: string): string => `git branch -D ${q(branch)}`;
export const deleteRemoteBranch = (remote: string, branch: string): string =>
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

/** 片付けの対象を決める事実（どれも、ブランチの名前から読める） */
export interface CleanupTargetFacts {
  /** チケットの ID */
  id: string;
  /** 作業ブランチの名前 */
  branch: string;
  /** コードのリモートの名前。リモートのないリポジトリは undefined */
  remote: string | undefined;
  /** dg を呼んだ作業ツリーの最上位 */
  calledFrom: string;
  /** ブランチを checkout した worktree のパス。なければ null */
  worktree: string | null;
  /** ローカルの先端。ブランチがなければ undefined */
  localTip: string | undefined;
  /** リモートの先端。ブランチがなければ null、リモートがない・読めないときは undefined */
  remoteTip: string | null | undefined;
  /** このブランチを向いたままの PR（sync が向き先を変えられなかった、積み上げた作業の PR。ST-11） */
  leftPrs: readonly PrLeftOnBranch[];
}

/** 片付けの対象（残っているもの）。none は何も残っていない */
export type CleanupTargets =
  | { kind: "none"; warnings: string[] }
  | {
      kind: "left";
      /** 対象を決めた時点で出す警告（残すリモートのブランチ・読めなかったリモート） */
      warnings: string[];
      /** 消す worktree のパス。なければ null */
      worktree: string | null;
      /** 呼んだ作業ツリーが、その worktree か（消さない。状態も読まなくてよい） */
      calledFromWorktree: boolean;
      /** 消すローカルのブランチの先端。なければ undefined */
      localTip: string | undefined;
      /** 消すリモートのブランチの先端。ない・読めない・PR のために残すときは undefined */
      remoteTip: string | undefined;
      /** 残っているものを手で消すコマンド */
      byHand: string;
    };

/**
 * 片付けの対象を決める。PR が向いたままのリモートのブランチ（leftPrs）は、ないものとして扱う（消さず、手で消すコマンドにも入れず、
 * 先端も確かめない）：消すと GitHub がその PR を閉じるので、残して警告する。worktree とローカルのブランチは対象のまま。
 * リモートを読めなかったときは、残っているかもしれないことを警告する（リモートのないリポジトリでは言わない）。手元の分は対象のまま
 */
export function cleanupTargetsOf(f: CleanupTargetFacts): CleanupTargets {
  const { id, branch, remote } = f;
  const warnings: string[] = [];
  const keepRemote = f.leftPrs.length > 0 && typeof f.remoteTip === "string" && !!remote;
  if (keepRemote)
    warnings.push(
      remoteBranchKeptWarning(
        id,
        `${remote}/${branch}`,
        f.leftPrs.map(({ pr, to }) => ({ pr, how: prBaseEditHow(pr, to) })),
        deleteRemoteBranch(remote, branch),
      ),
    );
  const remoteTip = typeof f.remoteTip === "string" && !keepRemote ? f.remoteTip : undefined;
  if (remote && f.remoteTip === undefined) {
    warnings.push(
      `${id}: could not read the remote to see whether work branch ${branch} remains. If it does, delete it with ${deleteRemoteBranch(remote, branch)}`,
    );
  }
  if (f.worktree === null && f.localTip === undefined && remoteTip === undefined)
    return { kind: "none", warnings };
  return {
    kind: "left",
    warnings,
    worktree: f.worktree,
    calledFromWorktree:
      f.worktree !== null && path.resolve(f.worktree) === path.resolve(f.calledFrom),
    localTip: f.localTip,
    remoteTip,
    byHand: cleanupByHand({
      worktree: f.worktree !== null ? { dir: f.worktree, force: true } : null,
      localBranch: f.localTip !== undefined ? branch : null,
      remoteBranch: remoteTip !== undefined && remote ? { remote, branch } : null,
    }),
  };
}

/** worktree の状態（git status --porcelain）。clean は変更なし、dirty はコミットしていない変更あり、unreadable は読めなかった */
export type WorktreeState = "clean" | "dirty" | "unreadable";

/** 消すか残すかを決める事実 */
export interface MergedCleanupFacts {
  id: string;
  branch: string;
  /** チケットの base のブランチ名（残す理由の文に出す） */
  base: string;
  /** マージされた先端のコミット（PR の先端か、dg merge が squash した先端）。わからなければ undefined */
  mergedHead?: string | undefined;
  /** 片付けの対象（cleanupTargetsOf の left） */
  targets: Extract<CleanupTargets, { kind: "left" }>;
  /** worktree の状態。worktree がない・呼んだ作業ツリーがその worktree（読まない）ときは undefined */
  worktreeState?: WorktreeState | undefined;
  /** ローカルの先端が base に入っているか（base の先端を読めないときは false） */
  localInBase: boolean;
  /** リモートの先端が base に入っているか（base の先端を読めないときは false） */
  remoteInBase: boolean;
}

/**
 * 片付けの決定。keep は何も消さず warning を出す。delete は、worktree（あれば）・ローカルのブランチ（あれば）・リモートのブランチ
 * （あれば、確かめた先端 remoteTip のままのときだけ）の順に消す
 */
export type MergedCleanupJudgment =
  | { kind: "keep"; warning: string }
  | {
      kind: "delete";
      worktree: string | null;
      localBranch: boolean;
      remoteTip: string | undefined;
    };

/**
 * 残っているものを消してよいか。次のどれかに当たれば何も消さず、理由（当たったものすべて。この順）と手で消すコマンドを返す：
 *   - 呼んだ作業ツリーがそのブランチの worktree（このときは worktree の状態を見ない）
 *   - worktree の状態を読めない・コミットしていない変更がある（追跡していないファイルを含む。無視されたファイルは見ない）
 *   - ローカルの先端がマージ済みでない
 *   - リモートの先端がマージ済みでない
 * 先端がマージ済みなのは、マージされた先端（mergedHead）と同じか、base に入っているとき：消しても失うコミットがない。
 * 状態の事実がないまま worktree が対象のとき（呼び手の読み落とし）は、読めなかったものとして残す
 */
export function judgeMergedCleanup(f: MergedCleanupFacts): MergedCleanupJudgment {
  const { id, branch, mergedHead } = f;
  const { worktree, localTip, remoteTip, byHand } = f.targets;
  const merged = (tip: string, inBase: boolean): boolean =>
    (mergedHead !== undefined && tip === mergedHead) || inBase;
  const unmerged = (where: string, tip: string) =>
    mergedHead !== undefined
      ? `the tip of the ${where} branch (${tip.slice(0, 7)}) differs from the commit that was merged (${mergedHead.slice(0, 7)})`
      : `the tip of the ${where} branch (${tip.slice(0, 7)}) is not in ${f.base}`;

  const reasons: string[] = [];
  if (worktree !== null && f.targets.calledFromWorktree) {
    reasons.push(`it was called from the worktree of the branch (${worktree})`);
  } else if (worktree !== null) {
    const state = f.worktreeState ?? "unreadable";
    if (state === "unreadable") reasons.push(`the state of worktree ${worktree} could not be read`);
    else if (state === "dirty") reasons.push(`worktree ${worktree} has uncommitted changes`);
  }
  if (localTip !== undefined && !merged(localTip, f.localInBase))
    reasons.push(unmerged("local", localTip));
  if (remoteTip !== undefined && !merged(remoteTip, f.remoteInBase))
    reasons.push(unmerged("remote", remoteTip));
  if (reasons.length > 0)
    return {
      kind: "keep",
      warning: `${id}: the worktree and work branch ${branch} were not deleted, because ${reasons.join(", and ")}. Move anything you need out, then delete them by hand: ${byHand}`,
    };
  return { kind: "delete", worktree, localBranch: localTip !== undefined, remoteTip };
}
