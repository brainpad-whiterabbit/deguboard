import { describe, expect, it } from "vitest";
import {
  hookRunResult,
  NO_LOCAL_COMMIT_ERROR,
  NO_PR_ERROR,
  NO_PUSHED_COMMIT_ERROR,
  reviewRunResult,
  type HookRunFacts,
} from "./hook-run-judge.js";
import { REVIEW_UNRECORDED } from "./run.js";

const START = "2026-12-04T10:00:00Z";
const BEFORE = "2026-12-04T09:59:59Z";
const AFTER = "2026-12-04T10:00:01Z";

const TIPS = [undefined, BEFORE, START, AFTER] as const;
/** 先端のコミットが開始と同じ秒か後か（秒までしか残らないので同じ秒も含める） */
const committedAt = (tipAt: string | undefined) => tipAt === START || tipAt === AFTER;

/** 形 × リモートの有無 × 先端の時刻 × PR の有無 × 見直しの記録の有無を、すべて並べる */
function* allFacts(step: HookRunFacts["step"]): Generator<HookRunFacts> {
  for (const local of [true, false])
    for (const codeRemote of [true, false])
      for (const tipAt of TIPS)
        for (const hasPr of [true, false])
          for (const reviewRecorded of [true, false])
            yield { step, local, codeRemote, startedAt: START, tipAt, hasPr, reviewRecorded };
}

describe("フックが閉じる実装の Run の結果（RN-7）", () => {
  it("PR を使う形は PR の有無だけで決め、先端・リモートの有無・見直しの記録は見ない", () => {
    for (const f of allFacts("implement")) {
      if (f.local) continue;
      expect(hookRunResult(f)).toEqual(
        f.hasPr ? { result: "success" } : { result: "failure", error: NO_PR_ERROR },
      );
    }
  });

  it("PR を使わない形は先端のコミットが開始と同じ秒か後なら success で、なければ error をリモートの有無で言い分ける。PR は見ない", () => {
    for (const f of allFacts("implement")) {
      if (!f.local) continue;
      const expected = committedAt(f.tipAt)
        ? { result: "success" }
        : {
            result: "failure",
            error: f.codeRemote ? NO_PUSHED_COMMIT_ERROR : NO_LOCAL_COMMIT_ERROR,
          };
      expect(hookRunResult(f)).toEqual(expected);
    }
  });

  it("統合チケットは、PR を使わない形なら先端によらず success（コミットするものがない）で、PR を使う形は普通のチケットと同じ（t1345）", () => {
    for (const f of allFacts("implement")) {
      const promoted = { ...f, promote: true };
      expect(hookRunResult(promoted)).toEqual(f.local ? { result: "success" } : hookRunResult(f));
    }
  });
});

describe("フックが閉じる手直しの Run の結果（RN-7）", () => {
  it("リモートがあれば形によらず、リモートの先端（push）が開始と同じ秒か後なら success で、failure は error を持たない", () => {
    for (const f of allFacts("fix")) {
      if (!f.codeRemote) continue;
      expect(hookRunResult(f)).toEqual(
        committedAt(f.tipAt) ? { result: "success" } : { result: "failure" },
      );
    }
  });

  it("PR を使わない形でリモートがなければ、ローカルの先端のコミットが開始と同じ秒か後なら success", () => {
    for (const f of allFacts("fix")) {
      if (f.codeRemote || !f.local) continue;
      expect(hookRunResult(f)).toEqual(
        committedAt(f.tipAt) ? { result: "success" } : { result: "failure" },
      );
    }
  });

  it("PR を使う形でリモートがなければ push できないので、先端によらず failure", () => {
    for (const f of allFacts("fix")) {
      if (f.codeRemote || f.local) continue;
      expect(hookRunResult(f)).toEqual({ result: "failure" });
    }
  });
});

describe("フックが閉じる見直しとほかの工程の Run の結果（RN-7・RN-9）", () => {
  it("見直しは結果の記録の有無だけで決め、形・リモート・先端・PR は見ない", () => {
    for (const f of allFacts("review"))
      expect(hookRunResult(f)).toEqual(reviewRunResult(f.reviewRecorded));
    expect(reviewRunResult(true)).toEqual({ result: "success" });
    expect(reviewRunResult(false)).toEqual({ result: "failure", error: REVIEW_UNRECORDED });
  });

  it("実装・手直し・見直しのほかの工程は、事実によらず success", () => {
    for (const f of allFacts("merge")) expect(hookRunResult(f)).toEqual({ result: "success" });
  });
});
