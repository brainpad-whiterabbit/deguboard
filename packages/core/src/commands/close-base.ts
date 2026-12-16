// dg epic close と dg iteration close が、閉じる前に base を確かめる入口（EP-4・IT-6）。ここは事実を集めるだけで、
// 閉じてよいかは close-base-judge.ts の git を読まない関数が決める。Epic と Iteration は同じ入口を通る

import { OperationError } from "../errors.js";
import { readPromotion, type PromotionRead } from "../git/promotion.js";
import { isTerminal } from "../model/common.js";
import type { Promote } from "../model/promote.js";
import type { CommandContext } from "./define.js";
import { closeBaseOf, judgeCloseBase, type CloseGroupFacts } from "./close-base-judge.js";
import { sortedDocs } from "./helpers.js";

/** 閉じる Epic・Iteration の、base の事実（索引の値から） */
export function closeGroupOf(
  kind: CloseGroupFacts["kind"],
  data: { id: string; base?: string | undefined; base_created?: { branch: string } | undefined },
): CloseGroupFacts {
  return { kind, id: data.id, base: data.base, baseCreated: data.base_created?.branch };
}

/** 書き込みの前に git から読んだ、base とその統合する先の事実 */
export interface CloseBaseRead {
  pair: Promote;
  read: PromotionRead;
}

/**
 * 閉じる前に、まとまりの base に既定の base にない変更があるかを git から読む。比べる組がなければ（base がない・人が用意した
 * base）読まずに undefined。リモートからの取り込みを含むので、書き込みのロックの外で呼ぶ
 */
export async function readCloseBase(
  ctx: Pick<CommandContext, "repo" | "store">,
  group: CloseGroupFacts,
): Promise<CloseBaseRead | undefined> {
  const pair = closeBaseOf(group, ctx.store.config.git.base_branch);
  return pair && { pair, read: await readPromotion(ctx.repo, pair.from, pair.to) };
}

/**
 * 書き込みの中で、読み直したまとまり（group）を閉じてよいかを確かめる。拒むときは REJECTED を投げ（理由と統合の手順）、
 * 通すときは警告（なければ undefined）を返す。before は書き込みの前に読んだ事実：読んだ後に base が変わって組が合わなく
 * なったときだけ、ここで読み直す
 */
export async function requireMergedBase(
  ctx: Pick<CommandContext, "repo" | "store">,
  group: CloseGroupFacts,
  before: CloseBaseRead | undefined,
): Promise<string | undefined> {
  const defaultBase = ctx.store.config.git.base_branch;
  const pair = closeBaseOf(group, defaultBase);
  const same = pair && before && before.pair.from === pair.from && before.pair.to === pair.to;
  const read = same ? before.read : (await readCloseBase(ctx, group))?.read;
  const openPromote =
    pair &&
    sortedDocs(ctx.store.tickets.values()).find(
      (t) =>
        !isTerminal(t.data.status) &&
        t.data.promote?.from === pair.from &&
        t.data.promote.to === pair.to,
    )?.id;
  const judged = judgeCloseBase({ group, defaultBase, read, openPromote });
  if (judged.kind === "refuse") throw new OperationError("REJECTED", judged.message, judged.how);
  return judged.warning;
}
