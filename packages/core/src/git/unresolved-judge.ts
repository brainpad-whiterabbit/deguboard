// 解いていない競合をデータに残さない・送らないための判定（SY-10）。git とファイルを読まず、読んだ事実から決める
// （事実を読むのは outside.ts の worktreeChanges、sync.ts の integrate、commands/sync.ts の取り込みの前）。
// 競合が残る場面：前の版の dg が、コミットしていない変更を git rebase --autostash で退けて取り込み、戻すときにぶつかった（git は競合の印を
// ファイルに書き、終了コード 0 で終わる。今の版は退けずに、取り込みの前に止まる。judgeUncommitted）・
// 人が deguboard worktree で git を動かして競合を残した。
// 残ったままコミットすると、印の入ったファイルが共有のリモートまで届く。印の入った config.yaml は読めず、全員が既定の値で動く

import { OperationError } from "../errors.js";

/** git status --porcelain の XY のうち、git が未解決（unmerged）とするもの */
const UNMERGED_STATUS = new Set(["DD", "AU", "UD", "UA", "DU", "AA", "UU"]);

/** git status --porcelain の 1 件の XY が、未解決のファイルのものか */
export function isUnmergedStatus(xy: string): boolean {
  return UNMERGED_STATUS.has(xy);
}

/** 競合の始まりと終わりの印の行（git と、マージドライバが使う git merge-file が行頭に書く。後ろは空白と名前か、行の終わり） */
const START = /^<{7}(?: .*)?$/;
const END = /^>{7}(?: .*)?$/;

/**
 * file の中身 text に、競合の印が残っているか。始まりの印の行があり、それより後に終わりの印の行があれば残っているとする。
 * 印を正当に書ける所では数えない：frontmatter を持つ Markdown（チケット・Epic）の本文は人が自由に書くので、競合の説明として
 * 印を書いたチケットを止めないよう、始まりの印は frontmatter の中だけで探す（YAML の値の続きの行は字下げされるので、行頭の印は
 * 正当な frontmatter にはない）。本文だけがぶつかった競合は、git が未解決とするかで見る（isUnmergedStatus）。
 * ほかのファイル（YAML・JSON）は、行頭の印が正当な中身にないので、全体で探す
 */
export function hasConflictMarkers(file: string, text: string): boolean {
  if (!text.includes("<<<<<<<")) return false;
  const lines = text.split(/\r?\n/);
  let limit = lines.length;
  if (file.endsWith(".md") && lines[0] === "---") {
    const close = lines.indexOf("---", 1);
    if (close !== -1) limit = close;
  }
  const start = lines.findIndex((line, i) => i < limit && START.test(line));
  return start !== -1 && lines.slice(start + 1).some((line) => END.test(line));
}

/** 解いていない競合の残るファイル：git が未解決とするもの（unmerged）と、競合の印の残るもの（marked）。重ねずにパスの順で返す */
export function unresolvedFiles(facts: {
  unmerged: readonly string[];
  marked: readonly string[];
}): string[] {
  return [...new Set([...facts.unmerged, ...facts.marked])].sort();
}

/** 1 件以上ある並び。競合として返すファイルの一覧に使い、「競合のファイルが空の失敗」を型で作れなくする */
export type NonEmpty<T> = [T, ...T[]];

/**
 * 取り込みの rebase が 0 以外で終わり、中止した後に、事実から結果を決める。
 *   - conflict：コミットの競合で止まった（unmerged は git が未解決としたファイル。中止の前に読む）
 *   - halfway：競合ではなく止まり、中止もできずに途中の状態が残った（git が殺された、など。次の書き込みの入口が片付ける。SY-9）
 *   - failed：競合ではない（作業ツリーに変更があって git が rebase を始めなかった、など）
 * conflict のほかは、呼び出し側が成功にも競合にもせずに失敗にする（競合のファイルが空の失敗を、成功と取り違えない）
 */
export function judgeIntegration(facts: {
  unmerged: readonly string[];
  halfway: boolean;
}): { kind: "conflict"; files: NonEmpty<string> } | { kind: "halfway" } | { kind: "failed" } {
  const [first, ...rest] = facts.unmerged;
  if (first !== undefined) return { kind: "conflict", files: [first, ...rest] };
  return facts.halfway ? { kind: "halfway" } : { kind: "failed" };
}

/**
 * dg sync が、取り込みの前に、コミットしていない変更のために止まるかを事実から決める（SY-10）。
 * コミットしていない変更（追跡していないファイルも含む。commit.mode が manual のまとめ待ち）が残り、リモートに取り込んでいない
 * コミットがあるときは、何も変えずに止まる：変更を退けて取り込むと、戻すときにぶつかって競合の印がファイルに残るため。
 * 画面の自動の取り込み（sync.ts の fastForwardIfClean）が、未コミットの変更があると取り込まないのと同じ考え方。
 * 項目がぶつかるかは先に計算しない。コミットした後にぶつかれば、いつもの競合（SY-4）になる。
 *   - uncommitted：コミットしていない変更のあるファイル（sync がまとめ待ちをコミットした後なら空）
 *   - behind：取り込んでいないリモートのコミット数。数えられなかったときは undefined（あるものとして止まる）
 *   - remoteChanged：リモートの側が分岐点から変えたファイル。読めなかったときは undefined
 * 止まるときは、コミットしていないファイル（files）と、そのうちリモートも変えたファイル（overlapping。読めなければ undefined）を返す
 */
