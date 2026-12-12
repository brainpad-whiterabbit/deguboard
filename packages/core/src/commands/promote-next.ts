// dg next の、統合チケット（TK-16）の案内を決める：統合チケットの起票を勧めるか（EX-13）と、統合の PR が向き先と競合したときの直し方。
// git もファイルも読まない：カンバンの事実（Epic・config の git.promotions・終わっていない統合チケット）と、呼び手が git から
// 読んだ事実（from に to にない変更があるか。git/promotion.ts）を受けて決める。組み合わせは promote-next.test.ts が網羅する。
// 勧めるだけで起票しない：起票は人の承認で行う（次の統合をいつ出すかは、人が決めるリリースの判断）

import { parsePromotion, type Promote } from "../model/promote.js";
import type { Status } from "../model/common.js";
import { agentDg as dg } from "./helpers.js";

/** 統合の候補。epic_done は Epic の base、promotion は config の git.promotions の宣言から */
export interface PromoteCandidate extends Promote {
  reason: "epic_done" | "promotion";
  /** epic_done のときの Epic の ID */
  epic?: string;
}

/** 候補を決めるカンバンの事実。どれも呼び手が索引から読んで渡す */
export interface PromoteBoardFacts {
  /** dg next を呼んだチケットの Epic。Epic に入っていなければ undefined */
  epic?:
    | {
        id: string;
        status: "open" | "closed";
        /** Epic の base（なければ undefined） */
        base?: string | undefined;
        /** dg が作ったと記録したブランチ（base_created の branch。なければ undefined） */
        baseCreated?: string | undefined;
        /** Epic のチケット */
        tickets: readonly { status: Status; promote?: Promote | undefined }[];
      }
    | undefined;
  /** config の git.promotions（`<from>=<to>` の一覧。チームの値） */
  promotions: readonly string[];
  /** 既定の base（config の git.base_branch）。dg が Epic の base を作る元で、宣言のない Epic の base の統合する先 */
  defaultBase: string;
  /** 終わっていない（done でも abandoned でもない）統合チケットの promote */
  openPromotes: readonly Promote[];
}

const keyOf = (p: Promote): string => `${p.from}=${p.to}`;

/**
 * 統合の候補を、git を読まずに決める。候補は 2 つの出どころから：
 * - Epic：開いている Epic の base が dg の作ったブランチ（base_created の branch と同じ）で、Epic のチケット（abandoned と
 *   統合チケットを除く）が 1 枚以上あってすべて done。統合する先は、git.promotions にその base を from とする宣言があればその to、
 *   なければ既定の base（dg はそこから Epic の base を作った）。人が用意したブランチ（base_created がない）は、いつ統合するかを
 *   dg が知らないので、宣言（git.promotions）に任せる。統合チケットを数えないのは、Epic に入れた統合チケット自身が
 *   終わっていないことで、勧めが止まらないようにするため（止めるのは下の openPromotes）
 * - 宣言：git.promotions の各項目
 * 同じ from と to の終わっていない統合チケットがある候補は外す（もう起票してある）。同じ組は 1 つにまとめ、Epic の候補を先に置く
 */
