// dg lint：チケット・Epic・Iteration・Plan の間の食い違いの指摘（PL-3、IT-1、IT-4、TK-3、RN-5、RN-6）。ほかの用意のコマンドは setup.ts

import path from "node:path";
import { z } from "zod";
import { branchCommitTimes } from "../git/facts.js";
import { isFinishedSet, isTerminal } from "../model/common.js";
import { labelLintFindings } from "../model/label-lint.js";
import {
  openTicketReferences,
  referencePathCandidates,
  referencePathFindings,
} from "../model/reference-paths.js";
import { inRunGapScope, runGapFindings, runGapNeedsCommits } from "../model/run-gaps.js";
import type { Run } from "../model/run.js";
import { hasBodySection, parseAcceptance, type Ticket } from "../model/ticket.js";
import { peekRunningRuns } from "../run/record.js";
import type { Doc } from "../storage/documents.js";
import { pathExists } from "../storage/exists.js";
import type { Issue } from "../storage/issue.js";
import { LABELS_FILE } from "../storage/paths.js";
import { cyclePath, findCrossingCycle } from "../storage/wait-cycle.js";
import { defineCommand, ok } from "./define.js";
import { sortedDocs } from "./helpers.js";
import { repoOfTicket } from "./ticket-base.js";
import { workIterationDecision } from "./work-iteration.js";
import { WORK_ITERATION_RULE, WORK_STATUSES } from "./work-iteration-judge.js";

