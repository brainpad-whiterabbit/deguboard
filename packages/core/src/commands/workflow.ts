// カンバンに 1 つの Workflow（workflow.yaml）の参照・検証（WF-3）・書き換え

import { rm } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { withWrite } from "../git/write.js";
import { RUN_STEPS } from "../model/run.js";
import { assignedVerifications } from "../model/verify.js";
import { pathExists } from "../storage/exists.js";
import { formatIssue } from "../storage/issue.js";
import { RETIRED_WORKFLOWS_DIR, WORKFLOW_FILE } from "../storage/paths.js";
import { decisionEffects, workflowDiagram, type WorkflowDiagram } from "../workflow/diagram.js";
import {
  CORE_FIXED,
  DEFAULT_WORKFLOW,
  movePermissions,
  workflowSections,
  writtenForm,
  type ResolvedWorkflow,
} from "../workflow/resolve.js";
import { defineCommand, ok } from "./define.js";
import { assignTargetKinds } from "./flow.js";
import { permissionFields, recordNote } from "./permission.js";

/**
 * dg workflow show が返す図の並び。割り当てを通る流れの対象の種類は、段階の決め方（flow.ts の assignTargetKinds）から求めて渡す
 * （workflow/diagram.ts は commands/ を引かない）。画面と CLI のテストも、core の実物の図をここから作る
 */
export function workflowShowDiagram(wf: ResolvedWorkflow): WorkflowDiagram {
  return workflowDiagram(wf, assignTargetKinds());
}

