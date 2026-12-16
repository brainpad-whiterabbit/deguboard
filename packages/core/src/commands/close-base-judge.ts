// Epic・Iteration を閉じてよいかを、その base から決める（EP-4・IT-6。判断は ADR-040）：dg が作った base に、既定の base
// （config の git.base_branch）にない変更が残っている間は閉じない。閉じると、集めた変更が統合されないまま、まとまりが終わった
// ことになる。git もファイルも読まない：base の事実（Epic・Iteration の base と base_created）と、呼び手が git から読んだ事実
// （git/promotion.ts の readPromotion）を受けて決める。Epic と Iteration は同じ関数を通る。組み合わせは
// close-base-judge.test.ts が網羅し、git を通す経路の代表は close-base.test.ts

import type { PromotionRead } from "../git/promotion.js";
import { groupPromoteTargetOf, type Promote } from "../model/promote.js";
import { agentDg as dg } from "./helpers.js";
import {
  groupName,
  promoteCreateCommand,
  unmergedCommitsOf,
  unreadPromotionNote,
  unreadPromotionsOf,
  type PromoteGroup,
} from "./promote-next.js";

/** dg epic close と dg iteration close のヘルプに載せる、base で拒む条件（同じ文） */
export const CLOSE_BASE_HELP = (kind: "Epic" | "Iteration"): string =>
  `Rejected while the ${kind}'s base branch that dg created (base equal to base_created.branch of dg ${kind.toLowerCase()} show, whatever config's git.branching.mode is now) has changes that config's git.base_branch does not have: dg fetches the two branches to compare them, and the error gives the steps to merge the branch with a promote ticket first; when tickets of the ${kind} are not finished (promote tickets${kind === "Iteration" ? " and the release tickets labeled release-<S>" : ""} aside, as for the suggestion of dg next), it names them first, to be finished or moved out before the promote. A base that a person prepared, a branch that is gone (deleted after it was merged), one whose merge would not change git.base_branch (already squash-merged), and one whose tip is still the tip that a done promote ticket with the same branches merged (merged.head of dg ticket show, or the head of its pull request that was merged into git.base_branch; git.base_branch may have changed the same lines since) do not reject; a pull request merged into another branch does not count. When that pull request cannot be read (gh is missing or fails), the two tips alone decide, and a rejection names the pull request and the reason. When the two branches cannot be compared (the remote cannot be reached, or git fails to merge them; a conflict is not a failure and counts as changes), the ${kind} is closed with a warning.`;

/** 閉じる Epic・Iteration の base の事実 */
export interface CloseGroupFacts extends PromoteGroup {
  /** まとまりの base（なければ undefined） */
  base?: string | undefined;
  /** dg が作ったと記録したブランチ（base_created の branch。なければ undefined） */
  baseCreated?: string | undefined;
}

/**
 * 閉じる前に git で比べる組：まとまりの base（from）と、その統合する先（to）。比べないときは undefined：base がない・
 * 人が用意した base（作った記録がない。いつどこへ統合するかを dg は知らない）・base が既定の base 自身。
 * 統合の勧めと同じ model/promote.ts の groupPromoteTargetOf で決めるので、今のブランチ戦略のモードは見ない
 * （feature モードで書いた base は、github-flow に戻した後も残る）
 */
export function closeBaseOf(group: CloseGroupFacts, defaultBase: string): Promote | undefined {
  const to = groupPromoteTargetOf(group, defaultBase);
  return group.base === undefined || to === undefined ? undefined : { from: group.base, to };
}

/** 閉じてよいかを決める事実 */
export interface CloseBaseFacts {
  group: CloseGroupFacts;
  /** 既定の base（config の git.base_branch） */
  defaultBase: string;
  /**
   * 比べる組（closeBaseOf）を git から読んだ結果。比べる組がないときと、読んだ後に base が変わって組が合わなくなったときは
   * undefined
   */
  read: PromotionRead | undefined;
  /** 同じ from と to の、終わっていない統合チケットの ID（なければ undefined） */
  openPromote?: string | undefined;
  /**
   * まとまりの終わっていない作業のチケットの ID（promote-next.ts の unfinishedWorkOf：統合チケットと、Iteration のリリースの
   * チケットは数えない。統合の勧めが待つチケットと同じ）。なければ空か省略
   */
  unfinished?: readonly string[] | undefined;
}

/** 閉じてよいか。pass の warning は、確かめられないまま閉じたことの知らせ。refuse は理由（message）と統合の手順（how） */
export type CloseBaseJudgment =
  | { kind: "pass"; warning?: string }
  | { kind: "refuse"; message: string; how: string };

