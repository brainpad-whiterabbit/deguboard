// Ticket の操作（CL-2、ST-1〜ST-3、ST-7〜ST-9、RN-5）。claim と unclaim は ticket-claim.ts で、そこがここの共通の補助を引く
// （循環しないように、ここからは引かず、コマンドの一覧は registry.ts で並べる）

import { prettifyError, z } from "zod";
import { OperationError, UsageError } from "../errors.js";
import { collectBranchFacts, fetchPrCreatedAt, findMergedLeftover } from "../git/facts.js";
import type { BaseRepo } from "../git/repo.js";
import { findBranchWorktree } from "../git/worktree.js";
import { AbortWrite, withWrite } from "../git/write.js";
import { resolveActorRef, sameUser } from "../model/actor.js";
import { STATUSES, isTerminal, statusSchema, type Status } from "../model/common.js";
import { parseId, type TicketId } from "../model/id.js";
import { labelRenameWarnings, normalizeLabelNames } from "../model/labels.js";
import { FINDING_CAUSES, type StepOpener } from "../model/run.js";
import {
  BRANCH_VALUE_FORM,
  GATE_LEVELS,
  PRIORITIES,
  gateLevelOf,
  lowersGate,
  parseAcceptance,
  replaceAcceptance,
  setAcceptance,
  ticketBodyTemplate,
  type AcceptanceItem,
  type Ticket,
} from "../model/ticket.js";
import { PROMOTE_VALUE_FORM, promoteProblem, workHandlingOf } from "../model/promote.js";
import { releasedBasePatch, type BaseSource } from "../model/ticket-base.js";
import type { Condition, FactName } from "../model/workflow.js";
import { unresolvedFindings, type UnresolvedFindings } from "../run/findings.js";
import { dropRunning, peekRunningRuns, readRunningRuns, runAgentByTicket } from "../run/record.js";
import { readReviewFindings, removeReviewList } from "../run/review-list.js";
import type { Doc } from "../storage/documents.js";
import { wouldCreateCycle } from "../storage/integrity.js";
import type { Store } from "../storage/store.js";
import { cyclePath, findPlanCycleCreatedBy } from "../storage/wait-cycle.js";
import type { Facts } from "../workflow/conditions.js";
import { operationPolicy, requiresForTicket, type Operation } from "../workflow/resolve.js";
import { workBranchName } from "./claim-judge.js";
import { chooseIterationForWork } from "./claim-setup.js";
import {
  requireWorkAssignment,
  startIterationForWork,
  workIterationDecision,
} from "./work-iteration.js";
import {
  leftClosedIteration,
  leftClosedIterationWarning,
  WORK_STATUSES,
  workRouteOfMove,
} from "./work-iteration-judge.js";
import {
  BASE_NAME_HELP,
  basePatchValue,
  decideBaseFor,
  repoOfTicket,
  requireBaseName,
} from "./ticket-base.js";
import { defineCommand, ok, type CommandContext } from "./define.js";
import { parseDraftSource } from "./draft-source.js";
import { matchesFilter, resolveLabelFilter, ticketFilterSchema } from "./filters.js";
import { stageFactsOf, stageOf, type Stage } from "./next.js";
import {
  ASSIGN_NOTE,
  grantedNote,
  hasRecord,
  permissionFields,
  recordNote,
  rejectUnjudgedAuto,
  requireOperation,
  requirePermission,
} from "./permission.js";
import {
  dependents,
  nowIso,
  openPlanOf,
  requireOpenEpic,
  sortedDocs,
  ticketRef,
  withBody,
} from "./helpers.js";
import {
  closeOpenedRunUnlessClosed,
  describeClosedRuns,
  findOpenedRun,
  type ClosedOpenedRun,
} from "./run.js";
import { runsClosedByMove } from "./run-close-judge.js";

/**
 * チケットの操作に付随して、操作が開いた Run（claim は実装、reclaim は手直し）を閉じる（RN-6）。書き込みの中で呼び、
 * 実行中の Run があるものだけ閉じる。別の文脈が先に閉じていた Run は閉じずに警告し、操作は止めない。
 * 閉じたことと取り込みの警告は warnings に入れる。実行中の記録はコミットの後に dropClosed で消す
 */
export async function closeRunsWith(
  ctx: CommandContext,
  ticket: Ticket,
  openers: readonly StepOpener[],
  input: { result: "success" | "failure"; error?: string | undefined },
  warnings: string[],
): Promise<ClosedRun[]> {
  const closed: ClosedRun[] = [];
  const running = (await readRunningRuns(ctx.repo)).runs;
  for (const opener of openers) {
    const run = await findOpenedRun(ctx, ticket, opener, running);
    if (!run) continue;
    const result = await closeOpenedRunUnlessClosed(
      ctx,
      run,
      { opener, ...input },
      "this operation",
      warnings,
    );
    if (!result) continue;
    warnings.push(...result.warnings);
    closed.push({ ...result, opener });
  }
  return closed;
}

/** ticket update --pr が実装の Run を閉じるときの PR の作成時刻（RN-6）。チケットに実行中の実装の Run がなければ取らない */
async function prCreatedAtForRun(
  ctx: CommandContext,
  ref: string,
  pr: number,
): Promise<Awaited<ReturnType<typeof fetchPrCreatedAt>> | undefined> {
  const doc = ctx.store.resolve("ticket", ref);
  if (!doc || !(await findOpenedRun(ctx, doc.data, "claim"))) return undefined;
  return fetchPrCreatedAt(ctx.repo, pr);
}

/** 操作に付随して閉じた Run と、それを開いた操作（コミットメッセージの呼び名に使う） */
type ClosedRun = ClosedOpenedRun & { opener: StepOpener };

export async function dropClosed(ctx: CommandContext, closed: readonly ClosedRun[]): Promise<void> {
  for (const c of closed) await dropRunning(ctx.repo, c.run.id);
}

/** 書き込みのコミットメッセージに、付随して閉じた Run を足す（照合のメッセージと同じ形） */
export const withClosedRun = (message: string, closed: readonly ClosedRun[]) =>
  [message, ...describeClosedRuns(closed)].join(". ");

/** 主体の参照。`human` / `agent` は自分（のユーザ）に解く（model/actor.ts） */
const actorRef = z.string().min(1);

/** origin と origin_cause の説明（TK-12）。create・import と update で同じ文を使い、update は外し方だけを足す */
const ORIGIN_HELP =
  "For a ticket that fixes a defect: IDs of the tickets whose change caused the defect (the defect got past their review and was found after the merge; count both wrong behavior and documents that should have been fixed in the same change). Only existing tickets, and not the ticket itself";
const ORIGIN_CAUSE_HELP = `For a ticket that fixes a defect: why the change of the origin tickets caused it. One of ${FINDING_CAUSES.join(", ")}, the same kinds as the cause of a review finding (their meaning is in dg run review-result --help). Use unknown when you cannot tell, instead of guessing. Needs origin: given without origin, it is rejected`;

/**
 * origin_cause は origin（元のチケット）の変更の原因なので、origin がなければ持たせない（TK-12）。
 * 書き込んだ後の値で照らす。update で origin だけを外して origin_cause を残すのも拒む
 */
function requireOriginForCause(origin: readonly string[] | undefined, cause: unknown): void {
  if (cause !== undefined && (origin ?? []).length === 0)
    throw new OperationError(
      "REJECTED",
      "origin_cause needs origin (it is the cause of the origin tickets' change). Give origin with it, or leave origin_cause out (on update, --origin-cause none removes it)",
    );
}

