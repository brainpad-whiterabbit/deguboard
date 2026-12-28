// dg next の、統合チケット（TK-16）の案内を決める：統合チケットの起票を勧めるか（EX-13）と、統合の PR が向き先と競合したときの直し方。
// git もファイルも読まない：カンバンの事実（Epic・Iteration・終わっていない統合チケット）と、呼び手が git から
// 読んだ事実（from に to にない変更があるか。git/promotion.ts）を受けて決める。組み合わせは promote-next.test.ts が網羅する。
// 勧めるだけで起票しない：起票は人の承認で行う（次の統合をいつ出すかは、人が決めるリリースの判断）。
// 同じ事実で Epic・Iteration を閉じるのを拒むかは close-base-judge.ts が決める

import type { PromotedHead, PromotionRead, UnreadPromotion } from "../git/promotion.js";
import { releaseLabeled } from "../model/labels.js";
import { groupPromoteTargetOf, type Promote } from "../model/promote.js";
import type { Status } from "../model/common.js";
import { shellQuote as q } from "../shell-quote.js";
import { agentDg as dg, suggestedCreate as createCommand, type SuggestionStep } from "./helpers.js";

/** base を持つまとまり（Epic か Iteration）。統合の勧めと、閉じるのを拒む文が名指しする */
export interface PromoteGroup {
  kind: "epic" | "iteration";
  id: string;
}

/** 統合の候補：チケットがすべて done の Epic・Iteration の base を、既定の base へ統合する */
export interface PromoteCandidate extends Promote {
  /** from を base にする Epic か Iteration */
  group: PromoteGroup;
}

/** 候補を決める、まとまり（Epic・Iteration）の事実 */
export interface PromoteGroupFacts {
  id: string;
  /** 閉じていないか（Epic は open、Iteration は planned か active） */
  open: boolean;
  /** まとまりの base（なければ undefined） */
  base?: string | undefined;
  /** dg が作ったと記録したブランチ（base_created の branch。なければ undefined） */
  baseCreated?: string | undefined;
  /** まとまりのチケット（groupTicketsOf。Iteration はリリースのチケットを除いたもの） */
  tickets: readonly { status: Status; promote?: Promote | undefined }[];
}

/** 候補を決めるカンバンの事実。どれも呼び手が索引から読んで渡す */
export interface PromoteBoardFacts {
  /** dg next を呼んだチケットの Epic。Epic に入っていなければ undefined */
  epic?: PromoteGroupFacts | undefined;
  /** dg next を呼んだチケットの Iteration。Iteration に入っていなければ undefined */
  iteration?: PromoteGroupFacts | undefined;
  /** 既定の base（config の git.base_branch）。dg が Epic・Iteration の base を作る元で、その base の統合する先 */
  defaultBase: string;
  /** 終わっていない（done でも abandoned でもない）統合チケットの promote */
  openPromotes: readonly Promote[];
}

const keyOf = (p: Promote): string => `${p.from}=${p.to}`;

/**
 * まとまり（Epic・Iteration）に入っているチケット。Iteration は、リリースの手順が起票するチケット（ラベル release-<S>）を除く
 * （リリースの途中でも、統合していない base を勧め、閉じるのを拒み続けるため。dg flow next がリリースの段を返し続けるのと
 * 同じ除き方）。統合の勧め（dg next）と、閉じるのを拒む判定（close-base.ts）が同じチケットを読む
 */
export function groupTicketsOf<
  T extends {
    epic?: string | undefined;
    iteration?: string | undefined;
    readonly labels: readonly string[];
  },
>(group: PromoteGroup, tickets: readonly T[]): T[] {
  return group.kind === "epic"
    ? tickets.filter((t) => t.epic === group.id)
    : tickets.filter((t) => t.iteration === group.id && !releaseLabeled(group.id)(t));
}

/**
 * まとまりの作業のチケット：abandoned と統合チケットを除く。統合チケットを数えないのは、まとまりに入れた統合チケット自身が
 * 終わっていないことで、勧めが止まらないようにするため（止めるのは openPromotes）
 */
function workTicketsOf<T extends { status: Status; promote?: Promote | undefined }>(
  tickets: readonly T[],
): T[] {
  return tickets.filter((t) => t.status !== "abandoned" && t.promote === undefined);
}

/**
 * まとまりのチケット（groupTicketsOf）のうち、終わっていない作業のチケットの ID。統合の勧めが待つチケットと同じもの
 * （workTicketsOf のうち done でないもの）で、閉じるのを拒む文が、統合の前に終えるか移すチケットとして名指しする
 */
