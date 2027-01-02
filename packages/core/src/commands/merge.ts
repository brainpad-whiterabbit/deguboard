// dg merge（EX-6・EX-12、ADR-038）。config の review.mode から、PR を使う形（pr.ts の mergePr）か、ここにある PR を使わない形
// （mergeLocal）かを選ぶ。PR を使わない形は、PR を使う形と同じ品質ゲートと review → done の境目の decide で判定し、
// gh の代わりに、作業ブランチを手元で base に squash する。
// 順は、squash のコミットを作る → ローカルの base を早送りする → マージの記録をチケットに書く → base を push する → 片付ける。
// チケットを done にするのは、記録のコミットが base に入ったのを見た照合（workflow/reconcile.ts。git/facts-judge.ts の judgeBranchMerged）。
// 止めるか進めるかは merge-judge.ts の読まない関数が決め、git を動かすのは git/squash.ts。
// ゲートの通し方と境目の方針は PR を使う形・dg ready と共有する（advance.ts）。
// 統合チケットも squash する。merge.method は PR を使う形の既定で、PR を使わない形では見ない

import { z } from "zod";
import { errorLine, OperationError, UsageError } from "../errors.js";
import { baseRefName, fetchBase, localTip } from "../git/facts.js";
import { readPromoteBaseIfBehind } from "../git/promotion.js";
import {
  advanceLocalBase,
  createSquashCommit,
  isAncestor,
  pushBase,
  readSquash,
  restoreLocalBase,
  squashedSubjects,
} from "../git/squash.js";
import { withWrite, type WriteOutcome } from "../git/write.js";
import { isTerminal } from "../model/common.js";
import { PR_MERGE_METHODS } from "../model/merge-method.js";
import { prUnused } from "../model/review-mode.js";
import { gateLevelOf, type MergeRecord, type Ticket } from "../model/ticket.js";
import { deletesBranchAfterMerge, removeMergedWork, type RemovedWork } from "./branch-cleanup.js";
import { defineCommand, ok, type CommandContext, type CommandResult } from "./define.js";
import {
  advancePolicy,
  passGate,
  stopOnOutsideChanges,
  unreturnedRecordWarnings,
} from "./advance.js";
import { gateReads, type GateView } from "./gate-judge.js";
import { nowIso, ticketRef } from "./helpers.js";
import {
  decideResume,
  decideSquash,
  mergeRecordOf,
  misplacedMergeOption,
  pushRefused,
  squashMessage,
} from "./merge-judge.js";
import {
  approverOf,
  autoOf,
  grantedNote,
  permissionFields,
  rejectAgentOverride,
  requirePermission,
  type PermissionInput,
} from "./permission.js";
import {
  DELETE_BRANCH_PR_HELP,
  MERGE_PR_HELP,
  METHOD_HELP,
  mergePr,
  type PrAdvanceView,
} from "./pr.js";
import { NEVER_OVERRIDDEN_LOCAL } from "./pr-approval.js";
import { repoOfTicket } from "./ticket-base.js";

export interface MergeView {
  ticket: string;
  /** マージ先の base のブランチ名 */
  base: string;
  /** base に入れた squash のコミット */
  commit: string;
  /** マージした作業ブランチの先端（品質ゲートが判定したコミット） */
  head: string;
  /**
   * マージの前に判定した品質ゲート（passed。人の承認で条件を越えたマージだけは passed が false で、越えた条件は overridden）。
   * 記録の済んだマージの続き（resumed）では判定しないので null
   */
  gate: GateView | null;
  /**
   * 人の承認で越えた、満たさない条件（越えなければ空。pr-approval.ts の APPROVAL_OVERRIDES の条件だけ）。
   * 続き（resumed）ではチケットの merged.overridden（model は条件の ID を知らないので文字列）をそのまま返すので、型は string[]
   */
  overridden: string[];
  /** マージの承認者（--approved-by の人。--auto のときは進めたエージェント。承認の要らない値なら null）。チケットの merged にも残る */
  approved_by: string | null;
  /** base をコードのリモートへ push したか（この呼び出しで push したか、もう入っていた）。コードのリモートがなければ null */
  pushed: boolean | null;
  /** チケットに記録の済んだマージの続き（base の push と片付け）だけを行ったか */
  resumed: boolean;
  /** 消した worktree とブランチ（merge.delete_branch か --delete-branch のときだけ。消さなかった・なかったものは null） */
  removed?: RemovedWork;
}