/**
 * origin（元のチケット。TK-12）の参照を ID にする。今あるチケットだけを受け、同じ ID は 1 回にまとめる。
 * self は書き込む相手のチケットで、自分自身を元にするのは拒む（作成と取り込みでは、まだない ID なので store.require が拒む）
 */
function resolveOrigin(store: Store, refs: readonly string[], self?: TicketId): TicketId[] {
  const ids = [...new Set(refs.map((ref) => store.require("ticket", ref).data.id))];
  if (self !== undefined && ids.includes(self))
    throw new OperationError("REJECTED", `origin cannot include the ticket itself (${self})`);
  return ids;
}

/** ラベルの欄の説明に足す、小文字にそろえることと統合済みの名前の扱い（create・import・update で同じ文） */
const MERGED_LABEL_HELP =
  "Names are written in lowercase (UI becomes ui). A name recorded as merged into another label (dg label merge) is written as that label, with a warning";

/** promote_from の説明（統合チケットが何で、claim とマージで何が違うか。create・import で同じ文） */
const PROMOTE_FROM_HELP = `Makes this a promote ticket, which merges a long-lived branch into another (feature/x into main, develop into main): the branch to merge. Give it with promote_to; the two are recorded as promote: { from, to } (${PROMOTE_VALUE_FORM}; dg does not check that they exist). dg ticket claim records from as the ticket's branch and to as its base, and a merge deletes from only when dg created it (see dg ticket claim --help and dg pr merge --help)`;

const ticketAttributes = {
  priority: z.enum(PRIORITIES).optional().describe("Priority"),
  labels: z.array(z.string()).optional().describe(`Labels. ${MERGED_LABEL_HELP}`),
  // 要件 TK-9
  gate: z
    .enum(GATE_LEVELS)
    .optional()
    .describe(
      "Quality gate level. high checks every condition, low skips the review, free checks only that the PR is open and has no conflict. Treated as high when omitted (see dg gate --help)",
    ),
  iteration: z.string().optional().describe("Iteration ID"),
  epic: z.string().optional().describe("Epic ID. Cannot be set on a closed Epic"),
  depends_on: z.array(z.string()).optional().describe("IDs of tickets this one depends on"),
  // 要件 TK-12
  origin: z.array(z.string()).optional().describe(ORIGIN_HELP),
  origin_cause: z.enum(FINDING_CAUSES).optional().describe(ORIGIN_CAUSE_HELP),
  assignee: actorRef
    .optional()
    .describe("Assignee. human for yourself, agent for your own AI, otherwise the ID as-is"),
};

/**
 * 本文の値。空か空白だけの本文は書けば黙って本文が消えるので、create・import・update のどの入口でも拒む
 * （入口ごとに検査を足すと抜けるので、ここに 1 つだけ置く）。省く（undefined）のは別の扱い
 */
const bodyText = z.string().refine((s) => s.trim() !== "", {
  message:
    "body is empty or only spaces. Write the Markdown text, or leave body out (create and import then build it from summary and acceptance; update keeps the current body)",
});

/** 受け入れ条件の項目。1 項目 1 行の自由文（CLI はカンマで割らない） */
const acceptanceItems = z
  .array(
    z
      .string()
      .min(1)
      .regex(/^[^\r\n]+$/, "Write each item on one line"),
  )
  .meta({ freeText: true });

const createInput = z.object({
  title: z.string().min(1).describe("Title"),
  summary: z.string().optional().describe("Summary. Goes into the body template"),
  acceptance: acceptanceItems
    .optional()
    .describe(
      "Acceptance criteria. Each item goes into the body template's checklist, one per line. Not used when body is given",
    ),
  body: bodyText
    .optional()
    .describe(
      "Full body (Markdown). Takes precedence over summary and acceptance. Empty or blank text is rejected",
    ),
  created_by: actorRef
    .optional()
    .describe(
      "Creator. Defaults to the acting actor. When an agent creates tickets on a person's instruction or approval, use human (the user themselves)",
    ),
  // 要件 TK-16
  promote_from: z.string().min(1).optional().describe(PROMOTE_FROM_HELP),
  promote_to: z
    .string()
    .min(1)
    .optional()
    .describe(
      "For a promote ticket: the branch that promote_from is merged into. Needs promote_from",
    ),
  // 要件 TK-15
  base: z
    .string()
    .min(1)
    .optional()
    .describe(
      `Base branch of this ticket, recorded as the ticket's own base (the same as dg ticket update --base; see there): the branch its work branch starts from and is merged into. ${BASE_NAME_HELP}. Cannot be given with promote_from and promote_to`,
    ),
  ...ticketAttributes,
});
type CreateInput = z.output<typeof createInput>;

/**
 * 起票の promote_from・promote_to を、チケットの `promote` にする（TK-16）。どちらもなければ undefined（普通のチケット）。
 * 片方だけ・ブランチ名に使えない値・同じブランチは拒む（値の検査は model/promote.ts の promoteProblem）
 */
function promoteToWrite(input: Pick<CreateInput, "promote_from" | "promote_to">) {
  const { promote_from: from, promote_to: to } = input;
  if (from === undefined && to === undefined) return undefined;
  if (from === undefined || to === undefined)
    throw new UsageError("promote_from and promote_to must be given together");
  const problem = promoteProblem({ from, to });
  if (problem) throw new OperationError("VALIDATION_FAILED", problem, `Give ${PROMOTE_VALUE_FORM}`);
  return { from, to };
}

/**
 * チケットに書くラベル。名前を小文字にそろえ、統合済みの名前は統合先に置き換えて、置き換えたことを warnings に入れる（create・import・update の入口がここだけを通る）。
 * 判定は model/labels.ts の normalizeLabelNames（ticket list --label の読み替えと同じ関数）
 */
function labelsToWrite(store: Store, labels: readonly string[], warnings: string[]): string[] {
  const normalized = normalizeLabelNames(labels, store.labels);
  warnings.push(...labelRenameWarnings(normalized.renamed, "written"));
  return normalized.labels;
}

/** 作成・取り込みで共通の検証。参照先の存在と整合を確かめ、frontmatter の形にする。ラベルの置き換えの警告は warnings に入れる */
function buildTicket(
  ctx: CommandContext,
  input: CreateInput,
  resolveDep: (ref: string) => TicketId,
  warnings: string[],
): Record<string, unknown> {
  const store = ctx.store;
  const epic = input.epic === undefined ? undefined : requireOpenEpic(store, input.epic);
  const iteration =
    input.iteration === undefined ? undefined : requireIteration(store, input.iteration);
  const depends_on = (input.depends_on ?? []).map(resolveDep);
  // 元のチケットは今あるチケットだけ。下書きの仮のキーは受けない（不具合は、もうマージされた変更から出る）
  const origin = resolveOrigin(store, input.origin ?? []);
  requireOriginForCause(origin, input.origin_cause);
  const promote = promoteToWrite(input);
  // 統合チケットの base は promote.to に決まっている（TK-16）。別の値を書かせると、欄と記録が食い違う
  if (promote && input.base !== undefined)
    throw new UsageError("base cannot be given with promote_from and promote_to");
  const base = input.base === undefined ? undefined : requireBaseName(input.base);
  const now = nowIso(ctx);
  return {
    title: input.title,
    status: "todo",
    priority: input.priority ?? "medium",
    labels: labelsToWrite(store, input.labels ?? [], warnings),
    ...(input.gate ? { gate: input.gate } : {}),
    ...(iteration ? { iteration } : {}),
    ...(epic ? { epic } : {}),
    depends_on,
    ...(origin.length > 0 ? { origin } : {}),
    ...(input.origin_cause ? { origin_cause: input.origin_cause } : {}),
    ...(promote ? { promote } : {}),
    ...(base ? { base, base_from: "ticket" satisfies BaseSource } : {}),
    created_by: resolveActorRef(ctx.actor, input.created_by ?? ctx.actor.id),
    ...(input.assignee ? { assignee: resolveActorRef(ctx.actor, input.assignee) } : {}),
    created_at: now,
    updated_at: now,
  };
}

