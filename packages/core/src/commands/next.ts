// チケットの作業の段階と次の 1 手（EX-3・EX-5、ADR-011）。Run・PR・ブランチの事実と Plan の待ちから都度求め、保存しない（Plan の進捗と同じ考え）。
// 段階を返すだけで、エージェントを起動も監視もしない（EX-1）。親は dg next の 1 手を行い、終えたらもう一度 dg next を呼ぶ

import { z } from "zod";
import type { TipMerge } from "../git/facts-judge.js";
import {
  baseContainment,
  baseRefName,
  fetchBaseOnce,
  reviewTip,
  shortRefName,
  type BaseFetch,
} from "../git/facts.js";
import {
  readPromoteBaseIfBehind,
  type PromoteBaseRead,
  type PromotionRead,
} from "../git/promotion.js";
import { readSquash } from "../git/squash.js";
import { withTipMerge } from "../git/tip-merge.js";
import { workHandlingOf } from "../model/promote.js";
import { prUnused } from "../model/review-mode.js";
import { OPENED_STEPS, REVIEW_STEP, type Run } from "../model/run.js";
import { BRANCH_VALUE_FORM, gateLevelOf, gateScopeOf, type Ticket } from "../model/ticket.js";
import type { Config } from "../model/config.js";
import type { PlanTier } from "../model/plan.js";
import { readRunningRuns } from "../run/record.js";
import { shellQuote } from "../shell-quote.js";
import { autoApplies, judgeDecisions } from "../workflow/conditions.js";
import { DEFAULT_WORKFLOW, operationPolicy } from "../workflow/resolve.js";
import { wipAdvanceStepOf, wipOverOf, wipWarningsOf } from "../workflow/wip.js";
import { briefOf, type BriefRole } from "./brief.js";
import { workIterationDecision } from "./work-iteration.js";
import { defineCommand, ok, type CommandContext } from "./define.js";
import { decideBaseFor, repoOfTicket } from "./ticket-base.js";
import { baseGroupOf, chooseIterationForWork } from "./claim-setup.js";
import { designatedBase } from "../model/ticket-base.js";
import {
  FIX_ROUNDS_LIMIT,
  baseMet,
  gateReads,
  heavyReviewRounds,
  reviewedTip,
} from "./gate-judge.js";
import { agentDg as dg, openPlanOf, ticketRef, type SuggestionStep } from "./helpers.js";
import { releaseLabeled } from "../model/labels.js";
import { resolveScene } from "../model/verify.js";
import { planReadiness } from "./plan.js";
import { readBoardPromotion } from "./close-base.js";
import {
  backMergeStep,
  groupTicketsOf,
  promoteCandidatesOf,
  promoteSuggestionStep,
  promotionKeyOf,
  suggestPromotes,
} from "./promote-next.js";
import { NEVER_OVERRIDDEN, NEVER_OVERRIDDEN_LOCAL } from "./pr-approval.js";
import { waitMergeStepOf } from "./wait-merge.js";
import { hooksReachSession, takeHookWarnings, unlinkedReviewWarning } from "./hook-sessions.js";
import { staleSkillWarningsOf } from "./skill-files.js";
import { orphanReviewRuns } from "./orphan-review.js";
import { crashedSubagentRuns, sessionOf } from "./run.js";
import { isTerminal } from "../model/common.js";
import {
  judgeReservedNext,
  requireReserveWithTakeOver,
  reserve,
  reserveFields,
} from "./reservations.js";

/** 段階の名前。claimed → implemented → reviewed(n) → fixed(n) → ready → merged と、todo・blocked・awaiting_approval・reviewing・waiting_human・closed */
export const STAGES = [
  "todo",
  "blocked",
  "awaiting_approval",
  "claimed",
  "implemented",
  "reviewing",
  "reviewed",
  "fixed",
  "ready",
  "merged",
  "waiting_human",
  "closed",
] as const;
export type StageName = (typeof STAGES)[number];

export interface Stage {
  name: StageName;
  /** このブランチで閉じた見直しの回数（reviewed(n) の n） */
  reviews: number;
  /** 重い指摘が出た見直しの回数（fixed(n) の n。修正ループの回数。dg gate の fix_rounds と同じ数え方） */
  fixes: number;
  /**
   * 最後の push を見直した見直しが通っているか（reviewed で ready と fix を分ける。新しさの判定は gate-judge.ts の reviewedTip）。
   * low・free の段は見直しを判定しないので、見直しは通ったものとして扱い、常に true（手は ready に進む）
   */
  review_passed: boolean;
  /** 段階を決めた事実（1 文） */
  reason: string;
}

/** 次の 1 手の種類 */
const NEXT_KINDS = [
  "implement",
  "review",
  "fix",
  "merge_base",
  "ready",
  "wait_merge",
  "wait_deps",
  "wait_human",
  "wait_session",
  "done",
] as const;
export type NextKind = (typeof NEXT_KINDS)[number];

export interface NextStep {
  ticket: string;
  stage: Stage;
  kind: NextKind;
  /** この手で開く Run の step（implement・review・fix。開かない手は null） */
  step: string | null;
  /** 今実行中の Run。この手の Run（続ける）か、待つべき実装・手直しの Run（待つ手だけ）。なければ null */
  running_run: string | null;
  pr: number | null;
  /** Plan の段階・範囲・方針（開いた Plan に入っていれば） */
  plan: { id: string; tier: string | null; scope: string | null; approach: string | null } | null;
  /** サブエージェントを起動するモデル（implement・fix の手。plan.tier を models.<tier> に対応させ、空なら null は親のモデル）。ほかの手は null */
  model: string | null;
  /** この手で、親かエージェントが呼ぶ dg・gh のコマンド（順に） */
  commands: string[];
  /** 人に伝えること・聞くこと（wait_human・wait_merge など）。なければ null */
  ask_human: string | null;
  /** この手をサブエージェントに頼む文（implement・review・fix の手。dg brief と同じ）。実行中の Run を待つ手と、ほかの手は null */
  brief: string | null;
}

/** 手の種類のうち、サブエージェントに頼む文（brief）の役 */
const BRIEF_ROLE_OF: Partial<Record<NextKind, BriefRole>> = {
  implement: "implement",
  review: "review",
  fix: "fix",
};

/**
 * モデルを決める手。review は親のモデルで起動する（見直し役は品質ゲートを弱めない）。
 * 直す手（fix）は実装と同じモデル（the "Fix loop (parent)" section of `dg guide review`）
 */
const MODEL_KINDS: readonly NextKind[] = ["implement", "fix"];

/**
 * plan.tier を config の models.<tier> のモデル名に対応させる。tier を省いた段階は standard（guide-plan の `--tier` と同じ）。
 * 空なら null（親のモデル）
 */
function modelOf(tier: PlanTier | null | undefined, models: Config["models"]): string | null {
  return models[tier ?? "standard"] || null;
}

/** 実行中の Run を待つ（新しく起動しない）手。ほかの手（done・wait_deps・wait_merge など）は待たない */
const WAITABLE: readonly NextKind[] = ["implement", "review", "fix", "merge_base", "ready"];

