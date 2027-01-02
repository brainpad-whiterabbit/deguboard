// 流れの段階の関所（EX-8、ADR-030）。コマンドで止められない段階の判断（点検の指摘を直す・見直しの指摘を起票する・
// リリースの手順・振り返りの改善を起票する・独自の段階の判断）と割り当ての終わりを、手順がここを呼んで段階の値で判定し、通った記録を Iteration に足す。
// 記録は消さずに足し、dg flow next が根拠と合わせて段階を終えたかを決める（flow-records.ts）。
// 段階に入ること（--enter。入る関所）も、段階の enter の値で同じに判定して記録し、dg flow next は記録があるまで段階の中身の手を返さない。
// audit の関所（入る関所と終わりの関所）と release の関所は、通す前に、場面の検証（Workflow の verify の audit・release）が今の先端で
// 通ったと覚えているかを見る（EX-9）。関所は検証を回さない：回すのは dg gate <場面> <対象> で、覚えていなければ記録せずに拒み、
// 打つコマンドを示す。終わりの関所でも見るのは、入る関所が段階ごとに 1 回しか返らないため：やり直しの audit（audit の後に
// チケットがマージされた）と、入る関所の記録なしで進んだ Iteration は、入る関所を通らずに終わりの関所へ来る

import { z } from "zod";
import { OperationError, UsageError } from "../errors.js";
import { withWrite } from "../git/write.js";
import type { IterationId } from "../model/id.js";
import {
  CHECKPOINT_STAGES,
  enterCheckpointName,
  type Checkpoint,
  type CheckpointStage,
} from "../model/iteration.js";
import { isTerminal } from "../model/common.js";
import { releaseLabeled } from "../model/labels.js";
import type { Ticket } from "../model/ticket.js";
import { resolveScene, type VerifyCheck } from "../model/verify.js";
import { short } from "../short-sha.js";
import { DEFAULT_WORKFLOW } from "../workflow/resolve.js";
import { defineCommand, ok, type CommandContext } from "./define.js";
import {
  basisOf,
  readFlowLocal,
  resolveFlowTarget,
  writeFlowLocal,
  type FlowTarget,
} from "./flow-records.js";
import { readReleaseTip, readSceneBase, rememberedScene } from "./gate-check.js";
import { agentDg, nowIso } from "./helpers.js";
import { grantedNote, permissionFields, requireOperation, type Granted } from "./permission.js";

/** dg checkpoint の出力 */
export interface CheckpointResult {
  /** 通った段階（同梱の段階か、独自の段階の名前） */
  stage: string;
  /** 通ったのが入る関所か（--enter）。false は段階の終わりの関所 */
  enter: boolean;
  /** 記録を足した Iteration。Iteration の決まらない流れの割り当て（記録はこのマシンだけ）は null */
  iteration: string | null;
  /** 足した記録 */
  checkpoint: Checkpoint;
  /** 記録を deguboard-local に書いた（共有しない） */
  local: boolean;
}

/**
 * 通った関所の記録。名前・日時・主体・承認者・根拠の順に書く（経過は `- name:` の行で拾う。git/history.ts）。
 * 入る関所の記録（enter）は名前を <段階>.enter にし、根拠を添えない（段階に入っただけで、まだ何も見ていない）
 */
function recordOf(
  ctx: CommandContext,
  stage: string,
  enter: boolean,
  granted: Granted,
  target: FlowTarget,
): Checkpoint {
  const basis = enter ? undefined : basisOf(stage, ctx.store, target);
  return {
    name: enter ? enterCheckpointName(stage) : stage,
    at: nowIso(ctx),
    by: ctx.actor.id,
    ...(granted.approver === null ? {} : { approved_by: granted.approver }),
    ...(basis === undefined ? {} : { basis }),
  };
}

/**
 * 関所を通す前に見る検証の場面。audit は入る関所と終わりの関所の両方、release は終わりの関所（リリースの PR のマージの前）。
 * release の入る関所は見ない（まだリリースの PR がない）。ほかの段階と独自の段階は見ない
 */
export function checkpointSceneOf(stage: string, enter: boolean): "audit" | "release" | undefined {
  if (stage === "audit") return "audit";
  return stage === "release" && !enter ? "release" : undefined;
}