function requireIteration(store: Store, ref: string) {
  const it = store.require("iteration", ref);
  if (it.data.status === "closed")
    throw new OperationError("REJECTED", `Iteration ${it.id} is closed`);
  return it.id;
}

function resolveExistingDep(store: Store) {
  return (ref: string): TicketId => store.require("ticket", ref).data.id;
}

/**
 * depends_on の書き込みが、開いた Plan の after と循環を作るなら拒否する（PL-3）。before は書く前の depends_on。
 * 書く前から循環があったもの（直接の編集で壊れたデータ）は、この書き込みが作ったものではないので拒否しない（lint が指摘する）
 */
function rejectPlanWaitCycle(
  store: Store,
  ticket: TicketId,
  dependsOn: readonly TicketId[],
  before: readonly TicketId[],
): void {
  if (dependsOn.every((id) => before.includes(id))) return;
  const cycle = findPlanCycleCreatedBy(store, ticket, before, dependsOn);
  if (cycle)
    throw new OperationError(
      "REJECTED",
      `depends_on would form a cycle with after in an open Plan: ${cyclePath(cycle, true)}. Remove that depends_on or change the after`,
    );
}

function provisionalMarker(ctx: CommandContext) {
  return async (docs: Doc<Ticket> | Doc<Ticket>[]) => {
    for (const doc of Array.isArray(docs) ? docs : [docs])
      await ctx.store.update("ticket", doc.id, { provisional: true });
  };
}

export const ticketCreate = defineCommand({
  name: "ticket.create",
  positionals: ["title"],
  group: "ticket",
  summary:
    "Create a ticket. Commits and pushes immediately, regardless of commit.mode. The Workflow's governance.create judges it (dg workflow show gives its value; see dg workflow show --help for the values): when the value asks for a person's approval, an agent passes --approved-by after a person instructed or approved filing it, and the approver is recorded in the commit message",
  input: createInput.extend(permissionFields),
  write: true,
  needs: "store",
  async run(ctx, input) {
    const warnings: string[] = [];
    const result = await withWrite(
      ctx,
      async () => {
        // push が拒まれると読み直して呼び直されるので、前の回の警告を残さない
        warnings.length = 0;
        const data = buildTicket(ctx, input, resolveExistingDep(ctx.store), warnings);
        const id = ctx.store.nextId("ticket");
        // 新しいチケットには入ってくる辺がないので、循環は作れない。作成と更新で同じ検査を通すために置く
        rejectPlanWaitCycle(ctx.store, id, data["depends_on"] as TicketId[], []);
        const body = input.body ?? ticketBodyTemplate(input.summary, input.acceptance);
        return ctx.store.create("ticket", { id, ...data }, body);
      },
      {
        message: (doc) => `File ${doc.id}: ${doc.data.title}${recordNote(ctx, input)}`,
        immediate: true,
        cas: true,
        markProvisional: provisionalMarker(ctx),
      },
    );
    return ok(withBody(result.value), result.write, warnings);
  },
});

const draftsSchema = z
  .array(
    createInput.extend({
      key: z.string().optional().describe("Temporary key, used only within the drafts"),
    }),
  )
  .min(1);

/** source（YAML か JSON の本文）から下書きを読み、形を検査する。行末コメントの判定は draft-source.ts */
function draftsFromSource(source: string) {
  const parsed = draftsSchema.safeParse(parseDraftSource(source));
  if (!parsed.success)
    throw new UsageError("The draft has the wrong shape", prettifyError(parsed.error));
  return parsed.data;
}

export const ticketImport = defineCommand({
  name: "ticket.import",
  positionals: ["file"],
  group: "ticket",
  summary:
    "Import an array of drafts in one commit. A draft's key can be referenced from depends_on. The Workflow's governance.create judges it, as for ticket create",
  input: z.object({
    drafts: draftsSchema
      .optional()
      .describe("Array of ticket drafts (cannot be given together with source)"),
    source: z
      .string()
      .meta({ cliSource: true })
      .optional()
      .describe("Draft body (YAML or JSON; use instead of drafts)"),
    ...permissionFields,
  }),
  write: true,
  needs: "store",
  async run(ctx, input) {
    if (input.drafts && input.source !== undefined)
      throw new UsageError("drafts and source cannot be passed together");
    const drafts = input.source !== undefined ? draftsFromSource(input.source) : input.drafts;
    if (!drafts) throw new UsageError("Pass the drafts with either drafts or source");
    const keys = new Set<string>();
    for (const d of drafts) {
      if (d.key && keys.has(d.key))
        throw new OperationError("VALIDATION_FAILED", `Provisional key ${d.key} is duplicated`);
      if (d.key) keys.add(d.key);
    }
    const warnings: string[] = [];
    const result = await withWrite(
      ctx,
      async () => {
        // push が拒まれると読み直して呼び直されるので、前の回の警告を残さない
        warnings.length = 0;
        const store = ctx.store;
        const first = Number(store.nextId("ticket").slice(1));
        const idByKey = new Map<string, TicketId>();
        drafts.forEach((d, i) => {
          if (d.key) idByKey.set(d.key, `t${first + i}`);
        });
        const resolveDep = (ref: string): TicketId => {
          const fromKey = idByKey.get(ref);
          if (fromKey) return fromKey;
          if (parseId(ref, "ticket")) return store.require("ticket", ref).data.id;
          throw new OperationError(
            "NOT_FOUND",
            `Dependency ${ref} is neither a ticket ID nor a draft key`,
          );
        };
        const built = drafts.map((d) => ({
          draft: d,
          data: buildTicket(ctx, d, resolveDep, warnings),
        }));
        // 下書きの中の循環は入れる前に確かめる
        const deps = new Map<string, string[]>();
        built.forEach((b, i) => deps.set(`t${first + i}`, b.data["depends_on"] as string[]));
        for (const [id, ds] of deps) {
          const seen = new Set<string>();
          const queue = [...ds];
          while (queue.length) {
            const cur = queue.shift()!;
            if (cur === id)
              throw new OperationError("VALIDATION_FAILED", `Dependencies form a cycle: ${id}`);
            if (seen.has(cur)) continue;
            seen.add(cur);
            queue.push(
              ...(deps.get(cur) ?? store.tickets.get(cur as TicketId)?.data.depends_on ?? []),
            );
          }
        }
        const docs: Doc<Ticket>[] = [];
        for (const [i, b] of built.entries()) {
          const id: TicketId = `t${first + i}`;
          docs.push(
            await store.create(
              "ticket",
              { id, ...b.data },
              b.draft.body ?? ticketBodyTemplate(b.draft.summary, b.draft.acceptance),
            ),
          );
        }
        return docs;
      },
      {
        message: (docs) =>
          `Import ${docs.length} tickets: ${docs.map((d) => d.id).join(", ")}${recordNote(ctx, input)}`,
        immediate: true,
        cas: true,
        markProvisional: provisionalMarker(ctx),
      },
    );
    return ok(
      result.value.map((d) => d.data),
      result.write,
      // 下書きごとに buildTicket が同じ置き換えの警告を足すので、同じ文は 1 つにまとめる
      [...new Set(warnings)],
    );
  },
});