export function unfinishedWorkOf(
  tickets: readonly { id: string; status: Status; promote?: Promote | undefined }[],
): string[] {
  return workTicketsOf(tickets)
    .filter((t) => t.status !== "done")
    .map((t) => t.id);
}

/**
 * 統合の候補を、git を読まずに決める。候補は、閉じていない Epic・Iteration の base に統合する先があり（model/promote.ts の
 * groupPromoteTargetOf。dg の作ったブランチだけ）、その作業のチケット（workTicketsOf）が 1 枚以上あってすべて done のとき。
 * 同じ from と to の終わっていない統合チケットがある候補は外す（もう起票してある）。
 * Epic と Iteration が同じ base のときは、Epic の候補 1 つにする
 */
export function promoteCandidatesOf(f: PromoteBoardFacts): PromoteCandidate[] {
  const found: PromoteCandidate[] = [];
  const groups = [
    { kind: "epic", facts: f.epic },
    { kind: "iteration", facts: f.iteration },
  ] as const;
  for (const { kind, facts } of groups) {
    if (!facts || !facts.open || facts.base === undefined) continue;
    const to = groupPromoteTargetOf(facts, f.defaultBase);
    if (to === undefined) continue;
    const work = workTicketsOf(facts.tickets);
    if (work.length === 0 || !work.every((t) => t.status === "done")) continue;
    const candidate = { from: facts.base, to, group: { kind, id: facts.id } };
    if (!found.some((c) => keyOf(c) === keyOf(candidate))) found.push(candidate);
  }
  const filed = new Set(f.openPromotes.map(keyOf));
  return found.filter((c) => !filed.has(keyOf(c)));
}

/** 終わった統合チケットが統合した先端を引く、チケットの事実 */
export interface PromotedTicketFacts {
  id: string;
  status: Status;
  /** 起票した時刻（新しい統合から順に読むための並び） */
  created_at: string;
  promote?: Promote | undefined;
  /** dg merge が手元でマージした記録（review.mode が local の統合）。head は統合した from の先端 */
  merged?: { head: string } | undefined;
  /** 記録した PR の番号（review.mode が pr の統合） */
  pr?: number | undefined;
}

/** 終わった統合チケット 1 枚が、統合した from の先端を持つ所：dg merge の記録の先端（head）か、PR の番号（pr） */
export type PromotedSource = { ticket: string; head: string } | { ticket: string; pr: number };

/**
 * from を to へ統合し終えたチケット（同じ from と to の done の統合チケット）が、統合した from の先端をどこに持つか。
 * head は dg merge がチケットに記録した先端（merged.head）。pr は、その記録のないチケットの PR の番号で、呼び手が
 * その PR を読む（PR を使う形は、統合した先端をチケットに記録しない。読んだ PR の扱いは promotedHeadOfPr）。どちらもない
 * チケット（人が手で done にした）は事実を持たない。git.base_branch が後から同じ行を変えても、from の先端がここの先端の
 * ままなら統合済みと読む（git/promotion.ts の readPromotion の promoted）。
 * 新しい統合から順に返す（起票が後のチケットから。同じ時刻なら ID の大きい方から）：from の今の先端を統合したのは
 * たいてい最後の統合なので、呼び手は合う先端が出たところで止めて、古い統合の PR を読まずに済む
 */
export function promotedSourcesOf(
  pair: Promote,
  tickets: readonly PromotedTicketFacts[],
): PromotedSource[] {
  const number = (id: string) => Number(id.replace(/^\D+/, ""));
  return tickets
    .filter(
      (t) => t.status === "done" && t.promote !== undefined && keyOf(t.promote) === keyOf(pair),
    )
    .sort(
      (a, b) =>
        (a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : 0) ||
        number(b.id) - number(a.id),
    )
    .flatMap((t): PromotedSource[] =>
      t.merged
        ? [{ ticket: t.id, head: t.merged.head }]
        : t.pr !== undefined
          ? [{ ticket: t.id, pr: t.pr }]
          : [],
    );
}

/** 統合チケットの PR を gh で読んだ結果（git/facts.ts の fetchPrGateFacts の答えのうち、ここで読むもの） */
export type PromotedPrRead =
  | { pr: { state: string; head: string | undefined; base: string | undefined } }
  | { missing: true }
  | { reason: string };

/**
 * 終わった統合チケットの PR（promotedSourcesOf の pr）を読んだ結果から、統合した from の先端を決める。
 *   - マージされ、向き先が統合する先（pair.to）の PR：その先端（head）が、統合した先端
 *   - マージされていない PR（閉じた・開いたまま）と、向き先が統合する先と違う PR：統合の事実ではない（undefined）。
 *     別のブランチへ入れた PR を統合済みと読むと、統合する先に入っていない変更を残したまま、閉じるのを通す
 *   - 読めなかった PR（PR を使わない形・gh がない・gh が失敗した・PR が見つからない・マージされたが先端か向き先を
 *     読めない）：読めなかった出どころ（unread）として、PR と理由を返す。統合の勧めと閉じるのを拒む文がそれを出す
 */
