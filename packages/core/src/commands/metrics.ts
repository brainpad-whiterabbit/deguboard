// 作業の実績の集計（requirements.md 6.6 MT-3・MT-6、ADR-029）。metrics show は runs/ の Run とチケットの行数を読み、表示のたびに求める（何も書かない）。
// metrics lines は done のチケットに PR の行数を後から記録する。metrics sources は振り返りの指標の元のデータ
// （PR か dg merge の記録のコミットが変えたファイル、ほかのチケットの ID の参照、不具合を直すチケットの元のチケットと原因の種類）をチケットごとに読む（MT-8。何も書かない）

import { z } from "zod";
import { fetchMergedCommitFiles, fetchMergedPrFiles, fetchMergedPrLines } from "../git/facts.js";
import { withWrite } from "../git/write.js";
import { idNumber, type TicketId } from "../model/id.js";
import {
  METRIC_UNITS,
  doneTicketsWithoutImplementRun,
  filterRuns,
  measureRuns,
  placeRun,
  referencedTickets,
  type MetricFilter,
  type MetricUnit,
  type MetricsReport,
} from "../model/metrics.js";
import { PR_UNUSED_REASON, prUnused } from "../model/review-mode.js";
import { OPENED_STEPS, runIdSchema, type FindingCause } from "../model/run.js";
import type { Ticket } from "../model/ticket.js";
import { defineCommand, ok } from "./define.js";
import { epicRef, idShapeOf, iterationRef, ticketRef } from "./helpers.js";
import { describeLinesRecorded } from "./setup.js";

export interface MetricsView extends MetricsReport {
  filter: MetricFilter;
  by: MetricUnit | null;
  /** 絞り込みに合う done のチケットで、実装の Run が 1 件もない ID（MT-3） */
  no_runs: string[];
}

