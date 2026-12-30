// dg lint の指摘のうち、本文の節・Epic と Plan の状態の食い違い・Iteration の抜けと状態の判定（TK-3、PL-3、IT-1、IT-4）。
// 事実を受け取って指摘を返すだけで、git・ファイルを読まない。事実を集めて、指摘を出す順に並べるのは lint.ts。
// ラベル・References のパス・Run の抜けの判定は、model/ の label-lint.ts・reference-paths.ts・run-gaps.ts にある。
// 組み合わせは lint-judge.test.ts が確かめ、git を通すテスト（lint.test.ts）は経路の代表だけを見る

import { isFinishedSet, isTerminal, type Status } from "../model/common.js";
import type { Epic } from "../model/epic.js";
import { compareIds } from "../model/id.js";
import type { Iteration } from "../model/iteration.js";
import type { Plan } from "../model/plan.js";
import { hasBodySection, parseAcceptance } from "../model/ticket.js";
import { cyclePath, type WaitCycle } from "../storage/wait-cycle.js";
import {
  decideWorkIteration,
  WORK_ITERATION_RULE,
  WORK_STATUSES,
  type WorkIterationFacts,
} from "./work-iteration-judge.js";

/** 指摘の 1 件（dg lint の issue の code と message）。どのファイルの指摘かは、渡した事実の持ち主で決まる */
export interface LintFinding {
  code:
    | "lint_summary_missing"
    | "lint_acceptance_missing"
    | "lint_acceptance_empty"
    | "lint_iteration_missing"
    | "lint_epic_closed_unfinished"
    | "lint_epic_finished_open"
    | "lint_plan_finished_open"
    | "lint_plan_wait_cycle"
    | "lint_iteration_multiple_active"
    | "lint_iteration_not_active";
  message: string;
}

/** 概要の節がない本文（チケットと Epic） */
export function summaryFindings(body: string): LintFinding[] {
  return hasBodySection(body, "summary")
    ? []
    : [{ code: "lint_summary_missing", message: "The body has no ## Summary (or ## 概要)" }];
}

/** 受け入れ条件の節がないか、節に項目がないチケットの本文。済みかどうかは見ない */
export function acceptanceFindings(body: string): LintFinding[] {
  const acceptance = parseAcceptance(body);
  if (acceptance === undefined)
    return [
      {
        code: "lint_acceptance_missing",
        message: "The body has no ## Acceptance criteria (or ## 受け入れ条件) section",
      },
    ];
  return acceptance.length === 0
    ? [{ code: "lint_acceptance_empty", message: "The acceptance criteria have no items" }]
    : [];
}

/** Iteration に入らずに進んだチケットの判定に要る事実 */
export interface IterationMissingFacts {
  /** config の lint.require_iteration */
  requireIteration: boolean;
  status: Status;
  /** チケットの iteration の値 */
  iteration: string | undefined;
  /** チケットの Epic の状態。Epic がない（ファイルがないものを含む）ときは undefined */
  epicStatus: Epic["status"] | undefined;
}

/** Iteration に入らずに todo・abandoned 以外に進んだチケット。閉じた Epic の done は除く */
export function iterationMissingFindings(facts: IterationMissingFacts): LintFinding[] {
  const { requireIteration, status, iteration, epicStatus } = facts;
  if (!requireIteration || iteration) return [];
  if (status === "todo" || status === "abandoned") return [];
  if (status === "done" && epicStatus === "closed") return [];
  return [
    {
      code: "lint_iteration_missing",
      message: `Moved to ${status} without being in an Iteration`,
    },
  ];
}

/**
 * Epic の状態と、所属するチケット（members。渡した順に並べる）の状態の食い違い：閉じた Epic に残る終わっていないチケットと、
 * すべて終わったのに開いている Epic。Iteration は閉じると終わっていないチケットを外すので、同じ判定を持たない
 */
export function epicFindings(
  status: Epic["status"],
  members: readonly { id: string; status: Status }[],
): LintFinding[] {
  if (status === "closed") {
    const left = members.filter((t) => !isTerminal(t.status)).map((t) => t.id);
    return left.length === 0
      ? []
      : [
          {
            code: "lint_epic_closed_unfinished",
            message: `Unfinished tickets ${left.join(", ")} remain in a closed Epic`,
          },
        ];
  }
  return isFinishedSet(members.map((t) => t.status))
    ? [
        {
          code: "lint_epic_finished_open",
          message: "All tickets are finished, but the Epic is open",
        },
      ]
    : [];
}

/** すべて終わったのに開いている Plan。statuses は Plan のチケットの状態で、消したチケットは undefined */
export function planFinishedFindings(
  plan: Pick<Plan, "closed_at">,
  statuses: readonly (Status | undefined)[],
): LintFinding[] {
  return plan.closed_at === undefined && isFinishedSet(statuses)
    ? [
        {
          code: "lint_plan_finished_open",
          message: "All tickets are finished, but the Plan is open",
        },
      ]
    : [];
}

/**
 * 開いた Plan の after と depends_on をまたぐ循環（PL-3）。直接の編集や、終わったチケットを戻したことでできたものを拾う。
 * crossing は storage/wait-cycle.ts の findCrossingCycle が見つけた循環で、なければ undefined
 */
export function planCycleFindings(
  plan: Pick<Plan, "closed_at">,
  crossing: WaitCycle | undefined,
): LintFinding[] {
  return plan.closed_at === undefined && crossing
    ? [
        {
          code: "lint_plan_wait_cycle",
          message: `after and depends_on form a cycle: ${cyclePath(crossing, true)}`,
        },
      ]
    : [];
}

/**
 * active の Iteration はカンバンに 1 つ（IT-1）。同時の start や直接の編集・マージで 2 つ以上になったものを、
 * active の Iteration ごとに 1 件、番号順に指摘する
 */
export function multipleActiveFindings(
  iterations: readonly Pick<Iteration, "id" | "status">[],
): (LintFinding & { iteration: string })[] {
  const active = iterations
    .filter((it) => it.status === "active")
    .map((it) => it.id)
    .sort(compareIds);
  if (active.length < 2) return [];
  const message = `There are ${active.length} active Iterations (${active.join(", ")})`;
  return active.map((iteration) => ({
    code: "lint_iteration_multiple_active",
    message,
    iteration,
  }));
}

/**
 * 作業中（in_progress・review）のチケットの Iteration は active（IT-4）。規則の前に作業中になったものや、直接の編集・マージで
 * 外れたものを拾う。出口は戻し（return）の決定（work-iteration-judge.ts）と同じものを案内する。戻しは Iteration を開始しないので、
 * planned でほかに active がないときも開始を人に頼む出口になる。Iteration のないチケットは iterationMissingFindings が見る
 */
export function iterationNotActiveFindings(
  facts: Omit<WorkIterationFacts, "route"> & { status: Status },
): LintFinding[] {
  const { status, ticket, iteration, otherActive } = facts;
  if (!WORK_STATUSES.includes(status) || iteration === undefined) return [];
  const decision = decideWorkIteration({ route: "return", ticket, iteration, otherActive });
  return decision.kind === "reject"
    ? [
        {
          code: "lint_iteration_not_active",
          message: `${status} in ${iteration.id} (${decision.state}), but ${WORK_ITERATION_RULE}. Ask a person which to do: ${decision.ways}`,
        },
      ]
    : [];
}
