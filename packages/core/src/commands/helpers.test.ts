import { describe, expect, it } from "vitest";
import { UsageError } from "../errors.js";
import { idShapeOf, joinSuggestionSteps } from "./helpers.js";

describe("idShapeOf（ID の形だけを確かめる）", () => {
  it("未指定なら undefined を返す", () => {
    expect(idShapeOf(undefined, "iteration")).toBeUndefined();
  });

  it("番号だけでも接頭辞付きでも同じ ID に整える", () => {
    expect(idShapeOf("3", "iteration")).toBe("s3");
    expect(idShapeOf("s3", "iteration")).toBe("s3");
  });

  it("別の種類の ID は UsageError で拒む", () => {
    expect(() => idShapeOf("t3", "iteration")).toThrow(UsageError);
    expect(() => idShapeOf("t3", "iteration")).toThrow("t3 is not a iteration ID");
  });
});

describe("勧めを 1 つの手にまとめる（joinSuggestionSteps）", () => {
  const promote = { commands: ["p"], ask: "promote" };
  const backport = { commands: ["b1", "b2"], ask: "backport" };

  it("どちらもなければ null、片方だけならそのまま", () => {
    expect(joinSuggestionSteps([null, undefined])).toBeNull();
    expect(joinSuggestionSteps([promote, null])).toEqual(promote);
    expect(joinSuggestionSteps([undefined, backport])).toEqual(backport);
  });

  it("両方あれば、コマンドを並べ、聞く文をつなぐ", () => {
    expect(joinSuggestionSteps([promote, backport])).toEqual({
      commands: ["p", "b1", "b2"],
      ask: "promote. Also: backport",
    });
  });
});