/** 段階を求める材料（事実）。テストは事実を直に渡して求め方を確かめる */
export interface StageFacts {
  ticket: Pick<
    Ticket,
    "id" | "status" | "pr" | "branch" | "branch_at" | "gate" | "merged" | "base" | "promote"
  >;
  /** Plan の待ち（after）と依存先の終わっていないもの */
  waiting: readonly string[];
  /**
   * このチケットが入っている開いた Plan が承認待ちなら、その Plan の ID（承認待ちでなければ null）。
   * 承認待ちの Plan のチケットは、承認まで着手しない（PL-5）
   */
  pendingPlan: string | null;
  /** このチケットの Run（閉じたものと実行中のもの） */
  runs: readonly Run[];
  /** 実装の step（claim が開く） */
  implementStep: string;
  /** 手直しの step（もう一度の claim が開く） */
  fixStep: string;
  /** 作業ブランチのリモートの先端（コードのリモートがなければローカルの先端。reviewTip）のコミットの時刻。分からなければ undefined */
  pushedAt: string | undefined;
  /** pushedAt と同じ先端の SHA。見直した SHA を持つ見直しの新しさをこれと比べる（t763）。分からなければ undefined */
  pushedSha?: string | undefined;
  /**
   * 先端がマージコミットのときの事実。base を取り込んだだけの先端なら、取り込む前の先端の見直しを数える（RN-10。
   * gate-judge.ts の reviewedTip）。マージコミットでない・読んでいないときは undefined
   */
  pushedMerge?: TipMerge | undefined;
  /**
   * 作業ブランチのリモートの先端が base の今の先端を含むか（contained）と、取り込む相手の ref（origin/main など）。
   * ready の手の前にだけ読む（withBaseFact）。読んでいない・読めないときは undefined で、取り込みの手は返さない。
   * promote は、統合チケットの先端が含まないときの to の側の事実（品質ゲートの base の条件と同じ読み。gate-judge.ts の baseMet）
   */
  base?: { ref: string; contained: boolean; promote?: PromoteBaseRead | undefined } | undefined;
  /**
   * 統合チケットの PR（from の先端）が向き先 to の今の先端と競合するときの、to の ref（origin/main など）。PR を使う形の、PR のある
   * 終わっていない統合チケットでだけ読む（withPromoteConflict）。競合しない・読んでいない・読めないときは undefined
   */
  conflictsWith?: string | undefined;
  /**
   * PR を使わない形か（config の review.mode が local。model/review-mode.ts の prUnused）。真なら、実装を見直しに渡したことを
   * PR の代わりに実装の Run の閉じたことで判定し（handedOver）、手のコマンドを dg ready・dg merge にする。省けば PR を使う形
   */
  local?: boolean | undefined;
}

/**
 * 実装を見直しに渡したか（純粋関数。claimed から先の段に進む分かれ目）。PR を使う形は PR の番号の記録（照合が PR を見つけて
 * 記録し、実装の Run を閉じる。ST-6）。PR を使わない形（local）は PR がないので、このブランチで最後に始まった実装の Run が
 * success で閉じたこと（印で頼んだサブエージェントの終わりにフックが閉じる）。failure・interrupted で閉じた・実行中なら渡していない
 * （実装し直す）。ready の後（review）は dg ready が判定を済ませたので、Run によらず渡したものとする
 */
export function handedOver(facts: StageFacts): boolean {
  const { ticket } = facts;
  if (!facts.local) return ticket.pr !== undefined;
  if (ticket.status !== "in_progress") return true;
  const since = ticket.branch_at ?? "";
  const last = facts.runs
    .filter((r) => r.step === facts.implementStep && r.started_at >= since)
    .sort((a, b) => a.started_at.localeCompare(b.started_at) || a.id.localeCompare(b.id))
    .at(-1);
  return last !== undefined && last.finished_at !== null && last.result === "success";
}

/** 段の理由に書く、見直しに渡したものの呼び名。PR を使う形は PR の番号、local は作業ブランチ */
function handedName(facts: StageFacts): string {
  return facts.local ? "the work branch" : `PR #${facts.ticket.pr}`;
}

/** 見直しに渡して、まだ ready にしていないことの文（PR を使う形は draft） */
function notReadyNote(facts: StageFacts): string {
  return facts.local ? "not marked ready yet" : "the PR is a draft";
}

const stage = (
  name: StageName,
  reviews: number,
  fixes: number,
  reason: string,
  reviewPassed = false,
): Stage => ({ name, reviews, fixes, review_passed: reviewPassed, reason });

/**
 * 事実から段階を求める（純粋関数）。PR が draft かは status で見る：照合は draft でない PR が開いたときに review に進めるので、
 * in_progress のまま PR があれば draft とみなす（gh を呼ばない）
 */
export function stageOf(facts: StageFacts): Stage {
  const { ticket, runs } = facts;
  const since = ticket.branch_at ?? "";
  const reviews = runs
    .filter((r) => r.step === REVIEW_STEP && r.started_at >= since)
    .sort((a, b) => a.started_at.localeCompare(b.started_at) || a.id.localeCompare(b.id));
  const closedReviews = reviews.filter((r) => r.finished_at !== null);
  const fixes = heavyReviewRounds(reviews, ticket.branch_at);
  const n = closedReviews.length;
  if (ticket.status === "done") return stage("merged", n, fixes, "The ticket is done");
  if (ticket.status === "abandoned") return stage("closed", n, fixes, "The ticket is abandoned");
  const waitingRun = runs.find((r) => r.finished_at === null && r.waiting_since !== null);
  if (waitingRun)
    return stage(
      "waiting_human",
      n,
      fixes,
      `The ${waitingRun.step} Run ${waitingRun.id} has stopped and is waiting (since ${waitingRun.waiting_since})`,
    );
  if (ticket.status === "todo" && facts.pendingPlan)
    return stage(
      "awaiting_approval",
      n,
      fixes,
      `The ticket is in Plan ${facts.pendingPlan}, which is awaiting approval`,
    );
  if (ticket.status === "todo")
    return facts.waiting.length > 0
      ? stage("blocked", n, fixes, `Waiting on ${facts.waiting.join(", ")}`)
      : stage("todo", n, fixes, "Can be started");
  // ここから先の判定は PR を使う形と local の形で同じ。違うのは渡したかの事実（handedOver）と理由の文だけ
  if (!handedOver(facts))
    return stage(
      "claimed",
      n,
      fixes,
      facts.local ? "The implementation Run has not closed with success yet" : "No PR yet",
    );
  const handed = handedName(facts);
  // low・free の段は見直しを判定しない（TK-9）ので、見直しと手直しの往復を飛ばす。
  // draft（local は ready の前）なら見直しが通ったものとして ready の手に、そうでなければマージを待つ
  const level = gateLevelOf(ticket);
  if (!gateScopeOf(level).review)
    return ticket.status === "in_progress"
      ? stage(
          "reviewed",
          n,
          fixes,
          `The gate level is ${level}, so the review is skipped (${notReadyNote(facts)})`,
          true,
        )
      : stage(
          "ready",
          n,
          fixes,
          `The gate level is ${level}, so the review is skipped, and ${handed} was marked ready`,
          true,
        );
  const latest = reviews.at(-1);
  // 最後の見直しより後に閉じた手直しが failure か interrupted なら、人を待つ（the "How to finish" section of `dg guide review`）
  // 一番新しい手直しの Run だけを見る（人が続けると決めて開き直した手直しが成功していれば、前の失敗は見ない）
  const lastFix = runs
    .filter(
      (r) =>
        r.step === facts.fixStep &&
        r.started_at >= since &&
        (latest === undefined || r.started_at >= latest.started_at),
    )
    .sort((a, b) => a.started_at.localeCompare(b.started_at) || a.id.localeCompare(b.id))
    .at(-1);
  const failedFix =
    lastFix && (lastFix.result === "failure" || lastFix.result === "interrupted")
      ? lastFix
      : undefined;
  if (failedFix)
    return stage(
      "waiting_human",
      n,
      fixes,
      `The fix Run ${failedFix.id} closed with ${failedFix.result}`,
    );
  // 上限を超えたら、その後の push や見直しの結果によらず人を待つ（dg gate の fix_rounds が通さない）
  if (fixes > FIX_ROUNDS_LIMIT)
    return stage(
      "waiting_human",
      n,
      fixes,
      `Reviews with heavy findings happened ${fixes} times, over the limit of ${FIX_ROUNDS_LIMIT}`,
      latest?.review?.passed === true,
    );
  if (latest && latest.finished_at === null)
    return stage("reviewing", n, fixes, `The review Run ${latest.id} is running`);
  // 最後の push を読めない（追跡 ref がない・fetch しない ticket show）ときは、最後の見直しを今の見直しとみなす。
  // dg gate は読めない条件を満たさないとするので、ここで ready でも gate が止めることがある。
  // 読めれば dg gate と同じく、先端を見直した見直しのうち最後のものを今の見直しとする（見直した SHA があれば先端の SHA と、
  // なければ先端のコミットの時刻と比べる。base を取り込んだだけの先端なら取り込む前の先端の見直しも数える。reviewedTip。t763）。
  // 最後の見直しだけを比べると、push していないコミットを後で
  // 見直したとき、先端を見直して通った前の見直しを見落として gate と食い違う
  const pushedAt = facts.pushedAt;
  const pushedSha = facts.pushedSha;
  const current =
    pushedAt === undefined
      ? latest
      : reviews
          .filter((r) =>
            pushedSha === undefined
              ? r.started_at >= pushedAt
              : reviewedTip(r, {
                  sha: pushedSha,
                  at: pushedAt,
                  ...(facts.pushedMerge ? { merge: facts.pushedMerge } : {}),
                }),
          )
          .at(-1);
  if (!current)
    return n === 0
      ? stage(
          "implemented",
          n,
          fixes,
          facts.local
            ? "The implementation Run closed, and there is no review yet"
            : `${handed} exists and has no review yet`,
        )
      : stage("fixed", n, fixes, "There is a push after the last review, and no new review yet");
  if (current.review === null || current.result !== "success")
    return stage(
      "fixed",
      n,
      fixes,
      `The last review ${current.id} has no result (${current.result ?? "not finished"}), so review again`,
    );
  if (!current.review.passed)
    return stage(
      "reviewed",
      n,
      fixes,
      `The review ${current.id} has ${current.review.heavy} heavy findings`,
    );
  return ticket.status === "in_progress"
    ? stage("reviewed", n, fixes, `The review ${current.id} passed (${notReadyNote(facts)})`, true)
    : stage("ready", n, fixes, `The review passed and ${handed} was marked ready`, true);
}

