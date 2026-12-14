// チケットの作業を ready・merge へ進める操作が共有する処理（EX-6・EX-12、ADR-026）。
// PR を使う形の dg pr ready・dg pr merge（pr.ts）と、PR を使わない形の dg ready（ready.ts）・dg merge（merge.ts）が
// 同じ品質ゲートの通し方（passGate。全体の検査が通った秒数の記録も。TK-18）と境目の方針（advancePolicy）で判定する。コマンドのファイルどうしで import しないように、ここに置く

import { errorLine, OperationError } from "../errors.js";
import { AbortWrite, withWrite, type WriteOutcome } from "../git/write.js";
import { isForward } from "../model/common.js";
import type { TicketId } from "../model/id.js";
import { prUnused } from "../model/review-mode.js";
import type { Ticket } from "../model/ticket.js";
import { operationPolicy, type OperationPolicy } from "../workflow/resolve.js";
import type { CommandContext } from "./define.js";
import { judgeGateWithCheck } from "./gate.js";
import type { FullCheckRecord } from "./gate-check.js";
import { gateFailure, gatePassage, waivedBy, type GateStage } from "./gate-judge.js";

/** PR・作業ブランチを進める操作が越える境目の方針（dg pr ready・dg pr merge と dg ready・dg merge が同じ規則で引く） */
export function advancePolicy(
  ctx: CommandContext,
  ticket: Ticket,
  stage: GateStage,
  command: string,
): OperationPolicy {
  const to = stage === "ready" ? "review" : "done";
  const before = stage === "ready" ? "in_progress" : "review";
  return operationPolicy(ctx.store.requireWorkflow().resolved, {
    command,
    move: { from: isForward(ticket.status, to) ? ticket.status : before, to },
  });
}

/**
 * PR を使う形（config の review.mode が pr）では、dg ready・dg merge を最初に拒んで dg pr ready・dg pr merge へ案内する。
 * この形で review に進めるのは、PR を ready にした事実を見た照合で、dg ready がチケットを先に進めると、draft の PR のまま review になる。
 * dg merge が手元でマージすると、PR の条件（開いていること・PR の先端）を判定しないまま base に入り、PR は開いたまま残る
 */
export function rejectPrMode(ctx: CommandContext, ticketId: string, action: GateStage): void {
  if (prUnused(ctx.repo)) return;
  if (action === "merge")
    throw new OperationError(
      "REJECTED",
      `config's review.mode is pr, so dg merge does not merge a work branch on this machine: use dg pr merge ${ticketId}`,
      "dg pr merge judges the same quality gate and merges the pull request with gh, and dg sync then moves the ticket to done. dg merge is for a board whose review.mode is local (no pull request is used)",
    );
  throw new OperationError(
    "REJECTED",
    `config's review.mode is pr, so dg ready does not move a ticket to review: use dg pr ready ${ticketId}`,
    "dg pr ready judges the same quality gate and takes the PR out of draft, and dg sync then moves the ticket to review. dg ready is for a board whose review.mode is local (no pull request is used)",
  );
}

/**
 * ゲートを判定し、満たさなければ満たさない条件と理由を GATE_FAILED で返す（gh を呼ばない）。
 * 品質ゲートを満たさない PR のマージは Core に固定で、主体によらずいつも人の承認が要る（workflow/resolve.ts の CORE_FIXED の
 * merge_over_gate。人が呼ぶときも承認者を渡し、PR に残す）。承認者（approver。merge だけ）があれば越える条件（waivedBy）を
 * 満たさなくても通し、越えた条件を overridden に返す。越えた条件と止める条件を決めるのは gate-judge.ts の gatePassage（読まない関数）。
 * PR を使わない形の dg ready・dg merge も同じ通し方をする（止めるときの文だけが gh の代わりに dg の名前になる）。
 * 全体の検査を実際に回して通ったときは、止める前にその 1 回をチケットに記録する（recordFullCheck。TK-18）：検査の後に base で
 * 止まっても回して通った事実で、次の呼び出しは覚えた結果を使うので、ここで書かないと測った値を失う。
 * recorded はその書き込み（書かなければ undefined）、warnings は書けなかったときの警告。ほかの書き込みを返す呼び出し側は、
 * recorded の警告（push を拒まれたときなど）を unreturnedRecordWarnings で出力の warnings に足す。
 * recordLater（dg pr merge だけ）を渡すと、通したときはここで書かず、まだ書いていない 1 回を pending に返す：ゲートは検査の後に
 * base を読み直す（gate-judge.ts の rereadsBase）が、gh pr merge が固定するのは PR の先端だけなので、読み直しから gh までの間に
 * データの fetch・コミット・push を挟むと、その間に base が動いても組み合わせを検査しないままマージする幅が広がる。
 * 呼び出し側が gh の後（か、gh を呼ばずに止めるとき）に recordFullCheck で書く。止める（GATE_FAILED）ときは gh を呼ばないので、ここで書く
 */