export const workflowShow = defineCommand({
  name: "workflow.show",
  group: "workflow",
  summary:
    "Show the board's Workflow (workflow.yaml). definition has every item with the items the file omits filled in from the defaults (states, boundaries, exceptions, wip, flow, and governance), in the shape dg workflow set takes. exists is false when there is no workflow.yaml, and everything is then the default. sections gives the same values row by row for each of those items and for verify, each row with its key (the keys joined with a dot, such as states.todo.label, exceptions.abandon, flow.assign; a boundary is named by its from and to, boundaries.todo.in_progress.requires and .decide), kind (what the value is: name, a display name of a Status; fact, the list of conditions of a boundary, each a fact, or a fact with ! before it for its negation; decision, who decides, one of the values of a permission; limit, a WIP limit; stage, the list of stages under skip; or verification, the list of names that verify assigns to a scene; read the value by its kind and not by the shape of its key, because a stage of your own can have a name such as requires), value (the value in effect), default (the value when the file omits it), and modified (whether the value differs from the default); a section's modified tells whether any of its rows differs. A wip row is a column that has a limit now or by default, and its value is null when the column has no limit. The row of a stage of the flow (flow.assign) is its decide, and the row after it (flow.assign.enter) is its enter. The row of a stage of your own has no default, is always modified, and carries custom (its after and guide) with its decide as the value; its enter row has a default. The settings screen shows these rows too, with each value in words beside its raw value. diagram gives the order in which to draw those rows, and holds only the keys of rows, never their values: every row of sections is named at exactly one place in it. diagram.stages are the stages of the flow in the order they run (assign, inspect, plan, work, audit, release, retro), a stage of your own placed after the stage in its after, in the order written; each has id, after (null for a bundled stage), skipped (true when the stage is in skip under flow: it stays in the list), enter and decide, the keys of its two rows, or null where the stage has no such value (the enter of plan, and the enter and the decide of work), and targets, the kinds of target of a flow (tickets, plan, iteration) for which dg flow next returns the stage, or null when the stage does not depend on the kind (only assign has a list: a flow started from an Iteration never returns it, dg flow next --help), and scenes, the scenes whose verification runs at that stage, each with scene and verify (the key of its row). The work stage also has steps, the Statuses of a ticket and the three boundaries between them in order, with the scenes of a ticket's work between them: a step whose kind is status has status, label (the key of its display name), and wip (the key of its WIP limit, or null when the column has no wip row), a step whose kind is scene has scene and verify, and a step whose kind is boundary has from, to, requires, and decide (the keys of its two rows). diagram.exceptions are the moves outside that order (abandon, back, reopen), each with decide (the key of its row), from and to (the Statuses the move can start from and the Statuses it can go to, by the rules of dg ticket move --help), and status, which is null except for abandon, where it gives the label and wip keys of abandoned; diagram.governance are the operations that manage the board, each with operation and decide; and diagram.skip is the key of the row of skip. The text output gives diagram as tables of those keys, with - where there is none (targets, from, and to are joined with a comma), and the steps of the work stage as the table diagram.work_steps. effects gives, for each of the five values of a permission (decision), what it means for a person (human), for an agent (agent), and for an agent in a flow started with --auto (agent_auto), in the words of moves below. moves gives, for every move from one Status to another, the policy that judges it (the boundaries it crosses, or exceptions.abandon, back, or reopen), its requires, and what the values mean for a person and for an agent: allow (goes ahead), approval (an agent needs a person's approval, --approved-by), override (a person needs --override), or reject (dg ticket move --help). The values under governance judge the operations that manage the board in the same way: delete (dg ticket delete), config (changing the team's config.yaml: dg config set and unset without --local, dg config branching set, dg label axis set and remove, and dg retro perspective, metric, and remove), reassign (changing or removing another user's assignee or claim: dg ticket update --assignee, claim, unclaim --force), epic (dg epic close and reopen), create (dg ticket create and import), and labels (writing the vocabulary of the labels: dg label add, update, remove, and merge). The values under flow judge the stages of the flow in the same way: assign (putting tickets into and out of an Iteration or Epic: dg iteration add and remove, dg epic add and remove, dg ticket update --iteration and --epic), plan (dg plan approve), and release (dg iteration close and reopen) are judged at those commands; the decisions with no command of their own (fixing the rows of an inspection, filing the findings of an audit or the improvements of a retro, and the release steps other than closing) are judged at the stage's checkpoint, which the stage's steps call (dg checkpoint <stage>; an assignment also ends with dg checkpoint assign). A bundled stage is written as one value, which is short for its decide, or as enter and decide. definition writes an enter only where it differs from the default (a bundled stage is then enter and decide, and is one value otherwise), because dg v1.10.0 and earlier cannot read a workflow.yaml that has an enter; the enter rows of sections give every value. enter says who decides entering the stage (one of the same values); assign, inspect, audit, release, retro, and a stage of your own take it, and plan and work do not. A stage that takes an enter has an entry checkpoint, whatever the value: dg flow next returns it before the stage's steps, and dg checkpoint <stage> --enter judges it by that value (with anyone, an agent passes it without asking) and records it, so an agent does not enter the stage without what the value asks for (dg flow next --help; the retrospective is not returned by dg flow next, so nothing asks for the entry checkpoint of retro). skip under flow lists the stages dg flow next leaves out. A stage of your own is an entry under flow whose name is lowercase letters, digits, and -, with decide (who decides: one of the same values), after (the bundled stage it comes after: assign, inspect, plan, work, audit, release, or retro; several with the same after run in the order written), and guide (the path of the document of its steps, relative to the repository), and optionally enter; dg flow next returns it with that document, and its decision is judged at its checkpoint (dg checkpoint <name>; dg flow next --help). verify, when the file writes it, assigns to a scene of the verification (push, review, ready, merge, and release for a ticket; audit and publish for an Iteration) one name under verify in config.yaml, or a list of them, and dg gate <scene> <target> runs those names' commands at that scene, in the order written (dg gate --help). The checkpoints of the audit and release stages are refused until the verification of the audit and release scenes has passed (dg checkpoint --help). It holds names only (a command cannot be written in the Workflow). It has no default: a scene it does not write runs nothing and passes, and definition has verify only when the file writes a scene, while sections has a row for every scene (verify.push and so on), with an empty list where nothing is assigned. verifications gives, once for each name the scenes point at, its name, state (defined; undefined, when verify in config.yaml does not have the name; or unreadable, when config.yaml cannot be read), command (the argument array), and config_key (the key of dg config show --fields that holds the command); command and config_key are null unless state is defined. Everywhere, an agent's --auto goes ahead without asking only where the value is ask_unless_auto, records the agent as the approver, and is rejected anywhere else. fixed are the operations fixed in Core, which workflow.yaml cannot change: workflow_set (dg workflow set: always a person's approval), hooks_uninstall (dg hooks uninstall: a person only), uninstall (dg uninstall: a person only), lower_gate (dg ticket update --gate to a lower level: a person only), merge_over_gate (dg merge of a PR that does not meet the quality gate: always --approved-by), and drop_created_base (dg epic update and dg iteration update --base that removes or changes the base branch that dg created: an agent always needs a person's approval). default_labels are the Status labels when states is omitted, and steps are the Run steps, which dg fixes",
  input: z.object({}),
  write: false,
  needs: "store",
  async run(ctx) {
    const w = ctx.store.requireWorkflow();
    return ok({
      path: w.path,
      exists: w.exists,
      definition: writtenForm(w.resolved),
      // 項目ごとの行（値の種類・今の値・既定・既定と違うか）。設定画面の Workflow のタブが写すだけで出す（UI-14。既定との比べは画面でしない）
      sections: workflowSections(w.resolved),
      // 図の並び（段階・Status・境目・外した段階）。sections の行のキーだけを指し、画面は並びを自分で決めずに描く
      diagram: workflowShowDiagram(w.resolved),
      // 権限の値ごとの効き方。画面は値から印を自分で決めず、判定の関数から引いたこの表を読む
      effects: decisionEffects(),
      // 場面が指す検証の名前ごとのコマンド。Workflow は名前しか持たないので、画面が config と突き合わせずに済むよう、ここで引いて返す
      verifications: assignedVerifications(ctx.store.verifySettings().config, w.resolved.verify),
      labels: w.resolved.labels,
      moves: movePermissions(w.resolved),
      // Core に固定の操作と値（workflow.yaml では変えられない。エージェントと画面が、設定で緩められない操作を知る）
      fixed: CORE_FIXED,
      // 書き換えていなければ出る Status の表示名。画面が labels と比べて既定のままなら訳す（UI-11）。画面は既定の写しを持たない
      default_labels: DEFAULT_WORKFLOW.labels,
      // Run の step の語彙と表示名は Core が持つ（WF-5）。画面は表示名を訳して出す
      steps: RUN_STEPS,
    });
  },
});

