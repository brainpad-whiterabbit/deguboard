// dg sync が取り込みの競合で止まったときの警告の文を、読んだ事実から決める（SY-4、SY-10）。git とファイルを読まない

import { type ConflictField, describeConflictFields, type ResolveSide } from "../git/sync.js";
import type { GitRepo } from "../git/repo.js";
import { CONFLICT_REMEDY, unresolvableRemedy, UNTRACKED_REMEDY } from "../git/write.js";

export interface SyncConflictFacts {
  /** 競合したファイル（1 件以上） */
  conflicts: readonly string[];
  /** 競合したフィールドと両側の値（マージドライバの対象のファイルの分だけ。git/sync.ts の conflictFields） */
  fields: readonly ConflictField[];
  /** dg sync --resolve に渡された側（渡されなければ undefined） */
  resolve: ResolveSide | undefined;
  /** コミットしていない変更（manual のまとめ待ち）が、取り込んだ変更とぶつかった。手元のコミットはぶつかっていない */
  uncommitted: boolean;
  /** uncommitted のうち、追跡していないファイルと同じパスを相手が足していて、取り込みを始められなかった */
  untracked: boolean;
  repo: Pick<GitRepo, "dataRemote" | "dataBranch">;
}

/**
 * 競合の警告。直し方は 2 通り：
 *   - 競合したフィールドが 1 つでもあれば、人に remote か local を選んでもらう手順（CONFLICT_REMEDY）。先にそれを解く（t802）
 *   - 1 つもなければ（マージドライバの対象でないファイルだけ）、--resolve でも解けないので、手で解く手順（unresolvableRemedy）
 * 追跡していないファイルと相手の足したファイルが重なったときは、コミットして同期し直す手順（UNTRACKED_REMEDY）。
 * コミットしていない変更がぶつかったときは、取り込みを戻して作業ツリーを元のままにしてあることと、直し方がその変更を
 * コミットすること（--resolve はまとめ待ちを先にコミットする。手で解く手順は dg commit から始める）を伝える
 */
export function syncConflictWarning(f: SyncConflictFacts): string {
  const files = f.conflicts.join(", ");
  if (f.resolve)
    return `Conflicts that --resolve cannot resolve remain (files outside the merge driver, or files that cannot be read): ${files}. ${unresolvableRemedy(f.repo)}`;
  // 追跡していないファイルは分岐点にも HEAD にもないので、両側の値は比べられない。コミットしてから同期し直してもらう
  if (f.untracked)
    return `Files that are not committed yet are at the same paths as files that the remote added, so the remote changes cannot be taken in: ${files}. Nothing was taken in, and the files are as they were. ${UNTRACKED_REMEDY}`;
  if (f.uncommitted)
    return f.fields.length === 0
      ? `Uncommitted changes conflict with remote changes that --resolve cannot resolve (files outside the merge driver, or files that cannot be read): ${files}. Nothing was taken in, and the uncommitted changes are as they were. ${unresolvableRemedy(f.repo, { uncommitted: true })}`
      : `Uncommitted changes conflict with remote changes: ${files}. Nothing was taken in, and the uncommitted changes are as they were.${describeConflictFields(f.fields)} ${CONFLICT_REMEDY}. --resolve commits the uncommitted changes before it takes the remote changes in`;
  return f.fields.length === 0
    ? `Conflicts with remote changes that --resolve cannot resolve (files outside the merge driver, or files that cannot be read): ${files}. ${unresolvableRemedy(f.repo)}`
    : `Conflicts with remote changes: ${files}.${describeConflictFields(f.fields)} ${CONFLICT_REMEDY}`;
}
