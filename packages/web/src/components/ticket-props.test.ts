import { afterEach, describe, expect, it } from "vitest";
import { BASE_SOURCES } from "@deguboard/core";
import { setLanguage } from "../l10n.js";
import { baseFromText } from "./ticket-props.js";

afterEach(() => setLanguage("ja"));

describe("base の出どころの表示（baseFromText）", () => {
  it("base_from のそれぞれの値を、日本語と英語の利用者向けの言葉で出す", () => {
    const shown = (language: "ja" | "en") => {
      setLanguage(language);
      return Object.fromEntries(BASE_SOURCES.map((from) => [from, baseFromText(from)]));
    };
    expect(shown("ja")).toEqual({
      promote: "（統合の入れ先）",
      ticket: "（チケットの指定）",
      label: "（ラベルの決まり）",
      epic: "（Epic の base）",
      iteration: "（Iteration の base）",
      default: "（既定の base）",
    });
    expect(shown("en")).toEqual({
      promote: "(promote target)",
      ticket: "(set on the ticket)",
      label: "(label rule)",
      epic: "(Epic's base)",
      iteration: "(Iteration's base)",
      default: "(default base)",
    });
  });

  it("知らない値（新しい版が書いた記録）は値のまま出す", () => {
    expect(baseFromText("later")).toBe("（later から）");
    setLanguage("en");
    expect(baseFromText("later")).toBe("(from later)");
  });
});
