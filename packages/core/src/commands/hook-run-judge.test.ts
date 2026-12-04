import { describe, expect, it } from "vitest";
import {
  implementRunResult,
  NO_LOCAL_COMMIT_ERROR,
  NO_PR_ERROR,
  NO_PUSHED_COMMIT_ERROR,
} from "./hook-run-judge.js";

const START = "2026-12-04T10:00:00Z";
const BEFORE = "2026-12-04T09:59:59Z";
const AFTER = "2026-12-04T10:00:01Z";

describe("フックが閉じる実装の Run の結果（RN-7）", () => {
  it("PR を使う形は PR の有無だけで決め、作業ブランチの先端とコードのリモートの有無は見ない", () => {
    for (const codeRemote of [true, false])
      for (const tipAt of [undefined, BEFORE, START, AFTER]) {
        const base = { local: false, codeRemote, startedAt: START, tipAt };
        expect(implementRunResult({ ...base, hasPr: true })).toEqual({ result: "success" });
        expect(implementRunResult({ ...base, hasPr: false })).toEqual({
          result: "failure",
          error: NO_PR_ERROR,
        });
      }
  });

  it("PR を使わない形は、作業ブランチの先端のコミットが Run の開始と同じ秒か後なら success で、PR は見ない", () => {
    for (const codeRemote of [true, false])
      for (const hasPr of [true, false])
        for (const tipAt of [START, AFTER])
          expect(
            implementRunResult({ local: true, codeRemote, startedAt: START, hasPr, tipAt }),
          ).toEqual({ result: "success" });
  });

  it("PR を使わない形で開始より後のコミットがない・先端を読めないときは failure で、error はコードのリモートの有無で言い分ける", () => {
    for (const hasPr of [true, false])
      for (const tipAt of [undefined, BEFORE]) {
        const base = { local: true, startedAt: START, hasPr, tipAt };
        expect(implementRunResult({ ...base, codeRemote: true })).toEqual({
          result: "failure",
          error: NO_PUSHED_COMMIT_ERROR,
        });
        expect(implementRunResult({ ...base, codeRemote: false })).toEqual({
          result: "failure",
          error: NO_LOCAL_COMMIT_ERROR,
        });
      }
  });
});