export function promotedHeadOfPr(
  pair: Promote,
  source: { ticket: string; pr: number },
  read: PromotedPrRead,
): PromotedHead | undefined {
  const unread = (reason: string): PromotedHead => ({
    unread: {
      source: `pull request #${source.pr} of the done promote ticket ${source.ticket}`,
      reason,
    },
  });
  if ("reason" in read) return unread(read.reason);
  if ("missing" in read) return unread("gh did not find the pull request");
  if (read.pr.state !== "MERGED") return undefined;
  if (read.pr.base === undefined) return unread("gh did not give its base branch");
  if (read.pr.base !== pair.to) return undefined;
  return read.pr.head === undefined
    ? unread("gh did not give its head commit")
    : { head: read.pr.head };
}

/**
 * 統合した先端を読めなかった出どころ（PromotionRead の unread）を、統合の勧めと閉じるのを拒む文に足す句にする。
 * なければ空。2 つの文が同じ句を出す
 */
export function unreadPromotionNote(
  from: string,
  unread: readonly UnreadPromotion[] | undefined,
): string {
  if (!unread || unread.length === 0) return "";
  const sources = unread.map((u) => `${u.source} (${u.reason})`).join(", ");
  return `dg could not read ${sources}, so it could not tell whether that merge already covered the current tip of ${from}`;
}

/**
 * from に to にない変更があるか（統合するものがあるか）。あれば to にないコミットの数、なければ undefined。
 * 統合の勧め（suggestPromotes）と、閉じるのを拒む判定（close-base-judge.ts）が同じ答えを読む。
 * 変更があるのは、読めて（read）、to にないコミットがあり、マージすると to が変わり、from の先端が終わった統合チケットの
 * 統合した先端に含まれない（promoted でない）とき：squash で統合済みの from は、コミットが残っていても to が変わらないか、
 * to が後から同じ行を変えていても先端が統合した先端のまま。読めなかったとき（ブランチがない・届かない。事実がない）は
 * 「ある」と答えない
 */
export function unmergedCommitsOf(read: PromotionRead | undefined): number | undefined {
  return read?.kind === "read" && read.changes && !read.promoted && read.commits > 0
    ? read.commits
    : undefined;
}

/** 終わった統合チケットの統合した先端を読めなかった出どころ（変更があると読んだ read の unread。なければ undefined） */
export function unreadPromotionsOf(
  read: PromotionRead | undefined,
): readonly UnreadPromotion[] | undefined {
  return read?.kind === "read" && read.unread && read.unread.length > 0 ? read.unread : undefined;
}

/** 勧める統合。候補に、to にないコミットの数と、統合した先端を読めなかった出どころ（あれば）を足したもの */
export interface PromoteSuggestion extends PromoteCandidate {
  commits: number;
  unread?: readonly UnreadPromotion[] | undefined;
}

/**
 * 候補のうち、起票を勧めるもの：from に to にない変更があるものだけ（unmergedCommitsOf）。読めなかった候補は勧めない
 * （統合の後に消した from と、届かないリモートで、根拠のない起票を勧めないため）。終わった統合チケットの PR を読めず、
 * 今の先端どうしの比べで変更があると読んだ候補は、閉じるのを拒む判定と同じく「変更がある」として勧め、読めなかった PR と
 * 理由を文に出す（promoteSuggestionStep）
 */
export function suggestPromotes(
  candidates: readonly PromoteCandidate[],
  reads: ReadonlyMap<string, PromotionRead | undefined>,
): PromoteSuggestion[] {
  return candidates.flatMap((c) => {
    const read = reads.get(keyOf(c));
    const commits = unmergedCommitsOf(read);
    const unread = unreadPromotionsOf(read);
    return commits === undefined ? [] : [{ ...c, commits, ...(unread && { unread }) }];
  });
}

/** 候補の事実を引く鍵（suggestPromotes の reads の鍵） */
export const promotionKeyOf = keyOf;

/** 文の中での、まとまりの呼び名（Epic e3・Iteration s5） */
export const groupName = (g: PromoteGroup): string =>
  `${g.kind === "epic" ? "Epic" : "Iteration"} ${g.id}`;

/**
 * from を to へ統合するチケットを、まとまりに入れて起票するコマンド（base の統合は、そのまとまりの作業の終わり）。
 * 勧めの手と、閉じるのを拒む文が同じコマンドを出す
 */