export const lint = defineCommand({
  name: "lint",
  group: "setup",
  summary:
    "Point out missing or empty recommended body sections (## Summary and ## Acceptance criteria; the Japanese headings ## 概要 and ## 受け入れ条件 are also read), unfinished tickets left in a closed Epic, tickets that moved past todo or abandoned without being in an Iteration when lint.require_iteration is true (except done tickets in closed Epics), open Epics and Plans whose tickets are all finished, cycles across an open Plan's after and depends_on, two or more active Iterations, and in_progress and review tickets whose Iteration is not active (planned or closed), with the ways out to ask a person. It points out, once per ticket, the file paths in ## References (or ## 参考) of todo, in_progress, and review tickets that are not in the working tree where dg runs. A path is a word with a slash that ends in a file extension or a slash, or a word outside parentheses without a slash that ends in a common file extension (such as .md, .ts, .json, .yaml, or .toml; such a word is also looked for in the folder of the path before it on the same line). URLs, text in backquotes that has a space (such as `dg metrics show --help`), ticket IDs, globs, and names starting with @ are not paths. Write (new) right after the path of a file that the ticket will create, and it is not flagged. When the axes of the labels are on (labels.axes lists axes; not when it is not written or empty), it also points out the drift between the labels and their vocabulary: each name that tickets carry but the vocabulary does not have, once per name with the number of tickets (names that procedures attach, audit, audit-, retro-, and release-, are left out), vocabulary that no ticket carries, or that only one ticket carries after an Iteration closed later than the label was added, names that differ only in case, vocabulary whose axis is not in labels.axes, todo, in_progress, and review tickets that carry two or more labels of one axis, and tickets that carry a name merged into another. Gaps in implementation and fix Runs (an agent got to a PR with no implementation Run, except on a ticket started with no branch, whose work keeps no Run; a commit after a closed implementation Run that falls within no Run's window, or a commit after a review with no fix Run) only look at unfinished tickets and done tickets in Iterations that are not closed. Unchecked acceptance criteria on done tickets are not flagged",
  input: z.object({}),
  write: false,
  needs: "store",
  async run(ctx) {
    const issues: Issue[] = [];
    const warn = (path: string, id: string, code: string, message: string) =>
      issues.push({ severity: "warning", code, path, id, message });
    for (const doc of ctx.store.tickets.values()) {
      if (!hasBodySection(doc.body, "summary"))
        warn(doc.path, doc.id, "lint_summary_missing", "The body has no ## Summary (or ## 概要)");
      const acceptance = parseAcceptance(doc.body);
      if (acceptance === undefined)
        warn(
          doc.path,
          doc.id,
          "lint_acceptance_missing",
          "The body has no ## Acceptance criteria (or ## 受け入れ条件) section",
        );
      else if (acceptance.length === 0)
        warn(doc.path, doc.id, "lint_acceptance_empty", "The acceptance criteria have no items");
      if (ctx.store.config.lint.require_iteration && !doc.data.iteration) {
        const status = doc.data.status;
        const closedEpic =
          doc.data.epic !== undefined &&
          ctx.store.epics.get(doc.data.epic)?.data.status === "closed";
        if (status !== "todo" && status !== "abandoned" && !(status === "done" && closedEpic))
          warn(
            doc.path,
            doc.id,
            "lint_iteration_missing",
            `Moved to ${status} without being in an Iteration`,
          );
      }
    }
    for (const doc of ctx.store.epics.values()) {
      if (!hasBodySection(doc.body, "summary"))
        warn(doc.path, doc.id, "lint_summary_missing", "The body has no ## Summary (or ## 概要)");
    }
    // Epic・Plan の状態と、所属するチケットの状態の食い違い。Iteration は閉じると終わっていないチケットを外すので見ない
    const tickets = [...ctx.store.tickets.values()];
    const finished = (t: Doc<Ticket>) => isTerminal(t.data.status);
    const unfinished = (members: Doc<Ticket>[]) =>
      members
        .filter((t) => !finished(t))
        .map((t) => t.id)
        .join(", ");
    for (const doc of ctx.store.epics.values()) {
      const members = tickets.filter((t) => t.data.epic === doc.id);
      const left = unfinished(members);
      if (doc.data.status === "closed" && left)
        warn(
          doc.path,
          doc.id,
          "lint_epic_closed_unfinished",
          `Unfinished tickets ${left} remain in a closed Epic`,
        );
      if (doc.data.status === "open" && isFinishedSet(members.map((t) => t.data.status)))
        warn(
          doc.path,
          doc.id,
          "lint_epic_finished_open",
          "All tickets are finished, but the Epic is open",
        );
    }
    for (const doc of ctx.store.plans.values()) {
      if (doc.data.closed_at !== undefined || doc.data.tickets.length === 0) continue;
      if (isFinishedSet(doc.data.tickets.map((id) => ctx.store.tickets.get(id)?.data.status)))
        warn(
          doc.path,
          doc.id,
          "lint_plan_finished_open",
          "All tickets are finished, but the Plan is open",
        );
    }
    // 開いた Plan の after と depends_on をまたぐ循環（PL-3）。直接の編集や、終わったチケットを戻したことでできたものを拾う
    for (const doc of ctx.store.plans.values()) {
      if (doc.data.closed_at !== undefined) continue;
      const crossing = findCrossingCycle(ctx.store, doc.data.tickets, doc.data.after);
      if (crossing)
        warn(
          doc.path,
          doc.id,
          "lint_plan_wait_cycle",
          `after and depends_on form a cycle: ${cyclePath(crossing, true)}`,
        );
    }
    // active の Iteration はカンバンに 1 つ（IT-1）。同時の start や直接の編集・マージで 2 つになったものを拾う
    const active = sortedDocs([...ctx.store.iterations.values()]).filter(
      (doc) => doc.data.status === "active",
    );
    if (active.length >= 2) {
      const ids = active.map((d) => d.id).join(", ");
      for (const doc of active)
        warn(
          doc.path,
          doc.id,
          "lint_iteration_multiple_active",
          `There are ${active.length} active Iterations (${ids})`,
        );
    }
    // 作業中（in_progress・review）のチケットの Iteration は active（IT-4）。規則の前に作業中になったものや、直接の編集・マージで
    // 外れたものを拾う。出口は戻し（return）の決定（work-iteration-judge.ts）と同じものを案内する。戻しは Iteration を開始しないので、
    // planned でほかに active がないときも開始を人に頼む出口になる。Iteration のないチケットは lint_iteration_missing が見る
    for (const doc of tickets) {
      if (!WORK_STATUSES.includes(doc.data.status)) continue;
      const decision = workIterationDecision(ctx, "return", doc.id, doc.data.iteration);
      if (decision.kind === "reject")
        warn(
          doc.path,
          doc.id,
          "lint_iteration_not_active",
          `${doc.data.status} in ${doc.data.iteration} (${decision.state}), but ${WORK_ITERATION_RULE}. Ask a person which to do: ${decision.ways}`,
        );
    }
    // ラベルと語彙のずれ。軸がオフのボードは見ない。判定は model/label-lint.ts。チケットの指摘はチケットに、語彙の指摘は labels.yaml に置く
    for (const f of labelLintFindings(
      ctx.store.teamConfig.labels.axes,
      ctx.store.labels,
      tickets.map((t) => t.data),
      [...ctx.store.iterations.values()].map((d) => d.data),
    )) {
      const doc = f.ticket === undefined ? undefined : tickets.find((t) => t.id === f.ticket);
      if (doc) warn(doc.path, doc.id, f.code, f.message);
      else
        issues.push({ severity: "warning", code: f.code, path: LABELS_FILE, message: f.message });
    }
    // References のパスで今ないもの。拾い方と判定は model/reference-paths.ts。本文はチケットごとに 1 回だけ解析し、
    // あるかは dg を呼んだ作業ツリーで候補をまとめて調べる
    const refs = openTicketReferences(
      tickets.map((t) => ({ id: t.id, status: t.data.status, body: t.body })),
    );
    const candidates = referencePathCandidates(refs);
    const found = await Promise.all(
      candidates.map((p) => pathExists(path.join(ctx.repo.topLevel, p))),
    );
    const existing = new Set(candidates.filter((_, i) => found[i]));
    const ticketById = new Map(tickets.map((t) => [t.id, t]));
    for (const f of referencePathFindings(refs, existing)) {
      const doc = ticketById.get(f.ticket);
      if (doc) warn(doc.path, doc.id, f.code, f.message);
    }
    // 実装・手直しの Run の抜け（RN-5・RN-6）。判定は model/run-gaps.ts。ここは記録済みと実行中の Run を重ねずに集め、
    // 判定がコミットを要るチケットだけ作業ブランチのコミットを読む
    const runsByTicket = new Map<string, Run[]>();
    const seen = new Set<string>();
    for (const run of [
      ...[...ctx.store.runs.values()].map((r) => r.data),
      ...(await peekRunningRuns(ctx.repo)),
    ]) {
      if (seen.has(run.id)) continue;
      seen.add(run.id);
      runsByTicket.set(run.ticket, [...(runsByTicket.get(run.ticket) ?? []), run]);
    }
    for (const doc of tickets) {
      const iterationStatus =
        doc.data.iteration === undefined
          ? undefined
          : ctx.store.iterations.get(doc.data.iteration)?.data.status;
      if (!inRunGapScope(doc.data, iterationStatus)) continue;
      const runs = runsByTicket.get(doc.id) ?? [];
      const commits =
        doc.data.branch !== undefined && runGapNeedsCommits(doc.data, runs)
          ? await branchCommitTimes(repoOfTicket(ctx, doc.data), doc.data.branch)
          : undefined;
      for (const f of runGapFindings({ ticket: doc.data, runs, commits }))
        warn(doc.path, doc.id, f.code, f.message);
    }
    return ok({ ok: issues.length === 0, issues });
  },
});