export const workflowValidate = defineCommand({
  name: "workflow.validate",
  group: "workflow",
  summary:
    "Show problems in workflow.yaml (unknown items, values, conditions and stages, Statuses that do not exist, boundaries other than the three, duplicates). An enter under flow on plan or work is an error (those stages have none). For a stage of your own under flow, it checks the name (lowercase letters, digits, and -; not close or stop, nor a scene of verify, nor check, the former name of inspect), enter, decide, after (only a bundled stage: assign, inspect, plan, work, audit, release, or retro), and guide (a path; whether the document exists is not checked here, and dg flow next warns when it cannot be read). Under verify, a scene other than push, review, ready, merge, audit, release, and publish, and a value that is not a name or a list of names (a command cannot be written here), are errors. A name that verify in config.yaml does not have is an error too, with the scene it is written at (verify.<scene>); that one leaves the rest of the Workflow in use, and only that scene's verification does not pass until the name exists. An unknown item is only a warning. It also warns when the workflows/ directory of earlier versions remains and there is no workflow.yaml",
  input: z.object({}),
  write: false,
  needs: "store",
  async run(ctx) {
    // 前の版の workflows/ が残る警告（storage/store.ts）も、Workflow の指摘としてここに出す
    const issues = ctx.store.issues.filter(
      (i) => i.path === WORKFLOW_FILE || i.path === RETIRED_WORKFLOWS_DIR,
    );
    return ok({
      ok: issues.every((i) => i.severity !== "error"),
      exists: ctx.store.workflow?.exists ?? true,
      issues,
    });
  },
});

/** 前と後で値が違う項目（states・boundaries など） */
function changedItems(before: Record<string, unknown>, after: Record<string, unknown>): string[] {
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  return [...keys].filter((k) => JSON.stringify(before[k]) !== JSON.stringify(after[k]));
}

// 要件 WF-3（読み込みと同じ誤りなら書かない）
export const workflowSet = defineCommand({
  name: "workflow.set",
  group: "workflow",
  summary:
    "Write workflow.yaml (create it if missing, replace it if present) from a definition. Any item can be omitted, and an omitted item uses the default. If there is an error the same as on load, nothing is written (an unknown item is only a warning). A verify that points a scene at a name that verify in config.yaml does not have is such an error, so write the name first (dg config set verify.<name>). before and after are the Workflows with the defaults filled in. It also removes the workflows/ directory of earlier versions, which is no longer read. Fixed in Core, and workflow.yaml cannot change it: an agent's call always needs a person's approval (--approved-by; without it the call returns TRANSITION_REJECTED and writes nothing), also in a flow that goes ahead without asking (--auto), because the Workflow decides what an agent may do without asking. Before asking, show the person the items that would change, before and after (compare the definition of dg workflow show with the file to write). The change is committed at once, and the approver is recorded in its commit message on the data branch (read it with git log of that branch; dg history does not list changes to the Workflow)",
  input: z.object({
    definition: z
      .record(z.string(), z.unknown())
      .meta({ cliFile: "file" })
      .describe(
        "The Workflow definition. Its shape is the same as the definition from dg workflow show",
      ),
    approved_by: permissionFields.approved_by,
  }),
  write: true,
  needs: "store",
  async run(ctx, input) {
    const result = await withWrite(
      ctx,
      async () => {
        const created = !(await pathExists(path.join(ctx.store.root, WORKFLOW_FILE)));
        // 誤りがあって読めなかった前の定義は、既定と比べる
        const before = writtenForm(ctx.store.workflow?.resolved ?? DEFAULT_WORKFLOW);
        const entry = await ctx.store.writeWorkflow(input.definition);
        const after = writtenForm(entry.resolved);
        const retired = path.join(ctx.store.root, RETIRED_WORKFLOWS_DIR);
        const removed = await pathExists(retired);
        if (removed) await rm(retired, { recursive: true, force: true });
        return {
          path: WORKFLOW_FILE,
          created,
          changed: changedItems(before, after),
          before,
          after,
          ...(removed ? { removed: RETIRED_WORKFLOWS_DIR } : {}),
        };
      },
      {
        message: (v) =>
          `${v.created ? "Create" : "Replace"} ${WORKFLOW_FILE}${recordNote(ctx, input)}`,
        // 誰の承認で権限の値を変えたかを、この操作のコミットに残す（まとめ待ちにしない）
        immediate: true,
      },
    );
    const warnings = ctx.store.issues.filter((i) => i.path === WORKFLOW_FILE).map(formatIssue);
    return ok(result.value, result.write, warnings);
  },
});

export const workflowCommands = [workflowShow, workflowValidate, workflowSet];