/**
 * マージの後の残り：base をコードのリモートへ push し（push が要るときだけ）、設定が言えば作業ブランチと worktree を消す。
 * push を拒まれたら、手元のマージと記録を残したまま止まり、続け方を返す（片付けはしない。作業ブランチは、続きの確認に要る）
 */
async function finishMerge(
  ctx: CommandContext,
  ticket: Pick<Ticket, "id" | "branch" | "base" | "promote">,
  record: Pick<MergeRecord, "commit" | "head">,
  opts: { push: boolean; deleteBranch: boolean; warnings: string[] },
): Promise<{ pushed: boolean | null; removed?: RemovedWork }> {
  const repo = repoOfTicket(ctx, ticket);
  const remote = repo.codeRemote;
  if (remote && opts.push) {
    const refused = await pushBase(repo);
    if (refused) {
      const { message, detail } = pushRefused({
        ticket: ticket.id,
        baseBranch: repo.baseBranch,
        remote,
        commit: record.commit,
        reason: refused.reason,
      });
      throw new OperationError("GIT_ERROR", message, detail);
    }
  }
  // 記録した先端をマージ済みの先端として渡す（squash した作業ブランチの先端は base の祖先でない）。
  // 先端が違う（マージの後にコミットが足された）・コミットしていない変更がある・その worktree から呼んだときは消さずに警告する。
  // 積み上げた作業がこの作業ブランチを base にしているうちは、何も消さない（ST-11）：付け替えは、このチケットが done になった
  // sync が行い、その前に消すと後のチケットが base をなくす。残したものは、付け替えた後に sync が消す。
  // 統合チケット（TK-16）の元のブランチは、dg が作ったと記録したものだけ消す（決めるのは model/promote.ts）
  const deletes = await deletesBranchAfterMerge(ctx, ticket, opts.deleteBranch, opts.warnings);
  const removed = !(opts.deleteBranch && ticket.branch)
    ? undefined
    : !deletes
      ? { worktree: null, local_branch: null, remote_branch: null }
      : await removeMergedWork(
          ctx,
          {
            id: ticket.id,
            branch: ticket.branch,
            base: repo.baseBranch,
            mergedHead: record.head,
          },
          opts.warnings,
        );
  return { pushed: remote ? true : null, ...(removed ? { removed } : {}) };
}

/**
 * チケットに記録の済んだマージの続き。前の呼び出しが base の push を拒まれて止まった後に、もう一度呼ばれたときに来る。
 * 判定もマージもやり直さず、base の push と片付けだけを行う（残りを決めるのは merge-judge.ts の decideResume）
 */
async function resumeMerge(
  ctx: CommandContext,
  ticket: Ticket,
  record: MergeRecord,
  deleteBranch: boolean,
): Promise<{ view: MergeView; warnings: string[] }> {
  const repo = repoOfTicket(ctx, ticket);
  const remote = repo.codeRemote ?? undefined;
  const warnings: string[] = [];
  // リモートの base にもう入っているかは、取り込んでから比べる（取り込めなければ手元の追跡 ref と比べ、入っていなければ push を試みる）
  if (remote) await fetchBase(repo).catch(() => undefined);
  const local = await localTip(repo, repo.baseBranch);
  const decision = decideResume({
    ticket: ticket.id,
    baseBranch: repo.baseBranch,
    commit: record.commit,
    remote,
    onLocalBase: local ? await isAncestor(repo, record.commit, local) : undefined,
    onRemoteBase: remote ? await isAncestor(repo, record.commit, baseRefName(repo)) : undefined,
  });
  if (decision.kind === "stop")
    throw new OperationError("REJECTED", decision.message, decision.detail);
  const finished = await finishMerge(ctx, ticket, record, {
    push: decision.push,
    deleteBranch,
    warnings,
  });
  return {
    view: {
      ticket: ticket.id,
      base: repo.baseBranch,
      commit: record.commit,
      head: record.head,
      gate: null,
      overridden: record.overridden ?? [],
      approved_by: record.approved_by ?? null,
      resumed: true,
      ...finished,
    },
    warnings,
  };
}

