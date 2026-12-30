// git ls-remote --symref の出力の読み取り（git を通さない）。git を通す経路は commands/commands-default-branch.test.ts が確かめる

import { describe, expect, it } from "vitest";
import { parseRemoteHead } from "./default-branch.js";

describe("parseRemoteHead", () => {
  const sha = "a".repeat(40);

  it("HEAD の symref の行から既定のブランチを読み、fallback のブランチの行があるかを返す", () => {
    expect(parseRemoteHead(`ref: refs/heads/master\tHEAD\n${sha}\tHEAD\n`, "main")).toEqual({
      remoteDefault: "master",
      fallbackExists: false,
    });
    expect(
      parseRemoteHead(
        `ref: refs/heads/develop\tHEAD\r\n${sha}\tHEAD\r\n${sha}\trefs/heads/main\r\n`,
        "main",
      ),
    ).toEqual({ remoteDefault: "develop", fallbackExists: true });
    // スラッシュのある名前
    expect(parseRemoteHead(`ref: refs/heads/release/1.x\tHEAD\n`, "main").remoteDefault).toBe(
      "release/1.x",
    );
  });

  it("空のリモート・HEAD を外したリモート（symref の行がない）は、既定がわからない", () => {
    expect(parseRemoteHead("", "main")).toEqual({
      remoteDefault: undefined,
      fallbackExists: false,
    });
    expect(parseRemoteHead(`${sha}\tHEAD\n${sha}\trefs/heads/main\n`, "main")).toEqual({
      remoteDefault: undefined,
      fallbackExists: true,
    });
    // ブランチでないものを指す symref と、名前が fallback で始まるだけのブランチは読まない
    expect(
      parseRemoteHead(`ref: refs/tags/v1\tHEAD\n${sha}\trefs/heads/main-old\n`, "main"),
    ).toEqual({ remoteDefault: undefined, fallbackExists: false });
  });
});
