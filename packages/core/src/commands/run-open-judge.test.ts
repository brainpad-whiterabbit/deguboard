// claim と run start が Run を開くか・開かずに通すか・拒むかの決定（RN-5、ADR-025）を、git なしで組み合わせごとに確かめる。
// git を通す経路の代表は hook.test.ts（フックが届いたセッションの claim と run start）が見る

import { describe, expect, it } from "vitest";
import {
  decideRunOpen,
  selfRunStartRejection,
  selfRunWarning,
  type RunOpenFacts,
  type RunOpening,
} from "./run-open-judge.js";
import { runStart } from "./run.js";
import { ticketClaim } from "./ticket-claim.js";

const CLAIMS = ["claim", "reclaim", "claim_without_branch"] as const;
const OPERATIONS: readonly RunOpening[] = [...CLAIMS, "run_start"];
const stepOf = (operation: RunOpening) => (operation === "reclaim" ? "fix" : "implement");

const decide = (over: Partial<RunOpenFacts> & Pick<RunOpenFacts, "operation">) =>
  decideRunOpen({
    actorKind: "agent",
    hooksReach: false,
    noRun: false,
    retryReasons: false,
    ticket: "t1",
    step: stepOf(over.operation),
    ...over,
  });

describe("Run を開くか・開かずに通すか・拒むか（RN-5）", () => {
  it("フックが届く・届かない × 人・agent × 新しい claim・もう一度の claim・--without-branch・run start の組み合わせを網羅する", () => {
    const table = OPERATIONS.flatMap((operation) =>
      ([true, false] as const).flatMap((hooksReach) =>
        (["agent", "human"] as const).map((actorKind) => ({
          operation,
          hooksReach,
          actorKind,
          kind: decide({ operation, hooksReach, actorKind }).kind,
        })),
      ),
    );
    const row = (
      operation: RunOpening,
      hooksReach: boolean,
      actorKind: "agent" | "human",
      kind: "open" | "skip" | "reject",
    ) => ({ operation, hooksReach, actorKind, kind });
    expect(table).toEqual([
      // claim：フックが届くセッションの agent は開かない。届かないセッションの agent は開く。人は Run を持たない
      row("claim", true, "agent", "skip"),
      row("claim", true, "human", "skip"),
      row("claim", false, "agent", "open"),
      row("claim", false, "human", "skip"),
      row("reclaim", true, "agent", "skip"),
      row("reclaim", true, "human", "skip"),
      row("reclaim", false, "agent", "open"),
      row("reclaim", false, "human", "skip"),
      row("claim_without_branch", true, "agent", "skip"),
      row("claim_without_branch", true, "human", "skip"),
      row("claim_without_branch", false, "agent", "open"),
      row("claim_without_branch", false, "human", "skip"),
      // run start：フックが届くセッションの agent だけ拒む。人の run start は開く
      row("run_start", true, "agent", "reject"),
      row("run_start", true, "human", "open"),
      row("run_start", false, "agent", "open"),
      row("run_start", false, "human", "open"),
    ]);
  });

  it("フックが届くセッションの agent の claim は、印で頼む方法を警告で案内する。人の claim は知らせない", () => {
    for (const operation of CLAIMS) {
      const step = stepOf(operation);
      const decision = decide({ operation, hooksReach: true });
      expect(decision, operation).toEqual({
        kind: "skip",
        warning: selfRunWarning("t1", step, operation),
      });
      for (const hooksReach of [true, false])
        expect(decide({ operation, hooksReach, actorKind: "human" }), operation).toEqual({
          kind: "skip",
        });
    }
  });

  it("--no-run の claim は、フックが届いても届かなくても開かず、知らせない", () => {
    for (const operation of CLAIMS)
      for (const hooksReach of [true, false])
        for (const actorKind of ["agent", "human"] as const)
          expect(
            decide({ operation, hooksReach, actorKind, noRun: true }),
            JSON.stringify({ operation, hooksReach, actorKind }),
          ).toEqual({ kind: "skip" });
  });

  it("フックが届くセッションの agent の run start は、step によらず印で頼む方法をエラーの文で案内して拒む", () => {
    for (const step of ["investigate", "implement", "review", "fix", "merge"])
      expect(decide({ operation: "run_start", hooksReach: true, step }), step).toEqual({
        kind: "reject",
        message: selfRunStartRejection("t1", step),
      });
  });

  it("警告とエラーの文は、Run を開かなかった・拒んだことと、印の 1 行を書く", () => {
    const MARK = (step: string) =>
      `To keep a Run, put deguboard: ticket=t1 step=${step} on the first line of the text you give a sub-agent (the brief from dg next has it for implement and fix), and the hook opens and closes the Run`;
    const HEAD = (step: string) =>
      `dg hooks reach this session, so this claim opened no ${step} Run: in such a session only a sub-agent asked with the mark has a Run.`;
    expect(selfRunWarning("t1", "implement", "claim")).toBe(
      `${HEAD("implement")} Ask a sub-agent to implement t1 instead of doing it yourself, even when the model is the parent's and the change is small. ${MARK("implement")}. The claim itself was made as asked`,
    );
    expect(selfRunWarning("t1", "fix", "reclaim")).toBe(
      `${HEAD("fix")} Ask a sub-agent to fix t1 instead of doing it yourself, even when the model is the parent's and the change is small. ${MARK("fix")}. The claim itself was made as asked`,
    );
    expect(selfRunWarning("t1", "implement", "claim_without_branch")).toBe(
      `${HEAD("implement")} Work that needs no PR and that the parent does itself keeps no Run. ${MARK("implement")}. The claim itself was made as asked`,
    );
    expect(selfRunStartRejection("t1", "merge")).toBe(
      `dg hooks reach this session, so an agent cannot open a Run with run start: in such a session only a sub-agent asked with the mark has a Run. ${MARK("merge")}. Work the parent does itself keeps no Run`,
    );
  });

  it("もう一度の claim に渡した --retry-reason は、Run を開かないときは書かれなかったと警告に足す", () => {
    const decision = decide({ operation: "reclaim", hooksReach: true, retryReasons: true });
    expect(decision).toEqual({
      kind: "skip",
      warning: `${selfRunWarning("t1", "fix", "reclaim")}. The retry reasons were not recorded: the fix sub-agent writes them with run retry-reason`,
    });
    // 開くときは Run に書くので、決定は変わらない
    expect(decide({ operation: "reclaim", retryReasons: true })).toEqual({ kind: "open" });
  });

  it("新しい claim と --without-branch の claim は、--retry-reason を渡されても手直しの文を警告に足さない", () => {
    for (const operation of ["claim", "claim_without_branch"] as const) {
      expect(decide({ operation, hooksReach: true, retryReasons: true })).toEqual({
        kind: "skip",
        warning: selfRunWarning("t1", "implement", operation),
      });
    }
  });
});