export function promoteCreateCommand(p: Promote, group: PromoteGroup): string {
  return createCommand(`Merge ${p.from} into ${p.to}`, [
    `--promote-from ${q(p.from)}`,
    `--promote-to ${q(p.to)}`,
    `--${group.kind} ${q(group.id)}`,
  ]);
}

/**
 * 勧める統合を、done の手に載せる文にする：人に聞く文（ask_human）と、承認の後にだけ呼ぶ起票のコマンド（commands）。
 * 勧めるものがなければ null
 */
export function promoteSuggestionStep(
  suggestions: readonly PromoteSuggestion[],
): SuggestionStep | null {
  if (suggestions.length === 0) return null;
  const why = (s: PromoteSuggestion) =>
    `every ticket of ${groupName(s.group)} is done, and dg created its base branch ${s.from}`;
  // 読めなかった統合 PR があれば、その PR と理由を足す（閉じるのを拒む文と同じ句）：その PR が今の先端を統合し終えて
  // いれば、入れるものはない。人がそれを見て決める
  const unread = (s: PromoteSuggestion) => {
    const note = unreadPromotionNote(s.from, s.unread);
    return note === ""
      ? ""
      : `; ${note}: show this to the person too, since nothing is left to merge if it did`;
  };
  const facts = suggestions
    .map(
      (s) =>
        `${s.from} has changes that ${s.to} does not have (${s.commits} commits; ${why(s)}${unread(s)})`,
    )
    .join("; ");
  return {
    ask: `${facts}. Ask a person whether to file a promote ticket for each (choices: file it, or not now), and show the branches and the number of commits. Only when the person approves, run the dg ticket create in commands; when declined or not answered, file nothing. Ask even in a flow that a person started with --auto: when to merge a long-lived branch is a person's decision. While the changes are not merged, dg refuses to close that Epic or Iteration`,
    commands: suggestions.map(
      (s) =>
        `Only after a person approves filing it: ${promoteCreateCommand(s, s.group)} (a promote ticket: see dg ticket claim --help)`,
    ),
  };
}

/** 統合チケットの from に to を入れる手順を決める事実 */
export interface BackMergeFacts {
  /** 統合チケットの ID */
  id: string;
  promote: Promote;
  /** to の今の先端の ref（origin/main など。git merge に渡す名前） */
  ref: string;
  /** from の先端が to と競合するか。偽は、競合はしないが from が to の今の先端を含まない（ready の前の base の条件） */
  conflict: boolean;
}

/**
 * 統合チケットの from に、向き先 to を入れる手順（人に聞く文と手）。普通のチケットは作業ブランチの worktree で base を merge するが、
 * 統合チケットの作業ブランチ from は長く続くブランチで worktree がなく（model/promote.ts）、変更は PR で入れるブランチなので、
 * そこへ直に merge して push しない：from を base にした普通のチケットを起票し（起票は人の承認で）、from から切ったその作業ブランチで
 * to を merge して直し、PR で from へ入れる。その PR はマージコミットで入れる：squash は to を取り込んだことを履歴から落とし、
 * 統合の PR が同じ所でまた競合する（from が to の先端を含まないままになる）
 */
export function backMergeStep(f: BackMergeFacts): SuggestionStep {
  const { from, to } = f.promote;
  const state = f.conflict
    ? `The pull request of ${f.id} (${from} into ${to}) conflicts with ${to}`
    : `${from}, the branch of ${f.id}, does not contain the current tip of ${to}`;
  return {
    ask: `${state}. ${from} is a long-lived branch with no worktree, so do not merge ${to} into it directly and do not push to it: bring ${to} in through a pull request into ${from}. Ask a person whether to file a ticket for that (choices: file it, or not now); only when the person approves, follow commands. ${f.id} waits until that pull request is merged into ${from}`,
    commands: [
      `Only after a person approves filing it: ${createCommand(`Merge ${to} into ${from}`, [
        `--base ${q(from)}`,
      ])} (its base is ${from}: its work branch is cut from ${from}, and its pull request goes into ${from})`,
      `Advance the new ticket with ${dg("next <new-id> --reserve")}. Its implementation: in its worktree, run git merge --no-ff ${q(f.ref)} -m "<message by the repository's convention>"${f.conflict ? ", resolve the conflict, commit" : ""}, push, and make the pull request with --base ${q(from)}`,
      `Merge that pull request with a merge commit, not a squash: after a person approves the merge, ${dg("pr merge <new-id> --method merge --approved-by human")} (a squash drops the merge of ${to} from the history, so ${from} would still not contain ${to} and the conflict would come back)`,
      `Then call ${dg(`next ${f.id}`)} again: ${from} has moved, so its pull request is reviewed again`,
    ],
  };
}