/**
 * ticket.list の 1 行。deps_done は依存先がすべて done か abandoned か（WF-2）。
 * run_agent はチケットの Run の agent（実行中の Run があればその agent、なければ最後の Run の agent。Run がなければ null。RN-1）
 */
export type TicketRow = Ticket & { deps_done: boolean; run_agent: string | null };

/** ticket.show の出力 */
export type TicketDetail = Ticket & {
  body: string;
  acceptance: AcceptanceItem[];
  dependents: TicketId[];
  deps_done: boolean;
  /** 終わっていない依存先（WF-2。deps_done と同じ判定）。見つからない依存先の status は null */
  pending_deps: { id: TicketId; status: Status | null }[];
  /** 入っている開いた Plan の ID */
  plan: string | null;
  /** 作業ブランチを checkout している worktree の絶対パス。ブランチがない・worktree がないときは null（UI-4） */
  worktree: string | null;
  /** 作業の段階（EX-3。dg next と同じ求め方。作業ブランチは取り込まずに読む） */
  stage: Stage;
  /**
   * 作業ブランチの見直しの片付いていない指摘（RN-11。データのブランチの一覧から読むので、引き継いだ別のマシンでも出る）。
   * 見直しの一覧がなければ null
   */
  review_findings: UnresolvedFindings | null;
};

/** `ticket show` のヘルプに出す verify_runs（TK-18）の意味と、測れないもの。何を記録するかは gate-check.ts の judgeVerify と mergedVerifyRuns */
const VERIFY_RUNS_HELP =
  "verify_runs, when the ticket has it, lists the verifications that dg pr ready, dg pr merge, dg ready, or dg merge actually ran at the ready or merge scene and that passed, the last such run of each verification name: scene (the scene it ran at), name (the name under config's verify), command (the command that name held when it ran, as its words), commit (the commit it verified), seconds (how long that one run of the command took, as a whole number), and at (when it ended). It is recorded on the ticket in the data, so it shows on other machines too, and the next such run of the same name replaces it; it stays when the work is started over (commit says which commit it measured). A run that failed, a result reused for the same commit and command, and anything dg gate runs itself (dg gate does not write ticket data) leave it unchanged, so a ticket whose verification ran only under dg gate has none; the results that dg gate remembers stay on the machine that ran them, in deguboard-local. Read command, not name, to know what a record stands for: a name can be pointed at another command later, and a record of one command says nothing about another (a narrower check that passed is not the whole check). Seconds of a command that chooses its tests from the changed files cannot be compared between tickets or Iterations. The value does not separate what else changes it: the machine that ran the command, and the load of other commands running at the same time on that machine. Compare it with those in mind. It is one run, where check_seconds of dg metrics show adds up every run of every check during a Run, so that value also grows with how many times checks were run";

export const ticketList = defineCommand({
  name: "ticket.list",
  group: "ticket",
  summary:
    "List tickets in number order. Each row adds whether its dependencies are finished (deps_done, same as ticket show) and the agent of its Run (run_agent: the agent of the running Run, or else of the last Run). abandoned tickets are listed with include_abandoned or a status filter. A row has verify_runs when the quality gate recorded any: for each verification name, the scene, command, commit, seconds, and time of its last run that passed (what it means and what it cannot tell apart are in dg ticket show --help)",
  input: ticketFilterSchema,
  write: false,
  needs: "store",
  async run(ctx, input) {
    const resolved = resolveLabelFilter(input, ctx.store.labels);
    const filter = {
      ...resolved.filter,
      ...(input.assignee ? { assignee: resolveActorRef(ctx.actor, input.assignee) } : {}),
      ...(input.created_by ? { created_by: resolveActorRef(ctx.actor, input.created_by) } : {}),
    };
    const docs = sortedDocs(ctx.store.tickets.values()).filter((d) =>
      matchesFilter(ctx.store, d.data, filter),
    );
    // run_agent は実行中の Run（このマシンの deguboard-local/runs/）と runs/ の集計から 1 回で引く
    const running = docs.length > 0 ? await peekRunningRuns(ctx.repo) : [];
    const agents = runAgentByTicket(
      running,
      [...ctx.store.runs.values()].map((r) => r.data),
    );
    // deps_done は絞り込む前の全チケットから求める（絞り込みに合わない依存先も見る。WF-2）
    return ok(
      docs.map((d): TicketRow => ({
        ...d.data,
        deps_done: ctx.store.depsDone(d.data),
        run_agent: agents.get(d.data.id) ?? null,
      })),
      undefined,
      resolved.warnings,
    );
  },
});

export const ticketShow = defineCommand({
  name: "ticket.show",
  positionals: ["ticket"],
  group: "ticket",
  summary:
    "Show a ticket's attributes and body, its acceptance items (acceptance), dependents (dependents), whether its dependencies are finished (deps_done) and the unfinished ones (pending_deps), the open Plan it is in (plan), the worktree path of its work branch (worktree; null if none), its work stage (stage; derived the same way as dg next), and the review findings of the work branch that are still open (review_findings; null if no review list was recorded): the time of the latest review (at), its findings one per line (latest; null if it gave only counts), those handed to the fix (handed), and the light findings not handed to the fix (unfixed_light, what dg pr ready adds to the PR body). They are read from the review list on the data branch (see dg run review-result --help), so they also show on another machine that took the ticket over. " +
    VERIFY_RUNS_HELP,
  input: z.object({ ticket: ticketRef }),
  write: false,
  needs: "store",
  async run(ctx, input) {
    const doc = ctx.store.require("ticket", input.ticket);
    return ok<TicketDetail>({
      ...withBody(doc),
      acceptance: parseAcceptance(doc.body) ?? [],
      dependents: dependents(ctx.store, doc.data.id),
      deps_done: ctx.store.depsDone(doc.data),
      pending_deps: ctx.store.pendingDeps(doc.data).map((id) => ({
        id,
        status: ctx.store.tickets.get(id)?.data.status ?? null,
      })),
      plan: openPlanOf(ctx.store, doc.data.id)?.id ?? null,
      worktree: doc.data.branch ? await findBranchWorktree(ctx.repo, doc.data.branch) : null,
      stage: stageOf(await stageFactsOf(ctx, doc.data)),
      review_findings: unresolvedFindings(
        (await readReviewFindings(ctx.repo, doc.data.id))?.rounds ?? [],
        doc.data.branch_at,
        ctx.config.review.heavy_categories,
      ),
    });
  },
});

/** `--branch` の説明に足す、名前の形と値に使える文字の案内（claim と update で同じ文） */
export const BRANCH_NAME_HELP = `The name is recorded as <id>-<value> (t12-fix-login): give short English words as the value, ${BRANCH_VALUE_FORM}. A value that already starts with this ticket's ID and a hyphen, or that is only this ticket's ID (t12), is used as is. A value that starts with another ticket's ID is rejected`;