/**
 * チケットの段階の事実を集める。fetch を渡せば作業ブランチを取り込んでから最後の push を読み、先端のマージコミットを
 * 読むときは base も取り込む（fetchBase。渡せば withBaseFact と取り込みを 1 回にまとめる）
 */
export async function stageFactsOf(
  ctx: CommandContext,
  ticket: Ticket,
  opts: { fetch?: boolean; fetchBase?: BaseFetch } = {},
): Promise<StageFacts> {
  const running = (await readRunningRuns(ctx.repo)).runs.map((r) => r.data);
  const recorded = [...[...ctx.store.runs.values()].map((d) => d.data), ...running].filter(
    (r) => r.ticket === ticket.id,
  );
  const plan = openPlanOf(ctx.store, ticket.id);
  // Plan の待ち（after と依存先）。Plan がなければ依存先だけ（下で足す）
  const planWaits = plan
    ? (planReadiness(plan.data, (id) => ctx.store.tickets.get(id as Ticket["id"])?.data).waiting[
        ticket.id
      ] ?? [])
    : [];
  // 見直しの新しさを比べる先端。コードのリモートがなければローカルの先端（dg gate と同じ関数。reviewTip。t1239）。
  // PR を使わない形は PR の番号がないので、作業ブランチがあれば読む
  const local = prUnused(ctx.repo);
  const tip =
    ticket.branch && (ticket.pr !== undefined || local)
      ? await reviewTip(ctx.repo, ticket.branch, { fetch: opts.fetch ?? false }).catch(
          () => undefined,
        )
      : undefined;
  // フックが記録しなかった見直し（持ち主のない保留）も、見直しの Run として数える（dg gate と同じ関数。orphan-review.ts）。
  // コミットの時刻を読むので、上で作業ブランチを取り込んだ後に読む
  const runs = [...recorded, ...(await orphanReviewRuns(ctx, ticket, running))];
  // 先端が base を取り込んだだけのマージコミットかを決める事実（dg gate と同じ関数。tip-merge.ts）
  const merged = tip
    ? await withTipMerge(
        repoOfTicket(ctx, ticket),
        tip,
        runs.filter((r) => r.step === REVIEW_STEP),
        {
          fetch: opts.fetch
            ? (opts.fetchBase ?? fetchBaseOnce(repoOfTicket(ctx, ticket)))
            : undefined,
        },
      )
    : undefined;
  return {
    ticket,
    waiting: [...new Set([...planWaits, ...ctx.store.pendingDeps(ticket)])],
    pendingPlan: plan?.data.pending_approval ? plan.id : null,
    runs,
    implementStep: OPENED_STEPS.claim,
    fixStep: OPENED_STEPS.reclaim,
    pushedAt: tip?.at,
    pushedSha: tip?.sha,
    pushedMerge: merged?.merge,
    local,
  };
}

/**
 * PR を出す手（ready）の番か：draft で、見直しが通っている（low・free は見直しを判定しないので実装の後）。
 * base の取り込みはこの番でだけ確かめる
 */
function readyTurn(facts: StageFacts, st: Stage): boolean {
  return st.name === "reviewed" && st.review_passed && facts.ticket.status === "in_progress";
}

/**
 * ready の番で、段がマージの前に base を判定するか（検証を判定する high・low。dg gate merge が base を読む条件を
 * gate-judge.ts の gateReads から得る）。free は base を判定しないので読まない
 */
function readsBaseBeforeReady(facts: StageFacts, st: Stage): boolean {
  return readyTurn(facts, st) && gateReads(gateLevelOf(facts.ticket), "merge").base;
}

/**
 * ready の前に base を取り込むか（純粋関数）。ready の番で段がマージの前に base を判定し（readsBaseBeforeReady）、
 * 先端が品質ゲートの base の条件を満たさないとき（base の今の先端を含まない。統合チケットは、to に from 以外の変更がなければ
 * 含まなくても満たす：gate-judge.ts の baseMet）。dg pr ready が回す検証を、
 * マージで使える先端（base に入る形）で回すために、ready の前に取り込む（t1152 の base の条件）。
 * base を読めないときも取り込みの手にはせず、マージの前の dg gate の base に任せる
 */
export function mergesBaseBeforeReady(facts: StageFacts, st: Stage = stageOf(facts)): boolean {
  return readsBaseBeforeReady(facts, st) && facts.base !== undefined && !baseMet(facts.base);
}

/**
 * ready の番で base を判定する段なら、base の今の先端を取り込んで読み、先端が含むかを事実に足す（dg gate と同じ関数。
 * git/facts.ts の baseContainment）。fetch が要るので、ほかの段階と ticket show では読まない。
 * fetchBase を渡せば、stageFactsOf が先端のマージコミットを読むときにもう取り込んでいればそれを使う（fetchBaseOnce）
 */
export async function withBaseFact(
  ctx: CommandContext,
  facts: StageFacts,
  fetchBase?: BaseFetch,
): Promise<StageFacts> {
  if (facts.pushedSha === undefined || !readsBaseBeforeReady(facts, stageOf(facts))) return facts;
  const repo = repoOfTicket(ctx, facts.ticket);
  const read = await baseContainment(repo, facts.pushedSha, fetchBase);
  if ("reason" in read) return facts;
  // 統合チケットの先端が to の先端を含まないときは、to の側の事実も読む（dg gate と同じ読み。to に from 以外の変更がなければ
  // 取り込みの手を返さない）。読めないときは base を読めないときと同じに、取り込みの手にせず dg gate に任せる
  const promote = await readPromoteBaseIfBehind(repo, facts.ticket, facts.pushedSha, read);
  if (promote?.kind === "unreadable") return facts;
  return {
    ...facts,
    base: {
      // 取り込みの手が git merge に渡す名前（origin/main など。チケットの base の追跡ブランチ）
      ref: shortRefName(baseRefName(repo)),
      contained: read.contained,
      ...(promote ? { promote } : {}),
    },
  };
}

/**
 * 統合チケット（TK-16）の PR が向き先と競合するかを読んで、事実に足す（競合するときだけ conflictsWith）。品質ゲートの
 * PR を使わない形の mergeable と同じ読み方（git/squash.ts の readSquash：先端が base を含まず、自動マージの tree を作れない）。
 * 読むのは、PR を使う形で、PR のある終わっていない統合チケットだけ（to の取り込みが要るので、普通のチケットでは読まない）。
 * PR を使わない形で読まないのは、直した変更を from へマージコミットで入れる手（promote-next.ts の backMergeStep）を
 * dg merge が持たないため（dg merge は squash だけ）
 */
