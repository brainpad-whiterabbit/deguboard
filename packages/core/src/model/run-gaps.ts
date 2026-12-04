// 実装・手直しの Run の抜けの判定（requirements.md RN-5・RN-6）と、実装の Run があるはずのチケットの規則。
// 規則は dg lint の抜けの指摘と dg metrics show の no_runs（MT-3）が共有する。
// git もファイルも読まない（作業ブランチのコミットと実行中の Run を読むのは commands/setup.ts の lint）

import { isAgentActorId } from "./actor.js";
import { isTerminal } from "./common.js";
import { OPENED_STEPS, REVIEW_STEP, type Run } from "./run.js";
import type { Ticket } from "./ticket.js";

/**
 * 実装の Run があるはずのチケット：エージェントが claim し、作業ブランチを持つもの。
 * 人の claim は Run を開かない（RN-5）。ブランチなしで着手したチケット（claim --without-branch。branch の記録がない）は
 * 親が自分で進める作業で、フックが届くセッションでは Run を残さない（RN-5。t1303）
 */
export function expectsImplementRun(ticket: Pick<Ticket, "assignee" | "branch">): boolean {
  return (
    ticket.assignee !== undefined && isAgentActorId(ticket.assignee) && ticket.branch !== undefined
  );
}

/**
 * lint が Run の抜けを見るチケット。終わったチケットは Run を後から作り直せないので見ない。
 * 閉じていない Iteration の done は直せるので見る。iterationStatus はチケットの Iteration の状態（ないときは undefined）
 */
export function inRunGapScope(
  ticket: Pick<Ticket, "status" | "iteration">,
  iterationStatus: string | undefined,
): boolean {
  return (
    !isTerminal(ticket.status) ||
    (ticket.status === "done" && ticket.iteration !== undefined && iterationStatus !== "closed")
  );
}

/** Run の抜けの指摘の 1 件（dg lint の issue の code と message） */
export interface RunGapFinding {
  code: "lint_run_implement_missing" | "lint_commit_outside_run" | "lint_run_fix_missing";
  message: string;
}

/** 作業ブランチのコミット（sha と時刻）。git log の順（新しいものから）で渡す */
export interface BranchCommit {
  sha: string;
  at: string;
}

/** 閉じた実装の Run の終わった時刻（ミリ秒） */
function closedImplementTimes(runs: readonly Run[]): number[] {
  return runs.flatMap((r) =>
    r.step === OPENED_STEPS.claim && r.finished_at !== null ? [Date.parse(r.finished_at)] : [],
  );
}

/** 見直しの Run が終わった時刻（ミリ秒）。その後のコミットには手直しの Run があるはず（t509） */
function reviewedTimes(runs: readonly Run[]): number[] {
  return runs.flatMap((r) =>
    r.step === REVIEW_STEP && r.finished_at !== null ? [Date.parse(r.finished_at)] : [],
  );
}

/**
 * 抜けの判定に作業ブランチのコミットが要るか。作業ブランチがあり、閉じた実装の Run か終わった見直しの Run があるときだけ要る
 * （lint は要るときだけ git を読む）
 */
export function runGapNeedsCommits(ticket: Pick<Ticket, "branch">, runs: readonly Run[]): boolean {
  return (
    ticket.branch !== undefined &&
    ticket.branch !== "" &&
    (closedImplementTimes(runs).length > 0 || reviewedTimes(runs).length > 0)
  );
}

/**
 * 1 枚のチケットの Run の抜けを指摘する。runs はそのチケットの Run（記録済みと実行中を重ねずに）、
 * commits は作業ブランチのコミット（runGapNeedsCommits が偽のとき、または読めなかったときは undefined で、コミットの指摘は出さない）。
 * - 実装の Run があるはずのチケット（expectsImplementRun）が PR に着いたのに、実装の Run がない
 * - 閉じた実装の Run の後のコミットが、どの Run の期間（開始から終わりまで。実行中は今まで）にも入らない
 * - 見直しの後のコミットがあるのに、見直しの後に開いた手直しの Run がない（コミットが修正かは分からないので安全網として出す）
 * フックが結ばなかった見直しの記録（capture: none）があるチケットは、フックが届かない環境で進めた作業で、
 * 実装や手直しの Run が残らないのは環境のせいなので、実装と手直しの Run の抜けは指摘しない（t702）
 */
export function runGapFindings(facts: {
  ticket: Pick<Ticket, "assignee" | "branch" | "pr">;
  runs: readonly Run[];
  commits?: readonly BranchCommit[] | undefined;
}): RunGapFinding[] {
  const { ticket, runs } = facts;
  const findings: RunGapFinding[] = [];
  const implStep = OPENED_STEPS.claim;
  const hookless = runs.some((r) => r.step === REVIEW_STEP && r.capture === "none");
  if (
    ticket.pr !== undefined &&
    expectsImplementRun(ticket) &&
    !runs.some((r) => r.step === implStep) &&
    !hookless
  )
    findings.push({
      code: "lint_run_implement_missing",
      message: `Reached PR ${ticket.pr}, but there is no implementation Run (${implStep})`,
    });
  if (!runGapNeedsCommits(ticket, runs)) return findings;
  const commits = facts.commits ?? [];
  const closedAt = closedImplementTimes(runs);
  if (closedAt.length > 0) {
    const lastClosed = Math.max(...closedAt);
    const outside = commits.filter((c) => {
      const at = Date.parse(c.at);
      return (
        at > lastClosed &&
        !runs.some(
          (r) =>
            Date.parse(r.started_at) <= at &&
            (r.finished_at === null || at <= Date.parse(r.finished_at)),
        )
      );
    });
    if (outside.length > 0)
      findings.push({
        code: "lint_commit_outside_run",
        message: `${outside.length} commit(s) after a closed implementation Run (${outside[0]?.sha.slice(0, 7)} etc.) fall in no Run's period. Do not rewrite the Run records. Check the content of the commits (git show <sha>) and tell a person (this also happens with a push or rebase by a person, or with a Run opened on another machine)`,
      });
  }
  const reviewedAt = reviewedTimes(runs);
  if (reviewedAt.length > 0) {
    const fixStep = OPENED_STEPS.reclaim;
    const lastReview = Math.max(...reviewedAt);
    const afterReview = commits.filter((c) => Date.parse(c.at) > lastReview);
    const fixedAfter = runs.some(
      (r) => r.step === fixStep && Date.parse(r.started_at) >= lastReview,
    );
    if (afterReview.length > 0 && !fixedAfter && !hookless)
      findings.push({
        code: "lint_run_fix_missing",
        message: `${afterReview.length} commit(s) after the review (${afterReview[0]?.sha.slice(0, 7)} etc.), but no fix Run (${fixStep}) after them. Do not rewrite the Run records. Check the content of the commits (git show <sha>) and tell a person whether they are fixes (this also happens with a push by a person or a rebase after the review, or with a Run opened on another machine)`,
      });
  }
  return findings;
}
