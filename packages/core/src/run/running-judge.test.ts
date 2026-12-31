// 集計のある実行中の記録を消してよいかの組み合わせ（t1583）。git を通す経路の代表は record-running.test.ts
import { describe, expect, it } from "vitest";
import { judgeRunning, type RunningFate } from "./running-judge.js";

describe("judgeRunning（集計のある実行中の記録の扱い）", () => {
  const cases: Array<{
    name: string;
    committed: boolean;
    writing: boolean;
    fate: RunningFate;
  }> = [
    {
      name: "集計がコミットの前なら、閉じた Run として扱い記録は残す",
      committed: false,
      writing: false,
      fate: "closing",
    },
    {
      name: "集計がコミットの前で、書き込みの途中でも記録は残す",
      committed: false,
      writing: true,
      fate: "closing",
    },
    {
      name: "集計が HEAD に入っても、ほかの dg が書き込みの途中（コミットを捨てうる）なら記録は残す",
      committed: true,
      writing: true,
      fate: "closing",
    },
    {
      name: "集計をコミットし終えていれば、残った記録は消す",
      committed: true,
      writing: false,
      fate: "leftover",
    },
  ];
  it.each(cases)("$name", ({ fate, ...facts }) => {
    expect(judgeRunning(facts)).toBe(fate);
  });
});