export async function withPromoteConflict(
  ctx: CommandContext,
  facts: StageFacts,
  fetchBase?: BaseFetch,
): Promise<StageFacts> {
  const { ticket } = facts;
  if (
    !workHandlingOf(ticket).promote ||
    facts.local ||
    facts.pushedSha === undefined ||
    isTerminal(ticket.status)
  )
    return facts;
  const repo = repoOfTicket(ctx, ticket);
  const read = await readSquash(repo, facts.pushedSha, fetchBase);
  if (read.kind !== "read" || read.contained || read.tree !== null) return facts;
  return { ...facts, conflictsWith: shortRefName(baseRefName(repo)) };
}

/**
 * 統合チケットの PR が向き先と競合していて、先へ進める前に直す番か（純粋関数）。競合の事実（conflictsWith）があり、
 * 実装を見直しに渡した後（PR がある）の終わっていない統合チケット。人を待つ Run があるときは、そちらを先に返す
 */
export function promoteConflictOf(facts: StageFacts, st: Stage = stageOf(facts)): string | null {
  if (!workHandlingOf(facts.ticket).promote || facts.conflictsWith === undefined) return null;
  const blocked: readonly StageName[] = ["implemented", "reviewing", "reviewed", "fixed", "ready"];
  return blocked.includes(st.name) ? facts.conflictsWith : null;
}

/** 次の 1 手を決める、事実のほかの材料 */
export interface NextOptions {
  /**
   * 終わったチケットの手（done）に載せる、統合チケットの起票の勧め（promote-next.ts の promoteSuggestionStep）。
   * dg next が、done になったチケットでだけ集めて渡す（EX-13）。勧めるものがなければ null か省略
   */
  promoteSuggestion?: SuggestionStep | null;
  /** このセッションにフックが届いているか（hooksReachSession）。届けば implement・fix をいつもサブエージェントに頼む（t713） */
  hooksReach?: boolean;
  /**
   * 落ちたセッションに残ったサブエージェントの Run（crashedSubagentRuns。Run の ID → 記録の最後の更新の時刻）。
   * 印で頼む手（implement・review・fix）はこれを待たず、印で頼み直す（起動のフックが interrupted で閉じる。t765）
   */
  crashed?: ReadonlyMap<string, string>;
}

/**
 * WIP の上限（workflow.yaml の wip）を超えた列の警告と、先の列を進める手（要件 WF-8）。着手は拒否しない。
 * starting は todo のチケットに着手する手を返すとき（in_progress が上限ちょうどでも超えるとみなす）。
 * workflow.yaml に誤りがあって読めなければ見ない（読めないことはほかの操作が知らせる）。dg flow next も同じものを返す
 */
export function wipCheckOf(
  ctx: CommandContext,
  starting: boolean,
): { warnings: string[]; step: string | null } {
  const wf = ctx.store.workflow?.resolved;
  if (!wf) return { warnings: [], step: null };
  const tickets = [...ctx.store.tickets.values()].map((d) => d.data);
  const over = wipOverOf(tickets, wf.wip, { starting });
  return {
    warnings: wipWarningsOf(over, wf.labels),
    step: wipAdvanceStepOf(over, tickets, dg("next <id> --reserve")),
  };
}

/**
 * 着手の claim の手。todo → in_progress の境目の decide をエージェントに当て、値に合う付け方にする（ST-2）。
 * dg next は流れが --auto かを知らないので、人の承認を求める値では --approved-by human の形を返し、
 * 付けてよい場面と --auto に替える場面を文で添える。workflow.yaml に誤りがあって読めなければ Core の既定で案内する（claim が誤りを知らせる）。
 * branchArg は claim に付けるブランチ名の引数（先頭に空白）。統合チケットは claim が --branch を受けないので空（model/promote.ts）
 */
function claimCommandsOf(ctx: CommandContext, id: string, branchArg: string): string[] {
  const claim = `ticket claim ${id}${branchArg} --no-run`;
  const policy = operationPolicy(ctx.store.workflow?.resolved ?? DEFAULT_WORKFLOW, {
    command: "ticket.claim",
    move: { from: "todo", to: "in_progress" },
  });
  const values = `${policy.name}: ${policy.decisions.join(", ")}`;
  switch (judgeDecisions(policy.decisions, "agent")) {
    case "reject":
      return [
        `Ask a person to start ${id} with dg ticket claim ${id}${branchArg}, and wait for it (only a person can start a ticket on this board; an agent's claim is rejected: ${values})`,
      ];
    case "approval":
      return [
        dg(`${claim} --approved-by human`),
        `Pass --approved-by human on the claim only when a person instructed or approved starting ${id} (a person's approval of the Plan that includes ${id} counts); otherwise ask a person first. ${
          autoApplies(policy.decisions)
            ? "In a flow that a person started with --auto, pass --auto instead of --approved-by human, and do not ask"
            : "--auto does not skip this approval"
        } (${values})`,
      ];
    default:
      return [dg(claim)];
  }
}

/**
 * todo のチケットの claim が、feature ブランチに名前を付けるまとまり（Epic・Iteration）。付けないときは undefined。
 * claim と同じ決め方（decideBaseFor：索引と config だけを読み、git は読まない）で、作業ブランチを切る claim が単位から base を
 * 導くときだけ返す。まとまりに base が書いてあれば claim はそれを使い、値は効かないので、そのときは `--feature-branch` を案内しない。
 * base を外したまとまりに dg が作った記録（base_created）が残っているときも、claim はその記録のブランチに戻るので案内しない。
 * name は値を選ぶ元（Epic の title・Iteration の name）
 */
function featureGroupOfClaim(
  ctx: CommandContext,
  id: Ticket["id"],
): { id: string; name: string } | undefined {
  const ticket = ctx.store.tickets.get(id)?.data;
  if (!ticket || !workHandlingOf(ticket).composesBranchName) return undefined;
  const iteration = chooseIterationForWork(ctx, ticket);
  const base = decideBaseFor(
    ctx.store,
    ctx.store.config,
    { ...ticket, iteration },
    designatedBase(ticket),
    true,
  );
  // dg が作った記録のブランチに戻る claim（base.recorded）は、名前が決まっているので値を渡させない
  if (!base.derived || base.recorded) return undefined;
  const group = baseGroupOf(base, { epic: ticket.epic, iteration });
  if (!group) return undefined;
  const name =
    group.kind === "epic"
      ? ctx.store.require("epic", group.id).data.title
      : ctx.store.require("iteration", group.id).data.name;
  return { id: group.id, name };
}

/** 印で頼む手。落ちたセッションの残りの Run は、頼み直せばフックが閉じるので待たない */
const MARKED_KINDS: readonly NextKind[] = ["implement", "review", "fix"];

