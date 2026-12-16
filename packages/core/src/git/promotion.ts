// 長く続くブランチ from に、to にない変更があるかを git から読む（dg next が統合チケットの起票を勧める根拠と、
// Epic・Iteration を閉じるのを拒む根拠。EX-13）。ここは読むだけで、勧めるかは commands/promote-next.ts、
// 閉じてよいかは commands/close-base-judge.ts の読まない関数が決める。
// 統合チケットの from が to の先端を含まないときの to の側の事実（readPromoteBase）もここで読み、決めるのは commands/gate-judge.ts

import { firstLine } from "../errors.js";
import { workHandlingOf } from "../model/promote.js";
import type { Ticket } from "../model/ticket.js";
import { baseTip, fetchBase } from "./facts.js";
import { onBase, type GitRepo } from "./repo.js";
import { GitError, runGit } from "./run.js";
import { autoMerge, autoMergeTree } from "./tip-merge.js";

/**
 * 統合チケットの from の先端が to の今の先端を含まないときに、to の側にあるものの事実（品質ゲートの base の条件と、dg next の
 * ready の前の取り込みの手。満たすかは commands/gate-judge.ts の promoteBaseMet が決める）。
 * ownCommits は、from にない to のコミットのうちマージコミットでないものの数（`git rev-list --no-merges <from>..<to>`）。
 * merge は、from を to にマージした結果の tree が from の tree と同じか（same・differs）。none は自動マージの結果がない
 * （競合した・作れなかった）。ownCommits が 0 でなければマージは作らない（null）。unreadable は数えられない・from の tree を読めない
 */
export type PromoteBaseRead =
  | { kind: "unreadable"; reason: string }
  | { kind: "read"; ownCommits: number; merge: "same" | "differs" | "none" | null };

/**
 * from（コミット）が to（to の今の先端のコミット）を含まないときの、to の側の事実を読む（PromoteBaseRead）。fetch はしない：
 * 呼び手が、to の今の先端を取り込んで読んだ後（baseContainment）に、その SHA を渡す。
 * mergedTree は、呼び手が同じマージの結果（autoMergeTree(from, to)）をもう持っているときに渡す（PR を使わない形の mergeable。
 * 競合は null）。渡さなければここで作る
 */
export async function readPromoteBase(
  repo: GitRepo,
  from: string,
  to: string,
  mergedTree?: string | null,
): Promise<PromoteBaseRead> {
  try {
    const counted = await runGit(
      repo.dataDir,
      ["rev-list", "--count", "--no-merges", `${from}..${to}`],
      { allowFailure: true },
    );
    const ownCommits = Number(counted.stdout.trim());
    if (counted.code !== 0 || !Number.isInteger(ownCommits))
      return {
        kind: "unreadable",
        reason: `git rev-list failed: ${firstLine(counted.stderr)}`,
      };
    if (ownCommits > 0) return { kind: "read", ownCommits, merge: null };
    const tree = await runGit(
      repo.dataDir,
      ["rev-parse", "--verify", "--quiet", `${from}^{tree}`],
      { allowFailure: true },
    );
    const fromTree = tree.stdout.trim();
    if (tree.code !== 0 || !fromTree)
      return { kind: "unreadable", reason: `cannot read the tree of ${from.slice(0, 8)}` };
    const merged = mergedTree === undefined ? await autoMergeTree(repo, from, to) : mergedTree;
    return {
      kind: "read",
      ownCommits,
      merge: merged === null ? "none" : merged === fromTree ? "same" : "differs",
    };
  } catch (error) {
    if (error instanceof GitError) return { kind: "unreadable", reason: firstLine(error.message) };
    throw error;
  }
}

/**
 * 統合チケットの from の先端（from）が to の今の先端（base.sha）を含まないときだけ、to の側の事実を読む（readPromoteBase）。
 * 普通のチケットと、含むときは読まずに undefined。品質ゲート（commands/gate.ts）・dg next・dg merge が同じ条件で読む。
 * mergedTree は readPromoteBase と同じ
 */
export async function readPromoteBaseIfBehind(
  repo: GitRepo,
  ticket: Pick<Ticket, "promote">,
  from: string,
  base: { sha: string; contained: boolean },
  mergedTree?: string | null,
): Promise<PromoteBaseRead | undefined> {
  if (base.contained || !workHandlingOf(ticket).promote) return undefined;
  return readPromoteBase(repo, from, base.sha, mergedTree);
}

/**
 * from に to にない変更があるかを読んだ結果（readPromotion）。統合の勧め（commands/promote-next.ts）と、Epic・Iteration を
 * 閉じてよいか（commands/close-base-judge.ts）が同じ事実を読む。
 * read：commits は to にない from のコミットの数、changes は from を to にマージすると to が変わるか、promoted は from の
 * 今の先端が、終わった統合チケットの統合した先端（readPromotion の promotedHeads）のどれかと同じか、その祖先か。
 * unread は、promoted でないと読んだときに、統合した先端を読めなかった出どころ（なければ省く）：その統合が今の先端を
 * 入れ終えていたかを確かめられていない。
 * missing：from のブランチがない（リモートには届いた。リモートがなければローカルにない）。統合の後に消した from はここに来る。
 * unreadable：確かめられなかった（リモートに届かない・to がない・git が読めない・自動マージで git が失敗した）と、その理由
 */
