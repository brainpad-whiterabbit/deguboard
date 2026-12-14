import { describe, expect, it } from "vitest";
import { configFields } from "@deguboard/core";
import type { ConfigField } from "../types.js";
import { cellKey, COMMON_COLUMN, modelCellOf, modelGrid } from "./config-models.js";

const field = (key: string): ConfigField => ({
  key,
  type: "string",
  summary: key,
  description: key,
  default: "",
  scope: "local",
  clears_to_default: false,
});

describe("modelCellOf", () => {
  it("models.<tier> は共通の列、models.<agent>.<tier> は agent の列にし、ほかは表の欄にしない", () => {
    expect(modelCellOf("models.light")).toEqual({ tier: "light", column: COMMON_COLUMN });
    expect(modelCellOf("models.codex.heavy")).toEqual({ tier: "heavy", column: "codex" });
    // 段階でない葉・深すぎるキー・models の外は欄にしない
    expect(modelCellOf("models.sample")).toBeNull();
    expect(modelCellOf("models.a.b.light")).toBeNull();
    expect(modelCellOf("work.light")).toBeNull();
  });

  it("core の models.* の項目はどれも表の欄になる（段階か agent を足したときの漏れを防ぐ）", () => {
    const models = configFields().filter((f) => f.key.startsWith("models."));
    expect(models.length).toBeGreaterThan(3);
    for (const f of models) expect(modelCellOf(f.key), f.key).not.toBeNull();
  });
});

describe("modelGrid", () => {
  it("行は段階の順、列は共通を先に agent を項目の順に並べ、欄でない項目は rest に残す", () => {
    const { grid, rest } = modelGrid(
      [
        "commit.mode",
        "models.heavy",
        "models.codex.light",
        "models.light",
        "models.claude-code.light",
        "models.sample",
      ].map(field),
    );
    expect(rest.map((f) => f.key)).toEqual(["commit.mode", "models.sample"]);
    expect(grid!.tiers).toEqual(["light", "heavy"]);
    expect(grid!.columns).toEqual([COMMON_COLUMN, "codex", "claude-code"]);
    expect(grid!.cells.get(cellKey("light", "codex"))?.key).toBe("models.codex.light");
    expect(grid!.cells.get(cellKey("heavy", "codex"))).toBeUndefined();
  });

  it("共通の欄がなければ共通の列を出さず、欄が 1 つもなければ表を作らない", () => {
    expect(modelGrid([field("models.codex.light")]).grid!.columns).toEqual(["codex"]);
    expect(modelGrid([field("commit.mode")]).grid).toBeNull();
  });
});
