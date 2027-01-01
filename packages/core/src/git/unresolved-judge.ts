// 解いていない競合がデータの作業ツリーに残っているかの判定（SY-10）。git とファイルを読まず、読んだ事実から決める
// （事実を読むのは outside.ts の worktreeChanges と sync.ts の integrate）。
// 残る場面：コミットしていない変更を退けて取り込み、戻すときにぶつかった（git rebase --autostash は、そのとき競合の印を
// ファイルに書き、退けた変更を stash に残して、終了コード 0 で終わる）・人が deguboard worktree で git を動かして競合を残した。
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

/**
 * 取り込み（rebase）が終わった後に、事実から結果を決める。
 *   - conflict：rebase が競合で止まった（呼び出し側が中止する）
 *   - uncommitted_conflict：rebase は 0 で終わったが、退けた変更（--autostash）を戻せなかった：未解決のファイルが残ったか、
 *     git が退けた変更を stash に残した（呼び出し側が取り込む前の状態に戻す）。どちらか片方でも、変更は作業ツリーに戻っていない
 *   - done：取り込めた
 * unmerged と keptInStash は、変更を退けた（autostash）ときだけ読む。退けていなければ、0 で終わった rebase は何も残さない
 */
export function judgeIntegration(facts: {
  code: number;
  autostash: boolean;
  unmerged: readonly string[];
  keptInStash: boolean;
}): "done" | "conflict" | "uncommitted_conflict" {
  if (facts.code !== 0) return "conflict";
  return facts.autostash && (facts.unmerged.length > 0 || facts.keptInStash)
    ? "uncommitted_conflict"
    : "done";
}

/**
 * 解いていない競合が残っているときの直し方（エラーの文と dg guide overview の「When sync stops」）。どの中身を残すかは人が決める。
 * 人が deguboard worktree で書き換えるので dg の外の変更になり、dg adopt で今の状態を基準にしてから同期する
 */
export const UNRESOLVED_REMEDY =
  'Do not resolve them yourself; tell the human. In the deguboard worktree, the human edits each file to the content to keep (removing the conflict markers), marks it as resolved with git add <file>, makes the current state the baseline with dg adopt, and runs dg sync. Uncommitted changes that an earlier sync set aside may still be an entry named autostash in git stash list; once the files hold what to keep, the human drops that entry (see "When sync stops" in dg guide overview)';

/** 解いていない競合が残っているので書かない、という失敗（書き込みの入口と dg adopt が投げる） */
export function unresolvedError(files: readonly string[]): OperationError {
  return new OperationError(
    "SYNC_CONFLICT",
    `The deguboard worktree holds files with an unresolved conflict (git lists them as unmerged, or conflict markers remain in them), so dg does not write, commit, or push: ${files.join(", ")}. ${UNRESOLVED_REMEDY}`,
  );
}