/**
 * dg が作った base に、既定の base にない変更が残っていれば、閉じるのを拒む。上から順に：
 *   - 比べる組がない（closeBaseOf）：通す
 *   - 変更がある（promote-next.ts の unmergedCommitsOf。統合の勧めと同じ答え）：拒み、統合チケットで統合する手順を返す。
 *     もう起票してあれば、そのチケットを進める手順にする。終わっていない作業のチケット（unfinished）があれば、それを名指しして、
 *     統合の前に終えるか移すよう先に言う：統合の勧め（dg next）はチケットがすべて done になるまで待つので、拒む文だけが
 *     先に統合させると、作りかけの base を統合して、後でもう一度統合することになる。統合せずに閉じる道は、人が base を
 *     外すこと（外すと dg の base でなくなる）だけで、Epic の force では越えられない。終わった統合チケットの PR を
 *     読めなかった（read の unread）ときは、その PR と理由を拒む文に足す：統合済みかを確かめられていないことを伝える
 *   - 読めて変更がない（同じ先端・squash で統合済み・終わった統合チケットが統合した先端のまま）と、base のブランチがない
 *     （統合の後に消した）：通す
 *   - 確かめられなかった（リモートに届かない・自動マージで git が失敗したなど。今の先端どうしを比べられなかった）：
 *     通して警告する。届かないリモートで閉じる操作を止め続けないため（claim が、届かないリモートでも手元の ref で進むのと
 *     同じ向き）。PR を読めなかっただけのとき（先端どうしは比べられて、変更があると読んだ）は、上の拒否
 */
export function judgeCloseBase(f: CloseBaseFacts): CloseBaseJudgment {
  const pair = closeBaseOf(f.group, f.defaultBase);
  if (pair === undefined || f.read === undefined) return { kind: "pass" };
  const { id, kind } = f.group;
  const commits = unmergedCommitsOf(f.read);
  if (commits !== undefined) {
    const advance = (ticket: string) =>
      `${dg(`next ${ticket} --reserve`)} (see "Advancing a promote ticket" in dg guide work)`;
    const merge =
      f.openPromote === undefined
        ? `Merge it with a promote ticket first: ask a person whether to file one, and only when the person approves, run ${promoteCreateCommand(pair, f.group)}, then advance the new ticket to done with ${advance("<new-id>")}`
        : `Merge it first: advance the promote ticket ${f.openPromote} to done with ${advance(f.openPromote)}`;
    const unfinished = f.unfinished ?? [];
    // 終わっていない作業のチケットを先に言う。統合はその後（統合の勧めと同じ時機）
    const first =
      unfinished.length === 0
        ? ""
        : `${unfinished.join(", ")} of ${groupName(f.group)} not finished: finish them, or have a person move them out of ${id}, before the promote (dg next suggests the promote only when every ticket of ${id} is done; merging the branch now would merge unfinished work, and it would have to be promoted again). Then: `;
    // 終わった統合チケットの PR を読めなかったとき：その PR と理由を出す。その統合が今の先端を入れ終えていれば入れるものは
    // ないが、確かめられていないので、今の先端どうしの比べ（変更がある）で拒む。統合の勧めも同じ句を出す
    const unread = unreadPromotionNote(pair.from, unreadPromotionsOf(f.read));
    return {
      kind: "refuse",
      message: `${id} cannot be closed: ${pair.from}, the base branch that dg created for ${groupName(f.group)}, has changes that ${pair.to} does not have (${commits} commits)${unfinished.length === 0 ? "" : `, and ${unfinished.join(", ")} not finished`}${unread === "" ? "" : `. ${unread}`}`,
      how: `${unread === "" ? "" : `If that pull request already merged ${pair.from}, resolve what kept dg from reading it (the reason above) and close ${id} again. Otherwise: `}${first}${merge}, and close ${id} again. To close ${id} without merging the branch, a person removes its base first (dg ${kind} update ${id} --base none); do not remove it on your own`,
    };
  }
  if (f.read.kind === "unreadable")
    return {
      kind: "pass",
      warning: `Could not check whether ${pair.from}, the base branch that dg created for ${groupName(f.group)}, has changes that ${pair.to} does not have (${f.read.reason}), so ${id} was closed without that check. If the branch still has changes to merge, file a promote ticket for it (dg ticket create --help)`,
    };
  return { kind: "pass" };
}
