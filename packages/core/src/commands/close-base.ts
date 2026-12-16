// dg epic close と dg iteration close が、閉じる前に base を確かめる入口（EP-4・IT-6）と、dg next の統合の勧めと同じ事実を
// git から読む入口（readBoardPromotion）。ここは事実を集めるだけで、閉じてよいかは close-base-judge.ts の、変更があるかは
// promote-next.ts の、git を読まない関数が決める。Epic と Iteration は同じ入口を通る

import { OperationError } from "../errors.js";
import { fetchPrGateFacts } from "../git/facts.js";
import { readPromotion, type PromotionRead } from "../git/promotion.js";
import { isTerminal } from "../model/common.js";
import type { Promote } from "../model/promote.js";
import type { CommandContext } from "./define.js";
import { closeBaseOf, judgeCloseBase, type CloseGroupFacts } from "./close-base-judge.js";
import { sortedDocs } from "./helpers.js";
import { groupTicketsOf, promotedSourcesOf, unfinishedWorkOf } from "./promote-next.js";

/** 閉じる Epic・Iteration の、base の事実（索引の値から） */
export function closeGroupOf(
  kind: CloseGroupFacts["kind"],
  data: { id: string; base?: string | undefined; base_created?: { branch: string } | undefined },
): CloseGroupFacts {
  return { kind, id: data.id, base: data.base, baseCreated: data.base_created?.branch };
}

/**
 * from に to にない変更があるかを、カンバンの記録と合わせて git から読む。dg next の統合の勧めと、閉じる前の確かめが
 * ここを通る（同じ事実を読む）。終わった統合チケットの統合した先端は、変更があると読んだときだけ集める：dg merge の記録
 * （チケットの merged.head）はそのまま、記録のないチケットは PR の先端を gh で読む（マージされた PR だけ。PR を使わない形・
 * gh がない・読めないときは集めず、今の先端どうしの比べだけで決める）
 */
export async function readBoardPromotion(
  ctx: Pick<CommandContext, "repo" | "store">,
  pair: Promote,
): Promise<PromotionRead> {
  return readPromotion(ctx.repo, pair.from, pair.to, async () => {
    const { heads, prs } = promotedSourcesOf(
      pair,
      [...ctx.store.tickets.values()].map((d) => d.data),
    );
    const merged: string[] = [];
    for (const pr of prs) {
      const read = await fetchPrGateFacts(ctx.repo, String(pr));
      if ("pr" in read && read.pr.state === "MERGED" && read.pr.head !== undefined)
        merged.push(read.pr.head);
    }
    return [...heads, ...merged];
  });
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
  return pair && { pair, read: await readBoardPromotion(ctx, pair) };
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
  const tickets = sortedDocs(ctx.store.tickets.values()).map((t) => t.data);
  const openPromote =
    pair &&
    tickets.find(
      (t) => !isTerminal(t.status) && t.promote?.from === pair.from && t.promote.to === pair.to,
    )?.id;
  const unfinished = unfinishedWorkOf(groupTicketsOf(group, tickets));
  const judged = judgeCloseBase({ group, defaultBase, read, openPromote, unfinished });
  if (judged.kind === "refuse") throw new OperationError("REJECTED", judged.message, judged.how);
  return judged.warning;
}