export const metricsShow = defineCommand({
  name: "metrics.show",
  group: "metrics",
  summary:
    "Aggregate Runs. Filter by Run, ticket, Epic, Iteration, Agent, Model, or Step (Epic and Iteration follow each ticket's current value). Values that could not be read are not added and are counted in missing; Runs with estimated values are counted in estimated_runs. duration_seconds adds up the elapsed time of the Runs (started_at to finished_at), which includes waited_seconds, the time a Run waited for a request from its parent (counted from the conversation record when the Run is closed). active_seconds adds up the elapsed time minus the wait, for the Runs that have both; Runs whose wait could not be counted (a Run the parent opened itself, a Run of an agent whose Adapter does not count waits, and Runs from before waits were recorded) are not added as 0 and are counted in missing.waited_seconds and missing.active_seconds, so active_seconds can differ from duration_seconds minus waited_seconds. check_seconds adds up the time the Runs ran checks and tests in the foreground (the commands counted are in the description of metrics.check_commands; dg config show), including the time a command waited for a permission prompt; it is counted only for the agents named there, and Runs without it (Runs of other agents, Runs whose conversation record was not read, and Runs from before it was recorded) are not added as 0 and are counted in missing.check_seconds. check_ratio is the share of that time in the active time (0 to 1, rounded to three decimal places), over the Runs that have both check_seconds and active_seconds, so it can differ from check_seconds divided by active_seconds; it is null when no Run has both or their active time is 0. Tool counts (tools) are also added up per kind, and Runs without them are counted in missing.tools. tools.errors adds up the failed tool calls of the Runs (calls whose result carries the failure mark in the conversation record: a command that failed, an edit that did not match, a call that was denied or blocked by a hook); Runs without that count (Runs with no tools, Runs of an Adapter or a conversation record that gives no failure marks, and Runs from before the count was recorded) are not added as 0 and are counted in missing.tool_errors, and tools.errors is null when no Run has the count. Reviews recorded with no Run from a hook (capture: none) are counted as reviews only, and are left out of usage, time, and tools. reviews.causes adds up, for heavy and for light findings, the number of findings for each cause (the cause a reviewer gives each finding; see dg run review-result --help); review Runs with a result and no cause counts (Runs from before causes were recorded, and results passed as counts only) are not added and are counted in missing.review_causes, so their findings are in reviews.heavy and reviews.light but not in reviews.causes, and reviews.causes is null when no Run has cause counts. lines gives the changed lines of the tickets of the Runs (additions and deletions of each ticket's merged PR, recorded on the ticket by dg sync or dg metrics lines; a ticket is counted once however many Runs it has) and the tokens per changed line (per_line), split into output and input_cache (input + cache_read + cache_write), not divided as one total because cache_read is most of the tokens. per_line divides the tokens of the Runs on tickets that have lines by the lines (additions + deletions) of those tickets with at least one Run that has the value, rounded to one decimal place; it is null when there is nothing to divide by. Tickets with no lines (work with no PR, a PR not merged yet) are left out of per_line and counted in lines.missing. Promote tickets (tickets with promote, see dg ticket create --help) are left out of lines and per_line whether they have lines or not, because their PR carries again the changes of the tickets merged into the branch they bring in; they are counted in lines.excluded_promote, not in lines.missing, and their Runs stay in the other values. Use --by iteration to compare Iterations, and --by step or --by ticket to see where the tokens per line are high. Done tickets claimed by an agent that match the ticket-level filters (ticket, epic, iteration) and have no implement Run are listed in no_runs (tickets started with no branch, claim --without-branch, are left out: that work keeps no Run in a session that dg hooks have reached). Aggregates are not stored",
  input: z.object({
    run: runIdSchema.optional().describe("Only this Run"),
    ticket: ticketRef.optional().describe("Only Runs of this ticket"),
    epic: epicRef.optional().describe("Only Runs of tickets in this Epic"),
    iteration: iterationRef.optional().describe("Only Runs of tickets in this Iteration"),
    agent: z.string().min(1).optional().describe("Only Runs of this agent"),
    model: z.string().min(1).optional().describe("Only Runs of this model"),
    step: z
      .string()
      .min(1)
      .optional()
      .describe("Only Runs of this step (such as implement or review)"),
    by: z.enum(METRIC_UNITS).optional().describe("Also aggregate by this unit"),
  }),
  write: false,
  needs: "store",
  async run(ctx, input) {
    // 消えたチケットや Epic の Run も引けるよう、今あるかは確かめず ID の形だけ整える
    const filter: MetricFilter = Object.fromEntries(
      Object.entries({
        run: input.run,
        ticket: idShapeOf(input.ticket, "ticket"),
        epic: idShapeOf(input.epic, "epic"),
        iteration: idShapeOf(input.iteration, "iteration"),
        agent: input.agent,
        model: input.model,
        step: input.step,
      }).filter(([, v]) => v !== undefined),
    );
    const placed = [...ctx.store.runs.values()]
      .map((d) => d.data)
      .sort((a, b) => a.id.localeCompare(b.id))
      .map((run) => ({ run, at: placeRun(run, ctx.store.tickets.get(run.ticket)?.data) }));
    const report = measureRuns(
      placed,
      filter,
      input.by,
      (id) => ctx.store.tickets.get(id as TicketId)?.data,
    );

    // 集計に入った Run のうち、チケットが見つからないもの
    const lost = [
      ...new Set(
        filterRuns(placed, filter)
          .map((p) => p.run.ticket)
          .filter((id) => !ctx.store.tickets.has(id)),
      ),
    ];
    const warnings =
      lost.length > 0 && (filter.epic || filter.iteration || input.by)
        ? [
            `Tickets ${lost.join(", ")} not found, so the Epic and Iteration of those Runs are unknown`,
          ]
        : [];
    // done なのに実装の Run がないチケットは、Run の集計には現れないので別に示す（MT-3）。
    // 実装の Run の step は claim が開く step（RN-5。lint の確かめと同じ）。
    // フックが結ばなかった見直し（capture: none、t702）のチケットも示す。MT-3 は環境を問わず
    // 「実装の Run が 1 件もない done」を示すと決めており、lint は環境のせいとして外すが、ここでは外さない。
    // 実装の Run があるはずのチケットは lint と同じ規則（model/run-gaps.ts の expectsImplementRun）で決める
    const no_runs = doneTicketsWithoutImplementRun(
      [...ctx.store.tickets.values()].map((d) => d.data),
      [...ctx.store.runs.values()].map((d) => d.data),
      () => OPENED_STEPS.claim,
      filter,
    );
    if (no_runs.length > 0)
      warnings.push(`Done tickets with no implement Run: ${no_runs.join(", ")}`);
    const view: MetricsView = { filter, by: input.by ?? null, ...report, no_runs };
    return ok(view, undefined, warnings);
  },
});

