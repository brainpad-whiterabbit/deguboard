// dg epic close と dg iteration close が、閉じる前に base を確かめる入口（EP-4・IT-6）と、dg next の統合の勧めと同じ事実を
// git から読む入口（readBoardPromotion）と、base を書き換える update が通る入口（requireBaseChange。git は読まない）。ここは事実を集めるだけで、閉じてよいかは close-base-judge.ts の、変更があるかは
// promote-next.ts の、git を読まない関数が決める。Epic と Iteration は同じ入口を通る

import { OperationError } from "../errors.js";
import { fetchPrGateFacts } from "../git/facts.js";
import { readPromotion, type PromotionRead } from "../git/promotion.js";
import { AbortWrite } from "../git/write.js";
import { isTerminal } from "../model/common.js";
import type { Promote } from "../model/promote.js";
import type { CommandContext } from "./define.js";
import {
  closeBaseOf,
  judgeBaseChange,
  judgeCloseBase,
  type CloseBaseJudgment,
  type CloseGroupFacts,
} from "./close-base-judge.js";
import { sortedDocs } from "./helpers.js";
import {
  approverOf,
  rejectAgentOverride,
  rejectUnjudgedAuto,
  requireOperation,
  type PermissionInput,
} from "./permission.js";
import {
  groupTicketsOf,
  promotedHeadOfPr,
  promotedSourcesOf,
  unfinishedWorkOf,
} from "./promote-next.js";

/** 閉じる Epic・Iteration の、base の事実（索引の値から） */
export function closeGroupOf(
  kind: CloseGroupFacts["kind"],
  data: { id: string; base?: string | undefined; base_created?: { branch: string } | undefined },
): CloseGroupFacts {
  return { kind, id: data.id, base: data.base, baseCreated: data.base_created?.branch };
}

/**
 * from に to にない変更があるかを、カンバンの記録と合わせて git から読む。dg next の統合の勧めと、閉じる前の確かめが
 * ここを通る（同じ事実を読む）。終わった統合チケットの統合した先端は、変更があると読んだときだけ、新しい統合から順に
 * 1 つずつ読む（順は promote-next.ts の promotedSourcesOf）：dg merge の記録（チケットの merged.head）はそのまま、記録のない
 * チケットは PR を gh で読み、統合した先端か・読めなかったかを promotedHeadOfPr が決める。readPromotion は合う先端が出た
 * ところで読むのをやめるので、それより古い統合の PR は読まない
 */
export async function readBoardPromotion(
  ctx: Pick<CommandContext, "repo" | "store">,
  pair: Promote,
): Promise<PromotionRead> {
  return readPromotion(ctx.repo, pair.from, pair.to, async function* () {
    const sources = promotedSourcesOf(
      pair,
      [...ctx.store.tickets.values()].map((d) => d.data),
    );
    for (const source of sources) {
      if ("head" in source) {
        yield { head: source.head };
        continue;
      }
      const read = await fetchPrGateFacts(ctx.repo, String(source.pr));
      const head = promotedHeadOfPr(pair, source, read);
      if (head) yield head;
    }
  });
}

/**
 * dg epic update と dg iteration update が、base を書く前に通る入口（EP-6・IT-5）。要るかは close-base-judge.ts の judgeBaseChange が
 * 決め、要るときは Core の固定（drop_created_base）で判定して、通れば警告（なければ undefined）を返す。next は書く値（外すなら
 * undefined）。何も判定しないときも、--auto・エージェントの --override・エージェントの ID の --approved-by は拒む。base を書かない update は、base に今の値を渡す
 */
