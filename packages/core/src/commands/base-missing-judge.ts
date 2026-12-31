// 既定の base（config の git.base_branch）のブランチがないリポジトリの扱い：dg init が新しいボードに書く値の決定と、
// base がなくて作業ブランチの worktree を作れなかった claim の警告。既定のブランチが main でないリポジトリ（master など）と、
// コミットが 1 つもないリポジトリで、最初の claim がブランチも worktree も作れないまま進むのを、init で防ぎ、claim で直し方を示す。
// ここの関数は git・ファイルを読まない：事実は呼ぶ側（init は git/default-branch.ts の readInitBaseFacts、claim は claim-setup.ts の
// prepareWorktreeForClaim）が読んで渡す。組み合わせは base-missing-judge.test.ts で網羅し、git を通すテストは経路の代表だけにする

import { isSafeBranchName } from "../model/common.js";
import { DEFAULT_DATA_BRANCH } from "../model/config.js";
import { sameRemoteRepo } from "../model/remote-url.js";

/** 既定の base を直すコマンド（init と claim の文が同じ書き方で示す。base-create-judge.ts の拒否の案内も使う） */
export const setBaseBranch = (branch = "<branch>") => `dg config set git.base_branch ${branch}`;

/** dg init が新しいボードの git.base_branch を決めるのに要る事実 */
export interface InitBaseFacts {
  /** --base-branch に渡した値。渡していれば、ほかの事実は読まない */
  given?: string | undefined;
  /** 渡さないときに書く値（モードの既定の base。main） */
  fallback: string;
  /** fallback のブランチが、手元かコードのリモートにある */
  fallbackExists: boolean;
  /** コードのリモートの同じ名前のブランチをデータとみなす、このボードのデータのブランチの名前（dataBranchOnCodeRemote）。みなさなければ undefined */
  dataBranch?: string | undefined;
  /** コードのリモートの名前。なければ undefined */
  remote?: string | undefined;
  /** コードのリモートの既定のブランチ（リモートの HEAD が指すブランチ）。読めなければ undefined */
  remoteDefault?: string | undefined;
  /** メインの作業ツリーが今いるブランチ。HEAD を外していれば undefined */
  current?: string | undefined;
  /** メインの作業ツリーの HEAD にコミットがない（最初のコミットの前） */
  unborn: boolean;
}

/** dg init が書く git.base_branch と、利用者に知らせる文（warnings に入れる。なければ undefined） */
export interface InitBaseDecision {
  base: string;
  note?: string;
}

/** データのブランチ名をコードのリモートのブランチと比べてよいかを決めるのに要る事実 */
export interface DataBranchPlace {
  /** コードのリモートの名前。なければ null（repo.codeRemote） */
  codeRemote: string | null;
  /** データのリモートの名前。ないか、なしにした（--no-data-remote）なら null（repo.dataRemote） */
  dataRemote: string | null;
  /** このボードのデータのブランチの名前（repo.dataBranch） */
  dataBranch: string;
  /** このクローンのリモートと URL。2 つのリモートの名前が違うときだけ見る */
  remotes: readonly { name: string; url: string }[];
}

/**
 * コードのリモートの同じ名前のブランチをこのボードのデータとみなすなら、その名前を返す。データが別のリポジトリにあれば
 * undefined：そこのデータのブランチが master でも、コードのリモートの master はふつうのブランチなので。名前の違うリモートでも、
 * 同じリポジトリを指せば同じとみなす。データのリモートがなければ、人が選んだ名前のブランチはチームのボードかもしれないので比べる
 */
export function dataBranchOnCodeRemote(place: DataBranchPlace): string | undefined {
  const { codeRemote, dataRemote, dataBranch, remotes } = place;
  if (dataRemote === null || dataRemote === codeRemote) return dataBranch;
  const urlOf = (name: string | null) => remotes.find((r) => r.name === name)?.url;
  const code = urlOf(codeRemote);
  const data = urlOf(dataRemote);
  return code !== undefined && data !== undefined && sameRemoteRepo(code, data)
    ? dataBranch
    : undefined;
}

/**
 * 新しいボードの git.base_branch を決める。--base-branch を渡したときと、fallback（main）のブランチがあるときは、今までと同じ値で
 * 何も知らせない。fallback が手元にもリモートにもなく、リモートの既定のブランチがわかるときだけ、それを書いて知らせる。
 * わからなければ fallback を書き、最初の claim の前にすること（直すコマンドか、最初のコミット）を知らせる。
 * 手元のブランチ（current）からは決めない：1 人の clone がたまたま checkout していたブランチを、チームの config に書かないため。
 * リモートの既定のブランチが fallback と同じ名前で、そのブランチがない（空のリモート）ときは、わからないときと同じに扱う。
 * 既定のブランチがカンバンのデータのブランチ（facts.dataBranch か、既定の名前）のときも同じ：書くと、作業ブランチがデータの
 * 履歴から切られる。別の名前を付けたほかのボードのデータのブランチは名前では見分けられないので、書いたときの文で気づけるようにする
 */