/** `metrics lines` が 1 回に gh で読む PR の数の既定と上限（gh は 1 件ずつ直列に呼ぶ） */
const LINES_DEFAULT_LIMIT = 100;
const LINES_MAX_LIMIT = 1000;

export interface MetricsLinesView {
  /** 行数を記録したチケット */
  recorded: Array<{ id: string; pr: number; additions: number; deletions: number }>;
  /** 行数を取れなかったチケットと理由（マージされていない PR・gh で読めない） */
  skipped: Array<{ id: string; pr: number; reason: string }>;
  /** limit で今回は読まなかった、行数のない done のチケットの数 */
  remaining: number;
}

/**
 * 行数のない done のチケットに、記録した PR の行数を後から記録する（MT-6）。
 * 普段は照合がマージを見たときに記録するので、要るのはこの記録ができる前に done になったチケットと、
 * gh のないマシンの照合で done になったチケットだけ。sync のたびに done のチケットを gh で引き直すと、
 * マージされなかった PR の done を毎回読み続けるので、照合には入れずに人が呼ぶコマンドにする
 */
export const metricsLines = defineCommand({
  name: "metrics.lines",
  group: "metrics",
  summary:
    "Record the changed lines (additions and deletions) of the merged PR on done tickets that have a PR number and no lines yet, so that dg metrics show can give the tokens per line for them. dg sync records the lines when it sees the PR merged; this fills tickets that became done before lines were recorded, or where gh was not available. It reads each PR with gh pr view, one call per ticket, newest ticket first, up to --limit tickets per call (the rest are counted in remaining; call again to continue). A PR that is not merged or cannot be read is listed in skipped with the reason and nothing is written for it; such a ticket is read again on every call and counts toward --limit, so when skipped tickets fill the limit, raise --limit or narrow with --iteration to reach the older tickets. Tickets that already have lines are not rewritten",
  input: z.object({
    iteration: iterationRef.optional().describe("Only tickets in this Iteration"),
    limit: z
      .number()
      .int()
      .min(1)
      .max(LINES_MAX_LIMIT)
      .optional()
      .describe(
        `Maximum number of PRs to read in this call (default ${LINES_DEFAULT_LIMIT}, at most ${LINES_MAX_LIMIT})`,
      ),
  }),
  write: true,
  needs: "store",
  async run(ctx, input) {
    const iteration = idShapeOf(input.iteration, "iteration");
    const lacking = (t: Ticket): t is Ticket & { pr: number } =>
      t.status === "done" && t.pr !== undefined && t.lines === undefined;
    const targets = [...ctx.store.tickets.values()]
      .map((d) => d.data)
      .filter(lacking)
      .filter((t) => iteration === undefined || t.iteration === iteration)
      .sort((a, b) => idNumber(b.id) - idNumber(a.id));
    const batch = targets.slice(0, input.limit ?? LINES_DEFAULT_LIMIT);
    // gh は待ちが長くなりうるので、書き込みのロックの外で先に読む（sync の照合と同じ）
    const found: MetricsLinesView["recorded"] = [];
    const skipped: MetricsLinesView["skipped"] = [];
    for (const t of batch) {
      const got = await fetchMergedPrLines(ctx.repo, t.pr);
      if (got.lines) found.push({ id: t.id, pr: t.pr, ...got.lines });
      else skipped.push({ id: t.id, pr: t.pr, reason: got.reason });
    }
    const warnings = skipped.map(
      (s) => `${s.id}: the changed lines were not recorded (${s.reason})`,
    );
    const remaining = targets.length - batch.length;
    // 取れなかったチケットは行数のないままなので、次の呼び出しでも新しい順の先頭で limit の枠を使う。
    // 枠が取れなかったチケットで埋まると古いチケットに届かないので、届かせ方を案内する
    if (remaining > 0)
      warnings.push(
        `${remaining} done tickets with no lines were not read in this call (limit). Call again to continue` +
          (skipped.length > 0
            ? `. The ${skipped.length} skipped tickets are read again on every call and count toward the limit; if the same tickets keep being skipped, raise --limit or narrow with --iteration to reach the older tickets`
            : ""),
      );
    if (found.length === 0) return ok({ recorded: [], skipped, remaining }, undefined, warnings);
    const result = await withWrite(
      ctx,
      async () => {
        // gh を読んでいた間のほかのプロセスの書き込みを読み直す（sync の照合と同じ）。withWrite は取り込みがリモートの変更を
        // 入れたときしか読み直さないので、読み直さないと古い内容で判定し、古いファイルの中身で書き戻して他の変更を消す
        await ctx.store.rescan();
        const recorded: MetricsLinesView["recorded"] = [];
        for (const f of found) {
          // 読み直した今の内容で確かめ、読んだ後に変わった（done でなくなった・PR が変わった・もう記録された）チケットには書かない。
          // updated_at は変えない（チケットの中身の変更ではなく、後から足す計測の値なので、更新順を乱さない）
          const now = ctx.store.tickets.get(f.id as TicketId)?.data;
          if (!now || !lacking(now) || now.pr !== f.pr) continue;
          await ctx.store.update("ticket", now.id, {
            lines: { additions: f.additions, deletions: f.deletions },
          });
          recorded.push(f);
        }
        return recorded;
      },
      {
        message: (recorded) =>
          recorded.length > 20
            ? `Record changed lines of merged PRs on ${recorded.length} tickets`
            : describeLinesRecorded(recorded),
      },
    );
    return ok({ recorded: result.value, skipped, remaining }, result.write, warnings);
  },
});