export function judgeUncommitted(facts: {
  uncommitted: readonly string[];
  behind: number | undefined;
  remoteChanged: readonly string[] | undefined;
}): { kind: "go" } | { kind: "stop"; files: NonEmpty<string>; overlapping: string[] | undefined } {
  const [first, ...rest] = [...facts.uncommitted].sort();
  if (first === undefined || facts.behind === 0) return { kind: "go" };
  const files: NonEmpty<string> = [first, ...rest];
  const remote = facts.remoteChanged && new Set(facts.remoteChanged);
  return { kind: "stop", files, overlapping: remote && files.filter((f) => remote.has(f)) };
}

/**
 * judgeUncommitted が止まると決めたときの失敗。何も取り込まず、push も照合もしていない。直し方は、先にコミットしてから同期し直すこと。
 * いつコミットするかは人が決める（manual）ので、自分でコミットせずに人に伝えるよう書く
 */
export function uncommittedError(stop: {
  files: readonly string[];
  overlapping: readonly string[] | undefined;
}): OperationError {
  const overlap =
    stop.overlapping === undefined
      ? ""
      : stop.overlapping.length === 0
        ? " The remote changed none of these files."
        : ` The remote also changed these files, so they may conflict once committed: ${stop.overlapping.join(", ")}.`;
  return new OperationError(
    "UNCOMMITTED_CHANGES",
    `Uncommitted changes remain in the deguboard worktree and the remote has changes that are not taken in, so the sync stopped before taking them in: ${stop.files.join(", ")}.${overlap} Nothing was taken in, pushed, or reconciled, and the local files are as they were. Do not commit them yourself; tell the human. The human commits them with dg commit, and then runs dg sync (if the two sides then conflict, that sync reports the conflict and how to resolve it; see "When sync stops" in dg guide overview)`,
  );
}

/**
 * 解いていない競合が残っているときの直し方（エラーの文と dg guide overview の「When sync stops」）。どの中身を残すかは人が決める。
 * 人が deguboard worktree で書き換えるので dg の外の変更になり、dg adopt で今の状態を基準にしてから同期する。
 * 競合の印の間に両側の中身があるので、捨てる案内はしない
 */
const UNRESOLVED_REMEDY =
  'Do not resolve them yourself; tell the human. In the deguboard worktree, the human edits each file to the content to keep (removing the conflict markers), marks it as resolved with git add <file>, makes the current state the baseline with dg adopt, and runs dg sync (see "When sync stops" in dg guide overview)';

/**
 * コミット済みのファイルに競合の印が残っているときの直し方。前の版の dg が、解いていない競合をコミットした後の状態。
 * 直した中身は dg の外の変更になるので dg adopt で基準にし、dg commit でコミットしてから同期する（manual でも自動でもコミットされる）
 */
const COMMITTED_MARKERS_REMEDY =
  'Do not resolve them yourself; tell the human. In the deguboard worktree, the human edits each file to the content to keep (removing the conflict markers), makes the current state the baseline with dg adopt, commits it with dg commit, and then runs dg sync (see "When sync stops" in dg guide overview)';

/**
 * コミット済みのファイルに競合の印が残っているときの失敗。何を止めるかは、印のある所で分かれる（stops）。
 *   - writes：コミット済みの config.yaml（書き込みの入口と dg adopt が見る）。設定が読めないので、書くことも、コミットも、push も止める
 *   - push：まだ送っていないコミットが変えたほかのファイル（push の前に見る）。push だけを止める。直した中身をコミットできるよう、
 *     書くこととコミットは止めないので、push の前にコミットしたもの（dg commit・dg sync のまとめ待ち）は手元に残る
 */
export function committedMarkersError(
  files: readonly string[],
  stops: "writes" | "push",
): OperationError {
  return new OperationError(
    "SYNC_CONFLICT",
    stops === "writes"
      ? `Committed files of the data hold conflict markers (an earlier dg committed an unresolved conflict), so dg does not write, commit, or push: ${files.join(", ")}. ${COMMITTED_MARKERS_REMEDY}`
      : `Commits that are not pushed yet hold conflict markers (an earlier dg committed an unresolved conflict), so dg does not push: ${files.join(", ")}. What this command committed before the push stays locally. ${COMMITTED_MARKERS_REMEDY}`,
  );
}

/** 解いていない競合が残っているので書かない、という失敗（書き込みの入口と dg adopt が投げる） */
export function unresolvedError(files: readonly string[]): OperationError {
  return new OperationError(
    "SYNC_CONFLICT",
    `The deguboard worktree holds files with an unresolved conflict (git lists them as unmerged, or conflict markers remain in them), so dg does not write, commit, or push: ${files.join(", ")}. ${UNRESOLVED_REMEDY}`,
  );
}
