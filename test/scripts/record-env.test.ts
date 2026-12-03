// scripts/lib/record-env.mjs（mise run gifs が録画の前に決める、日本語のフォントの有無と一時リポジトリの環境）を確かめる（t1296）

import { describe, expect, it } from "vitest";
import {
  CJK_FONT_HINT,
  cjkFontError,
  judgeCjkFont,
  recordEnv,
} from "../../scripts/lib/record-env.mjs";

describe("judgeCjkFont", () => {
  it("fc-list の出力にフォントの行があれば present", () => {
    expect(judgeCjkFont("Noto Sans JP,Noto Sans JP Thin\n")).toBe("present");
  });

  it("出力が空か空白だけなら missing", () => {
    expect(judgeCjkFont("")).toBe("missing");
    expect(judgeCjkFont("\n  \n")).toBe("missing");
  });

  it("fc-list が動かなかった（null）なら unknown", () => {
    expect(judgeCjkFont(null)).toBe("unknown");
  });
});

describe("cjkFontError", () => {
  it("フォントがなく .ja.gif を録るなら、録る名前と入れるものを出して止める", () => {
    const message = cjkFontError(["import.gif", "import.ja.gif", "retro.ja.gif"], "missing");
    expect(message).toContain("import.ja.gif, retro.ja.gif");
    expect(message).not.toContain("import.gif,");
    expect(message).toContain(CJK_FONT_HINT);
  });

  it("英語の GIF だけなら、フォントがなくても止めない", () => {
    expect(cjkFontError(["import.gif", "retro.gif"], "missing")).toBeNull();
  });

  it("フォントがあるか、有無が分からないときは止めない", () => {
    expect(cjkFontError(["import.ja.gif"], "present")).toBeNull();
    expect(cjkFontError(["import.ja.gif"], "unknown")).toBeNull();
  });
});

describe("recordEnv", () => {
  it("親の DEGUBOARD_ACTOR を外し、git のグローバル設定を切る", () => {
    const env = recordEnv({ PATH: "/bin", DEGUBOARD_ACTOR: "agent", GIT_CONFIG_GLOBAL: "/home/x" });
    expect(env).toEqual({ PATH: "/bin", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" });
    expect("DEGUBOARD_ACTOR" in env).toBe(false);
  });

  it("渡した環境は書き換えない", () => {
    const parent = { DEGUBOARD_ACTOR: "agent" };
    recordEnv(parent);
    expect(parent).toEqual({ DEGUBOARD_ACTOR: "agent" });
  });
});