/** `metrics sources` が 1 回に gh で読む PR の数の既定と上限（gh は 1 件ずつ直列に呼ぶ） */
const SOURCES_DEFAULT_LIMIT = 100;
const SOURCES_MAX_LIMIT = 1000;

export interface TicketSources {
  id: string;
  status: Ticket["status"];
  iteration: string | null;
  epic: string | null;
  /** 記録した PR の番号。なければ null */
  pr: number | null;
  /** マージされた PR（PR を使わない形では dg merge の記録の squash のコミット）が変えたファイルのパス。取れなければ null（理由は files_unknown） */
  files: string[] | null;
  /** files が null の理由。files があれば null */
  files_unknown: string | null;
  /** 題と本文に書かれた、ほかのチケットの ID（今あるチケットだけ。出た順） */
  refs: string[];
  /** 不具合を直すチケットの、元のチケットの ID（チケットに記録した origin。TK-12）。なければ [] */
  origin: string[];
  /** 元のチケットの変更が不具合を生んだ原因の種類（チケットに記録した origin_cause）。なければ null */
  origin_cause: FindingCause | null;
  /**
   * 前の版が backport チケットに記録した、元のチケットの ID（backport_of。TK-17。dg はもう書かない）。なければ null。
   * origin と別に返す：backport は元の変更の不具合ではないので、origin を数える手戻りの指標に入れない
   */
  backport_of: string | null;
}