/**
 * release の関所が見るチケット（読まない関数）。Iteration のラベル release-<S> のチケットから選ぶ：
 * - 作業ブランチがあって終わっていないもの（リリースの PR のチケットと、リリースの前に統合する統合チケット）
 * - 終わっていないリリースの PR のチケットがないときは、done になったリリースの PR のチケット（統合チケットでなく、作業ブランチか PR を
 *   持つ）も。リリースの PR が関所より先にマージされた Iteration を、マージ後の base の先端で確かめて通せるようにする
 *   （どの先端を見るかは gate-check.ts の readReleaseTip）
 * リリースの PR のチケット（統合チケットでないもの）が 1 つもなければ、空を返す：統合チケットの先端だけで関所を通すと、
 * 後で作るリリースの PR の先端を関所が確かめない（関所は 1 回通れば dg flow next が返さない）。
 * abandoned のものと、PR を持たない公開のチケットは見ない
 */
export function releaseTicketsOf<
  T extends Pick<Ticket, "status" | "labels" | "iteration" | "branch" | "pr" | "promote">,
>(tickets: readonly T[], iteration: string): T[] {
  const labeled = releaseLabeled(iteration);
  const mine = tickets.filter((t) => t.iteration === iteration && labeled(t));
  const open = mine.filter((t) => t.branch !== undefined && !isTerminal(t.status));
  if (open.some((t) => t.promote === undefined)) return open;
  const merged = mine.filter(
    (t) =>
      t.status === "done" &&
      t.promote === undefined &&
      (t.branch !== undefined || t.pr !== undefined),
  );
  return merged.length === 0 ? [] : [...open, ...merged];
}

const namesOf = (checks: readonly VerifyCheck[]) => checks.map((c) => c.name).join(", ");

/**
 * 関所の場面の検証が、今の先端で通ったと覚えていなければ拒む（何も記録しない）。割り当てのない場面は見ない。
 * audit は Iteration の base の今の先端（取り込んで読む）、release は releaseTicketsOf のチケットごとに、dg gate release と同じ先端
 * （gate-check.ts の readReleaseTip）を見る。どちらも、取り込めなければ手元の古い先端で通さずに拒む。
 * 覚えた結果はこのマシンのもの（deguboard-local）なので、別のマシンで通した検証は、関所を通すマシンで dg gate を回し直す
 */
async function requireVerified(
  ctx: CommandContext,
  stage: string,
  enter: boolean,
  iterationId: IterationId,
  gate: string,
): Promise<void> {
  const scene = checkpointSceneOf(stage, enter);
  if (scene === undefined) return;
  const resolution = resolveScene(ctx.store.verifySettings(), scene);
  if (resolution.kind === "unassigned") return;
  const refuse = (message: string, hint: string): never => {
    throw new OperationError(
      "REJECTED",
      `The ${gate} is not passed, and nothing was recorded: ${message}`,
      hint,
    );
  };
  const again = "When it passes, run this checkpoint again";
  if (resolution.kind === "blocked")
    return refuse(resolution.detail, "Fix the setting first (dg validate shows what is wrong)");
  if (scene === "audit") {
    const iteration = ctx.store.require("iteration", iterationId).data;
    const command = agentDg(`gate audit ${iteration.id}`);
    const base = await readSceneBase(ctx, iteration, "audit");
    if ("reason" in base)
      return refuse(
        `the tip of the base branch cannot be read (${base.reason}), so whether the verification of the audit scene passed on it is unknown`,
        `Make the base branch readable, then run ${command}. ${again}`,
      );
    const seen = await rememberedScene(ctx, "audit", iteration.id, base.sha);
    if (seen.kind === "assigned" && seen.missing.length > 0)
      refuse(
        `the verification of the audit scene (${namesOf(seen.missing)}) has no passing result remembered for the current tip of ${base.branch} (${short(base.sha)})`,
        `Run ${command} (it runs the verification on that tip). ${again}`,
      );
    return;
  }
  const tickets = releaseTicketsOf(
    [...ctx.store.tickets.values()].map((d) => d.data),
    iterationId,
  );
  if (tickets.length === 0)
    return refuse(
      `the release scene has a verification assigned (${namesOf(resolution.checks)}), but ${iterationId} has no release PR's ticket (a ticket labeled release-${iterationId} that is not a promote ticket: an unfinished one with a work branch, or a done one with a work branch or a PR), so there is no release PR whose tip it could have passed on`,
      `File and claim the release PR's ticket with the label release-${iterationId}, and run ${agentDg("gate release <its ID>")} before this checkpoint (dg guide release). A board that releases with no PR takes the release scene out of the Workflow's verify`,
    );
  for (const ticket of tickets) {
    const command = agentDg(`gate release ${ticket.id}`);
    // dg gate release と同じ先端を見る（取り込んだ作業ブランチの先端。done のチケットは base の今の先端）。
    // 取り込めなければ、手元の古い先端で通さずに拒む
    const tip = await readReleaseTip(ctx, ticket);
    if ("reason" in tip)
      return refuse(
        `the tip to look at for ${ticket.id} cannot be read (${tip.reason}), so whether the verification of the release scene passed on it is unknown`,
        `Make it readable, then run ${command}. ${again}`,
      );
    const where =
      tip.on === "base"
        ? `${tip.branch}, the base of ${ticket.id}, which is done (${short(tip.sha)})`
        : `${tip.branch} (${short(tip.sha)}, ${ticket.id})`;
    const seen = await rememberedScene(ctx, "release", ticket.id, tip.sha);
    if (seen.kind === "assigned" && seen.missing.length > 0)
      refuse(
        `the verification of the release scene (${namesOf(seen.missing)}) has no passing result remembered for the current tip of ${where}`,
        `Run ${command} (it runs the verification on that tip). ${again}`,
      );
  }
}