/** dg merge のヘルプのうち、PR を使わない形の部分 */
const MERGE_LOCAL_HELP =
  "When config's review.mode is local (no pull request is used), it merges the ticket's work branch into the ticket's base branch (base of dg ticket show; config's git.base_branch for a ticket with none recorded) on this machine, as one squash commit (at the gate, mergeable is judged on this machine, and sha is the latest commit of the work branch, the remote tip when the code has a remote). When the gate ran a verification of the merge scene here and it passed, that run is recorded on the ticket in verify_runs (its name, command, commit, and seconds), also when the gate then fails because base moved on while the verification ran (see dg ticket show --help). This is the right way for an agent to merge on such a board; do not merge the work branch with git. After the gate passes, the decide value of the Workflow's review → done boundary judges the call as when review.mode is pr (dg workflow show gives its value; see dg ticket move --help for the values; the boundary's requires are not judged here, because the merge makes the fact and reconcile moves the ticket): when it asks for a person's approval, an agent merges after a person approved the merge, with --approved-by, and without it the call returns TRANSITION_REJECTED and merges nothing. An agent merges without asking only with --auto, in a flow that a person started with --auto, when the value is ask_unless_auto (the approver recorded is the agent, marked auto; --auto on any other value is rejected), or, with neither flag, when the value is anyone or agent_only. A value of human_only rejects an agent, and a person passes a value of agent_only with --override (the reason is in the commit of the record). Merging outside the conditions of the level is a person's decision, fixed in Core (neither the config nor workflow.yaml changes it): it always needs --approved-by, from a person's call too, and --auto does not skip it. Ask a person, and only when approved, pass --approved-by, which lets the merge go ahead with unmet verify, review, fix_rounds, and acceptance (data.overridden gives the ones overridden). " +
  NEVER_OVERRIDDEN_LOCAL +
  ", so they stay GATE_FAILED even with --approved-by. " +
  "The merge is pinned to the commit the gate judged (data.head): dg makes the squash commit from the result of merging that commit into the current tip of base (fetched again just before; the remote's base branch when the code has a remote), with that tip as its only parent, without touching any worktree, and then fast-forwards the local base branch to it (in the worktree that has the base branch checked out, when there is one; uncommitted changes there are kept, and git refuses the fast-forward when they overlap). If base moved on after the judgment so that the commit no longer meets base or mergeable, it returns GATE_FAILED and merges nothing; if the local base branch has commits that the judged tip of base does not have, it returns REJECTED and merges nothing. It is always a squash, for a promote ticket too (config's merge.method and --method apply only when review.mode is pr). The squash commit's subject is the ticket's title and ID unless --message is given, and its body lists the subjects of the squashed commits; its author is the caller's git identity. " +
  "Then it records the merge on the ticket as merged (commit: the squash commit, head: the merged tip of the work branch, at, by, and, when they apply, approved_by, auto, and overridden; shown by dg ticket show), in its own commit of the data, so that who approved the merge and which conditions were overridden stay with the ticket where there is no pull request to comment on. If the record cannot be written, the local base branch is put back and nothing is merged. It does not move the ticket: dg sync moves it to done when the recorded commit is in the base branch (reconcile; a squash leaves the work branch's tip outside base, so the record is what reconcile reads), so run dg sync after it. " +
  "When the code has a remote, it then pushes the base branch to it (not forced; the caller's pre-push hook runs). If the push is refused, it returns GIT_ERROR, the local merge and the record stand, and the work branch is kept: detail says how to go on, and running dg merge <ticket> again after that only pushes the base branch and cleans up, with nothing judged or merged again (data.resumed is true and data.gate is null). Until the base branch is pushed, dg sync does not move the ticket to done. data.pushed is null when the code has no remote. " +
  "Last, when config's merge.delete_branch is true (or --delete-branch is passed), it deletes the worktree and the local and remote work branch (data.removed: worktree, local_branch, remote_branch; null for what was not deleted or did not exist, so do not delete them again). Nothing is deleted when the worktree has uncommitted changes, when it is called from that worktree (call it from the main worktree), or when a branch tip is not the merged commit; the reason and the commands to delete by hand are in warnings. Nothing is deleted either while the work branch is the base of a ticket that is not finished (work stacked on this ticket: dg ticket update --base): data.removed is all null and warnings name those tickets, and the dg sync that moves this ticket to done moves them to this ticket's base (dg sync --help) and then deletes the branch when config's merge.delete_branch is true (when it is false, delete it by hand after that sync with the commands in warnings). The source branch of a promote ticket is deleted only when dg recorded that it created it, as when review.mode is pr (see --delete-branch). A done or abandoned ticket is refused with REJECTED. Changes made outside dg stop it with OUTSIDE_CHANGES before anything is judged";

