import { describe, expect, it } from "vitest";
import { configFields } from "@deguboard/core";
import type { ConfigField } from "../types.js";
import { modelRows, modelTierOf } from "./config-models.js";

const field = (key: string): ConfigField => ({
  key,
  type: "string",
  summary: key,
  description: key,
  default: "",
  scope: "local",
  clears_to_default: false,
});

describe("modelTierOf", () => {
  it("models.<tier> だけを表の欄にし、段階でない葉・前の版の agent ごとの鍵・models の外は欄にしない", () => {
    expect(modelTierOf("models.light")).toBe("light");
    expect(modelTierOf("models.heavy")).toBe("heavy");
    expect(modelTierOf("models.sample")).toBeNull();
    expect(modelTierOf("models.codex.heavy")).toBeNull();
    expect(modelTierOf("work.light")).toBeNull();
  });

  it("core の models.* の項目は全体の 3 段階だけで、どれも表の欄になる（段階を足したときの漏れを防ぐ）", () => {
    const models = configFields().filter((f) => f.key.startsWith("models."));
    expect(models.map((f) => modelTierOf(f.key))).toEqual(["light", "standard", "heavy"]);
  });
});

describe("modelRows", () => {
  it("行は段階の順に並べ、欄でない項目は rest に残す。渡した項目にない段階は行にしない", () => {
    const { rows, rest } = modelRows(
      ["commit.mode", "models.heavy", "models.light", "models.sample"].map(field),
    );
    expect(rest.map((f) => f.key)).toEqual(["commit.mode", "models.sample"]);
    expect(rows.map((r) => [r.tier, r.field.key])).toEqual([
      ["light", "models.light"],
      ["heavy", "models.heavy"],
    ]);
  });

  it("欄が 1 つもなければ行はない", () => {
    expect(modelRows([field("commit.mode")]).rows).toEqual([]);
  });
});
