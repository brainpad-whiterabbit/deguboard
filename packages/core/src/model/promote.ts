// 統合チケット（`promote: { from, to }` を持つチケット。TK-16、判断は ADR-040）の特別な扱いを決める。
// 統合チケットは、長く続くブランチ from を to へ統合する（feature/x → main、develop → main）作業で、作業ブランチは from そのもの、
// base は to。git もファイルも読まない：特別な扱いをするかは `promote` 欄だけで決め（workHandlingOf）、claim・update・マージ・
// 片付け・照合はここが返す値で分かれる（ブランチ名や base の値から推し量らない）。組み合わせは promote.test.ts が網羅する

import { isSafeBranchName, keyValueListProblem, splitKeyValue } from "./common.js";

/** チケットの `promote`：統合する元のブランチ（from）と、統合する先のブランチ（to） */
export interface Promote {
  from: string;
  to: string;
}

/** `promote` のブランチ名に使えない値のときの案内（ヘルプとエラーで同じ文を使う） */
export const PROMOTE_VALUE_FORM =
  "branch names without the remote name (such as develop and main), and they must differ";

/** `promote` の値の誤り。なければ undefined。ブランチ名に使えない値と、from と to が同じものを弾く */
export function promoteProblem(promote: Promote): string | undefined {
  for (const [key, value] of [
    ["from", promote.from],
    ["to", promote.to],
  ] as const) {
    if (!isSafeBranchName(value))
      return `promote.${key} "${value}" cannot be used as a branch name`;
  }
  if (promote.from === promote.to)
    return `promote.from and promote.to are the same branch (${promote.from})`;
  return undefined;
}

/**
 * 統合の流れの宣言の 1 項目（config の git.promotions の `<from>=<to>`）を読む。形に合わなければ undefined。
 * 最初の `=` で分ける（ブランチ名は `=` を含められるので、from の側を `=` なしに限る）。宣言は起票を勧める根拠にだけ使い（commands/promote-next.ts）、
 * チケットの扱いは変えない（扱いを決めるのはチケットの `promote` 欄だけ）
 */
export function parsePromotion(entry: string): Promote | undefined {
  const pair = splitKeyValue(entry, "first");
  if (!pair) return undefined;
  const promote = { from: pair.key, to: pair.value };
  return promoteProblem(promote) === undefined ? promote : undefined;
}

/**
 * Epic の base を統合する先。base が dg の作ったブランチ（base_created の branch と同じ）のときだけ決まり、
 * git.promotions にその base を from とする宣言があればその to、なければ既定の base（dg はそこから Epic の base を作った）。
 * 人が用意したブランチ（base_created がない）は、いつ統合するかを dg が知らないので宣言に任せ、ここでは undefined。
 * 統合する先が base 自身（既定の base を Epic の base にした）のときも undefined。
 * dg next の統合の勧め（commands/promote-next.ts）と config.branching のグラフ（branching-graph.ts）が同じ答えを読む
 */
export function epicPromoteTargetOf(
  epic: { base?: string | undefined; baseCreated?: string | undefined },
  promotions: readonly Promote[],
  defaultBase: string,
): string | undefined {
  const { base } = epic;
  if (base === undefined || base !== epic.baseCreated) return undefined;
  const to = promotions.find((p) => p.from === base)?.to ?? defaultBase;
  return to === base ? undefined : to;
}

/** 統合の流れの宣言の一覧（git.promotions）の誤り。なければ undefined。形に合わない項目と、同じ組の 2 つ目を弾く */
export function promotionsProblem(entries: readonly string[]): string | undefined {
  return keyValueListProblem(entries, {
    parse: parsePromotion,
    keyOf: (promote) => `${promote.from}=${promote.to}`,
    notInForm: (entry) =>
      `"${entry}" is not in the form <from>=<to>, where <from> and <to> are ${PROMOTE_VALUE_FORM}`,
    listedTwice: (key) => `${key} is listed more than once`,
  });
}

/**
 * チケットの作業の扱い。普通のチケット（promote なし）はどれも「する」側で、統合チケットはどれも「しない」側：
 * from は dg が切った作業ブランチではなく、ほかの作業も使い続ける長く続くブランチなので、名前を付け直さず、
 * 残りとして疑わず、checkout せず、勝手に消さず、そこを base にしている作業を動かさない
 */
