// データのブランチがデータのリモートにあるかの事実。dg init --no-data-remote（setup.ts）と git.data_remote の書き込み（config.ts）が共有する。
// どちらかに置くと、もう一方が引いたときに循環するか、公開の入口（index.ts）に名前が増えるので分ける

import { findDataRemote, hasDataRemoteRef } from "../git/repo.js";
import { dataTargetOf } from "../model/config.js";
import type { CommandContext } from "./define.js";

/**
 * データのブランチがデータのリモートにある（追跡 ref がある）ときの、その場所（<リモート>/<ブランチ>）。なければ null。
 * データのリモートをなしにする判定（data-remote-none.ts）に渡す事実で、fetch はしない（手元の ref を見る）。
 * 見るのは、今の文脈のデータのリモートと、チームの config の決めるデータのリモート（個人の設定でなしにしたクローンは前者が null）。
 * config のまだない新しいボードの init は、チームの config の代わりに、init が受けた値の決める置き場所（configured）を渡す
 */
export async function sharedDataTarget(
  ctx: CommandContext,
  configured?: { remote: string | null; branch: string },
): Promise<string | null> {
  const team = configured ?? dataTargetOf(ctx.store.teamConfig);
  const candidates = [
    { dataRemote: ctx.repo.dataRemote, dataBranch: ctx.repo.dataBranch },
    {
      // チームの値が URL なら、このクローンで同じリポジトリを指すリモート（追跡 ref はリモートの名前で付く）
      dataRemote: team.remote === null ? null : await findDataRemote(ctx.repo, team.remote),
      dataBranch: team.branch,
    },
  ];
  for (const target of candidates)
    if (await hasDataRemoteRef({ topLevel: ctx.repo.topLevel, ...target }))
      return `${target.dataRemote}/${target.dataBranch}`;
  return null;
}
