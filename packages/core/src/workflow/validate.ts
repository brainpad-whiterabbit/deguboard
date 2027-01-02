// workflow.yaml の検証（WF-3）。読み込み時と dg workflow validate と dg workflow set が同じ関数を使う

import { z } from "zod";
import { STATUSES } from "../model/common.js";
import { FORMER_INSPECT_STAGE } from "../model/iteration.js";
import {
  BOUNDARIES,
  DECISIONS,
  FLOW_BUNDLED_STAGES,
  FLOW_DECIDED_STAGES,
  FLOW_ENTER_STAGES,
  FLOW_SKIP_KEY,
  WORKFLOW_ITEMS,
  workflowDefinitionSchema,
  type WorkflowDefinition,
} from "../model/workflow.js";
import { VERIFY_NAME, VERIFY_SCENES } from "../model/verify.js";
import type { Issue } from "../storage/issue.js";
import { parseCondition } from "./conditions.js";
import { resolveWorkflow, type ResolvedWorkflow } from "./resolve.js";

export interface WorkflowValidation {
  workflow?: ResolvedWorkflow;
  definition?: WorkflowDefinition;
  issues: Issue[];
}

/** 独自の段階の名前。小文字・数字・`-`。先頭の `-` は受けない（dg checkpoint <名前> でオプションと読まれる） */
const STAGE_NAME = /^[a-z0-9][a-z0-9-]*$/;

/**
 * 独自の段階に使えない名前。dg flow next が同梱の段階のほかに返す名前（終わった Plan を閉じる close と、止まる stop）で、
 * 独自の段階に使うと、流れを回す側（guide all）が止まる手と見分けられない
 */
const RESERVED_STAGE_NAMES: readonly string[] = ["close", "stop"];

/** 生の値（YAML を読んだもの）を検証し、使える形にする。致命的でない指摘でも workflow は返す */
export function validateWorkflow(raw: unknown, path: string): WorkflowValidation {
  const parsed = workflowDefinitionSchema.safeParse(raw);
  if (!parsed.success) {
    return {
      issues: [
        {
          severity: "error",
          code: "workflow_schema",
          path,
          message: "The Workflow definition has the wrong shape",
          detail: z.prettifyError(parsed.error),
        },
        ...flowStageProblems(raw).map((message): Issue => ({
          severity: "error",
          code: "workflow_flow_stage",
          path,
          message,
        })),
        ...verifyProblems(raw).map((message): Issue => ({
          severity: "error",
          code: "workflow_verify",
          path,
          message,
        })),
      ],
    };
  }
  const def = parsed.data;
  const issues: Issue[] = [];
  const issue = (code: string, message: string, severity: Issue["severity"] = "error") =>
    issues.push({ severity, code, path, message });

  // 未知の項目は警告にとどめ、ほかの項目は読む。新しい版の dg が足した項目や、やめた項目（前の版の transitions・reconcile）を書いた YAML を読んでも、判定と照合を止めない
  for (const key of Object.keys(def)) {
    if (WORKFLOW_ITEMS.includes(key)) continue;
    issue(
      "workflow_item_unknown",
      key === "transitions"
        ? "transitions is no longer read. Write the conditions (requires) and who decides (decide) of a move forward in boundaries, and the values of the moves back and to abandoned in exceptions (dg workflow show gives the shape)"
        : key === "reconcile"
          ? "reconcile is no longer read. The triggers of reconcile are fixed (a work branch exists → in_progress, a PR that is not a draft is open → review, the PR or the branch is merged → done), and reconcile advances a ticket only when the requires of the boundaries it crosses are met. Delete the item"
          : `Unknown item ${key}. It is not read`,
      "warning",
    );
  }
  for (const s of Object.keys(def.states ?? {})) {
    if (!(STATUSES as readonly string[]).includes(s))
      issue(
        "workflow_status_unknown",
        `states: Status ${s} does not exist. The Statuses are fixed (${STATUSES.join(", ")}); only their labels can be changed`,
      );
  }
  const boundaries = new Set<string>();
  def.boundaries?.forEach((b, i) => {
    for (const c of b.requires) {
      if (!parseCondition(c))
        issue("workflow_condition_unknown", `boundaries[${i}]: unknown condition ${c}`);
    }
    const key = `${b.from}>${b.to}`;
    if (!BOUNDARIES.some((known) => known.from === b.from && known.to === b.to)) {
      issue(
        "workflow_boundary_unknown",
        `boundaries[${i}]: ${b.from} → ${b.to} is not a boundary. The boundaries are ${BOUNDARIES.map((k) => `${k.from} → ${k.to}`).join(", ")}`,
      );
    } else if (boundaries.has(key)) {
      issue("workflow_boundary_duplicate", `boundaries[${i}]: ${b.from} → ${b.to} is duplicated`);
    }
    boundaries.add(key);
  });
  validateFlow(def, issue);

  return { workflow: resolveWorkflow(def), definition: def, issues };
}