export const ticketUpdate = defineCommand({
  name: "ticket.update",
  positionals: ["ticket"],
  group: "ticket",
  summary:
    "Edit a ticket's attributes and body. Change status with ticket.move. Recording a pr closes the implementation Run running on this machine with success, and sets finished_at to the PR's creation time (now, if gh cannot provide it). Lowering the quality gate level (high → low → free) is fixed in Core to a person: an agent's call is rejected with TRANSITION_REJECTED, and workflow.yaml cannot change that (raising it is open to anyone). Changing or removing the assignee of a ticket assigned to another user is judged by the Workflow's governance.reassign (dg workflow show gives its value; see dg workflow show --help for the values): an agent passes --approved-by after a person approved it, and the approver is recorded in the commit message. Changing the iteration or epic is putting the ticket into or out of it: " +
    ASSIGN_NOTE,
  input: z.object({
    ticket: ticketRef,
    title: z.string().min(1).optional().describe("Title"),
    body: bodyText.optional().describe("Replace the whole body. Empty or blank text is rejected"),
    acceptance: acceptanceItems
      .optional()
      .describe(
        "Acceptance items. Replaces only the ## Acceptance criteria (or ## 受け入れ条件) section, and keeps the check marks of items with the same text. Appends the section at the end if there is none. Cannot be given together with body",
      ),
    expected_body: z
      .string()
      .optional()
      .describe(
        "The body as it was when read. If it differs from the current body (another write happened after reading), nothing is written and the result is REJECTED. The screen sends this when saving an edit of the title and body",
      ),
    ...ticketAttributes,
    labels: z
      .array(z.string())
      .optional()
      .describe(
        `Labels. Replaces the whole list (specify all of them, including existing ones). ${MERGED_LABEL_HELP}`,
      ),
    depends_on: z
      .array(z.string())
      .optional()
      .describe(
        "IDs of tickets this one depends on. Replaces the whole list (specify all of them, including existing ones)",
      ),
    // 要件 TK-12
    origin: z
      .array(z.string())
      .optional()
      .describe(
        `${ORIGIN_HELP}. Replaces the whole list (specify all of them, including existing ones); an empty list removes it (on the CLI, --origin ""), and origin_cause must be removed with it`,
      ),
    origin_cause: z.enum(FINDING_CAUSES).nullable().optional().describe(ORIGIN_CAUSE_HELP),
    // 要件 TK-9
    gate: z
      .enum(GATE_LEVELS)
      .nullable()
      .optional()
      .describe(
        "Quality gate level: high, low, or free. Removing it returns to high (see dg gate --help). Only a person can lower it",
      ),
    iteration: z
      .string()
      .nullable()
      .optional()
      .describe(
        "Iteration ID. A closed Iteration is rejected, and so is an Iteration that is not active for a ticket in progress or in review: a ticket at work must be in the active Iteration, and --override does not pass this",
      ),
    epic: z.string().nullable().optional().describe("Epic ID"),
    pr: z
      .number()
      .int()
      .positive()
      .nullable()
      .optional()
      .describe(
        "PR number. When recorded, closes the running implementation Run with success (finished_at is the PR's creation time). Removing or changing it removes lines (the changed lines of the previous PR)",
      ),
    branch: z
      .string()
      .min(1)
      .nullable()
      .optional()
      .describe(
        `Work branch name. ${BRANCH_NAME_HELP}. Removing it makes this a task with no PR, which is left out of reconciliation. Names in use, and names whose tip is still a true ancestor of base, are rejected (BRANCH_IN_USE). Rejected for a promote ticket, whose branch is its promote.from`,
      ),
    // 要件 TK-15
    base: z
      .string()
      .min(1)
      .nullable()
      .optional()
      .describe(
        `Base branch of this ticket: the branch its work branch starts from and is merged into. It is the ticket's own base, which comes before every other source when dg ticket claim records the base (see dg ticket claim --help). ${BASE_NAME_HELP}. It can be the work branch of a ticket this one builds on (stacked work): claim then cuts the work branch from that branch, and once that ticket is done, dg sync rewrites this base to that ticket's base, points the PR there, and merges it into the work branch (see dg sync --help). Removing it (none) drops the ticket's own base: a ticket in progress or in review then records the base that the other sources give now (the bases written on its Epic and Iteration, then git.base_branch; the feature mode gives no feature branch here), and any other ticket has none until it is claimed. Rejected for a promote ticket, whose base is its promote.to`,
      ),
    assignee: actorRef
      .nullable()
      .optional()
      .describe("Assignee. human for yourself, agent for your own AI. The creator is not changed"),
    ...permissionFields,
  }),
  write: true,
  needs: "store",
  async run(ctx, input) {
    const warnings: string[] = [];
    // PR の作成時刻は gh で取る（待ちが長くなりうる）ので、書き込みのロックの外で先に取る。閉じる実装の Run があるときだけ取る
    const prCreated =
      typeof input.pr === "number"
        ? await prCreatedAtForRun(ctx, input.ticket, input.pr)
        : undefined;
    const result = await withWrite(
      ctx,
      async () => {
        const store = ctx.store;
        const doc = store.require("ticket", input.ticket);
        const t = doc.data;
        if (input.body !== undefined && input.acceptance !== undefined) {
          throw new UsageError("body and acceptance cannot be given together");
        }
        // 統合チケットの branch と base は promote が決める（TK-16）。別の値を書かせると、欄と記録が食い違う
        const { promote } = workHandlingOf(t);
        if (promote && (input.branch !== undefined || input.base !== undefined))
          throw new OperationError(
            "REJECTED",
            `${t.id} is a promote ticket (${promote.from} into ${promote.to}): its branch is ${promote.from} and its base is ${promote.to}, recorded by dg ticket claim, so branch and base cannot be changed`,
          );
        // 画面は編集を始めたときの本文を expected_body で送る。読んだ後に本文が変わっていれば、上書きせずに拒否する（書き込みのロックの中で照らす）
        if (input.expected_body !== undefined && input.expected_body !== doc.body) {
          throw new OperationError(
            "REJECTED",
            `The body of ${doc.id} changed after it was read. Nothing was written. Read it again, then apply the change again`,
          );
        }
        const body =
          input.acceptance === undefined
            ? input.body
            : replaceAcceptance(doc.body, input.acceptance);
        const patch: Record<string, unknown> = { updated_at: nowIso(ctx) };
        // 権限を判定した操作があったか。なければ --auto が効く場面はないので、下で拒否する
        let judged = false;
        const judge = (op: Omit<Operation, "command">, what: string) => {
          judged = true;
          requireOperation(ctx, { command: "ticket.update", ...op }, input, what);
        };
        if (input.title !== undefined) patch["title"] = input.title;
        if (input.priority !== undefined) patch["priority"] = input.priority;
        // 呼び直されても重ならないよう、ラベルの警告はこの回の値として返す
        const labelWarnings: string[] = [];
        if (input.labels !== undefined)
          patch["labels"] = labelsToWrite(store, input.labels, labelWarnings);
        if (input.gate !== undefined) {
          // 段を下げると判定する条件が減るので、Core の固定で人に限る（WF-7）。上げるのと同じ段は誰でもできる
          const before = gateLevelOf(t);
          const after = gateLevelOf({ gate: input.gate ?? undefined });
          if (lowersGate(before, after))
            judge(
              { fixed: "lower_gate" },
              `lowering the quality gate level of ${t.id} from ${before} to ${after}`,
            );
          patch["gate"] = input.gate ?? undefined;
        }
        if (input.pr !== undefined) patch["pr"] = input.pr ?? undefined;
        // 行数は記録した PR のもの。PR を消す・別の番号に変えるときは残さない（MT-6）
        if (input.pr !== undefined && (input.pr ?? undefined) !== t.pr) patch["lines"] = undefined;
        // 記録済みの名前と同じ値は、前の形の名前（`feat/x` など）でもそのまま通す（何も変えない）。
        // それ以外の値は `<id>-<値>` に組み立ててから比べ、使えるかも組み立てた後の名前で確かめる（ST-3）
        const branch =
          input.branch === undefined || input.branch === null || input.branch === t.branch
            ? input.branch
            : workBranchName(t.id, input.branch);
        const branchChanged = branch !== undefined && branch !== (t.branch ?? null);
        if (branchChanged) {
          patch["branch"] = branch ?? undefined;
          patch["branch_at"] = branch === null ? undefined : patch["updated_at"];
          // 付け替えたブランチの起点は分からないので、前のブランチの起点を残さない（照合は祖先かだけで判定する。ST-4）
          patch["branch_base"] = undefined;
          // dg merge の記録は前のブランチのマージのもの。残すと、付け替えたブランチを照合がマージ済みにする（TK-14）
          patch["merged"] = undefined;
        }
        if (input.assignee !== undefined) {
          const next =
            input.assignee === null ? undefined : resolveActorRef(ctx.actor, input.assignee);
          // ほかのユーザの担当を替える・外すのは、カンバンの管理の操作（governance.reassign）。
          // 自分（同じユーザの人と AI）の担当と、担当のないチケットは誰でも替えられる
          if (t.assignee && !sameUser(t.assignee, ctx.actor.id) && next !== t.assignee)
            judge({ governs: "reassign" }, `changing the assignee of ${t.id} from ${t.assignee}`);
          patch["assignee"] = next;
          patch["claimed_by"] = undefined;
        }
        // Epic・Iteration への出し入れは流れの割り当ての段階の操作（flow.assign。epic add・iteration add と同じ）。
        // 今と同じ値は出し入れでないので判定しない
        if (input.epic !== undefined) {
          const epic = input.epic === null ? undefined : requireOpenEpic(store, input.epic);
          if (epic !== t.epic) judge({ stage: "assign" }, `moving ${t.id} into or out of an Epic`);
          patch["epic"] = epic;
        }
        if (input.iteration !== undefined) {
          const iteration =
            input.iteration === null ? undefined : requireIteration(store, input.iteration);
          if (iteration !== t.iteration)
            judge({ stage: "assign" }, `moving ${t.id} into or out of an Iteration`);
          // 作業中のチケットは active でない Iteration に入れない（IT-4。iteration add と同じ）。外すのは規則の外
          if (iteration) requireWorkAssignment(ctx, t, store.require("iteration", iteration).data);
          patch["iteration"] = iteration;
        }
        // base の指定（TK-15）。Epic・Iteration を重ねた後に置く：指定を外した作業中のチケットは、
        // この操作で書く値で決め直す（作業中のチケットは base の記録を持ち続ける）
        if (input.base !== undefined) {
          const designated = basePatchValue(input.base);
          const decided =
            designated !== undefined || WORK_STATUSES.includes(t.status)
              ? decideBaseFor(
                  store,
                  store.config,
                  {
                    epic: "epic" in patch ? (patch["epic"] as Ticket["epic"]) : t.epic,
                    iteration:
                      "iteration" in patch
                        ? (patch["iteration"] as Ticket["iteration"])
                        : t.iteration,
                  },
                  designated,
                )
              : undefined;
          patch["base"] = decided?.base;
          patch["base_from"] = decided?.from;
        }
        // 付け替えるブランチ名が使えるかは、この操作で書く base で確かめる（照合が比べるのと同じ base）
        if (branchChanged && branch)
          await requireBranchAvailable(
            ctx,
            t.id,
            branch,
            repoOfTicket(ctx, {
              base: "base" in patch ? (patch["base"] as Ticket["base"]) : t.base,
            }),
          );
        if (input.depends_on !== undefined) {
          const ids = input.depends_on.map((ref) => store.require("ticket", ref).data.id);
          if (ids.includes(t.id) || wouldCreateCycle(store, t.id, ids)) {
            throw new OperationError("REJECTED", "This would create a dependency cycle");
          }
          rejectPlanWaitCycle(store, t.id, ids, t.depends_on);
          patch["depends_on"] = ids;
        }
        if (input.origin !== undefined) {
          const origin = resolveOrigin(store, input.origin, t.id);
          patch["origin"] = origin.length > 0 ? origin : undefined;
        }
        if (input.origin_cause !== undefined)
          patch["origin_cause"] = input.origin_cause ?? undefined;
        // 組は、どちらかを書き込むときだけ照らす（ほかの項目だけを直す update は、前からの値を咎めない）
        if (input.origin !== undefined || input.origin_cause !== undefined)
          requireOriginForCause(
            input.origin === undefined ? t.origin : (patch["origin"] as string[] | undefined),
            input.origin_cause === undefined ? t.origin_cause : patch["origin_cause"],
          );
        if (!judged) rejectUnjudgedAuto(ctx, input, `this update of ${t.id}`);
        // PR を記録したら実装は終わっている。実行中の実装の Run を PR の作成時刻で閉じる（RN-6）。
        // 検査がすべて通った後に閉じる（拒否される更新で Run だけ閉じない）
        const closed: ClosedRun[] = [];
        const running =
          typeof input.pr === "number" ? await findOpenedRun(ctx, t, "claim") : undefined;
        if (running && typeof input.pr === "number") {
          const created = prCreated ?? {
            reason: `Implementation Run ${running.id} started after the PR's creation time was taken`,
          };
          // PR より後に開き直した Run（PR の後の作業は fix の Run にする）は、PR の作成時刻では終わっていない
          const reason =
            created.createdAt === undefined
              ? created.reason
              : created.createdAt < running.data.started_at
                ? `PR #${input.pr} was created before Run ${running.id} started`
                : undefined;
          const result = await closeOpenedRunUnlessClosed(
            ctx,
            running,
            {
              opener: "claim",
              result: "success",
              finishedAt: reason ? undefined : created.createdAt,
            },
            "this operation",
            warnings,
          );
          if (result) {
            if (reason)
              warnings.push(
                `${reason}, so the finished_at of the implementation Run is set to the current time`,
              );
            warnings.push(...result.warnings);
            closed.push({ ...result, opener: "claim" });
          }
        }
        return { doc: await store.update("ticket", t.id, patch, body), closed, labelWarnings };
      },
      {
        message: ({ doc, closed }) =>
          withClosedRun(`Update ${doc.id}: ${doc.data.title}${recordNote(ctx, input)}`, closed),
        // 承認者と強制の理由はこの操作のコミットに残す（ticket move と同じ）
        immediate: hasRecord(input),
      },
    );
    await dropClosed(ctx, result.value.closed);
    return ok(withBody(result.value.doc), result.write, [
      ...result.value.labelWarnings,
      ...warnings,
    ]);
  },
});