export const checkpoint = defineCommand({
  name: "checkpoint",
  positionals: ["stage", "targets"],
  group: "checkpoint",
  summary:
    "Pass the checkpoint of a stage of the flow, and record it on the Iteration. The steps of a stage (dg guide inspect, audit, release, and retro, and the assign stage of dg guide all) call it for the decisions that dg cannot stop with a command: fixing the rows of an inspection, filing the findings of an audit, going on with the release steps, and filing the improvements of a retrospective, and for the end of an assignment. " +
    "The Workflow's value of the stage judges it (flow.assign, flow.inspect, flow.audit, flow.release, flow.retro; see dg workflow show --help for the values): an agent passes --approved-by after a person approved the stage's decision, or --auto in a flow that a person started with --auto where the value is ask_unless_auto, and with human_only only a person can pass it. A rejected call records nothing. " +
    "When it passes, a record is added to checkpoints of the Iteration (never removed or replaced), committed and pushed at once: name (the stage), at, by (who called it), approved_by (the approver, when one was needed), and basis (what the stage saw). The basis is candidates for assign (the assignment candidates left at that time), facts for inspect (a hash of the tickets), and done for audit (the done tickets); release and retro have none. " +
    "dg flow next reads the records to decide whether a stage is finished, and counts a record only while its basis holds and only if it is not from before dg iteration reopen (see dg flow next --help). dg history --iteration shows the passed checkpoints. " +
    "A stage of your own (a stage in flow of workflow.yaml with decide, after, and guide) has a checkpoint under its name: its decide judges the call, its steps (the document in guide) say when to call it, and its record has no basis. " +
    "With --enter it passes the entry checkpoint of the stage instead: the stage's enter value judges the call in the same way (flow.<stage>.enter in dg workflow show), and the record's name is <stage>.enter, with no basis. dg flow next returns this command before the stage's steps whatever the value is (with anyone, an agent passes it without asking, and the record tells when the stage was entered and by whom), and returns the steps only once such a record counts (it counts until dg iteration reopen; see dg flow next --help). A rejected call records nothing, so when a person declines, the flow stays at the entry checkpoint. The retrospective is not a stage that dg flow next returns, so nothing asks for the entry checkpoint of retro. " +
    "The checkpoints of audit (the entry checkpoint and the one at its end) and the release checkpoint also look at the verification that the Workflow's verify assigns to the audit and release scenes (dg gate --help): they run nothing, and pass only when dg remembers a passing result for the current tip, which is the tip of base for audit (dg gate audit <Iteration>), and for release the tip that dg gate release <ticket> looks at, for each of these tickets labeled release-<S>: the unfinished ones that have a work branch (the release PR's ticket, and a promote ticket of the release), on the fetched tip of the work branch; and, when no release PR's ticket is unfinished, the done ones that are not promote tickets and have a work branch or a PR (a release PR merged before this checkpoint), on the current tip of their base. Otherwise the call is refused (REJECTED), for a person too, nothing is recorded, and the hint gives the dg gate command to run first. It is also refused when a tip cannot be fetched (a tip left on this machine is not taken as the current one), and, for release, when none of those tickets is a release PR's ticket (only promote tickets, or none): passing on a promote ticket alone would leave the release PR's tip unchecked, since the checkpoint is asked only once. The checkpoint at the end of the audit looks too because the entry checkpoint is asked only once per stage: an audit that comes back after a merge goes straight to it. A scene with nothing assigned is not looked at. " +
    "The target is the same as for dg flow next (one Iteration, one Plan, or one or more tickets), and the record goes to the target's Iteration. The plan stage has no checkpoint (dg plan approve records the approval). When the tickets have no single Iteration, only assign can be passed, and its record is kept on this machine only (deguboard-local/flow/, not shared)",
  input: z.object({
    // 独自の段階の名前は workflow.yaml で決まるので、文字列で受けて run で確かめる
    stage: z
      .string()
      .min(1)
      .describe(
        "Stage whose checkpoint to pass: assign, inspect, audit, release, or retro, or the name of a stage of your own in flow of workflow.yaml",
      ),
    targets: z
      .array(z.string().min(1))
      .min(1)
      .describe(
        "Target, the same as given to dg flow next: one Iteration (s3), one Plan (p7), or one or more tickets (t12)",
      ),
    enter: z
      .boolean()
      .optional()
      .describe(
        "Pass the entry checkpoint of the stage (judged by the stage's enter value) instead of the checkpoint at its end. Run it as dg flow next gives it in checkpoint, before the stage's steps",
      ),
    ...permissionFields,
  }),
  write: true,
  needs: "store",
  async run(ctx, input) {
    const stage = input.stage;
    const enter = input.enter ?? false;
    const gate = enter ? `entry checkpoint of ${stage}` : `${stage} checkpoint`;
    const bundled = (CHECKPOINT_STAGES as readonly string[]).includes(stage);
    // 独自の段階は workflow.yaml の flow にあるものだけを受ける（requireOperation と同じ Workflow を読む）
    const custom = (ctx.store.workflow?.resolved ?? DEFAULT_WORKFLOW).flow.custom;
    if (!bundled && !custom.some((c) => c.id === stage))
      throw new UsageError(
        `No stage ${stage} has a checkpoint. Use one of: ${[...CHECKPOINT_STAGES, ...custom.map((c) => c.id)].join(" / ")}`,
      );
    // 拒否された呼び出しは何も記録しない（ここで TRANSITION_REJECTED を投げる）
    const granted = requireOperation(
      ctx,
      bundled
        ? { command: "checkpoint", stage: stage as CheckpointStage, enter }
        : { command: "checkpoint", customStage: stage, enter },
      input,
      `passing the ${gate}`,
    );
    const first = resolveFlowTarget(ctx.store, input.targets);
    if (first.iteration === null) {
      if (stage !== "assign")
        throw new OperationError(
          "REJECTED",
          `No single Iteration is determined for ${first.key}, so there is no place to record the ${gate}`,
          "Put the tickets into one Iteration first (dg iteration add), or give the tickets of one Iteration",
        );
      // Iteration の決まらない流れの割り当ての記録（入る関所の記録も）だけは、止まる判定と同じこのマシンの置き場所に足す
      const record = recordOf(ctx, stage, enter, granted, first);
      const local = await readFlowLocal(ctx.repo.localDir, first.key);
      await writeFlowLocal(ctx.repo.localDir, first.key, {
        ...local,
        assign: [...(local.assign ?? []), record],
      });
      return ok<CheckpointResult>({
        stage,
        enter,
        iteration: null,
        checkpoint: record,
        local: true,
      });
    }
    // 場面の検証を見るのは、書き込みのロックの外（ブランチを取り込むので時間がかかりうる）。拒めば何も記録しない
    await requireVerified(ctx, stage, enter, first.iteration as IterationId, gate);
    const result = await withWrite(
      ctx,
      async () => {
        // ロックの中で取り込んだ後のデータから、対象と根拠を求め直す
        const target = resolveFlowTarget(ctx.store, input.targets);
        const it =
          target.iteration === null
            ? undefined
            : ctx.store.iterations.get(target.iteration as IterationId);
        if (!it)
          throw new OperationError(
            "REJECTED",
            `No single Iteration is determined for ${target.key}, so there is no place to record the ${gate}`,
          );
        const record = recordOf(ctx, stage, enter, granted, target);
        await ctx.store.update("iteration", it.id, {
          checkpoints: [...(it.data.checkpoints ?? []), record],
        });
        return { iteration: it.id, record };
      },
      {
        message: (r) =>
          `Checkpoint ${enter ? enterCheckpointName(stage) : stage} of ${r.iteration}${grantedNote(ctx, granted)}`,
        // 共有する判断の記録なので、まとめ待ちにせずその場でコミットして push する
        immediate: true,
      },
    );
    return ok<CheckpointResult>(
      {
        stage,
        enter,
        iteration: result.value.iteration,
        checkpoint: result.value.record,
        local: false,
      },
      result.write,
    );
  },
});

export const checkpointCommands = [checkpoint];