/** 段階から次の 1 手を求める */
export function nextOf(ctx: CommandContext, facts: StageFacts, opts: NextOptions = {}): NextStep {
  const st = stageOf(facts);
  const id = facts.ticket.id;
  const plan = openPlanOf(ctx.store, id);
  const details = plan?.data.details?.[id];
  const base = {
    ticket: id,
    stage: st,
    pr: facts.ticket.pr ?? null,
    plan: plan
      ? {
          id: plan.id,
          tier: details?.tier ?? null,
          scope: details?.scope ?? null,
          approach: details?.approach ?? null,
        }
      : null,
  };
  const fixStep = facts.fixStep;
  // PR を使わない形（local）の手は、PR の代わりに作業ブランチを渡し、ready とマージを dg ready・dg merge で行う。
  // 段の判定は PR を使う形と同じ（stageOf）で、違うのはコマンドと文だけ
  const local = facts.local === true;
  // 実装を見直しに渡す手。PR を使う形は PR を記録し（実装の Run も閉じる）、local は実装の Run が success で閉じることで渡す（handedOver）
  const handOver = local
    ? `Commit the implementation on the work branch (push it when the code has a remote; no PR is made because config's review.mode is local). The implementation Run asked with the mark closes with success when the sub-agent ends with a commit on the work branch made after the Run started (on the remote branch when the code has a remote, otherwise on the local branch); with no such commit it stays open and waiting, and closes with failure at the end of the session. If you implemented it yourself in the Run that claim opened, close it with ${dg("run finish <run> --result success")}`
    : dg(`ticket update ${id} --pr <number>`);
  // 直した・取り込んだ作業ブランチを見直しに渡す文
  const pushNote = local ? "commit, and push when the code has a remote" : "push";
  // このブランチで始まって実行中の Run（branch_at より前は使い回したブランチの前の作業）
  const since = facts.ticket.branch_at ?? "";
  const openRuns = facts.runs.filter((r) => r.finished_at === null && r.started_at >= since);
  // 手直しは、開始より後に push があれば直し終えたとみなす（見直しの開始がその Run を閉じる）
  const pushedAfterStart = (r: Run) =>
    facts.pushedAt !== undefined && facts.pushedAt >= r.started_at;
  // 最後の見直しより前に始まった手直しは、その見直しの前の作業（見直しが今の状態を見ている）
  const lastReviewAt = facts.runs
    .filter((r) => r.step === REVIEW_STEP && r.started_at >= since)
    .reduce((max, r) => (r.started_at > max ? r.started_at : max), "");
  // 待つべき手直しの Run：開始より後に push がなく、最後の見直しより後に始まったもの
  const liveFix = (r: Run) =>
    r.step === fixStep && !pushedAfterStart(r) && r.started_at >= lastReviewAt;
  const runningIn = (runs: readonly Run[], step: string) =>
    runs.find((r) => r.step === step && (step !== fixStep || liveFix(r)))?.id ?? null;
  const runningOf = (step: string) => runningIn(openRuns, step);
  // 待つべき実行中の Run：実装（ticket update --pr が閉じる）と、待つべき手直し。
  // 作業の途中で push が出ても、直し終えたか区別できないので、ここでは見直しを起動しない（guide-review）
  const workingIn = (runs: readonly Run[]) =>
    runs.find((r) => r.step === facts.implementStep || liveFix(r))?.id ?? null;
  const crashed = opts.crashed ?? new Map<string, string>();
  const make = (
    kind: NextKind,
    step: string | null,
    commands: string[],
    ask: string | null = null,
    explicit?: string | null,
  ): NextStep => {
    // 印で頼む手は、落ちたセッションに残ったサブエージェントの Run を待たない（頼み直しで起動のフックが閉じる。t765）
    const marked = MARKED_KINDS.includes(kind);
    const live = marked ? openRuns.filter((r) => !crashed.has(r.id)) : openRuns;
    const running = explicit !== undefined ? explicit : step ? runningIn(live, step) : null;
    // その手の Run か待つべき Run が実行中なら、新しく起動せずに終わりを待つ（Run を重ねない）
    const awaited = WAITABLE.includes(kind) ? (running ?? workingIn(live)) : null;
    // 待たずに置いた残りの Run を、頼み直しが閉じることと一緒に知らせる
    const left = marked
      ? openRuns.filter(
          (r) =>
            crashed.has(r.id) &&
            ((step !== null && runningIn([r], step) !== null) || workingIn([r]) !== null),
        )
      : [];
    const leftNotes = left.map(
      (r) =>
        `The ${r.step} Run ${r.id} was opened by a sub-agent of another session (${r.session}) whose record has not been written since ${crashed.get(r.id)}, so it is taken as left over from a crashed session: do not wait for it. Asking again with the mark closes it as interrupted before the new Run opens`,
    );
    return {
      ...base,
      kind,
      step,
      running_run: running ?? awaited,
      // 印で頼んだサブエージェントの Run はフックが閉じる。親が先に閉じると、その後の作業と見直しの結果を失う（t638）
      commands: awaited
        ? [
            `Wait for the running Run ${awaited} to end (do not start another. For a sub-agent asked with the mark, wait for its completion notice. The hook closes the Run, so do not close it with run finish)`,
          ]
        : [...leftNotes, ...commands],
      model: MODEL_KINDS.includes(kind) ? modelOf(details?.tier, ctx.config.models) : null,
      ask_human: ask,
      brief: null,
    };
  };
  // フックがサブエージェントの Run を開け閉めする印（RN-7）。委譲する親は claim に --no-run を付け、印で頼む
  const marker = (step: string) =>
    `Put deguboard: ticket=${id} step=${step} on the first line of the text you give the sub-agent`;
  // フックが届くセッションでは、親が自分で進める道を案内しない（t713）。親の Run は親の長い文脈を読み直す分が使用量に入り、
  // サブエージェントの Run と比べられない。届かないセッションでは印で頼んでも Run が開かないので、この行を足さない
  const delegate = (what: string): string[] =>
    opts.hooksReach
      ? [
          `Always ask a sub-agent to ${what} with the brief, even when model is null (the parent's model) and the change is small. dg hooks reach this session, so do not do it yourself`,
        ]
      : [];
  // dg merge がマージを記録した、まだ終わっていないチケットは、段によらず（ready を飛ばしたマージも）もう人に聞かない：
  // 残りは base の push（拒まれていたとき）と片付けと照合だけ
  if (local && facts.ticket.merged && !isTerminal(facts.ticket.status))
    return make("wait_merge", null, [
      `The work branch of ${id} is already merged into the base branch on this machine (merged of ${dg(`ticket show ${id}`)}), so do not merge it again and do not ask a person. ${dg(`merge ${id}`)} only finishes it (it pushes the base branch when that was refused, and cleans up; nothing is judged or merged again)`,
      dg("sync"),
    ]);
  // 統合チケットの PR が向き先と競合していたら、見直し・ready・マージへ進める前に直す（競合したままではマージできず、直すと
  // from が動いて見直しをやり直す）。直すのは from を base にした別のチケットなので、Run を開かず、人に起票を聞いて待つ
  const { promote } = workHandlingOf(facts.ticket);
  const conflictRef = promoteConflictOf(facts, st);
  if (promote && conflictRef !== null) {
    const fix = backMergeStep({ id, promote, ref: conflictRef, conflict: true });
    return make("wait_human", null, fix.commands, fix.ask);
  }
  switch (st.name) {
    case "merged": {
      // done になったチケットの手に、統合チケットの起票の勧めを載せる（EX-13）。手は done のまま：
      // このチケットにすることはない
      const suggestion = opts.promoteSuggestion;
      return suggestion
        ? make("done", null, suggestion.commands, suggestion.ask)
        : make("done", null, []);
    }
    case "closed":
      return make("done", null, []);
    case "blocked":
      return make("wait_deps", null, []);
    // 承認待ちの Plan のチケットは、人が承認するまで着手しない（PL-5）。承認するのは人なので、親は頼まずに待つ
    case "awaiting_approval":
      return make(
        "wait_human",
        null,
        [],
        `Plan ${facts.pendingPlan} is awaiting approval, so do not start ${id}. Ask a person to review and approve Plan ${facts.pendingPlan}`,
      );
    case "waiting_human": {
      const waiting = facts.runs.find((r) => r.finished_at === null && r.waiting_since !== null);
      return waiting
        ? make(
            "wait_human",
            waiting.step,
            [],
            `Send the stopped, waiting sub-agent a follow-up. If it stopped with a question, pass it to a person and send the answer. If it returned without a push, have it keep fixing or ask a person (${st.reason})`,
            waiting.id,
          )
        : // 上限を超えたものを ready にするのはゲートの外の人の判断。local の dg ready はゲート（fix_rounds）で止まるので、人が ticket move で進める
          make(
            "wait_human",
            null,
            [],
            `${st.reason}. Ask a person whether to keep fixing, mark it ready (a person runs ${local ? `dg ticket move ${id} review` : "gh pr ready"}), or stop`,
          );
    }
    case "todo": {
      // 作業中のチケットの Iteration は active（IT-4）。claim が拒否する todo（Iteration が planned でほかに active がある・closed）には、
      // 着手の手でなく人に出口を聞く手を返す。決定は claim と同じ（work-iteration-judge.ts）。planned でほかに active がなければ claim が開始する
      const work = workIterationDecision(
        ctx,
        "claim",
        id,
        ctx.store.tickets.get(id)?.data.iteration,
      );
      if (work.kind === "reject") return make("wait_human", null, [], work.message);
      // 統合チケットの claim は名前を組み立てず、--branch を使い方の誤りにする（TK-16）。付けるかは promote 欄だけで決まる
      const handling = workHandlingOf(facts.ticket);
      // feature モードで、この claim がまとまりの feature ブランチに名前を付けるときだけ、その値も渡させる（EP-6・IT-5）
      const featureGroup = featureGroupOfClaim(ctx, id);
      return make("implement", facts.implementStep, [
        ...delegate("implement it"),
        ...claimCommandsOf(
          ctx,
          id,
          (handling.composesBranchName ? " --branch <short-english-words>" : "") +
            (featureGroup ? " --feature-branch <short-english-words>" : ""),
        ),
        handling.promote
          ? `${id} is a promote ticket (${handling.promote.from} into ${handling.promote.to}): claim records ${handling.promote.from} as its branch and creates no worktree, so do not give --branch (see dg ticket claim --help)`
          : // ブランチ名は dg が <id>-<値> に組み立てる（ST-3）。値に書けるものをここで知らせ、種類を前に付けた名前（feat/x）を渡させない
            `Give --branch short English words for the content, ${BRANCH_VALUE_FORM}. dg records the branch as ${id}-<value>`,
        ...(featureGroup
          ? [
              `This claim names the feature branch of ${featureGroup.id} (${JSON.stringify(featureGroup.name)}), which has no base yet: give --feature-branch short English words for what ${featureGroup.id} is about, taken from that title, ${BRANCH_VALUE_FORM}. dg records the branch as ${featureGroup.id}-<value>, writes it as the base of ${featureGroup.id}, and later tickets of ${featureGroup.id} take it (see dg ticket claim --help)`,
            ]
          : []),
        marker(facts.implementStep),
        // 文は claim の前に組むので、ブランチと worktree が空欄。claim の後に組み直して渡す
        `After claim, rebuild the text with ${dg(`brief ${id} --role implement`)} and pass that text (it then has the branch${handling.createsWorktree ? " and worktree" : ""})`,
        handOver,
      ]);
    }
    case "claimed":
      return make("implement", facts.implementStep, [
        ...delegate("implement it"),
        marker(facts.implementStep),
        handOver,
      ]);
    case "implemented":
    case "fixed":
    case "reviewing":
      // 見直し役を起動する前に、親が見直しの場面の検証を判定する（push 済みの先端。実装役・手直し役が push の前に同じコマンドを
      // 通していれば、覚えた結果を使う）。落ちたら見直しに回さず、手直しへ回す：検証で見つかる誤りに見直しの 1 回を使わない
      return make("review", REVIEW_STEP, [
        dg(`gate review ${id}`),
        `When it does not pass, do not launch the reviewer: ask a sub-agent to fix what failed (${marker(fixStep)}, and pass it the unmet detail), and after its push run this step again`,
        marker(REVIEW_STEP),
        dg(`run review-result ${id} --findings-file <file>`),
      ]);
    case "reviewed":
      // 取り込みは親が worktree で行い、Run を開かない。自動マージで済む取り込みだけをここで行い、競合は手で解かずに中止して
      // 手直しに回す：手で解いたマージは見直しを無効にする（gate-judge.ts の reviewedTip）ので、解くのは Run の付く手直しにする。
      // ready と同じく、このブランチの実装・手直し・見直しの Run が実行中なら終わりを待つ（競合の手直しを頼んだ後もここに来る）
      if (mergesBaseBeforeReady(facts, st)) {
        const ref = facts.base?.ref ?? "<base>";
        // 統合チケットの作業ブランチ（from）は worktree のない長く続くブランチなので、ここで to を merge して push しない：
        // from を base にした別のチケットの PR で入れる（promote-next.ts の backMergeStep）。起票は人に聞く
        if (promote) {
          const bring = backMergeStep({ id, promote, ref, conflict: false });
          return make("merge_base", null, bring.commands, bring.ask, runningOf(REVIEW_STEP));
        }
        return make(
          "merge_base",
          null,
          [
            `In the worktree of the work branch (worktree of ${dg(`ticket show ${id}`)}), with no uncommitted changes and at the pushed tip, run git merge --no-ff ${facts.base ? shellQuote(ref) : ref} -m "<message by the repository's convention>" (dg next has just fetched it; give the message with -m, because a merge with no terminal takes git's default message)`,
            `If the merge stops on a conflict, run git merge --abort and do not resolve it here: ask a sub-agent to fix it (${marker(fixStep)}, and tell it to merge ${ref} into the work branch, resolve the conflict, and push). A merge resolved by hand does not keep the review`,
            local
              ? "When the merge is made with no conflict, push the work branch when the code has a remote (git push); with no remote, the local tip is judged"
              : "When the merge is made with no conflict, push the work branch (git push)",
          ],
          null,
          runningOf(REVIEW_STEP),
        );
      }
      return facts.ticket.status === "in_progress" && st.review_passed
        ? // dg pr ready が品質ゲートを判定してから gh pr ready を呼ぶ（t545）。
          // このブランチの見直しの Run が開いたままなら、ready にせず終わりを待つ（t664）。見直しの途中で段を low・free に
          // 下げたときに当たる。見直しの Run はフックが閉じるので、置いて進むと、ready・マージの後まで開いた Run が残り、ほかの手と重なる。
          // 終われば段が見直しを判定しないので、結果によらず ready の手になる
          // local は dg ready が同じゲートを判定してチケットを review に進めるので、照合（sync）を待たない
          make(
            "ready",
            null,
            local ? [dg(`ready ${id}`)] : [dg(`pr ready ${id}`), dg("sync")],
            null,
            runningOf(REVIEW_STEP),
          )
        : // 手直しの Run も印でフックが開く。理由は直すエージェントが run retry-reason で書き足す（RN-8）
          make("fix", fixStep, [
            ...delegate("fix the findings"),
            marker(fixStep),
            `The fixing agent (the same model as the implementation) first runs ${dg(`run retry-reason ${id} --reason <summary of the finding to fix>`)}`,
            `Fix on the same branch and ${pushNote}`,
          ]);
    case "ready":
    // マージの手は review → done の境目の値に合わせる（wait-merge.ts）。workflow.yaml に誤りがあって読めなければ
    // Core の既定で案内する（マージのコマンドが誤りを知らせる）
    {
      const { commands, ask } = waitMergeStepOf({
        id,
        pr: facts.ticket.pr,
        local,
        policy: operationPolicy(ctx.store.workflow?.resolved ?? DEFAULT_WORKFLOW, {
          command: local ? "merge" : "pr.merge",
          move: { from: "review", to: "done" },
        }),
      });
      return make("wait_merge", null, commands, ask);
    }
  }
}