export interface MetricsSourcesView {
  tickets: TicketSources[];
  /** limit で今回は読まなかった、読む元（PR か、PR を使わない形ではマージの記録）のあるチケットの数 */
  unread: number;
}

/** チケットの変えたファイルを読む元。読めないと先に決まるときは、その理由 */
export type FilesSource =
  | { pr: number; commit?: undefined; reason?: undefined }
  | { commit: string; pr?: undefined; reason?: undefined }
  | { reason: string; pr?: undefined; commit?: undefined };

/**
 * チケットの変えたファイルをどこから読むかを決める（git・gh を読まない。MT-8）。PR を使う形は記録した PR を gh で読む。
 * PR を使わない形（review.mode: local）は PR がないので、dg merge の記録（TK-14）の squash のコミットを git で読む。
 * 記録がなければ読まずに理由を返す（推測で埋めない）。PR を使わない形で PR の番号だけがあるチケット（形を変える前の作業）は、
 * gh を呼ばない理由を返す
 */
export function filesSourceOf(t: Pick<Ticket, "pr" | "merged">, local: boolean): FilesSource {
  if (!local)
    return t.pr === undefined ? { reason: "No PR is recorded on the ticket" } : { pr: t.pr };
  if (t.merged) return { commit: t.merged.commit };
  return t.pr === undefined
    ? { reason: "No merge is recorded on the ticket (dg merge records it)" }
    : { reason: PR_UNUSED_REASON };
}

/**
 * 振り返りの指標の元のデータを、チケットごとに返す（MT-8）。PR どうしで重なったファイルや、
 * ほかのチケットから生まれたチケットを、エージェントが git log と本文から手で数えずに済ませる。
 * refs は ID が書いてあることしか伝えないので、不具合を直すチケットは元のチケットと原因の種類を項目で持ち（TK-12）、それも返す。
 * ファイルのパスは Git のデータに写さない決まり（MT-4）なので、チケットに記録せず、呼ぶたびに gh（PR を使わない形では git）から読む
 */
