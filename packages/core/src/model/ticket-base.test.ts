// チケットの base を決める判定（model/ticket-base.ts）。ファイルも git も読まない。
// コマンドを通す経路（claim が記録する・update が変える・config set が前の値を書き込む）は commands/ticket-base.test.ts

import { describe, expect, it } from "vitest";
import {
  BASE_SOURCES,
  basesInUse,
  DECIDED_BASE_SOURCES,
  decideTicketBase,
  designatedBase,
  needsBasePin,
  releasedBasePatch,
  ticketBaseOf,
  type DecidedBaseSource,
} from "./ticket-base.js";

describe("base を優先順で決める（decideTicketBase）", () => {
  // 出どころごとの値。ある・ないの 2^4 通りをすべて作り、いちばん強い出どころの値になることを確かめる
  const values = {
    promote: "from-promote",
    ticket: "from-ticket",
    epic: "from-epic",
    iteration: "from-iteration",
  } as const;
  const optional = ["promote", "ticket", "epic", "iteration"] as const;

  it("統合チケットの統合する先＞チケットの指定＞Epic＞Iteration＞既定の順で、ある・ないのすべての組み合わせを決める", () => {
    for (let bits = 0; bits < 1 << optional.length; bits += 1) {
      const present = optional.filter((_, i) => (bits & (1 << i)) !== 0);
      const has = (source: DecidedBaseSource) =>
        (present as readonly DecidedBaseSource[]).includes(source);
      const decided = decideTicketBase({
        promote: has("promote") ? values.promote : undefined,
        ticket: has("ticket") ? values.ticket : undefined,
        epic: has("epic") ? values.epic : undefined,
        iteration: has("iteration") ? values.iteration : undefined,
        fallback: "main",
      });
      // DECIDED_BASE_SOURCES の並びが優先順。ある出どころのうち最初のものが勝ち、どれもなければ既定
      const winner: DecidedBaseSource =
        DECIDED_BASE_SOURCES.find((s) => s !== "default" && has(s)) ?? "default";
      expect(decided, `ある出どころ: ${present.join(", ") || "なし"}`).toEqual({
        base: winner === "default" ? "main" : values[winner],
        from: winner,
      });
    }
  });

  it("claim が決める優先順は DECIDED_BASE_SOURCES の並びで、label は記録済みのチケットを読むためだけに BASE_SOURCES に残る", () => {
    expect(DECIDED_BASE_SOURCES).toEqual(["promote", "ticket", "epic", "iteration", "default"]);
    expect(BASE_SOURCES).toEqual(["promote", "ticket", "label", "epic", "iteration", "default"]);
  });
});

describe("チケットの指定と記録の見分け（designatedBase・releasedBasePatch・needsBasePin）", () => {
  it("base_from が ticket の base と、base_from のない base だけを指定として読む", () => {
    expect(designatedBase({})).toBeUndefined();
    expect(designatedBase({ base: "release", base_from: "ticket" })).toBe("release");
    expect(designatedBase({ base: "release" })).toBe("release");
    for (const from of ["label", "epic", "iteration", "default", "unknown"])
      expect(designatedBase({ base: "release", base_from: from }), from).toBeUndefined();
  });

  it("todo に戻すときは、指定を残し、決まりから記録した base を消す", () => {
    expect(releasedBasePatch({ base: "release", base_from: "ticket" })).toEqual({
      base: "release",
      base_from: "ticket",
    });
    expect(releasedBasePatch({ base: "release" })).toEqual({
      base: "release",
      base_from: "ticket",
    });
    for (const from of ["label", "epic", "iteration", "default"])
      expect(releasedBasePatch({ base: "release", base_from: from }), from).toEqual({
        base: undefined,
        base_from: undefined,
      });
    expect(releasedBasePatch({})).toEqual({ base: undefined, base_from: undefined });
  });

  it("既定を変える前に前の値を書き込むのは、base のない in_progress と review だけ", () => {
    for (const status of ["in_progress", "review"]) {
      expect(needsBasePin({ status }), status).toBe(true);
      expect(needsBasePin({ status, base: "main" }), status).toBe(false);
    }
    for (const status of ["todo", "done", "abandoned"])
      expect(needsBasePin({ status }), status).toBe(false);
  });
});

describe("チケットが使う base（ticketBaseOf・basesInUse）", () => {
  it("記録した base があればそれを、なければ既定を使う", () => {
    expect(ticketBaseOf({ base: "release/1.x" }, "main")).toBe("release/1.x");
    expect(ticketBaseOf({}, "main")).toBe("main");
    // 既定と同じ名前を記録したチケットも、記録のほうを読む（既定を変えても動かない）
    expect(ticketBaseOf({ base: "main" }, "develop")).toBe("main");
  });

  it("照合の前に取り込む base は、作業ブランチを持つ終わっていないチケットの base を、重複なく名前の順に並べたもの", () => {
    const t = (status: string, branch: string | undefined, base?: string) => ({
      status,
      branch,
      base,
    });
    expect(
      basesInUse(
        [
          t("in_progress", "t1", "release/1.x"),
          t("review", "t2", "develop"),
          t("in_progress", "t3", "release/1.x"),
          // base の記録がないチケットは既定を使う
          t("in_progress", "t4"),
          // todo に戻したがブランチの記録が残るチケットも、照合の対象なので数える
          t("todo", "t5", "feature/x"),
        ],
        "main",
      ),
    ).toEqual(["develop", "feature/x", "main", "release/1.x"]);
  });

  it("終わったチケットと、作業ブランチのないチケットの base は取り込まない（照合の対象でない）", () => {
    expect(
      basesInUse(
        [
          { status: "done", branch: "t1", base: "release/1.x" },
          { status: "abandoned", branch: "t2", base: "release/2.x" },
          { status: "in_progress", branch: undefined, base: "develop" },
          { status: "todo", branch: undefined },
        ],
        "main",
      ),
    ).toEqual([]);
  });
});