export interface WorkHandling {
  /** 統合チケットならその `promote`、普通のチケットなら undefined */
  promote: Promote | undefined;
  /** claim が作業ブランチの名前を `<id>-<値>` に組み立てるか。しないなら from をそのまま記録し、`--branch` は受けない */
  composesBranchName: boolean;
  /** claim が、同じ名前で残った前の作業のブランチ（先端が base の祖先）を検査して拒むか（ST-3）。from は前の統合で to に入っていてよい */
  checksLeftover: boolean;
  /** claim が作業ブランチの worktree を作るか。統合は PR を出すだけで、from を checkout する場所は要らない */
  createsWorktree: boolean;
  /**
   * 品質ゲートの検査（actions.test など）を回す場所。work_worktree は claim が作った作業ブランチの worktree。
   * temporary_worktree は、検査のたびに dg が作業ブランチ（from）の先端に作って、終わったら消す一時の worktree：
   * claim が worktree を作らないチケットには検査を回す場所がなく、from を人の worktree で checkout させると、そこでの作業とぶつかる
   */
  checkRunsIn: "work_worktree" | "temporary_worktree";
  /**
   * マージの後に作業ブランチを消す条件。asked は、設定（merge.delete_branch）か `--delete-branch` が言えば消す。
   * asked_and_created_by_dg は、それに加えて dg が作ったと記録したブランチ（Epic・Iteration の base_created）のときだけ消す
   */
  deletesBranch: "asked" | "asked_and_created_by_dg";
  /** done になったとき、照合がこの作業ブランチを base にしているチケットを付け替えるか（ST-11）。from は残るので、付け替えない */
  retargetsStackedWork: boolean;
  /** ブランチ名で見つけた前の作業の PR を、照合が警告するか（ST-6）。from を head にした前の統合の PR は、あるのが普通なので黙って外す */
  warnsEarlierPr: boolean;
}

/** 特別な扱いをするかを、チケットの `promote` 欄だけで決める */
export function workHandlingOf(ticket: { promote?: Promote | undefined }): WorkHandling {
  const { promote } = ticket;
  if (promote === undefined)
    return {
      promote: undefined,
      composesBranchName: true,
      checksLeftover: true,
      createsWorktree: true,
      checkRunsIn: "work_worktree",
      deletesBranch: "asked",
      retargetsStackedWork: true,
      warnsEarlierPr: true,
    };
  return {
    promote,
    composesBranchName: false,
    checksLeftover: false,
    createsWorktree: false,
    checkRunsIn: "temporary_worktree",
    deletesBranch: "asked_and_created_by_dg",
    retargetsStackedWork: false,
    warnsEarlierPr: false,
  };
}

/** マージの後に作業ブランチを消すかを決める事実 */
export interface BranchDeletionFacts {
  ticket: { promote?: Promote | undefined };
  /** 消すように言われたか（`--delete-branch`、省いたら config の merge.delete_branch） */
  asked: boolean;
  /** dg が作ったと記録したブランチの名前（Epic・Iteration の base_created の branch） */
  createdByDg: readonly string[];
}

/**
 * 消すか。kept は、言われたのに消さない統合チケットの元のブランチ（dg が作った記録がない。呼び手が警告に出す）。
 * 言われていないときと、普通のチケットにはない
 */
export interface BranchDeletion {
  delete: boolean;
  kept?: string;
}

/**
 * マージの後（dg pr merge・dg merge・照合が done にしたとき）に作業ブランチを消すか。言われていなければ消さない。
 * 普通のチケットは言われれば消す。統合チケットの元のブランチ（from）は、dg が作ったと記録したものだけを消す：
 * 人が用意したブランチ（develop など）は、統合の後もほかの作業が使う
 */
export function decideBranchDeletion(f: BranchDeletionFacts): BranchDeletion {
  if (!f.asked) return { delete: false };
  const handling = workHandlingOf(f.ticket);
  if (handling.deletesBranch === "asked" || handling.promote === undefined) return { delete: true };
  const { from } = handling.promote;
  return f.createdByDg.includes(from) ? { delete: true } : { delete: false, kept: from };
}

/** 言われたのに消さなかった統合チケットの元のブランチの警告（dg pr merge・dg merge が出す） */
export function promoteBranchKeptWarning(id: string, branch: string): string {
  return `${id}: branch ${branch} was not deleted, because it is the source branch of a promote ticket and is not recorded as created by dg (base_created of an Epic or an Iteration). Do not delete it by hand unless a person asks`;
}