export async function passGate(
  ctx: CommandContext,
  ticketId: string,
  stage: GateStage,
  approver: string | null = null,
  options: { recordLater?: boolean } = {},
) {
  const ticket = ctx.store.require("ticket", ticketId).data;
  const waived = waivedBy(stage, approver !== null);
  const { view: gate, fullCheck } = await judgeGateWithCheck(ctx, ticket, stage, [], waived);
  const warnings: string[] = [];
  const local = prUnused(ctx.repo);
  const passage = gatePassage(gate, waived, { local });
  const later = options.recordLater === true && passage.proceed;
  const recorded =
    fullCheck && !later ? await recordFullCheck(ctx, ticket.id, fullCheck, warnings) : undefined;
  if (!passage.proceed) {
    const { message, detail } = gateFailure(gate, passage, { local });
    throw new OperationError("GATE_FAILED", message, detail);
  }
  return {
    ticket,
    gate,
    pr: passage.pr,
    sha: passage.sha,
    overridden: passage.overridden,
    recorded,
    pending: later ? fullCheck : undefined,
    warnings,
  };
}

/**
 * passGate が書いた full_check の書き込み（recorded）の警告のうち、返す書き込み（returned）に入らないもの。
 * 出力の warnings は返す書き込みの警告しか拾わない（define.ts の ok）ので、ほかの書き込みを返すコマンドは、
 * これを出力の warnings に足して、full_check の書き込みの push が拒まれたことなども知らせる
 */
export function unreturnedRecordWarnings(
  recorded: WriteOutcome | undefined,
  returned: WriteOutcome | undefined,
): string[] {
  return recorded && recorded !== returned ? recorded.warnings : [];
}

/**
 * 全体の検査が通った 1 回をチケットの full_check に書く（TK-18）。updated_at は変えない（チケットの中身の変更ではなく、
 * 後から足す計測の値なので、更新順を乱さない。lines と同じ）。
 * 書けなくても進める操作は止めず、警告にする：計測の値のために ready・merge を止めると、やり直しは覚えた結果を使うので
 * 測り直せず、止めた意味がない（dg の外の変更があるときなど）
 */
export async function recordFullCheck(
  ctx: CommandContext,
  ticketId: TicketId,
  fullCheck: FullCheckRecord,
  warnings: string[],
): Promise<WriteOutcome | undefined> {
  try {
    const result = await withWrite(
      ctx,
      async () => {
        // 検査を回していた間のほかのプロセスの書き込みを読み直す（古い内容で書き戻して他の変更を消さない。metrics lines と同じ）
        await ctx.store.rescan();
        if (!ctx.store.tickets.has(ticketId)) throw new AbortWrite(`${ticketId} no longer exists`);
        await ctx.store.update("ticket", ticketId, { full_check: fullCheck });
      },
      {
        message: `Record the full check of ${ticketId}: ${fullCheck.seconds} s at ${fullCheck.commit.slice(0, 8)}`,
      },
    );
    return result.write;
  } catch (error) {
    warnings.push(
      `The full check passed in ${fullCheck.seconds} s on commit ${fullCheck.commit.slice(0, 8)}, but full_check could not be recorded on ${ticketId} (${errorLine(error)}). The gate's result is not affected; the next full check that runs and passes records it`,
    );
    return undefined;
  }
}