/**
 * done になったチケットの手に載せる、統合チケットの起票の勧めを集める（EX-13）。候補はカンバンの事実から決め（promote-next.ts の
 * promoteCandidatesOf）、候補があるときだけ、その from と to を取り込んで変更があるかを読む（close-base.ts の
 * readBoardPromotion。閉じる前の確かめと同じ読み）。勧めるかを決めるのは読まない関数（suggestPromotes）。done のチケットで
 * だけ集めるのは、統合の時機がチケットの終わり（Epic・Iteration の最後の 1 枚）に来るためと、進めている途中の dg next を
 * 取り込みで待たせないため。まとまりのチケットは、閉じる前の確かめと同じ選び方（promote-next.ts の groupTicketsOf）
 */
async function promoteSuggestionOf(
  ctx: CommandContext,
  ticket: Ticket,
): Promise<SuggestionStep | null> {
  const tickets = [...ctx.store.tickets.values()].map((d) => d.data);
  const epic = ticket.epic ? ctx.store.epics.get(ticket.epic)?.data : undefined;
  const iteration = ticket.iteration ? ctx.store.iterations.get(ticket.iteration)?.data : undefined;
  const candidates = promoteCandidatesOf({
    epic: epic && {
      id: epic.id,
      open: epic.status === "open",
      base: epic.base,
      baseCreated: epic.base_created?.branch,
      tickets: groupTicketsOf({ kind: "epic", id: epic.id }, tickets),
    },
    iteration: iteration && {
      id: iteration.id,
      open: iteration.status !== "closed",
      base: iteration.base,
      baseCreated: iteration.base_created?.branch,
      tickets: groupTicketsOf({ kind: "iteration", id: iteration.id }, tickets),
    },
    defaultBase: ctx.store.config.git.base_branch,
    openPromotes: tickets.flatMap((t) => (t.promote && !isTerminal(t.status) ? [t.promote] : [])),
  });
  const reads = new Map<string, PromotionRead>();
  for (const c of candidates) reads.set(promotionKeyOf(c), await readBoardPromotion(ctx, c));
  return promoteSuggestionStep(suggestPromotes(candidates, reads));
}