export const ticketCheck = defineCommand({
  name: "ticket.check",
  positionals: ["ticket", "items"],
  group: "ticket",
  summary:
    "Mark acceptance items as done. Specify items by number; use all for every item, and undo to remove the mark. The numbers are the index in ticket show's acceptance",
  input: z.object({
    ticket: ticketRef,
    items: z
      .array(z.number().int().positive())
      .optional()
      .describe("Item numbers (starting at 1). The index in ticket show's acceptance"),
    all: z.boolean().optional().describe("Apply to all items"),
    undo: z.boolean().optional().describe("Remove the mark and return to not done"),
    expected_body: z
      .string()
      .optional()
      .describe(
        "The body as it was when read. If it differs from the current body (another write happened after reading), nothing is written and the result is REJECTED. The screen uses this to check and uncheck items",
      ),
  }),
  write: true,
  needs: "store",
  async run(ctx, input) {
    // CLI は可変長の位置引数を省くと [] を渡すので、番号の有無はここで見る
    const numbers = [...new Set(input.items ?? [])].sort((a, b) => a - b);
    if (input.all && numbers.length > 0)
      throw new UsageError("all and item numbers cannot be given together");
    if (!input.all && numbers.length === 0) throw new UsageError("Give item numbers or all");
    const checked = !input.undo;
    const result = await withWrite(
      ctx,
      async () => {
        const doc = ctx.store.require("ticket", input.ticket);
        if (input.expected_body !== undefined && input.expected_body !== doc.body) {
          throw new OperationError(
            "REJECTED",
            `The body of ${doc.id} changed after it was read. Read it again, then check the items again`,
          );
        }
        const items = parseAcceptance(doc.body);
        if (items === undefined)
          throw new OperationError(
            "NOT_FOUND",
            `The body of ${doc.id} has no ## Acceptance criteria (or ## 受け入れ条件) section`,
          );
        if (items.length === 0)
          throw new OperationError(
            "NOT_FOUND",
            `${doc.id} has no items in its acceptance criteria`,
          );
        const missing = numbers.filter((n) => n > items.length);
        if (missing.length > 0) {
          throw new OperationError(
            "NOT_FOUND",
            `${doc.id} has no acceptance criteria items numbered ${missing.join(", ")} (1 to ${items.length})`,
          );
        }
        const targets = input.all ? items.map((i) => i.index) : numbers;
        return ctx.store.update(
          "ticket",
          doc.id,
          { updated_at: nowIso(ctx) },
          setAcceptance(doc.body, targets, checked),
        );
      },
      {
        message: (doc) =>
          `${checked ? "Check" : "Uncheck"} ${input.all ? "all acceptance criteria" : `items ${numbers.join(", ")}`} of ${doc.id}`,
      },
    );
    const doc = result.value;
    return ok({ ...withBody(doc), acceptance: parseAcceptance(doc.body) ?? [] }, result.write);
  },
});