describe("ticket claim と run start の --help が示す、フックが届くセッションでの Run の開き方（t1303）", () => {
  it("ticket claim の --help は、フックが届くセッションの agent の claim が Run を開かず、--no-run は警告を省くだけと示す", () => {
    expect(ticketClaim.summary).toContain(
      "For an agent in a session that no dg hook has reached, it then opens an implementation Run",
    );
    expect(ticketClaim.summary).toContain(
      "In a session that dg hooks have reached, an agent's claim opens no Run (run is null), whether it is a new claim, claiming again, or --without-branch",
    );
    expect(ticketClaim.input.shape.no_run.description).toContain(
      "In a session that dg hooks have reached, an agent's claim opens no Run either way, and this only leaves out the warning",
    );
    expect(ticketClaim.input.shape.retry_reasons.description).toContain(
      "When the claim opens no Run (a session that dg hooks have reached), the reasons are not recorded and a warning says so",
    );
  });

  it("run start の --help は、フックが届くセッションの agent の run start がどの段でも拒まれ、人と届かないセッションは開くと示す", () => {
    expect(runStart.summary).toContain(
      "In a session that dg hooks have reached, an agent's run start is rejected (REJECTED) for every step",
    );
    expect(runStart.summary).toContain(
      "A person's run start, and an agent's in a session that no dg hook has reached, open the Run",
    );
  });
});
