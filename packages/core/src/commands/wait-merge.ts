// マージ待ち（dg next の wait_merge）の手の文を、review → done の境目の値と形（PR・local）から決める、何も読まない関数

import { autoApplies, judgeDecisions } from "../workflow/conditions.js";
import type { OperationPolicy } from "../workflow/resolve.js";
import { agentDg as dg, type SuggestionStep } from "./helpers.js";
import { APPROVAL_OVERRIDES, NEVER_OVERRIDDEN, NEVER_OVERRIDDEN_LOCAL } from "./pr-approval.js";

export interface WaitMergeInput {
  id: string;
  /** PR の番号（local では使わない） */
  pr: number | undefined;
  /** PR を使わない形（config の review.mode が local）。作業ブランチを dg merge でマージする */
  local: boolean;
  /** review → done の境目の方針 */
  policy: Pick<OperationPolicy, "name" | "decisions">;
}

/** 選択肢で聞く時期。何が残っていれば当たらないかの定義は guide の 1 か所に置き、ここに書き写さない */
const NOTHING_LEFT =
  'only when nothing is left to start or wait for (defined in the "Merging after approval" section of dg guide work)';

/**
 * 出した PR（local は作業ブランチ）のマージを待つ手。値をエージェントに当て、人だけ・人の承認が要る・聞かない、に分ける。
 * dg next は品質ゲートを判定せず（検査に時間がかかる）、流れが --auto で始まったかも知らないので、満たさないときの進め方と
 * --auto の道は文で添える。ゲートを満たさないマージに人の承認が要るのは Core の固定で、どの値でも変わらない
 */
export function waitMergeStepOf({ id, pr, local, policy }: WaitMergeInput): SuggestionStep {
  const merge = local ? `merge ${id}` : `pr merge ${id}`;
  const approved = `${merge} --approved-by human`;
  const item = local ? `The work branch of ${id}` : `PR #${pr}`;
  const gate = `gate ${id} --for merge`;
  const values = `${policy.name}: ${policy.decisions.join(", ")}`;
  // 承認があっても越えられない条件は、その形のゲートが判定するもの（local は head を判定しない）
  const overrides = `a person's approval overrides ${APPROVAL_OVERRIDES.join(", ")} (fixed in Core), and ${local ? NEVER_OVERRIDDEN_LOCAL : NEVER_OVERRIDDEN}, so do not ask while one of those is unmet (resolve it first), and never ask a person to ${local ? "merge it with git outside dg" : "run gh pr merge"}`;
  const stepWith = (command: string, ask: string): SuggestionStep => ({
    commands: [
      dg(gate),
      command,
      // local のマージは dg merge がチケットに記録するだけで、done にするのは照合
      ...(local ? [`After the merge: ${dg("sync")}`] : []),
    ],
    ask,
  });
  switch (judgeDecisions(policy.decisions, "agent")) {
    case "reject":
      return stepWith(
        `Ask a person to run dg ${merge} (only a person can merge on this board; an agent's merge is rejected: ${values})`,
        `${item} waits for a person to merge it: only a person can merge on this board, and an agent's merge is rejected even after an approval (${values}). If it meets dg ${gate}, tell a person in plain text now that it can be merged by running dg ${merge}, and go on with other tickets without waiting for the answer. Ask with the choices (run it now, or not yet) ${NOTHING_LEFT}. If it does not meet the gate, tell the person the unmet conditions, and ask whether to merge it anyway, at the same times; to do so, the person runs dg ${approved}, and you never run it: ${overrides}`,
      );
    case "approval":
      return stepWith(
        `Only after a person approves the merge: ${dg(approved)}`,
        `${item} waits for its merge. If it meets dg ${gate}, tell a person in plain text now that it can be merged, and go on with other tickets without waiting for the answer. Ask with the choices (merge it, or not yet) ${NOTHING_LEFT}. Only when the person approves, run dg ${approved} at once (it records the approver on the ${local ? "ticket" : "PR"}). When declined or not answered, do not merge, and leave it waiting. If it does not meet the gate, tell the person the unmet conditions, and ask whether to merge it anyway, at the same times: ${overrides}. ${
          autoApplies(policy.decisions)
            ? `Only in a flow that a person started with --auto, ${local ? "a work branch" : "a PR"} that meets the gate is merged without asking, with dg ${merge} --auto`
            : "--auto does not skip this approval"
        } (${values})`,
      );
    default:
      return stepWith(
        dg(merge),
        `Do not ask a person about the merge of ${local ? `the work branch of ${id}` : item} when it meets dg ${gate}: this board asks for no approval (${values}), so run dg ${merge} at once, with neither --approved-by nor --auto. If it does not meet the gate, do not merge it without a person's approval: tell a person the unmet conditions in plain text now, go on with other tickets without waiting for the answer, and ask with the choices (merge it anyway, or not yet) ${NOTHING_LEFT}. Only when the person approves, run dg ${approved}: ${overrides}`,
      );
  }
}