/** 越える条件（requires）の判定に要る事実を集める。Git の事実は requires に出てくるときだけ取る（dg ready も使う。ready.ts） */
export async function factsFor(
  ctx: CommandContext,
  doc: Doc<Ticket>,
  requires: readonly Condition[],
): Promise<Facts> {
  const facts: Facts = { deps_done: ctx.store.depsDone(doc.data) };
  const gitFacts = requires
    .map((c) => c.replace(/^!/, "") as FactName)
    .filter((f) => f !== "deps_done");
  if (gitFacts.length > 0 && doc.data.branch) {
    const needPr = gitFacts.some((f) => f.startsWith("pr_"));
    const collected = await collectBranchFacts(repoOfTicket(ctx, doc.data), doc.data.branch, {
      pr: doc.data.pr,
      needPr,
      status: doc.data.status,
      since: doc.data.branch_at ?? doc.data.created_at,
      start: doc.data.branch_base,
      merged: doc.data.merged?.commit,
    });
    Object.assign(facts, collected.facts);
  }
  return facts;
}

/**
 * ブランチ名の使い回しを拒否する（ST-3）。終わっていない別のチケットが同じ名前を記録しているか、
 * 前の作業でマージ済みのブランチが同じ名前で残っていれば BRANCH_IN_USE。残ったブランチは照合が branch_merged で
 * done にし、PR を見ない照合では claim の時刻で外せないので、記録する前に止める。
 * マージ済みかは、チケットが使う base（baseRepo。照合が比べるのと同じ base）で確かめる。
 * leftoverChecked が偽（統合チケット。model/promote.ts の checksLeftover）なら、残ったブランチは確かめない：
 * 長く続くブランチは、前の統合で base に入ったままでよい
 */
export async function requireBranchAvailable(
  ctx: CommandContext,
  ticketId: string,
  branch: string,
  baseRepo: BaseRepo,
  leftoverChecked = true,
): Promise<void> {
  const other = [...ctx.store.tickets.values()].find(
    (d) => d.id !== ticketId && d.data.branch === branch && !isTerminal(d.data.status),
  );
  if (other) {
    throw new OperationError(
      "BRANCH_IN_USE",
      `Branch ${branch} is in use by ${other.id} (${other.data.status}). Give a different name`,
    );
  }
  if (!leftoverChecked) return;
  const leftover = await findMergedLeftover(baseRepo, branch);
  if (leftover) {
    throw new OperationError(
      "BRANCH_IN_USE",
      `The tip of branch ${leftover} is an ancestor of the ticket's base ${baseRepo.baseBranch} (merged in earlier work, or cut from an old base), so reconcile would mark it done. Give a different name, or delete the old branch or bring it up to base, then try again`,
    );
  }
}

/** 遷移に伴う担当者とブランチの扱い（ST-8）。旧名の claimed_by も消す */
function transitionSideEffects(to: Status, ticket: Ticket): Record<string, unknown> {
  // todo に戻すと前の作業の PR も外す（次の claim を手直しに見せない。ST-7）。abandoned は PR の記録を残す。
  // claim が決まりから記録した base も消し、次の claim が決め直す（チケットの指定は残す。TK-15）。abandoned は作業の記録として残す
  if (to === "todo")
    return {
      assignee: undefined,
      claimed_by: undefined,
      branch: undefined,
      branch_at: undefined,
      branch_base: undefined,
      ...releasedBasePatch(ticket),
      merged: undefined,
      pr: undefined,
      lines: undefined,
    };
  if (to === "abandoned")
    return {
      assignee: undefined,
      claimed_by: undefined,
      branch: undefined,
      branch_at: undefined,
      branch_base: undefined,
      merged: undefined,
    };
  return {};
}

/**
 * ticket move の排他でない書き込みの中（取り込みと索引の読み直しの後）で、planned の Iteration の開始が要ると分かったときに抜けるための印。
 * 何も書く前に投げ、外で排他の書き込み（即座に push し、拒否されたら判定からやり直す）に回す
 */
class ExclusiveWriteNeeded extends AbortWrite {}