/**
 * 形の誤りのうち、verify の誤りを名指しで返す：ない場面と、名前でない値（コマンドを書いた文字列や、空のリスト）。
 * 形の検査（workflow_schema）の文だけでは、Workflow にコマンドを書けないことと、書ける場面が伝わらない。
 * 名前が config の verify にあるかは、config と合わせて見る側が確かめる（model/verify.ts の unknownVerifyNames）
 */
function verifyProblems(raw: unknown): string[] {
  const verify = (raw as { verify?: unknown } | null)?.verify;
  if (verify === undefined) return [];
  const scenes: readonly string[] = VERIFY_SCENES;
  if (verify === null || typeof verify !== "object" || Array.isArray(verify))
    return [
      `verify: write the scenes (${scenes.join(", ")}), each with one or more names under verify in config.yaml`,
    ];
  const isName = (value: unknown) => typeof value === "string" && VERIFY_NAME.test(value);
  const problems: string[] = [];
  for (const [key, value] of Object.entries(verify)) {
    if (!scenes.includes(key))
      problems.push(`verify.${key}: unknown scene. The scenes are ${scenes.join(", ")}`);
    else if (!(isName(value) || (Array.isArray(value) && value.length > 0 && value.every(isName))))
      problems.push(
        `verify.${key}: write one name under verify in config.yaml, or a list of them (a name is lowercase letters, digits, - and _). A command cannot be written in the Workflow: put it in config.yaml with dg config set verify.<name> <command>, and write the name here. To assign nothing to the scene, leave it out`,
      );
  }
  return problems;
}

/** 同梱の段階に、値 1 つでない形で書ける鍵 */
const BUNDLED_STAGE_KEYS: readonly string[] = ["enter", "decide"];
/** 独自の段階に要る鍵（enter は省ける） */
const CUSTOM_STAGE_REQUIRED: readonly string[] = ["decide", "after", "guide"];
/** 独自の段階にだけ書ける鍵 */
const CUSTOM_ONLY_KEYS: readonly string[] = ["after", "guide"];

/** 同梱の段階に、独自の段階にだけ書ける鍵（after・guide）を書いた誤りの文。書いた鍵を名指しする */
function customKeysOnBundledStage(stage: string, keys: readonly string[]): string {
  return `flow.${stage}: ${keys.join(" and ")} ${keys.length > 1 ? "are" : "is"} for your own stages. A bundled stage takes a value, or enter and decide`;
}

/**
 * 形の誤りのうち、flow の段階を鍵で書いた項目（同梱の段階の enter・decide と書けない after・guide、独自の段階の enter・decide・after・guide）の誤りを名指しで返す。
 * 形の検査（workflow_schema）は flow の値をいくつかの形の和で見るので、どの鍵が違うかを言えない（「Invalid input at flow.<名前>」になる）。
 * after に書けるのは同梱の段階（work を含む）だけで、独自の段階の名前は書けない。独自の段階どうしの順（循環・ない名前）の
 * 検査を持たずに済ませるためで、同じ after の段階の順は書いた順で足りる
 */
function flowStageProblems(raw: unknown): string[] {
  const flow = (raw as { flow?: unknown } | null)?.flow;
  if (flow === null || typeof flow !== "object" || Array.isArray(flow)) return [];
  const bundled: readonly string[] = FLOW_BUNDLED_STAGES;
  const decisions: readonly string[] = DECISIONS;
  const problems: string[] = [];
  for (const [key, value] of Object.entries(flow)) {
    if (value === null || typeof value !== "object" || Array.isArray(value)) continue;
    const stage = value as Record<string, unknown>;
    for (const k of BUNDLED_STAGE_KEYS) {
      if (stage[k] !== undefined && !decisions.includes(stage[k] as string))
        problems.push(`flow.${key}.${k}: write one of ${decisions.join(", ")}`);
    }
    if (bundled.includes(key)) {
      // 同梱の段階に書いた after・guide。{enter, after} のように独自の段階の形にも合わないと形の検査だけが落ちるので、ここで名指しする
      // （独自の段階の形に合うときは形の検査が通り、validateFlow が同じ文で指摘する）
      const misplaced = CUSTOM_ONLY_KEYS.filter((k) => stage[k] !== undefined);
      if (misplaced.length > 0) problems.push(customKeysOnBundledStage(key, misplaced));
      const unknown = Object.keys(stage).filter(
        (k) => !BUNDLED_STAGE_KEYS.includes(k) && !CUSTOM_STAGE_REQUIRED.includes(k),
      );
      if (unknown.length > 0)
        problems.push(
          `flow.${key}: unknown ${unknown.join(", ")}. A bundled stage takes a value, or enter and decide`,
        );
      continue;
    }
    const missing = CUSTOM_STAGE_REQUIRED.filter((k) => stage[k] === undefined);
    if (missing.length > 0)
      problems.push(`flow.${key}: your own stage needs ${missing.join(", ")}`);
    if (stage.after !== undefined && !bundled.includes(stage.after as string))
      problems.push(
        `flow.${key}.after: write one of the bundled stages (${bundled.join(", ")}). A stage of your own cannot come after another stage of your own; stages with the same after run in the order written`,
      );
    if (stage.guide !== undefined && (typeof stage.guide !== "string" || stage.guide === ""))
      problems.push(
        `flow.${key}.guide: write the path of the document of the stage's steps, relative to the repository`,
      );
  }
  return problems;
}