export const metricsSources = defineCommand({
  name: "metrics.sources",
  group: "metrics",
  summary:
    "Read the data behind retrospective metrics for each ticket, without writing anything: files, the paths changed by the ticket's merged PR; refs, the IDs of other tickets written in its title and body; and origin and origin_cause, the tickets whose change caused the defect that this ticket fixes and the kind of cause, as recorded on the ticket. files comes from gh pr view, one call per ticket that has a PR number, newest ticket first, up to --limit tickets per call. When config's review.mode is local, gh is not called and files comes instead from the merge that dg merge recorded on the ticket: the paths changed by its squash commit, read with git (a renamed file gives its new path), with the same order and --limit. files is null when it cannot be read, with the reason in files_unknown (no PR recorded, the PR is not merged or not found, gh is not available or failed, gh returned only part of a PR with more than 100 files, no merge recorded when review.mode is local, the recorded commit is not in this clone, or not read because of --limit); it is never filled in by guessing, and null does not mean that no file changed. The tickets left unread by --limit are counted in unread; raise --limit or narrow the filter to read them. refs lists IDs in the form t12 in the order they appear, each once, leaving out the ticket itself and IDs with no ticket; it tells only that the ID is written, not why (a dependency, an origin, or an example). origin and origin_cause are the values recorded on the ticket with ticket create, import, or update (see dg ticket update --help); origin is [] and origin_cause is null when they are not recorded. They are never filled in from refs, and an empty origin does not mean that the ticket fixes no defect (tickets from before these were recorded have none). backport_of is the ticket whose change a backport ticket brought into another branch, as an earlier dg recorded it on the ticket (dg no longer writes it; null when not recorded); it is separate from origin, so a backport is not counted as rework of that ticket even though its body names it in refs. Filter by ticket, Epic, or Iteration (each ticket's current value); with no filter, every ticket is returned",
  input: z.object({
    ticket: ticketRef.optional().describe("Only this ticket"),
    epic: epicRef.optional().describe("Only tickets in this Epic"),
    iteration: iterationRef.optional().describe("Only tickets in this Iteration"),
    limit: z
      .number()
      .int()
      .min(1)
      .max(SOURCES_MAX_LIMIT)
      .optional()
      .describe(
        `Maximum number of PRs (merge records when review.mode is local) to read in this call (default ${SOURCES_DEFAULT_LIMIT}, at most ${SOURCES_MAX_LIMIT})`,
      ),
  }),
  write: false,
  needs: "store",
  async run(ctx, input) {
    const filter = {
      ticket: idShapeOf(input.ticket, "ticket"),
      epic: idShapeOf(input.epic, "epic"),
      iteration: idShapeOf(input.iteration, "iteration"),
    };
    const docs = [...ctx.store.tickets.values()]
      .filter(
        ({ data: t }) =>
          (filter.ticket === undefined || filter.ticket === t.id) &&
          (filter.epic === undefined || filter.epic === t.epic) &&
          (filter.iteration === undefined || filter.iteration === t.iteration),
      )
      .sort((a, b) => idNumber(a.data.id) - idNumber(b.data.id));
    const local = prUnused(ctx.repo);
    const sources = new Map(docs.map((d) => [d.data.id, filesSourceOf(d.data, local)]));
    // 読むのは、読む元のあるチケットを新しいものから limit 件まで（metrics lines と同じ順）
    const readable = docs
      .map((d) => d.data)
      .filter((t) => sources.get(t.id)?.reason === undefined)
      .reverse();
    const batch = readable.slice(0, input.limit ?? SOURCES_DEFAULT_LIMIT);
    const read = new Map<string, Awaited<ReturnType<typeof fetchMergedPrFiles>>>();
    for (const t of batch) {
      const source = sources.get(t.id);
      if (source?.pr !== undefined) read.set(t.id, await fetchMergedPrFiles(ctx.repo, source.pr));
      else if (source?.commit !== undefined)
        read.set(t.id, await fetchMergedCommitFiles(ctx.repo, source.commit));
    }

    const tickets = docs.map((doc): TicketSources => {
      const t = doc.data;
      const got = read.get(t.id);
      const unknown =
        sources.get(t.id)?.reason ??
        (got === undefined ? "Not read in this call (limit)" : (got.reason ?? null));
      return {
        id: t.id,
        status: t.status,
        iteration: t.iteration ?? null,
        epic: t.epic ?? null,
        pr: t.pr ?? null,
        files: got?.files ?? null,
        files_unknown: unknown,
        refs: referencedTickets({ id: t.id, title: t.title, body: doc.body }, (id) =>
          ctx.store.tickets.has(id as TicketId),
        ),
        // 記録した値をそのまま返す。refs から推し量って埋めない（書かれた ID は、元のチケットとは限らない）
        origin: t.origin ?? [],
        origin_cause: t.origin_cause ?? null,
        backport_of: t.backport_of ?? null,
      };
    });
    // 読む元のないチケット（PR の要らない作業・着手前・マージ前）は普通にあるので警告しない。読む元があるのに読めなかったものだけを知らせる
    const failed = tickets.filter((t) => read.has(t.id) && t.files === null);
    const warnings = failed.map(
      (t) => `${t.id}: the changed files are unknown (${t.files_unknown})`,
    );
    const unread = readable.length - batch.length;
    if (unread > 0)
      warnings.push(
        `${unread} tickets with ${local ? "a merge record" : "a PR"} were not read in this call (limit), and their files are null. Raise --limit or narrow with --iteration, --epic, or --ticket`,
      );
    return ok<MetricsSourcesView>({ tickets, unread }, undefined, warnings);
  },
});

export const metricsCommands = [metricsShow, metricsLines, metricsSources];