/**
 * リリースのチケット（ラベル release-<S> で作業ブランチを持つ）の、PR を出す手（ready）とマージを待つ手（wait_merge）の最初に、
 * release の場面の検証を回すコマンド（dg gate release <id>）を置く。release の場面に検証を割り当てたボードでだけ呼ぶ。
 * リリースの関所（dg checkpoint release <S>）は、そのチケットの今の先端で通った結果を覚えていなければ拒む（checkpoint.ts）ので、
 * 先端が決まる手（PR を出す前と、マージを頼む前）で回させる。実行中の Run を待つ手とほかの手は変えない
 */
export function withReleaseGate(step: NextStep, iteration: string): NextStep {
  if ((step.kind !== "ready" && step.kind !== "wait_merge") || step.running_run !== null)
    return step;
  return {
    ...step,
    commands: [
      dg(`gate release ${step.ticket}`),
      `${step.ticket} is a release ticket of ${iteration}: the release checkpoint (dg checkpoint release ${iteration}) is refused until the verification of the release scene has passed on the pushed tip of this ticket, so run the command above first, and again after any new commit`,
      ...step.commands,
    ],
  };
}

/**
 * 別のセッションが予約して進めているチケットの手（PL-7。t1149）。進める手（コマンド・サブエージェントに頼む文・モデル）を
 * 返さず、どのセッションが進めているかと越え方（拒否の文。claim-judge.ts の decideSessionClaim）だけを返す。段階はそのまま出す
 */
export function heldStepOf(step: NextStep, message: string): NextStep {
  return {
    ...step,
    kind: "wait_session",
    step: null,
    running_run: null,
    model: null,
    commands: [message],
    ask_human: null,
    brief: null,
  };
}

