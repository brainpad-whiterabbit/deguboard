// 解いていない競合がデータの作業ツリーに残っているかの判定（SY-10）。git とファイルを読まず、読んだ事実から決める
// （事実を読むのは outside.ts の worktreeChanges と sync.ts の integrate）。
// 残る場面：前の版の dg が、コミットしていない変更を git rebase --autostash で退けて取り込み、戻すときにぶつかった（git は競合の印を
// ファイルに書き、終了コード 0 で終わる。今の版は自分で退けて、ぶつかったら取り込む前に戻す。set-aside.ts）・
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

const nonEmpty = <T>(list: readonly T[]): NonEmpty<T> | undefined =>
  list.length > 0 ? ([...list] as NonEmpty<T>) : undefined;

/**
 * 取り込み（rebase）の結果。
 *   - done：取り込めた
 *   - conflict：コミットの競合で止まった（files は git が未解決としたファイル）
 *   - untracked：追跡していないファイルと同じパスを相手が足していて、git が rebase を始めなかった（files は重なったファイル）
 *   - halfway：競合ではなく止まり、中止もできずに途中の状態が残った（git が殺された、など。次の書き込みの入口が片付ける。SY-9）
 *   - failed：0 以外で終わったが、競合も重なりもない（理由が分からないので、成功にも競合にもせず、呼び出し側が失敗にする）
 * done と halfway のほかは、呼び出し側が rebase を中止して取り込む前に戻してある
 */
export type IntegrationOutcome =
  | { kind: "done" }
  | { kind: "conflict"; files: NonEmpty<string> }
  | { kind: "untracked"; files: NonEmpty<string> }
  | { kind: "halfway" }
  | { kind: "failed" };

/**
 * 取り込み（rebase）が終わった後に、事実から結果を決める。dg は rebase の前にコミットしていない変更を自分で退ける（set-aside.ts）
 * ので、rebase は追跡しているファイルに変更のない作業ツリーで動く。unmerged は git が未解決としたファイル、halfway は
 * 中止した後も途中の状態が残っているか、blocked は追跡していないファイルのうち、相手が足したファイルと同じパスのもの。
 * どれも 0 以外で終わったときだけ読む
 */
export function judgeIntegration(facts: {
  code: number;
  unmerged: readonly string[];
  halfway: boolean;
  blocked: readonly string[];
}): IntegrationOutcome {
  if (facts.code === 0) return { kind: "done" };
  const unmerged = nonEmpty(facts.unmerged);
  if (unmerged) return { kind: "conflict", files: unmerged };
  if (facts.halfway) return { kind: "halfway" };
  const blocked = nonEmpty(facts.blocked);
  return blocked ? { kind: "untracked", files: blocked } : { kind: "failed" };
}

/**
 * 退けた変更を、取り込んだ後の作業ツリーに戻した（git stash apply）結果を、事実から決める。
 *   - back：戻った
 *   - conflict：取り込んだ変更とぶつかった。files は git が未解決としたファイル。未解決のファイルがないのに戻せなかったとき
 *     （ぶつかり方が分からない）は、退けた変更のファイル（changed）
 *   - failed：戻せず、退けた変更のファイルも分からない
 * back のほかは、呼び出し側が取り込む前の状態に戻す
 */
export function judgePutBack(facts: {
  code: number;
  unmerged: readonly string[];
  changed: readonly string[];
}): { kind: "back" } | { kind: "conflict"; files: NonEmpty<string> } | { kind: "failed" } {
  if (facts.code === 0 && facts.unmerged.length === 0) return { kind: "back" };
  const files = nonEmpty(facts.unmerged) ?? nonEmpty(facts.changed);
  return files ? { kind: "conflict", files } : { kind: "failed" };
}

/**
 * 前の dg が退けたままの変更（印が残っている）を、書き込みの入口でどうするかを、事実から決める。
 *   - clear：印だけを消す。退けた変更はもう作業ツリーにある（退けた直後か、取り込む前に戻した直後に落ちた）か、
 *     人が dg の残した ref を消して「片付いた」と伝えた
 *   - apply：作業ツリーに戻す
 *   - stop：戻さずに止める（追跡しているファイルに変更があり、戻すと混ざる）。人がじゃまを除けば、次は apply になる。
 *     取り込みの後に戻した直後に落ちたときも、ここに来る（HEAD が進んでいて inWorktree では見分けられない。変更を捨てても
 *     ref から戻る）
 */
export function judgeSetAsideLeft(facts: {
  /** dg が退けた変更を指す ref が残っているか */
  refKept: boolean;
  /** 作業ツリーの追跡しているファイルの中身が、退けた変更のコミットと同じか（HEAD が退けたときから進んでいれば、同じにならない） */
  inWorktree: boolean;
  /** 作業ツリーの追跡しているファイルに変更があるか */
  dirty: boolean;
}): "clear" | "apply" | "stop" {
  if (!facts.refKept || facts.inWorktree) return "clear";
  return facts.dirty ? "stop" : "apply";
}

/**
 * 解いていない競合が残っているときの直し方（エラーの文と dg guide overview の「When sync stops」）。どの中身を残すかは人が決める。
 * 人が deguboard worktree で書き換えるので dg の外の変更になり、dg adopt で今の状態を基準にしてから同期する。
 * 前の版の dg は退けた変更を git stash に残した（今の版は残さない）。競合の印の間に両側の中身があるので、捨てる案内はしない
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
 * コミット済みのファイルに競合の印が残っているので書かない・送らない、という失敗。書き込みの入口と dg adopt（config.yaml を見る）と、
 * push の前（まだ送っていないコミットが変えたファイルを見る）が投げる
 */
export function committedMarkersError(files: readonly string[]): OperationError {
  return new OperationError(
    "SYNC_CONFLICT",
    `Committed files of the data hold conflict markers (an earlier dg committed an unresolved conflict), so dg does not write, commit, or push: ${files.join(", ")}. ${COMMITTED_MARKERS_REMEDY}`,
  );
}

/** 解いていない競合が残っているので書かない、という失敗（書き込みの入口と dg adopt が投げる） */
export function unresolvedError(files: readonly string[]): OperationError {
  return new OperationError(
    "SYNC_CONFLICT",
    `The deguboard worktree holds files with an unresolved conflict (git lists them as unmerged, or conflict markers remain in them), so dg does not write, commit, or push: ${files.join(", ")}. ${UNRESOLVED_REMEDY}`,
  );
}
