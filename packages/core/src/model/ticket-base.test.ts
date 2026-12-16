// チケットの base を決める判定（model/ticket-base.ts）。ファイルも git も読まない。
// コマンドを通す経路（claim が記録する・update が変える・config set が前の値を書き込む）は commands/ticket-base.test.ts

import { describe, expect, it } from "vitest";
import {
  BASE_SOURCES,
  basesInUse,
  DECIDED_BASE_SOURCES,
  decideTicketBase,
  derivedBaseOf,
  designatedBase,
  featureBranchOf,
  needsBasePin,
  releasedBasePatch,
  ticketBaseOf,
  type DecidedBaseSource,
  type DerivedBaseFacts,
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

  it("導いた base は、書いてある base がどれもないときだけ使い、出どころは単位になる（ある・ないのすべての組み合わせ）", () => {
    for (const unit of ["epic", "iteration"] as const) {
      const derived = { from: unit, id: unit === "epic" ? "e3" : "s5", base: `feature/${unit}` };
      for (let bits = 0; bits < 1 << optional.length; bits += 1) {
        const present = optional.filter((_, i) => (bits & (1 << i)) !== 0);
        const has = (source: DecidedBaseSource) =>
          (present as readonly DecidedBaseSource[]).includes(source);
        const written = {
          promote: has("promote") ? values.promote : undefined,
          ticket: has("ticket") ? values.ticket : undefined,
          epic: has("epic") ? values.epic : undefined,
          iteration: has("iteration") ? values.iteration : undefined,
          fallback: "main",
        };
        const decided = decideTicketBase({ ...written, derived });
        const name = `単位: ${unit}、ある出どころ: ${present.join(", ") || "なし"}`;
        // 書いてある base が 1 つでもあれば、導いた base がないときと同じ結果（derived を持たない）
        if (present.length > 0) expect(decided, name).toEqual(decideTicketBase(written));
        else expect(decided, name).toEqual({ base: derived.base, from: unit, derived: true });
        expect("derived" in decided, name).toBe(present.length === 0);
      }
    }
  });

  it("単位が epic で Epic に base がなく、Iteration に人が書いた base があれば、Iteration の base が勝つ（逆も同じ）", () => {
    expect(
      decideTicketBase({
        iteration: "release/1.x",
        derived: { from: "epic", id: "e3", base: "feature/e3" },
        fallback: "main",
      }),
    ).toEqual({ base: "release/1.x", from: "iteration" });
    expect(
      decideTicketBase({
        epic: "feature/pay",
        derived: { from: "iteration", id: "s5", base: "feature/s5" },
        fallback: "main",
      }),
    ).toEqual({ base: "feature/pay", from: "epic" });
  });

  it("claim が決める優先順は DECIDED_BASE_SOURCES の並びで、label は記録済みのチケットを読むためだけに BASE_SOURCES に残る", () => {
    expect(DECIDED_BASE_SOURCES).toEqual(["promote", "ticket", "epic", "iteration", "default"]);
    expect(BASE_SOURCES).toEqual(["promote", "ticket", "label", "epic", "iteration", "default"]);
  });
});

describe("feature モードが単位から導く base（derivedBaseOf）", () => {
  const epic = { id: "e3", open: true };
  const iteration = { id: "s5", open: true };
  const facts = (over: Partial<DerivedBaseFacts>): DerivedBaseFacts => ({
    mode: "feature",
    unit: "epic",
    cutsBranch: true,
    epic,
    iteration,
    ...over,
  });

  it("feature/<ID> の名前は固定", () => {
    expect(featureBranchOf("e3")).toBe("feature/e3");
    expect(featureBranchOf("s5")).toBe("feature/s5");
  });

  it("単位が epic なら Epic から、iteration なら Iteration から導き、単位でないほうは見ない", () => {
    expect(derivedBaseOf(facts({ unit: "epic" }))).toEqual({
      from: "epic",
      id: "e3",
      base: "feature/e3",
    });
    expect(derivedBaseOf(facts({ unit: "iteration" }))).toEqual({
      from: "iteration",
      id: "s5",
      base: "feature/s5",
    });
  });

  it("チケットが単位に入っていなければ導かない（単位が epic で Epic の外のチケットは、Iteration に入っていても既定の base）", () => {
    expect(derivedBaseOf(facts({ unit: "epic", epic: undefined }))).toBeUndefined();
    expect(derivedBaseOf(facts({ unit: "iteration", iteration: undefined }))).toBeUndefined();
  });

  it("github-flow は、unit が何でも導かない", () => {
    for (const unit of ["epic", "iteration"] as const)
      expect(derivedBaseOf(facts({ mode: "github-flow", unit })), unit).toBeUndefined();
  });

  it("作業ブランチを切らない着手（--without-branch の claim と ticket update --base none）には導かない", () => {
    for (const unit of ["epic", "iteration"] as const)
      expect(derivedBaseOf(facts({ unit, cutsBranch: false })), unit).toBeUndefined();
  });

  it("閉じた Epic・Iteration には導かない。単位でないほうが閉じていても、単位からは導く", () => {
    expect(derivedBaseOf(facts({ unit: "epic", epic: { id: "e3", open: false } }))).toBeUndefined();
    expect(
      derivedBaseOf(facts({ unit: "iteration", iteration: { id: "s5", open: false } })),
    ).toBeUndefined();
    expect(derivedBaseOf(facts({ unit: "epic", iteration: { id: "s5", open: false } }))?.base).toBe(
      "feature/e3",
    );
  });

  it("モード・単位・切るか・入っているか・閉じているかのすべての組み合わせで、導くのは feature・切る・単位に入っていて開いているときだけ", () => {
    const groups = [undefined, true, false] as const;
    for (const mode of ["github-flow", "feature"] as const)
      for (const unit of ["epic", "iteration"] as const)
        for (const cutsBranch of [true, false])
          for (const e of groups)
            for (const s of groups) {
              const derived = derivedBaseOf({
                mode,
                unit,
                cutsBranch,
                epic: e === undefined ? undefined : { id: "e3", open: e },
                iteration: s === undefined ? undefined : { id: "s5", open: s },
              });
              const open = unit === "epic" ? e : s;
              const expected =
                mode === "feature" && cutsBranch && open === true
                  ? { from: unit, id: unit === "epic" ? "e3" : "s5" }
                  : undefined;
              expect(
                derived && { from: derived.from, id: derived.id },
                JSON.stringify({ mode, unit, cutsBranch, e, s }),
              ).toEqual(expected);
            }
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