export function promoteCandidatesOf(f: PromoteBoardFacts): PromoteCandidate[] {
  const declared = f.promotions.flatMap((entry) => parsePromotion(entry) ?? []);
  const found: PromoteCandidate[] = [];
  const { epic } = f;
  if (epic && epic.status === "open" && epic.base !== undefined && epic.base === epic.baseCreated) {
    const work = epic.tickets.filter((t) => t.status !== "abandoned" && t.promote === undefined);
    const to = declared.find((p) => p.from === epic.base)?.to ?? f.defaultBase;
    if (work.length > 0 && work.every((t) => t.status === "done") && to !== epic.base)
      found.push({ from: epic.base, to, reason: "epic_done", epic: epic.id });
  }
  for (const promote of declared) found.push({ ...promote, reason: "promotion" });
  const filed = new Set(f.openPromotes.map(keyOf));
  const seen = new Set<string>();
  return found.filter((c) => {
    const key = keyOf(c);
    if (filed.has(key) || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * from に to にない変更があるかの事実（git/promotion.ts の readPromotionPending が読む）。commits は to にない from の
 * コミットの数、changes は from を to にマージすると to が変わるか（squash で統合済みの from は、コミットが残っていても変わらない）
 */
export interface PromotionPending {
  commits: number;
  changes: boolean;
}

/** 勧める統合。候補に、to にないコミットの数を足したもの */
export interface PromoteSuggestion extends PromoteCandidate {
  commits: number;
}

/**
 * 候補のうち、起票を勧めるもの：from に to にない変更があるものだけ。読めなかった候補（pending が undefined：ブランチがない・
 * 取り込めない）は勧めない（統合の後に消した from と、届かないリモートで、根拠のない起票を勧めないため）
 */
export function suggestPromotes(
  candidates: readonly PromoteCandidate[],
  pending: ReadonlyMap<string, PromotionPending | undefined>,
): PromoteSuggestion[] {
  return candidates.flatMap((c) => {
    const read = pending.get(keyOf(c));
    return read && read.changes && read.commits > 0 ? [{ ...c, commits: read.commits }] : [];
  });
}

/** 候補の事実を引く鍵（suggestPromotes の pending の鍵） */
export const promotionKeyOf = keyOf;

/**
 * 勧める統合を、done の手に載せる文にする：人に聞く文（ask_human）と、承認の後にだけ呼ぶ起票のコマンド（commands）。
 * 勧めるものがなければ null。Epic の候補は、その Epic に入れて起票する（Epic の base の統合は、その Epic の作業の終わり）
 */
export function promoteSuggestionStep(
  suggestions: readonly PromoteSuggestion[],
): { commands: string[]; ask: string } | null {
  if (suggestions.length === 0) return null;
  const why = (s: PromoteSuggestion) =>
    s.reason === "epic_done"
      ? `every ticket of Epic ${s.epic} is done, and dg created its base branch ${s.from}`
      : `config's git.promotions lists ${keyOf(s)}`;
  const facts = suggestions
    .map(
      (s) => `${s.from} has changes that ${s.to} does not have (${s.commits} commits; ${why(s)})`,
    )
    .join("; ");
  return {
    ask: `${facts}. Ask a person whether to file a promote ticket for each (choices: file it, or not now), and show the branches and the number of commits. Only when the person approves, run the dg ticket create in commands; when declined or not answered, file nothing. Ask even in a flow that a person started with --auto: when to merge a long-lived branch is a person's decision`,
    commands: suggestions.map(
      (s) =>
        `Only after a person approves filing it: ${dg(
          `ticket create --title "Merge ${s.from} into ${s.to}" --promote-from ${s.from} --promote-to ${s.to}${s.epic ? ` --epic ${s.epic}` : ""} --created-by human`,
        )} (a promote ticket: see dg ticket claim --help)`,
    ),
  };
}

/**
 * マージ待ち（wait_merge）の手で呼ぶ dg のマージ（先頭の dg と承認の引数を除いた部分）。統合チケットの PR は、
 * merge.base_methods と merge.method に関わらずマージコミットで入れる（--method merge）：squash は from の履歴を to に残さず、
 * 次の統合で to の squash のコミットが from にない自分の変更になって、統合のたびに to を from に入れる PR が要る。
 * PR を使わない形（local）の dg merge は squash しかしないので、方法を付けない
 */
export function mergeCommandOf(f: { id: string; local: boolean; promote: boolean }): string {
  if (f.local) return `merge ${f.id}`;
  return f.promote ? `pr merge ${f.id} --method merge` : `pr merge ${f.id}`;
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
export function backMergeStep(f: BackMergeFacts): { commands: string[]; ask: string } {
  const { from, to } = f.promote;
  const state = f.conflict
    ? `The pull request of ${f.id} (${from} into ${to}) conflicts with ${to}`
    : `${from}, the branch of ${f.id}, does not contain the current tip of ${to}`;
  return {
    ask: `${state}. ${from} is a long-lived branch with no worktree, so do not merge ${to} into it directly and do not push to it: bring ${to} in through a pull request into ${from}. Ask a person whether to file a ticket for that (choices: file it, or not now); only when the person approves, follow commands. ${f.id} waits until that pull request is merged into ${from}`,
    commands: [
      `Only after a person approves filing it: ${dg(
        `ticket create --title "Merge ${to} into ${from}" --created-by human`,
      )}, then ${dg(`ticket update <new-id> --base ${from}`)} (its work branch is cut from ${from}, and its pull request goes into ${from})`,
      `Advance the new ticket with ${dg("next <new-id> --reserve")}. Its implementation: in its worktree, run git merge --no-ff ${f.ref} -m "<message by the repository's convention>"${f.conflict ? ", resolve the conflict, commit" : ""}, push, and make the pull request with --base ${from}`,
      `Merge that pull request with a merge commit, not a squash: after a person approves the merge, ${dg("pr merge <new-id> --method merge --approved-by human")} (a squash drops the merge of ${to} from the history, so ${from} would still not contain ${to} and the conflict would come back)`,
      `Then call ${dg(`next ${f.id}`)} again: ${from} has moved, so its pull request is reviewed again`,
    ],
  };
}