/**
 * チケットの作業を base にマージする（EX-6・EX-12）。PR を使うかは打つ側が選ばず、config の review.mode から dg が決める：
 * pr なら PR を gh でマージし（pr.ts の mergePr）、local なら作業ブランチを手元で base に squash する（mergeLocal）。
 * 品質ゲートと review → done の境目の decide は、どちらの形も同じもので判定する（advance.ts）。
 * 片方の形でだけ意味のあるオプション（--method は pr、--message は local）をもう片方で渡したら、何も判定せずに使い方の誤りで止める
 * （merge-judge.ts の misplacedMergeOption）。dg の外の変更の検査は形ごとに違うので、自分で扱う（ownsOutsideCheck。
 * PR を使う形は警告にし、使わない形は始めに止める）
 */
export const merge = defineCommand({
  name: "merge",
  positionals: ["ticket"],
  group: "merge",
  summary:
    "Merge a ticket's work into the ticket's base branch, only when it meets the quality gate (dg gate merge <ticket>). The conditions follow the ticket's gate level (a ticket with no gate is high; see dg gate --help). If it does not, it returns GATE_FAILED with the unmet conditions and their reasons, and merges nothing. How it merges follows config's review.mode, so the caller does not choose a command by it, and the output differs with it (data.action, data.pr, data.method, and data.base_updated are there only with a PR; data.base, data.commit, data.head, data.pushed, and data.resumed only without). " +
    MERGE_PR_HELP +
    " " +
    MERGE_LOCAL_HELP,
  input: z.object({
    ticket: ticketRef,
    method: z
      .enum(PR_MERGE_METHODS)
      .optional()
      .describe(
        METHOD_HELP +
          ". Only when config's review.mode is pr: with local the merge is always a squash, and passing it is a usage error",
      ),
    message: z
      .string()
      .min(1)
      .optional()
      .describe(
        "Subject (first line) of the squash commit, written by the repository's convention. When omitted, the ticket's title followed by its ID in parentheses. Only when config's review.mode is local: with pr, gh takes the message from the pull request, and passing it is a usage error",
      ),
    delete_branch: z
      .boolean()
      .optional()
      .describe(
        "Also delete the worktree and the local and remote work branch after the merge. When omitted, config's merge.delete_branch applies (not deleted by default). This flag only adds deletion: when config is true there is no flag to skip it for this one merge (to keep the branch, set config's merge.delete_branch to false). " +
          DELETE_BRANCH_PR_HELP +
          ". When it is local, dg deletes them after the merge is recorded and pushed (see the description of the command)",
      ),
    approved_by: z
      .string()
      .min(1)
      .optional()
      .describe(
        "The person who approved this merge: human (yourself, the user) or a user name. Pass it only when a person approved the merge of this ticket's PR (of its work branch, when config's review.mode is local); an agent's ID is rejected. With it, unmet verify, review, fix_rounds, and acceptance do not stop the merge. Leave it out for a merge made without asking (pass --auto instead)",
      ),
    override: permissionFields.override.describe(
      'A person forces the operation, with the reason: --override "reason". It passes a value of agent_only, but no unmet condition of the quality gate. Only a person can use it (an agent is rejected). The reason is recorded as a comment on the PR, or, when config\'s review.mode is local, in the commit message on the data branch',
    ),
    auto: permissionFields.auto,
  }),
  write: true,
  ownsOutsideCheck: true,
  needs: "store",
  run(ctx, input): Promise<CommandResult<PrAdvanceView | MergeView>> {
    const local = prUnused(ctx.repo);
    const misplaced = misplacedMergeOption(local, input);
    if (misplaced) throw new UsageError(misplaced.message, misplaced.detail);
    return local ? mergeLocal(ctx, input) : mergePr(ctx, input);
  },
});

