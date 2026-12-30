// dg lint：チケット・Epic・Iteration・Plan の間の食い違いの指摘（PL-3、IT-1、IT-4、TK-3、RN-5、RN-6）。ほかの用意のコマンドは setup.ts。
// ここは事実（索引・作業ツリーのパス・Run・作業ブランチのコミット）を集めて指摘を並べるだけにし、判定は git・ファイルを読まない
// lint-judge.ts と、model/ の label-lint.ts・reference-paths.ts・run-gaps.ts に置く

import path from "node:path";
import { z } from "zod";
import { branchCommitTimes } from "../git/facts.js";
import { labelLintFindings } from "../model/label-lint.js";
import {
  openTicketReferences,
  referencePathCandidates,
  referencePathFindings,
} from "../model/reference-paths.js";
import { inRunGapScope, runGapFindings, runGapNeedsCommits } from "../model/run-gaps.js";
import type { Run } from "../model/run.js";
import { peekRunningRuns } from "../run/record.js";
import { pathExists } from "../storage/exists.js";
import type { Issue } from "../storage/issue.js";
import { LABELS_FILE } from "../storage/paths.js";
import { findCrossingCycle } from "../storage/wait-cycle.js";
import { defineCommand, ok } from "./define.js";
import {
  acceptanceFindings,
  epicFindings,
  iterationMissingFindings,
  iterationNotActiveFindings,
  multipleActiveFindings,
  planCycleFindings,
  planFinishedFindings,
  summaryFindings,
} from "./lint-judge.js";
import { repoOfTicket } from "./ticket-base.js";
import { workIterationFactsOf } from "./work-iteration.js";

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
    /** 指摘を doc のファイルと ID に置く */
    const warn = (
      doc: { path: string; id: string },
      findings: readonly { code: string; message: string }[],
    ) => {
      for (const { code, message } of findings)
        issues.push({ severity: "warning", code, path: doc.path, id: doc.id, message });
    };
    const tickets = [...ctx.store.tickets.values()];
    const epics = [...ctx.store.epics.values()];
    const plans = [...ctx.store.plans.values()];
    const iterations = [...ctx.store.iterations.values()];
    // 本文の節と、Epic・Plan・Iteration の状態の食い違い。判定は lint-judge.ts
    for (const doc of tickets) {
      const { status, iteration, epic } = doc.data;
      warn(doc, summaryFindings(doc.body));
      warn(doc, acceptanceFindings(doc.body));
      warn(
        doc,
        iterationMissingFindings({
          requireIteration: ctx.store.config.lint.require_iteration,
          status,
          iteration,
          epicStatus: epic === undefined ? undefined : ctx.store.epics.get(epic)?.data.status,
        }),
      );
    }
    for (const doc of epics) warn(doc, summaryFindings(doc.body));
    for (const doc of epics) {
      const members = tickets.filter((t) => t.data.epic === doc.id).map((t) => t.data);
      warn(doc, epicFindings(doc.data.status, members));
    }
    for (const doc of plans) {
      const statuses = doc.data.tickets.map((id) => ctx.store.tickets.get(id)?.data.status);
      warn(doc, planFinishedFindings(doc.data, statuses));
    }
    for (const doc of plans) {
      const crossing = findCrossingCycle(ctx.store, doc.data.tickets, doc.data.after);
      warn(doc, planCycleFindings(doc.data, crossing));
    }
    for (const f of multipleActiveFindings(iterations.map((d) => d.data))) {
      const doc = iterations.find((d) => d.id === f.iteration);
      if (doc) warn(doc, [f]);
    }
    for (const doc of tickets) {
      const { status, iteration } = doc.data;
      const facts = workIterationFactsOf(ctx, iteration);
      warn(doc, iterationNotActiveFindings({ ticket: doc.id, status, ...facts }));
    }
    // ラベルと語彙のずれ。軸がオフのボードは見ない。判定は model/label-lint.ts。チケットの指摘はチケットに、語彙の指摘は labels.yaml に置く
    for (const f of labelLintFindings(
      ctx.store.teamConfig.labels.axes,
      ctx.store.labels,
      tickets.map((t) => t.data),
      iterations.map((d) => d.data),
    )) {
      const doc = f.ticket === undefined ? undefined : tickets.find((t) => t.id === f.ticket);
      if (doc) warn(doc, [f]);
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
      if (doc) warn(doc, [f]);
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
      warn(doc, runGapFindings({ ticket: doc.data, runs, commits }));
    }
    return ok({ ok: issues.length === 0, issues });
  },
});
