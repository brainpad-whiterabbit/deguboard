import { describe, expect, it } from "vitest";
import { doneTicketsWithoutImplementRun } from "./metrics.js";
import { emptyUsage, type Run } from "./run.js";
import {
  expectsImplementRun,
  inRunGapScope,
  runGapFindings,
  runGapNeedsCommits,
  type BranchCommit,
} from "./run-gaps.js";
import type { Ticket } from "./ticket.js";

let seq = 0;
function run(over: Partial<Run> = {}): Run {
  seq += 1;
  return {
    id: `r20261031-040000-${String(seq).padStart(4, "0")}` as Run["id"],
    ticket: "t1",
    step: "implement",
    agent: "claude-code",
    model: "opus",
    started_at: "2026-10-31T04:00:00Z",
    finished_at: "2026-10-31T05:00:00Z",
    result: "success",
    error: null,
    retries: 0,
    retry_reasons: [],
    usage: emptyUsage(),
    tools: null,
    session: null,
    review: null,
    waited_seconds: null,
    check_seconds: null,
    waiting_since: null,
    settling_since: null,
    ...over,
  };
}

const AGENT = "Alice/agent";
const HUMAN = "Alice";
/** フックが届かない環境の印：フックが結ばなかった見直しの記録（capture: none） */
const hooklessReview = () =>
  run({
    step: "review",
    started_at: "2026-10-31T06:00:00Z",
    finished_at: "2026-10-31T06:00:00Z",
    capture: "none",
  });

const ticket = (over: Partial<Ticket> = {}) =>
  ({ id: "t1", status: "done", ...over }) as unknown as Ticket;

const codes = (findings: { code: string }[]) => findings.map((f) => f.code);

describe("実装の Run があるはずのチケット", () => {
  it.each([
    { assignee: AGENT, branch: "t1-x", expected: true },
    { assignee: AGENT, branch: undefined, expected: false },
    { assignee: HUMAN, branch: "t1-x", expected: false },
    { assignee: HUMAN, branch: undefined, expected: false },
    { assignee: undefined, branch: "t1-x", expected: false },
  ])("assignee $assignee・ブランチ $branch → $expected", ({ assignee, branch, expected }) => {
    expect(expectsImplementRun({ assignee, branch })).toBe(expected);
  });
});

describe("lint の実装の Run の抜け", () => {
  // agent か人 × ブランチの有無 × フックが届くか × 実装の Run の有無。PR に着いたチケットで見る。
  // 指摘するのは、agent がブランチを持って着手し、フックが届く環境で、実装の Run がないときだけ
  const cases = [AGENT, HUMAN].flatMap((assignee) =>
    [true, false].flatMap((hasBranch) =>
      [true, false].flatMap((hookReached) =>
        [true, false].map((hasRun) => ({
          assignee,
          hasBranch,
          hookReached,
          hasRun,
          expected: assignee === AGENT && hasBranch && hookReached && !hasRun,
        })),
      ),
    ),
  );
  it.each(cases)(
    "assignee $assignee・ブランチ $hasBranch・フックが届く $hookReached・Run $hasRun → 指摘 $expected",
    ({ assignee, hasBranch, hookReached, hasRun, expected }) => {
      const runs = [
        ...(hasRun ? [run({ finished_at: null })] : []),
        ...(hookReached ? [] : [hooklessReview()]),
      ];
      const findings = runGapFindings({
        ticket: { assignee, branch: hasBranch ? "t1-x" : undefined, pr: 12 },
        runs,
        commits: [],
      });
      expect(codes(findings).includes("lint_run_implement_missing")).toBe(expected);
    },
  );

  it("PR に着いていないチケットは、実装の Run がなくても指摘しない", () => {
    expect(runGapFindings({ ticket: { assignee: AGENT, branch: "t1-x" }, runs: [] })).toEqual([]);
  });

  it("文は PR の番号と実装の step を示す", () => {
    expect(
      runGapFindings({ ticket: { assignee: AGENT, branch: "t1-x", pr: 12 }, runs: [] }),
    ).toEqual([
      {
        code: "lint_run_implement_missing",
        message: "Reached PR 12, but there is no implementation Run (implement)",
      },
    ]);
  });
});

