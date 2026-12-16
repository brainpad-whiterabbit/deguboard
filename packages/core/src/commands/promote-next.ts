// dg next の、統合チケット（TK-16）の案内を決める：統合チケットの起票を勧めるか（EX-13）と、統合の PR が向き先と競合したときの直し方。
// git もファイルも読まない：カンバンの事実（Epic・Iteration・終わっていない統合チケット）と、呼び手が git から
// 読んだ事実（from に to にない変更があるか。git/promotion.ts）を受けて決める。組み合わせは promote-next.test.ts が網羅する。
// 勧めるだけで起票しない：起票は人の承認で行う（次の統合をいつ出すかは、人が決めるリリースの判断）。
// 同じ事実で Epic・Iteration を閉じるのを拒むかは close-base-judge.ts が決める

import type { PromotionRead } from "../git/promotion.js";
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
  /**
   * まとまりのチケット。Iteration は、リリースの手順が起票するチケット（ラベル release-<S>）を呼び手が除いて渡す
   * （リリースの途中でも、統合していない base を勧め続けるため。dg flow next がリリースの段を返し続けるのと同じ除き方）
   */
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
 * 統合の候補を、git を読まずに決める。候補は、閉じていない Epic・Iteration の base に統合する先があり（model/promote.ts の
 * groupPromoteTargetOf。dg の作ったブランチだけ）、そのチケット（abandoned と統合チケットを除く）が 1 枚以上あってすべて done のとき。
 * 統合チケットを数えないのは、まとまりに入れた統合チケット自身が終わっていないことで、勧めが止まらないようにするため
 * （止めるのは下の openPromotes）。同じ from と to の終わっていない統合チケットがある候補は外す（もう起票してある）。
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
    const work = facts.tickets.filter((t) => t.status !== "abandoned" && t.promote === undefined);
    if (work.length === 0 || !work.every((t) => t.status === "done")) continue;
    const candidate = { from: facts.base, to, group: { kind, id: facts.id } };
    if (!found.some((c) => keyOf(c) === keyOf(candidate))) found.push(candidate);
  }
  const filed = new Set(f.openPromotes.map(keyOf));
  return found.filter((c) => !filed.has(keyOf(c)));
}

/**
 * from に to にない変更があるか（統合するものがあるか）。あれば to にないコミットの数、なければ undefined。
 * 統合の勧め（suggestPromotes）と、閉じるのを拒む判定（close-base-judge.ts）が同じ答えを読む。
 * 変更があるのは、読めて（read）、to にないコミットがあり、マージすると to が変わるとき：squash で統合済みの from は、
 * コミットが残っていても to が変わらない。読めなかったとき（ブランチがない・届かない。事実がない）は「ある」と答えない
 */
export function unmergedCommitsOf(read: PromotionRead | undefined): number | undefined {
  return read?.kind === "read" && read.changes && read.commits > 0 ? read.commits : undefined;
}

/** 勧める統合。候補に、to にないコミットの数を足したもの */
export interface PromoteSuggestion extends PromoteCandidate {
  commits: number;
}

/**
 * 候補のうち、起票を勧めるもの：from に to にない変更があるものだけ（unmergedCommitsOf）。読めなかった候補は勧めない
 * （統合の後に消した from と、届かないリモートで、根拠のない起票を勧めないため）
 */
export function suggestPromotes(
  candidates: readonly PromoteCandidate[],
  reads: ReadonlyMap<string, PromotionRead | undefined>,
): PromoteSuggestion[] {
  return candidates.flatMap((c) => {
    const commits = unmergedCommitsOf(reads.get(keyOf(c)));
    return commits === undefined ? [] : [{ ...c, commits }];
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
  const facts = suggestions
    .map(
      (s) => `${s.from} has changes that ${s.to} does not have (${s.commits} commits; ${why(s)})`,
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
      `Advance the new ticket with ${dg("next <new-id> --reserve")}. Its implementation: in its worktree, run git merge --no-ff ${f.ref} -m "<message by the repository's convention>"${f.conflict ? ", resolve the conflict, commit" : ""}, push, and make the pull request with --base ${from}`,
      `Merge that pull request with a merge commit, not a squash: after a person approves the merge, ${dg("pr merge <new-id> --method merge --approved-by human")} (a squash drops the merge of ${to} from the history, so ${from} would still not contain ${to} and the conflict would come back)`,
      `Then call ${dg(`next ${f.id}`)} again: ${from} has moved, so its pull request is reviewed again`,
    ],
  };
}