export function decideInitBase(facts: InitBaseFacts): InitBaseDecision {
  const { fallback, remote } = facts;
  if (facts.given !== undefined) return { base: facts.given };
  if (facts.fallbackExists) return { base: fallback };
  const holdsData = (name: string | undefined) =>
    name !== undefined && (name === facts.dataBranch || name === DEFAULT_DATA_BRANCH);
  const detected = facts.remoteDefault;
  if (
    remote &&
    detected !== undefined &&
    detected !== fallback &&
    isSafeBranchName(detected) &&
    !holdsData(detected)
  )
    return {
      base: detected,
      note: `Neither this repository nor ${remote} has a branch named ${fallback}, so config's git.base_branch is ${detected}, the default branch of ${remote}: work branches are cut from it and merged into it. To use another branch (for example, when ${detected} holds the kanban data of a dg board, not code), run ${setBaseBranch()}`,
    };
  // データのブランチを checkout していても、base の候補として示さない
  const current = holdsData(facts.current) ? undefined : facts.current;
  const lead = `Config's git.base_branch is ${fallback}, the branch that work branches are cut from and merged into, but`;
  if (facts.unborn) {
    const elsewhere = current !== undefined && current !== fallback;
    return {
      base: fallback,
      note: `${lead} this repository has no commits yet${elsewhere ? ` and its checkout is on ${current}` : ""}. Before the first claim, make the first commit${remote ? ` and push it to ${remote}` : ""}${elsewhere ? `, and when it is not on ${fallback}, set git.base_branch to its branch: ${setBaseBranch(current)}` : ""}`,
    };
  }
  const where = remote ? `in this repository or on ${remote}` : "in this repository";
  const unused = holdsData(detected)
    ? `, ${detected}, is a branch for kanban data`
    : " could not be read";
  return {
    base: fallback,
    note: `${lead} there is no branch named ${fallback} ${where}${remote ? `, and the default branch of ${remote}${unused}` : ""}. Before the first claim, set it to the branch that work starts from: ${setBaseBranch()}${current !== undefined ? ` (this checkout is on ${current})` : ""}`,
  };
}

/** claim が作業ブランチの worktree を作れなかったときの警告に要る事実 */
export interface WorktreeFailureFacts {
  ticket: string;
  /** 作業ブランチ */
  branch: string;
  /** worktree を作るはずだった場所 */
  dir: string;
  /** git の失敗の 1 行 */
  reason: string;
  /** チケットが記録した base */
  base: string;
  /** base の出どころ（チケットの base_from。model/ticket-base.ts の BASE_SOURCES）。記録がなければ undefined */
  baseFrom?: string | undefined;
  /** base のブランチがないと確かめられた（リモートに届かず確かめられないときは false） */
  baseAbsent: boolean;
  /** コードのリモートの名前。なければ undefined */
  remote?: string | undefined;
  /** メインの作業ツリーが今いるブランチ。HEAD を外していれば undefined */
  current?: string | undefined;
  /** メインの作業ツリーの HEAD にコミットがない（最初のコミットの前） */
  unborn: boolean;
}

/**
 * claim が作業ブランチの worktree を作れなかったときの警告。base のブランチがないとき（既定のブランチが main でないリポジトリ・
 * コミットのないリポジトリ）は、手で worktree を作る案内では直らないので、原因と直し方を示す：既定の base から来た base は
 * git.base_branch を直し、ほかの出どころはブランチを作るかチケットの base を直す。どちらも最後は unclaim して claim し直す
 * （claim が起点の branch_base を記録し、ブランチと worktree を切る。手で作ったブランチは起点の記録がなく、作業のないまま push すると
 * 照合がマージ済みと読む。ST-4）。ほかの失敗（場所がふさがっている など）は、今までどおり手で作る場所を示す
 */
export function worktreeFailureWarning(facts: WorktreeFailureFacts): string {
  const { ticket, branch, base, remote, current } = facts;
  const head = `Could not create the worktree of branch ${branch}`;
  if (!facts.baseAbsent)
    return `${head} (${facts.reason}). The claim is done, so create the worktree in ${facts.dir} by hand and continue`;
  const again = `then run dg ticket unclaim ${ticket} and claim ${ticket} again: that claim cuts the work branch and the worktree from the base`;
  const fromDefault = facts.baseFrom === undefined || facts.baseFrom === "default";
  if (facts.unborn) {
    const elsewhere = current !== undefined && current !== base;
    return `${head}, because this repository has no commits yet, so the ticket's base branch ${base} does not exist (${facts.reason}). The claim is done and nothing was cut. Make the first commit on ${base}${remote ? ` and push it to ${remote}` : ""}${elsewhere && fromDefault ? ` (this checkout is on ${current}: to start work from it instead, commit there and run ${setBaseBranch(current)})` : ""}, ${again}`;
  }
  const where = remote ? `on ${remote}` : "in this repository";
  const fix = fromDefault
    ? `The base came from config's git.base_branch, so set it to the branch that work starts from (${setBaseBranch()}${current !== undefined && current !== base ? `; this checkout is on ${current}` : ""})`
    : `The base came from ${baseSourceText(facts.baseFrom)}, so create branch ${base} ${where}, or give the ticket a base that exists (dg ticket update ${ticket} --base <branch>)`;
  return `${head}, because the ticket's base branch ${base} does not exist ${where} (${facts.reason}). The claim is done and nothing was cut. ${fix}, ${again}`;
}

/** base の出どころ（既定を除く）を警告の文にする */
function baseSourceText(from: string | undefined): string {
  switch (from) {
    case "ticket":
      return "the ticket's own base";
    case "epic":
      return "the base of the ticket's Epic";
    case "iteration":
      return "the base of the ticket's Iteration";
    default:
      return `the ticket's record (base_from ${from ?? "unknown"})`;
  }
}