/**
 * flow の鍵ごとの検査。同梱の段階は権限の値（decide の省略形）か enter・decide、独自の段階は decide・after・guide（と enter）、
 * skip は段階の名前のリスト。enter を書けるのは FLOW_ENTER_STAGES と独自の段階で、plan と work に書くと誤り。
 * 鍵と値の形（after が同梱の段階か）は形の検査が見て、flowStageProblems が名指しで返す。
 * 独自の段階の guide の文書があるかは見ない（リポジトリの中のパスで、データの側からは読めない。読めなければ dg flow next が警告する）
 */
function validateFlow(
  def: WorkflowDefinition,
  issue: (code: string, message: string) => void,
): void {
  const flow = def.flow ?? {};
  const bundled: readonly string[] = FLOW_BUNDLED_STAGES;
  const decided: readonly string[] = FLOW_DECIDED_STAGES;
  const entered: readonly string[] = FLOW_ENTER_STAGES;
  // 検証の場面の名前は、独自の段階に使わせない：流れの段階と検証の場面を同じ名前で並べて出す画面と手順で、
  // どちらのことかを見分けられなくなる（場面は後から足すので、足した名前の段階を持つボードはその版で指摘される）
  const scenes: readonly string[] = VERIFY_SCENES;
  const custom = new Set<string>();
  for (const [key, value] of Object.entries(flow)) {
    if (key === FLOW_SKIP_KEY) {
      if (!Array.isArray(value)) issue("workflow_flow_skip", "flow.skip: write a list of stages");
    } else if (Array.isArray(value)) {
      issue(
        "workflow_flow_stage",
        `flow.${key}: a stage takes a value, enter and decide, or (your own stage) decide, after, and guide`,
      );
    } else if (bundled.includes(key)) {
      if (typeof value !== "string" && "after" in value)
        issue("workflow_flow_stage", customKeysOnBundledStage(key, CUSTOM_ONLY_KEYS));
      // enter を持たない段階（plan・work）に書いた enter。黙って読み捨てない
      else if (typeof value !== "string" && value.enter !== undefined && !entered.includes(key))
        issue(
          "workflow_flow_stage",
          `flow.${key}.enter: the ${key} stage has no enter to set. enter is for ${entered.join(", ")}, and your own stages`,
        );
      else if (!decided.includes(key))
        issue("workflow_flow_stage", `flow.${key}: the ${key} stage has no value to set`);
    } else if (!STAGE_NAME.test(key)) {
      issue("workflow_flow_stage", `flow.${key}: a stage name is lowercase letters, digits and -`);
    } else if (RESERVED_STAGE_NAMES.includes(key)) {
      issue(
        "workflow_flow_stage",
        `flow.${key}: ${key} is a stage name that dg flow next returns itself, so your own stage cannot use it`,
      );
    } else if (key === FORMER_INSPECT_STAGE) {
      // 前の名前の記録は点検として数える（model/iteration.ts の countedCheckpoints）ので、独自の段階の名前にすると記録を取り違える。
      // 前の版の書いた flow.check が残ったボードにも、ここで書き直す先を伝える
      issue(
        "workflow_flow_stage",
        `flow.${key}: ${key} is the former name of the inspect stage, and checkpoint records under that name count as inspect. Write the value under flow.inspect, or give your own stage another name`,
      );
    } else if (scenes.includes(key)) {
      issue(
        "workflow_flow_stage",
        `flow.${key}: ${key} is a scene of the verification (verify: ${scenes.join(", ")}), so your own stage cannot use it`,
      );
    } else if (typeof value === "string") {
      issue(
        "workflow_flow_stage",
        `flow.${key}: unknown stage. The bundled stages are ${decided.join(", ")}; your own stage needs decide, after, and guide`,
      );
    } else if (!("after" in value)) {
      // enter・decide だけの形は同梱の段階の書き方。独自の段階には位置と手順の文書が要る
      const missing = CUSTOM_STAGE_REQUIRED.filter((k) => !(k in value));
      issue("workflow_flow_stage", `flow.${key}: your own stage needs ${missing.join(", ")}`);
    } else custom.add(key);
  }
  const skip = flow[FLOW_SKIP_KEY];
  if (Array.isArray(skip)) {
    for (const stage of skip) {
      if (!bundled.includes(stage) && !custom.has(stage))
        issue("workflow_flow_skip", `flow.skip: unknown stage ${stage}`);
    }
  }
}