/** dg merge が PR を使わない形で受ける入力（--method は PR を使う形だけなので、ここには来ない） */
interface LocalMergeInput extends PermissionInput {
  ticket: string;
  message?: string | undefined;
  delete_branch?: boolean | undefined;
}

// 要件 EX-12（PR を使わない形のマージ。人の承認で越える条件は EX-10、判定したコミットへの固定は EX-11 と同じ）・TK-14（マージの記録）
async function mergeLocal(
  ctx: CommandContext,
  input: LocalMergeInput,
): Promise<CommandResult<MergeView>> {
  await stopOnOutsideChanges(ctx, "merge");
  const ticketId = ctx.store.require("ticket", input.ticket).id;
  // ゲート（検証は時間がかかる）を判定する前に、引数の誤りと Status を確かめる（マージした後に引数の誤りで止めない）
  rejectAgentOverride(ctx, input);
  autoOf(ctx, input);
  const what = `merging the work branch of ${ticketId}`;
  // 品質ゲートを越えさせるのは人の承認だけ（--auto の承認者はエージェントなので、ここには入れない）
  const approver = approverOf(ctx, input.approved_by, "the merge");
  const current = ctx.store.require("ticket", ticketId).data;
  if (isTerminal(current.status))
    throw new OperationError(
      "REJECTED",
      `${ticketId} is ${current.status}, and dg merge merges only the work branch of a ticket that is not finished`,
    );
  const deleteBranch = input.delete_branch ?? ctx.config.merge.delete_branch;
  // 記録の済んだマージは、判定もマージもやり直さずに残り（base の push と片付け）だけを行う
  if (current.merged) {
    const resumed = await resumeMerge(ctx, current, current.merged, deleteBranch);
    return ok(resumed.view, undefined, resumed.warnings);
  }
  const passed = await passGate(ctx, ticketId, "merge", approver);
  const { ticket, gate, sha, overridden } = passed;
  // ゲートを満たさないうちは承認を求めない（PR を使う形と同じ順。満たさない条件と進め方を先に返す）
  const granted = requirePermission(ctx, advancePolicy(ctx, ticket, "merge"), input, what);
  // passGate が merge で先端を要求し、ゲートが作業ブランチのないチケットを通さないので、ここで欠けることはない（型を絞るための確認）
  if (sha === null || !ticket.branch)
    throw new Error(`The gate for ${ticketId} judged no commit of a work branch`);
  // マージの向き先はチケットの base（ゲートが判定したのと同じ base）
  const repo = repoOfTicket(ctx, ticket);
  const baseBranch = repo.baseBranch;
  // squash の親にする base を読み直して決め直す（ゲートの判定からここまでに base が進んでいれば止める。merge-judge.ts の decideSquash）
  const squash = await readSquash(repo, sha);
  const localBase = await localTip(repo, baseBranch);
  const requiresBase = gateReads(gateLevelOf(ticket), "merge").base;
  const decision = decideSquash({
    ticket: ticketId,
    baseBranch,
    head: sha,
    requiresBase,
    squash,
    // 統合チケットの先端が base を含まないときだけ、to の側の事実を読む（品質ゲートの base の条件と同じ読み）
    promote:
      requiresBase && squash.kind === "read"
        ? await readPromoteBaseIfBehind(
            repo,
            ticket,
            sha,
            { sha: squash.base, contained: squash.contained },
            squash.tree,
          )
        : undefined,
    localBase:
      localBase !== undefined && squash.kind === "read"
        ? { tip: localBase, behind: await isAncestor(ctx.repo, localBase, squash.base) }
        : undefined,
  });
  if (decision.kind === "stop")
    throw new OperationError(decision.code, decision.message, decision.detail);
  const created = await createSquashCommit(ctx.repo, {
    tree: decision.tree,
    parent: decision.base,
    message: squashMessage(
      ticket,
      await squashedSubjects(ctx.repo, decision.base, sha),
      input.message,
    ),
  });
  if ("reason" in created)
    throw new OperationError(
      "GIT_ERROR",
      `Could not make the squash commit for ${ticketId}, so nothing was merged`,
      created.reason,
    );
  const { commit } = created;
  const advanced = await advanceLocalBase(repo, commit);
  if ("reason" in advanced)
    throw new OperationError(
      "GIT_ERROR",
      `Could not fast-forward local ${baseBranch} to the squash commit of ${ticketId}, so nothing was merged`,
      `${advanced.reason}\nResolve it (for example, commit or put aside the changes in the worktree of ${baseBranch} that the merge would overwrite), then run dg merge ${ticketId} again`,
    );
  const record = mergeRecordOf({
    commit,
    head: sha,
    at: nowIso(ctx),
    by: ctx.actor.id,
    approver: granted.approver,
    auto: granted.auto,
    overridden,
  });
  // マージの記録は、ほかの書き込みとまとめずに、この操作のコミットで残す（承認者と越えた条件を、そのコミットの文にも書く）
  let write: WriteOutcome;
  try {
    const result = await withWrite(
      ctx,
      () => ctx.store.update("ticket", ticketId, { merged: record, updated_at: nowIso(ctx) }),
      {
        message: () =>
          `Record the merge of ${ticketId} into ${baseBranch} at ${commit.slice(0, 8)} (dg merge)${grantedNote(ctx, granted)}${
            overridden.length > 0
              ? `; overrode unmet quality gate conditions: ${overridden.join(", ")}`
              : ""
          }`,
        immediate: true,
      },
    );
    write = result.write;
  } catch (error) {
    // 記録のないマージは、照合が done にできず、次の dg merge も base の条件で止まる。ローカルの base を戻して、やり直せるようにする
    const kept = await restoreLocalBase(repo, commit, advanced);
    const note = kept
      ? `Local ${baseBranch} could not be put back (${kept.reason}), so it still has the squash commit ${commit.slice(0, 8)} with no record on the ticket: tell a person before doing anything else`
      : `Local ${baseBranch} was put back to where it was, so nothing is merged. Resolve the error and run dg merge ${ticketId} again`;
    if (error instanceof OperationError)
      throw new OperationError(
        error.code,
        `${error.message} (the merge of ${ticketId} could not be recorded on the ticket)`,
        [error.detail, note].filter(Boolean).join("\n"),
      );
    throw new OperationError(
      "GIT_ERROR",
      `The merge of ${ticketId} could not be recorded on the ticket`,
      `${errorLine(error)}\n${note}`,
    );
  }
  // 返すのはマージの記録の書き込みなので、verify_runs の書き込み（passGate）の警告はここで足す
  const warnings = [...passed.warnings, ...unreturnedRecordWarnings(passed.recorded, write)];
  const finished = await finishMerge(ctx, ticket, record, {
    push: true,
    deleteBranch,
    warnings,
  });
  const view: MergeView = {
    ticket: ticketId,
    base: baseBranch,
    commit,
    head: sha,
    gate,
    overridden,
    approved_by: granted.approver,
    resumed: false,
    ...finished,
  };
  return ok(view, write, warnings);
}

export const mergeCommands = [merge];