export type PromotionRead =
  | {
      kind: "read";
      commits: number;
      changes: boolean;
      promoted: boolean;
      unread?: readonly UnreadPromotion[];
    }
  | { kind: "missing" }
  | { kind: "unreadable"; reason: string };

/** 統合した先端を読めなかった出どころ。source は文に出す名前（pull request #12 of t40 など）、reason は読めなかった理由 */
export interface UnreadPromotion {
  source: string;
  reason: string;
}

/** 終わった統合チケットが統合した from の先端を 1 つ読んだ結果：統合した先端（head）か、読めなかった出どころ（unread） */
export type PromotedHead = { head: string } | { unread: UnreadPromotion };

/** tip が head と同じか、その祖先か。手元にないコミット（読めない head）は、含まないとする */
async function withinHead(repo: GitRepo, tip: string, head: string): Promise<boolean> {
  if (head === tip) return true;
  const ancestor = await runGit(repo.dataDir, ["merge-base", "--is-ancestor", tip, head], {
    allowFailure: true,
  });
  return ancestor.code === 0;
}

/** ブランチの今の先端。リモートがあれば取り込んだ先端（手元の古い追跡ブランチを今の先端としない） */
async function freshTip(
  repo: GitRepo,
  branch: string,
): Promise<{ tip: string } | { missing: true } | { reason: string }> {
  const on = onBase(repo, branch);
  const failed = await fetchBase(on);
  if (failed !== undefined) return failed.missing ? { missing: true } : { reason: failed.reason };
  const tip = await baseTip(on);
  return tip === undefined ? { missing: true } : { tip };
}

/**
 * from と to の今の先端を比べる（PromotionRead）。
 * コミットの数だけで見ないのは、squash で統合した from には to にないコミットが残り続けるため：マージの結果の tree が to の
 * tree と同じなら、入れる変更はない。競合してマージの tree を作れないときは、変更があるとする（入れるものがあるから競合する）。
 * git が失敗して自動マージの結果がないときは、競合と分けて、確かめられなかった（unreadable）とする：失敗を「変更がある」と
 * 読むと、統合するもののない base で閉じるのを拒み、統合を勧める（分け方は facts-judge.ts の AutoMerge）。
 * リモートがあれば 2 つとも取り込んでから比べる（手元の古い ref で「変更がある」と答えない）。
 * 今の先端どうしのマージだけでは、squash で統合した後に to が同じ行を書き換えたとき（リリースの CHANGELOG・版）と、to が
 * その変更を打ち消したときに、統合済みの from を「変更がある」と読む。そこで、変更があると読んだときだけ、終わった統合チケットの
 * 統合した先端（promotedHeads。呼び手がチケットの記録と PR から、新しい統合から順に 1 つずつ読んで渡す）と from の先端を
 * 比べる（promoted）。合う先端があればそこで止め、残りは読まない（古い統合の PR を gh で読まない）。統合の後に from へ
 * 積んだコミットは、その先端に含まれないので promoted にならない。合う先端がなく、読めなかった出どころがあれば unread に残す
 */
export async function readPromotion(
  repo: GitRepo,
  from: string,
  to: string,
  promotedHeads: () => AsyncIterable<PromotedHead> = async function* () {},
): Promise<PromotionRead> {
  try {
    const fromTip = await freshTip(repo, from);
    if ("missing" in fromTip) return { kind: "missing" };
    if ("reason" in fromTip) return { kind: "unreadable", reason: fromTip.reason };
    const toTip = await freshTip(repo, to);
    if ("missing" in toTip) return { kind: "unreadable", reason: `branch ${to} was not found` };
    if ("reason" in toTip) return { kind: "unreadable", reason: toTip.reason };
    const counted = await runGit(
      repo.dataDir,
      ["rev-list", "--count", `${toTip.tip}..${fromTip.tip}`],
      { allowFailure: true },
    );
    const commits = Number(counted.stdout.trim());
    if (counted.code !== 0 || !Number.isInteger(commits))
      return { kind: "unreadable", reason: `git rev-list failed: ${firstLine(counted.stderr)}` };
    if (commits === 0) return { kind: "read", commits, changes: false, promoted: false };
    const merged = await autoMerge(repo, toTip.tip, fromTip.tip);
    if (merged.kind === "failed") return { kind: "unreadable", reason: merged.reason };
    const changes =
      merged.kind === "conflict" ||
      merged.tree !==
        (await runGit(repo.dataDir, ["rev-parse", `${toTip.tip}^{tree}`])).stdout.trim();
    if (!changes) return { kind: "read", commits, changes, promoted: false };
    const unread: UnreadPromotion[] = [];
    for await (const promoted of promotedHeads()) {
      if ("unread" in promoted) unread.push(promoted.unread);
      else if (await withinHead(repo, fromTip.tip, promoted.head))
        return { kind: "read", commits, changes, promoted: true };
    }
    return {
      kind: "read",
      commits,
      changes,
      promoted: false,
      ...(unread.length > 0 && { unread }),
    };
  } catch (error) {
    if (error instanceof GitError) return { kind: "unreadable", reason: firstLine(error.message) };
    throw error;
  }
}