export function requireBaseChange(
  ctx: CommandContext,
  group: CloseGroupFacts,
  next: string | undefined,
  input: PermissionInput,
): string | undefined {
  const judged = judgeBaseChange(group, next, ctx.store.config.git.base_branch);
  if (judged.kind === "free") {
    // 承認者は書いた後のコミットメッセージで読むので、渡せない値はここ（書く前）で拒む。後で拒むと、編集だけが残る
    const what = `this update of ${group.id}`;
    rejectAgentOverride(ctx, input);
    rejectUnjudgedAuto(ctx, input, what);
    approverOf(ctx, input.approved_by, what);
    return undefined;
  }
  requireOperation(
    ctx,
    { command: `${group.kind}.update`, fixed: "drop_created_base" },
    input,
    judged.what,
    { note: judged.note },
  );
  return judged.warning;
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
 * 書き込みの中で、比べる組が書き込みの前に読んだものと違うと分かったときに抜けるための印（何も書く前に投げる）。
 * 書き込みの前に読んだ後に、別の clone が base を書いた・変えたときに起きる。外で読み直して、書き込みをやり直す（withCloseBase）
 */
class CloseBaseChanged extends AbortWrite {}

/** 書き込みを抜けて base を読み直す回数の上限。越えたら、最後の書き込みの中で読む */
const MAX_BASE_REREADS = 2;

/**
 * 閉じる書き込み（write）を、base の事実を書き込みのロックの外で読んでから走らせる。group は今の索引から読んだ、閉じる
 * まとまり（もう閉じていて読まなくてよいときは undefined）。書き込みの中（取り込みと索引の読み直しの後）で比べる組が
 * 変わっていたら（judgeMergedBase が CloseBaseChanged で抜ける）、ロックの外で読み直してやり直す：リモートからの取り込みと
 * gh の呼び出しを、ほかの書き込みを待たせるロックの中でしない。base が書き換わり続けて上限まで抜けたら、最後の回は
 * 書き込みの中で読む（inLock。止まらないことより、読んだ事実で決めることを取る）
 */
export async function withCloseBase<T extends { write: { warnings: string[] } }>(
  ctx: Pick<CommandContext, "repo" | "store">,
  group: () => CloseGroupFacts | undefined,
  write: (before: CloseBaseRead | undefined, inLock: boolean) => Promise<T>,
): Promise<T> {
  // 抜けた書き込みの取り込みの警告（まとめ待ちのコミット・自動で解いた競合）は、やり直しの結果に載せる
  const carried: string[] = [];
  for (let rereads = 0; ; rereads += 1) {
    const current = group();
    const before = current && (await readCloseBase(ctx, current));
    try {
      const result = await write(before, rereads >= MAX_BASE_REREADS);
      result.write.warnings.unshift(...carried);
      return result;
    } catch (e) {
      if (!(e instanceof CloseBaseChanged)) throw e;
      carried.push(...e.warnings);
    }
  }
}

/**
 * 書き込みの中で、読み直したまとまり（group）を base から閉じてよいかを、事実を集めて判定する（judgeCloseBase）。
 * before は書き込みの前に読んだ事実：読んだ後に base が変わって組が合わなくなったときは、古い事実で決めずに CloseBaseChanged で書き込みを抜け、呼び手（withCloseBase）が外で読み直す。
 * inLock が真のときだけ、抜けずにここで読み直す。何も書く前に呼ぶ
 */
export async function judgeMergedBase(
  ctx: Pick<CommandContext, "repo" | "store">,
  group: CloseGroupFacts,
  before: CloseBaseRead | undefined,
  inLock: boolean,
): Promise<CloseBaseJudgment> {
  const defaultBase = ctx.store.config.git.base_branch;
  const pair = closeBaseOf(group, defaultBase);
  const same = pair && before && before.pair.from === pair.from && before.pair.to === pair.to;
  if (pair && !same && !inLock) throw new CloseBaseChanged(`the base of ${group.id} changed`);
  const read = same ? before.read : (await readCloseBase(ctx, group))?.read;
  const tickets = sortedDocs(ctx.store.tickets.values()).map((t) => t.data);
  const openPromote =
    pair &&
    tickets.find(
      (t) => !isTerminal(t.status) && t.promote?.from === pair.from && t.promote.to === pair.to,
    )?.id;
  const unfinished = unfinishedWorkOf(groupTicketsOf(group, tickets));
  return judgeCloseBase({ group, defaultBase, read, openPromote, unfinished });
}

/**
 * judgeMergedBase で閉じてよいかを確かめる。拒むときは REJECTED を投げ（理由と統合の手順）、通すときは警告（なければ
 * undefined）を返す。base のほかに拒む理由を持たない dg iteration close が使う（Epic は judgeEpicClose が理由の順を決める）
 */
export async function requireMergedBase(
  ...args: Parameters<typeof judgeMergedBase>
): Promise<string | undefined> {
  const judged = await judgeMergedBase(...args);
  if (judged.kind === "refuse") throw new OperationError("REJECTED", judged.message, judged.how);
  return judged.warning;
}