// 要件 EX-3・EX-5（次の一手と段階）・TK-9（段が low・free の見直しの省略）・WF-8（列の WIP の上限）・PL-7（別のセッションの予約）・
// EX-13（統合チケットの起票の勧めと、統合の PR の競合の直し方）
export const next = defineCommand({
  name: "next",
  positionals: ["ticket"],
  group: "next",
  summary:
    "Return the next step for a ticket. The stage (same as ticket show) is one of: todo (can be started), blocked (waiting on a Plan or on unfinished dependencies), " +
    "awaiting_approval (a todo ticket in a Plan awaiting approval; the step is wait_human and plan gives the Plan), " +
    "claimed (no PR), implemented (PR exists, no review), reviewing (a review is running), reviewed (the review of the last push has closed, judged the same way as review of dg gate; review_passed says whether it passed), " +
    "fixed (a push after the last review, or the last review has no result), ready (the review passed and a PR was opened), merged (done), closed (abandoned), " +
    `waiting_human (a Run is waiting for a person, the fix after the last review closed with failure or interrupted, or reviews that raised heavy findings went past ${FIX_ROUNDS_LIMIT} times). Whether the PR is a draft is seen in status (a PR with in_progress is a draft). ` +
    "For a ticket whose gate level is low or free, a PR skips the review: a draft is reviewed with review_passed (the ready step), otherwise ready (wait_merge). " +
    "When config's review.mode is local (no PR is used), the stages after claimed are judged the same way, with these differences: a ticket leaves claimed when the last implementation Run on its work branch closed with success (instead of when a PR exists), a ticket in progress counts as a draft and one in review as marked ready, the review compares with the tip of the work branch (the local tip when the code has no remote), the ready step gives dg ready <id>, and wait_merge gives dg merge <id> instead of dg pr ready and dg pr merge, followed by dg sync, which moves the merged ticket to done (there, " +
    NEVER_OVERRIDDEN_LOCAL +
    "). For a ticket whose merge dg merge has already recorded (merged of dg ticket show) and that is not done yet, wait_merge asks nothing (ask_human is null): commands give dg merge <id>, which only finishes the recorded merge, and dg sync. " +
    "The stage is derived from the facts of Runs (implementation, review, and fix Runs and their results, and the mark of waiting for a person), the PR, the work branch, and Plan waits. " +
    "A review result held with no review Run counts as a review the same way as in dg gate. " +
    "It returns the kind of step (kind: implement, review, fix, merge_base, ready, wait_merge, wait_deps, wait_human, wait_session, done), the step to open, the Run in progress, the Plan's tier, scope, and approach, the commands to call (commands; delegate to a sub-agent. In a session that dg hooks have reached, implement and fix are always delegated, even when the model is the parent's and the fix is small, and the commands say so first. Only when no dg hook reaches the session (the mark opens no Run), the parent may proceed on its own: the implement claim drops --no-run and does not use the mark, and an agent that dg cannot tell from the environment (dg tells only the agents it has an Adapter for; see dg guide run) adds --agent <its name> to it and to the claim for a fix (without it the claim opens no Run). The implement claim follows the decide value of the Workflow's todo → in_progress boundary (dg workflow show gives its value): when it asks for a person's approval, the claim carries --approved-by human, with a sentence that says when to pass it and when to pass --auto instead; when only a person may start a ticket, it is a sentence asking a person to claim. For implement, review, fix, merge_base, and ready steps, if that step's Run is already running, or an implementation Run or a fix Run on this branch that has no push since it started is running (for the merge_base and ready steps, also a review Run on this branch, such as one left open when the gate level was lowered), it waits for that to end instead of starting another. For implement, review, and fix steps it does not wait for a Run left over from a crashed session: a Run opened by a sub-agent of a different session whose record has not been written for 30 minutes. It returns the steps to ask again with the mark, and says that asking again closes that Run as interrupted. A newer record, an unknown session, and a Run the parent opened itself are still waited for), and the questions to ask a person (ask_human). " +
    "Before the ready step, when the gate level is high or low and the remote tip of the work branch does not contain the current tip of base (dg fetches base to compare, only at this point), the step is merge_base instead: commands tell the parent to merge base into the work branch in its worktree and push, and, when the merge stops on a conflict, to abort it and ask a sub-agent to fix it with the mark (a merge that only brings base in keeps the review, and one resolved by hand does not). It opens no Run. At free, and when base cannot be read, the step stays ready. " +
    "For wait_merge, commands give the gate judgment and then the merge in the form that fits the decide value of the Workflow's review → done boundary (dg workflow show gives its value). When it asks for a person's approval, it is dg pr merge <id> --approved-by human, to run only after a person approves (when declined, do not merge), and ask_human also says whether --auto skips the approval in a flow that a person started with --auto (only when the value is ask_unless_auto; dg next does not know how the flow was started). When only a person can merge, it is a sentence asking a person to run dg pr merge <id>. In both, ask_human says to tell a person in plain text that the PR can be merged and to go on with other tickets without waiting for the answer, asking with choices only when nothing is left to start or wait for " +
    '(the "Merging after approval" section of dg guide work defines it). ' +
    "When the value needs no approval, it is dg pr merge <id> with no approval flag, to run at once, and ask_human leaves a question only for a PR that does not meet the gate. Whatever the value, a PR that does not meet the gate is merged only when a person approves it anyway, and " +
    NEVER_OVERRIDDEN +
    ". " +
    "For a done ticket (kind done), it suggests filing a promote ticket (dg ticket create --promote-from <from> --promote-to <to>) that merges the base branch of the ticket's open Epic, or of its Iteration that is not closed, into config's git.base_branch, when dg created that branch (base equal to base_created.branch of dg epic show or dg iteration show, whatever config's git.branching.mode is now), every ticket of that Epic or Iteration is done (abandoned tickets and promote tickets aside, and for an Iteration also the release tickets labeled release-<S>), and the branch has changes that git.base_branch does not have: ask_human asks a person whether to file it, and commands give the dg ticket create to run only after the person approves (also in a flow started with --auto), which puts the ticket in that Epic or Iteration. dg fetches the two branches to compare them, only for a done ticket; a pair that cannot be compared (a branch is missing, the fetch fails, or git fails to merge them; a conflict is not a failure and counts as changes), one whose merge would not change <to>, one whose tip is still the tip that a done promote ticket with the same branches merged (as dg epic close --help says), and one that an unfinished promote ticket already merges are not suggested. When the pull request of such a done promote ticket cannot be read (gh is missing or fails), the two tips alone decide, and ask_human names the pull request and the reason, as the rejection of dg epic close and dg iteration close does. While such a branch has changes that git.base_branch does not have, dg epic close and dg iteration close are rejected (see their help). " +
    "For a promote ticket that has a pull request, when the tip of its branch (from) conflicts with the current tip of its base (to), the step is wait_human whatever the stage after claimed: ask_human asks a person whether to file a ticket whose base is from, and commands give the steps (create it and set its base to from, merge to into its work branch and resolve the conflict there, and merge its pull request into from with a merge commit, because a squash would bring the conflict back). from is never merged into or pushed to directly. The merge_base step of a promote ticket gives the same steps with ask_human, without a conflict to resolve; it is not returned when from lacks only merge commits of to that carry no changes of their own (an earlier promote merged with a merge commit), because the gate's base condition is then met as it is (dg gate --help). With review.mode local, the conflict is not read. " +
    "For a ticket labeled release-<S> that has a work branch (the release PR's ticket of the Iteration <S>, or a promote ticket of the release), when the Workflow's verify assigns a verification to the release scene, commands of the ready and wait_merge steps start with dg gate release <id> and a sentence that says why: the release checkpoint is refused until it has passed on the ticket's pushed tip (dg checkpoint --help). A board that assigns nothing to the release scene gets the usual steps. " +
    "For a review step, commands start with dg gate review <id>, which the parent runs before it launches the reviewer (the verification of the review scene, on the pushed tip; dg gate --help): when it does not pass, the parent does not launch the reviewer and has the failure fixed first. " +
    "For implement, review, and fix steps it includes the text to paste into a sub-agent (brief, the same as dg brief). " +
    "For implement and fix steps it includes the model to launch (model) (the Plan's tier maps to config's models.<tier>; a ticket with no tier is standard. When the mapping is empty, and for review and other steps, it is null, meaning the parent's model). " +
    "A ticket in the waiting_human stage is wait_human. Read it after bringing in the work branch. A ticket in the awaiting_approval stage is wait_human too (a person approves its Plan). " +
    "A todo ticket that claim would refuse because of its Iteration (planned while another is active, or closed; a ticket in progress or in review must be in the active Iteration) is wait_human too, and ask_human gives the reason and the ways out. " +
    "When a column has more tickets than its WIP limit (wip in workflow.yaml; dg workflow show), it warns, and the step that starts a todo ticket puts first in commands a step to advance tickets in the columns further along (for that step, in_progress at its limit counts as over, since claiming adds one). Starting is not refused, and config's work.parallel is a separate setting. " +
    "It also warns with the dg hook warnings not reported yet (see dg hook --help), and with the installed dg Skills that are older than this dg, or that a dg of the same version wrote with different contents (update them with dg skill install; Skills written by a newer dg are not reported). " +
    "With --reserve, the calling session reserves the ticket before advancing it (pass it when you advance the ticket, as the steps of dg guide work do; not when you only look). When another live session of the same user has reserved the ticket, or the open Plan that includes it (dg plan show <p> --reserve), an agent gets kind wait_session with no step to advance: commands has one sentence that names that session and says how to take the work over (--reserve --take-over moves the reservation of the ticket to the calling session), and model and brief are null. A person's call and a call whose session is unknown get the usual step with a warning. A done or abandoned ticket is not reserved. " +
    "It writes nothing but the mark of the reported hook warnings and, with --reserve, the reservation, both in deguboard-local",
  input: z.object({
    ticket: ticketRef,
    ...reserveFields,
  }),
  write: false,
  needs: "store",
  async run(ctx, input) {
    requireReserveWithTakeOver(input);
    const ticket = ctx.store.require("ticket", input.ticket).data;
    // base の取り込みは、先端のマージコミットを読むときと ready の前に base を読むときで 1 回にまとめる
    const fetchBase = fetchBaseOnce(repoOfTicket(ctx, ticket));
    const facts = await withPromoteConflict(
      ctx,
      await withBaseFact(
        ctx,
        await stageFactsOf(ctx, ticket, { fetch: true, fetchBase }),
        fetchBase,
      ),
      fetchBase,
    );
    const env = ctx.env ?? process.env;
    const found = nextOf(ctx, facts, {
      promoteSuggestion: ticket.status === "done" ? await promoteSuggestionOf(ctx, ticket) : null,
      hooksReach: await hooksReachSession(ctx.repo.localDir, env),
      crashed: await crashedSubagentRuns(ctx, facts.runs, sessionOf(ctx, undefined)),
    });
    // 別のセッションが予約したチケット（予約した Plan のチケットを含む）は、進める手を返さない（PL-7。reservations.ts）。
    // --reserve は呼んだセッションの予約を書き、付けない呼び出しは判定だけで何も書かない。終わったチケットは進めないので見ない
    const reserved: string[] = [];
    const held = isTerminal(ticket.status)
      ? undefined
      : input.reserve
        ? await reserve(ctx, { ticket: ticket.id }, input, reserved)
        : await judgeReservedNext(ctx, ticket.id).then((d) => {
            if (d.kind === "reject") return d;
            if (d.warning) reserved.push(d.warning);
            return undefined;
          });
    // 新しく着手する手（todo の implement）にだけ、先の列を進める手を前に置く。ほかの手はそのチケット自身を先へ進める
    const starting = !held && found.kind === "implement" && found.stage.name === "todo";
    const wip = wipCheckOf(ctx, starting);
    // リリースのチケットには、release の場面に検証を割り当てたボードでだけ、その検証を回す手を足す（EX-9）
    const releaseOf =
      ticket.iteration !== undefined &&
      ticket.branch !== undefined &&
      releaseLabeled(ticket.iteration)(ticket) &&
      resolveScene(ctx.store.verifySettings(), "release").kind !== "unassigned"
        ? ticket.iteration
        : null;
    const step = held
      ? heldStepOf(found, held.message)
      : starting && wip.step !== null && found.running_run === null
        ? { ...found, commands: [wip.step, ...found.commands] }
        : releaseOf !== null
          ? withReleaseGate(found, releaseOf)
          : found;
    const role = BRIEF_ROLE_OF[step.kind];
    // フックが結ばなかった見直しを数えたときは知らせる。段階の手によらず出す（t702）
    const unlinked = unlinkedReviewWarning(env, ticket.id, facts.runs, ticket.branch_at);
    // フックの中で出た警告は誰にも届いていないので、まだ知らせていないものをここで知らせる（t756）
    // 入れてある dg の Skill が今の dg のものより古ければ、それも知らせる（t858）
    const extra = [
      ...reserved,
      ...wip.warnings,
      ...(unlinked ? [unlinked] : []),
      ...(await takeHookWarnings(ctx.repo.localDir)),
      ...(await staleSkillWarningsOf(ctx.repo.topLevel, env)),
    ];
    // 実行中の Run を待つ手には文を出さない（貼ると Run が重なる）。running_run が入るのは待つ手だけ
    if (!role || step.running_run !== null) return ok(step, undefined, extra);
    const { brief, warnings } = await briefOf(ctx, ticket, role);
    return ok({ ...step, brief: brief.text }, undefined, [...warnings, ...extra]);
  },
});

export const nextCommands = [next];
