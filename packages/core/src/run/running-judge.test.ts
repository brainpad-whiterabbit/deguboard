// 集計のある実行中の記録を消してよいかの組み合わせ（t1583）。git を通す経路の代表は record-running.test.ts
import { describe, expect, it } from "vitest";
import { judgeRunning, type RunningFate } from "./running-judge.js";

describe("judgeRunning（実行中の記録の扱い）", () => {
  const cases: Array<{
    name: string;
    summary: boolean;
    committed: boolean;
    writing: boolean;
    fate: RunningFate;
  }> = [
    {
      name: "集計がなければ実行中",
      summary: false,
      committed: false,
      writing: false,
      fate: "running",
    },
    {
      name: "集計がなければ、ほかの dg が書き込みの途中でも実行中",
      summary: false,
      committed: false,
      writing: true,
      fate: "running",
    },
    {
      // 集計のファイルがないのに HEAD にある（作業ツリーから消えた）ときも、ファイルで決める：実行中として読む
      name: "集計のファイルがなければ、HEAD にあっても実行中",
      summary: false,
      committed: true,
      writing: false,
      fate: "running",
    },
    {
      name: "集計がコミットの前なら、閉じた Run として扱い記録は残す",
      summary: true,
      committed: false,
      writing: false,
      fate: "closing",
    },
    {
      name: "集計がコミットの前で、書き込みの途中でも記録は残す",
      summary: true,
      committed: false,
      writing: true,
      fate: "closing",
    },
    {
      name: "集計が HEAD に入っても、ほかの dg が書き込みの途中（コミットを捨てうる）なら記録は残す",
      summary: true,
      committed: true,
      writing: true,
      fate: "closing",
    },
    {
      name: "集計をコミットし終えていれば、残った記録は消す",
      summary: true,
      committed: true,
      writing: false,
      fate: "leftover",
    },
  ];
  it.each(cases)("$name", ({ fate, ...facts }) => {
    expect(judgeRunning(facts)).toBe(fate);
  });
});
