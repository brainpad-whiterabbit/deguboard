// ticket claim と run start が Run を開くか・開かずに通すか・拒むかの決定（RN-5、ADR-025）。主体とセッションの事実を受け取って
// 決めるだけで、git・ファイルを読まない（import は型だけ）。フックが届くセッションで Run を持つのは、印で頼んだサブエージェント
// だけにする（t1303）。親が自分で開く Run は、待った秒数を数えられず、親の長い文脈が使用量に入るのでほかの Run と比べられず、
// 止まっても返事待ちの印が付かないので人の指示を待つ間も実行中に見える。フックが届かないセッションでは印で頼んでも Run が
// 開かないので、今までどおり claim と run start が開く。フックが届いているかを読むのは hook-sessions.ts の agentHooksReach、
// 決まったとおりに行うのは ticket-claim.ts と run.ts。組み合わせは run-open-judge.test.ts が確かめる

import type { ActorKind } from "../model/actor.js";

/**
 * Run を開きうる操作。claim は新しい claim（実装の Run）、reclaim はもう一度の claim（手直しの Run）、
 * claim_without_branch は PR の要らない作業の claim（--without-branch。実装の Run）、run_start は run start
 */
export type RunOpening = "claim" | "reclaim" | "claim_without_branch" | "run_start";

/** decideRunOpen に要る事実 */
export interface RunOpenFacts {
  operation: RunOpening;
  /** 呼んだ主体が人か AI か */
  actorKind: ActorKind;
  /** 呼んだ agent のセッションに dg のフックが届いているか（agentHooksReach） */
  hooksReach: boolean;
  /** claim の --no-run（Run はフックに任せる）。run start にはない */
  noRun: boolean;
  /** claim の --retry-reason を渡したか（もう一度の claim が開く手直しの Run に書く理由。もう一度の claim のほかでは見ない） */
  retryReasons: boolean;
  ticket: string;
  /** 開く Run の step（文に書く） */
  step: string;
}

/**
 * 操作が Run をどうするか。open は開く。skip は開かずに操作を通す（warning は warnings に入れる文）。
 * reject は操作を拒む（run start だけ。message は REJECTED のエラーの文）
 */
export type RunOpenDecision =
  | { kind: "open" }
  | { kind: "skip"; warning?: string }
  | { kind: "reject"; message: string };

/** 印で頼む方法（警告とエラーの文に共通） */
const howToAsk = (ticket: string, step: string): string =>
  `put deguboard: ticket=${ticket} step=${step} on the first line of the text you give a sub-agent (the brief from dg next has it for implement and fix), and the hook opens and closes the Run`;

/**
 * フックが届くセッションで、agent の claim が Run を開かなかったことの警告（t713・t1303）。印で頼む方法を案内する。
 * retryReasons は、渡した --retry-reason を書く手直しの Run がないこと（手直しのサブエージェントが run retry-reason で書く）
 */
export function selfRunWarning(
  ticket: string,
  step: string,
  operation: Exclude<RunOpening, "run_start">,
  retryReasons = false,
): string {
  const work =
    operation === "claim_without_branch"
      ? "Work that needs no PR and that the parent does itself keeps no Run"
      : `Ask a sub-agent to ${operation === "reclaim" ? "fix" : "implement"} ${ticket} instead of doing it yourself, even when the model is the parent's and the change is small`;
  const dropped = retryReasons
    ? ". The retry reasons were not recorded: the fix sub-agent writes them with run retry-reason"
    : "";
  return `dg hooks reach this session, so this claim opened no ${step} Run: in such a session only a sub-agent asked with the mark has a Run. ${work}. To keep a Run, ${howToAsk(ticket, step)}. The claim itself was made as asked${dropped}`;
}

/** フックが届くセッションで、agent の run start を拒むエラーの文（t1303） */
export function selfRunStartRejection(ticket: string, step: string): string {
  return `dg hooks reach this session, so an agent cannot open a Run with run start: in such a session only a sub-agent asked with the mark has a Run. To keep a Run, ${howToAsk(ticket, step)}. Work the parent does itself keeps no Run`;
}

/**
 * claim と run start が Run を開くか・開かずに通すか・拒むかを決める（RN-5）。上から順に：
 *   - run start：フックが届くセッションの agent は拒む。人と、フックが届かないセッションは開く
 *   - 人の claim と --no-run の claim は開かない（知らせない。人は Run を持たず、--no-run は印で頼む手順）
 *   - フックが届くセッションの agent の claim（新しい claim・もう一度の claim・--without-branch）は開かず、印で頼む方法を知らせる
 *   - ほか（フックが届かないセッションの agent の claim）は開く
 */
export function decideRunOpen(f: RunOpenFacts): RunOpenDecision {
  const hooked = f.actorKind === "agent" && f.hooksReach;
  if (f.operation === "run_start")
    return hooked
      ? { kind: "reject", message: selfRunStartRejection(f.ticket, f.step) }
      : { kind: "open" };
  if (f.actorKind !== "agent" || f.noRun) return { kind: "skip" };
  if (hooked)
    return {
      kind: "skip",
      // 理由を書くのは手直しの Run だけなので、もう一度の claim のほかでは、書けなかったことを知らせない
      warning: selfRunWarning(
        f.ticket,
        f.step,
        f.operation,
        f.operation === "reclaim" && f.retryReasons,
      ),
    };
  return { kind: "open" };
}