describe("lint のコミットと手直しの Run の抜け", () => {
  const agentTicket = { assignee: AGENT, branch: "t1-x", pr: 12 };
  const commit = (sha: string, at: string): BranchCommit => ({ sha, at });

  it("閉じた実装の Run の後で、どの Run の期間にも入らないコミットを数え、先頭の sha を示す", () => {
    const runs = [run()];
    const commits = [
      commit("bbbbbbbbbb", "2026-10-31T07:00:00Z"),
      commit("aaaaaaaaaa", "2026-10-31T06:00:00Z"),
      commit("cccccccccc", "2026-10-31T04:30:00Z"),
    ];
    const findings = runGapFindings({ ticket: agentTicket, runs, commits });
    expect(codes(findings)).toEqual(["lint_commit_outside_run"]);
    expect(findings[0]?.message).toMatch(
      /^2 commit\(s\) after a closed implementation Run \(bbbbbbb etc\.\)/,
    );
  });

  it("実装の Run の後のコミットが、後の Run（実行中を含む）の期間に入れば指摘しない", () => {
    const runs = [
      run(),
      run({ step: "fix", started_at: "2026-10-31T05:30:00Z", finished_at: null }),
    ];
    const commits = [commit("aaaaaaaaaa", "2026-10-31T06:00:00Z")];
    expect(runGapFindings({ ticket: agentTicket, runs, commits })).toEqual([]);
  });

  it("見直しの後のコミットに、見直しの後に開いた手直しの Run がなければ指摘する", () => {
    const runs = [
      run({ finished_at: null }),
      run({
        step: "review",
        started_at: "2026-10-31T05:00:00Z",
        finished_at: "2026-10-31T05:10:00Z",
      }),
    ];
    const commits = [commit("aaaaaaaaaa", "2026-10-31T06:00:00Z")];
    const findings = runGapFindings({ ticket: agentTicket, runs, commits });
    expect(codes(findings)).toEqual(["lint_run_fix_missing"]);
    expect(findings[0]?.message).toMatch(
      /^1 commit\(s\) after the review \(aaaaaaa etc\.\), but no fix Run \(fix\)/,
    );
  });

  it("見直しの後に手直しの Run を開いていれば指摘しない", () => {
    const runs = [
      run({ finished_at: null }),
      run({
        step: "review",
        started_at: "2026-10-31T05:00:00Z",
        finished_at: "2026-10-31T05:10:00Z",
      }),
      run({ step: "fix", started_at: "2026-10-31T05:10:00Z", finished_at: null }),
    ];
    const commits = [commit("aaaaaaaaaa", "2026-10-31T06:00:00Z")];
    expect(runGapFindings({ ticket: agentTicket, runs, commits })).toEqual([]);
  });

  it("フックが届かない環境（capture: none の見直し）は手直しの Run の抜けを指摘しない", () => {
    const runs = [run({ finished_at: null }), hooklessReview()];
    const commits = [commit("aaaaaaaaaa", "2026-10-31T07:00:00Z")];
    expect(runGapFindings({ ticket: agentTicket, runs, commits })).toEqual([]);
  });

  it("コミットを読めなかった（undefined）ときは、コミットの指摘を出さない", () => {
    expect(runGapFindings({ ticket: agentTicket, runs: [run()], commits: undefined })).toEqual([]);
  });

  it.each([
    { name: "ブランチがない", branch: undefined, runs: [run()], expected: false },
    {
      name: "Run がまだ開いている",
      branch: "t1-x",
      runs: [run({ finished_at: null })],
      expected: false,
    },
    { name: "閉じた実装の Run がある", branch: "t1-x", runs: [run()], expected: true },
    {
      name: "終わった見直しの Run がある",
      branch: "t1-x",
      runs: [hooklessReview()],
      expected: true,
    },
  ])("コミットが要るか：$name → $expected", ({ branch, runs, expected }) => {
    expect(runGapNeedsCommits({ branch }, runs)).toBe(expected);
  });
});

describe("lint が Run の抜けを見るチケット", () => {
  it.each([
    { status: "in_progress", iteration: "s1", iterationStatus: "active", expected: true },
    { status: "todo", iteration: undefined, iterationStatus: undefined, expected: true },
    { status: "done", iteration: "s1", iterationStatus: "active", expected: true },
    { status: "done", iteration: "s1", iterationStatus: "closed", expected: false },
    { status: "done", iteration: undefined, iterationStatus: undefined, expected: false },
    { status: "abandoned", iteration: "s1", iterationStatus: "active", expected: false },
  ] as const)(
    "$status・Iteration $iteration（$iterationStatus） → $expected",
    ({ status, iteration, iterationStatus, expected }) => {
      expect(inRunGapScope({ status, iteration }, iterationStatus)).toBe(expected);
    },
  );
});

describe("metrics の no_runs", () => {
  // agent か人 × ブランチの有無 × 実装の Run の有無。フックが届かない環境（capture: none）でも外さない（MT-3）
  const cases = [AGENT, HUMAN].flatMap((assignee) =>
    [true, false].flatMap((hasBranch) =>
      [true, false].flatMap((hookReached) =>
        [true, false].map((hasRun) => ({
          assignee,
          hasBranch,
          hookReached,
          hasRun,
          expected: assignee === AGENT && hasBranch && !hasRun,
        })),
      ),
    ),
  );
  it.each(cases)(
    "assignee $assignee・ブランチ $hasBranch・フックが届く $hookReached・Run $hasRun → 示す $expected",
    ({ assignee, hasBranch, hookReached, hasRun, expected }) => {
      const runs = [...(hasRun ? [run()] : []), ...(hookReached ? [] : [hooklessReview()])];
      const t = ticket({ assignee, branch: hasBranch ? "t1-x" : undefined });
      expect(doneTicketsWithoutImplementRun([t], runs, () => "implement")).toEqual(
        expected ? ["t1"] : [],
      );
    },
  );

  it("done でないチケットは示さない", () => {
    const t = ticket({ status: "review", assignee: AGENT, branch: "t1-x" });
    expect(doneTicketsWithoutImplementRun([t], [], () => "implement")).toEqual([]);
  });
});