// 要件 RN-6（状態の移動で、この機械で動いている Run を閉じる）
export const ticketMove = defineCommand({
  name: "ticket.move",
  positionals: ["ticket", "status"],
  group: "ticket",
  summary:
    "Change the Status. The Workflow (dg workflow show) judges the move: a move forward by the boundaries it crosses (every boundary in between when it skips one; the stricter value applies, and the requires of all of them must be met), a move to abandoned by exceptions.abandon, a move back from done or abandoned by exceptions.reopen, and any other move back by exceptions.back. By the value, an agent goes ahead, needs a person's approval (--approved-by), or is rejected (human_only); a person goes ahead, except for agent_only, which needs --override. A move forward whose requires are not met is rejected, and only a person can pass it with --override. The requires on branch and PR facts (branch_* and pr_*) do not apply to a ticket started with no branch (claim --without-branch; in_progress or review), so work with no PR reaches done by the decide value alone. A rejected move returns TRANSITION_REJECTED, and so does a move to the same Status. A ticket in progress or in review must be in the active Iteration, which is fixed in Core (workflow.yaml cannot change it, and --override does not pass it; a ticket with no Iteration is not judged): a move from todo to in_progress or review starts the ticket's planned Iteration when no other Iteration is active, as claim does (pushed at once), and is rejected (REJECTED) when another is active or the ticket's Iteration is closed; a move back from done or abandoned to in_progress or review is rejected unless the ticket's Iteration is active. The message gives the ways out (move the ticket into the active Iteration, or close the active one), which a person chooses. If lint.require_iteration is true, a move from todo to in_progress or review of a ticket with no Iteration first adds it to an Iteration chosen as claim does (the active one, or else the only planned one, which it starts; see dg ticket claim --help), pushed at once; if there is no target, or there is no active one and several are planned, the move goes ahead without an Iteration and the warnings say to ask a person. A move to todo of a ticket whose Iteration is closed takes the ticket out of that Iteration (a closed Iteration keeps only done and abandoned tickets, as iteration close leaves them), and the warnings say how to add it to another Iteration. Closes Runs running on this machine: abandoned closes implementation and fix Runs with failure; review and done for a ticket with no branch, and done with no PR, close the implementation Run with success. A move to todo, done, or abandoned also deletes the ticket's review list on the data branch (reviews/<ticket>.yaml; see dg run review-result --help)",
  input: z.object({
    ticket: ticketRef,
    status: statusSchema.describe(`Next Status (${STATUSES.join(" / ")})`),
    ...permissionFields,
  }),
  write: true,
  needs: "store",
  async run(ctx, input) {
    const warnings: string[] = [];
    // 着手で planned の Iteration を開始する移動は、active を 1 つに保つ排他なので、iteration start と同じく即座に push し、
    // 拒否されたら判定からやり直す（exclusive）。書き込みのオプションは書き込みの前に決めるので、今の索引で見込みを立てる。
    // 見込みが外れて、取り込んだ後に開始が要るとわかったとき（ほかの active が別のマシンで閉じられていたなど）は、排他でない
    // 書き込みのまま開始しない：push が拒否されても判定し直さず、push.mode manual では送りもしないので、active が 2 つに
    // なりうる。何も書く前に ExclusiveWriteNeeded で抜け、排他の書き込みでやり直す。
    // todo からの着手で Iteration のないチケットを Iteration に入れる移動も、claim と同じく排他の書き込みにする（CL-3）。
    // 手元の索引では入れ先がなく、取り込んだ後に現れたときも同じく抜けてやり直す
    const ahead = ctx.store.resolve("ticket", input.ticket)?.data;
    const aheadRoute = ahead ? workRouteOfMove(ahead.status, input.status) : undefined;
    const aheadIteration =
      ahead && aheadRoute === "move" ? chooseIterationForWork(ctx, ahead) : ahead?.iteration;
    const startsIteration =
      ahead !== undefined &&
      aheadRoute !== undefined &&
      (aheadIteration !== ahead.iteration ||
        workIterationDecision(ctx, aheadRoute, ahead.id, aheadIteration).kind === "start");
    const write = (exclusive: boolean) =>
      withWrite(ctx, () => mutate(exclusive), {
        message: ({ doc, from, closed, granted }) =>
          withClosedRun(
            `Move ${doc.id} from ${from} to ${doc.data.status}${grantedNote(ctx, granted)}`,
            closed,
          ),
        // 承認者と強制の理由はこの操作のコミットに残す（まとめ待ちにすると、まとめのコミットの文に埋もれる）
        immediate: hasRecord(input) || exclusive,
        cas: exclusive,
      });
    const mutate = async (exclusive: boolean) => {
      // 書き込みのやり直し（cas）ごとに作り直す
      warnings.length = 0;
      const doc = ctx.store.require("ticket", input.ticket);
      const from = doc.data.status;
      if (from === input.status)
        throw new OperationError("REJECTED", `${doc.id} is already ${from}`);
      const crossed = operationPolicy(ctx.store.requireWorkflow().resolved, {
        command: "ticket.move",
        move: { from, to: input.status },
      });
      const policy = { ...crossed, requires: requiresForTicket(crossed.requires, doc.data) };
      const granted = requirePermission(
        ctx,
        policy,
        input,
        `moving ${doc.id} from ${from} to ${input.status}`,
        { facts: await factsFor(ctx, doc, policy.requires) },
      );
      // 作業中のチケットの Iteration は active（IT-4）。Workflow の判定を通った後でも守る Core の固定の規則で、--override でも
      // 越えられない。todo からの着手は claim と同じく、lint.require_iteration が true なら Iteration のないチケットを
      // 入れ先（claim と同じ chooseIterationForWork）に入れ、planned を開始する。done・abandoned からの戻しは入れず、開始しない。
      // 排他でない書き込みで追加か開始が要るなら、何も書かずに ExclusiveWriteNeeded で抜ける
      const route = workRouteOfMove(from, input.status);
      const iteration =
        route === "move" ? chooseIterationForWork(ctx, doc.data, warnings) : doc.data.iteration;
      const joins = iteration !== doc.data.iteration;
      if (joins && !exclusive) throw new ExclusiveWriteNeeded();
      if (route)
        await startIterationForWork(
          ctx,
          route,
          doc.id,
          iteration,
          warnings,
          exclusive ? undefined : () => new ExclusiveWriteNeeded(),
        );
      // PR の要らない作業（branch なし）は照合が進めないので、review・done にしたときが実装の終わり（RN-6）。
      // branch のあるチケットの実装の Run は PR の記録・発見が PR の作成時刻で閉じる
      const endRuns = runsClosedByMove(doc.data, input.status);
      const closed = endRuns
        ? await closeRunsWith(ctx, doc.data, endRuns.openers, { result: endRuns.result }, warnings)
        : [];
      // 閉じた Iteration に終わっていないチケットを残さない（IT-2）
      const left = leftClosedIteration(
        input.status,
        doc.data.iteration ? ctx.store.iterations.get(doc.data.iteration)?.data : undefined,
      );
      if (left) warnings.push(leftClosedIterationWarning(doc.id, left));
      const updated = await ctx.store.update("ticket", doc.id, {
        status: input.status,
        ...transitionSideEffects(input.status, doc.data),
        ...(left ? { iteration: undefined } : {}),
        ...(joins ? { iteration } : {}),
        updated_at: nowIso(ctx),
      });
      // 終わったチケットとやめたチケット、todo に戻したチケット（unclaim と同じ）の見直しの一覧は消す（RN-11。run/review-list.ts）
      if (isTerminal(input.status) || input.status === "todo")
        await removeReviewList(ctx.repo, doc.data.id);
      return { doc: updated, from, closed, granted };
    };
    const result = await write(startsIteration).catch(async (e: unknown) => {
      if (!(e instanceof ExclusiveWriteNeeded)) throw e;
      // 抜けた書き込みの取り込みの警告（まとめ待ちのコミット・自動で解いた競合）は、やり直しの結果に載せる
      const again = await write(true);
      again.write.warnings.unshift(...e.warnings);
      return again;
    });
    await dropClosed(ctx, result.value.closed);
    return ok({ ...withBody(result.value.doc), from: result.value.from }, result.write, warnings);
  },
});

export const ticketDelete = defineCommand({
  name: "ticket.delete",
  positionals: ["ticket"],
  group: "ticket",
  summary:
    "Move a ticket to the tombstones (tickets/deleted/). Its number is not reused. Also deletes the ticket's review list on the data branch (see dg run review-result --help). The Workflow's governance.delete judges it (dg workflow show gives its value; see dg workflow show --help for the values)",
  input: z.object({ ticket: ticketRef, ...permissionFields }),
  write: true,
  needs: "store",
  async run(ctx, input) {
    const warnings: string[] = [];
    const result = await withWrite(
      ctx,
      async () => {
        const store = ctx.store;
        const doc = store.require("ticket", input.ticket);
        const deps = dependents(store, doc.data.id);
        if (deps.length > 0)
          warnings.push(`${doc.id} is depended on by ${deps.join(", ")}. Fix depends_on`);
        await store.deleteTicket(doc.data.id);
        await removeReviewList(ctx.repo, doc.data.id);
        return doc;
      },
      {
        message: (doc) => `Delete ${doc.id}: ${doc.data.title}${recordNote(ctx, input)}`,
        immediate: hasRecord(input),
      },
    );
    return ok({ id: result.value.id, title: result.value.data.title }, result.write, warnings);
  },
});

export const ticketCommands = [
  ticketCreate,
  ticketList,
  ticketShow,
  ticketUpdate,
  ticketCheck,
  ticketMove,
  ticketDelete,
  ticketImport,
];
