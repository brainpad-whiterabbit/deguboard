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
  featureBranchFormOf,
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
      const derived = { from: unit, id: unit === "epic" ? "e3" : "s5", base: `derived-${unit}` };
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
        derived: { from: "epic", id: "e3", base: "e3-login" },
        fallback: "main",
      }),
    ).toEqual({ base: "release/1.x", from: "iteration" });
    expect(
      decideTicketBase({
        epic: "feature/pay",
        derived: { from: "iteration", id: "s5", base: "s5-search" },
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

  it("feature ブランチの名前は <ID>-<値> で、値を省くと ID だけ", () => {
    expect(featureBranchOf("e3", "login")).toBe("e3-login");
    expect(featureBranchOf("s5", "search-page")).toBe("s5-search-page");
    expect(featureBranchOf("e3")).toBe("e3");
    expect(featureBranchOf("s5", undefined)).toBe("s5");
  });

  it("自分の ID と - で始まる値と、ID だけの値は、そのまま名前にする（ID を二重に付けない）", () => {
    expect(featureBranchOf("e3", "e3-login")).toBe("e3-login");
    expect(featureBranchOf("e3", "e3")).toBe("e3");
    // e3 で始まっても、- が続かなければ別の語（e30 は別の Epic の ID の形）なので値として扱う
    expect(featureBranchOf("e3", "e30")).toBe("e3-e30");
  });

  it("ID だけの名前と <ID>-<値> の名前は / を含まず、git の ref として互いにぶつからない（e3 と e3-login は並べて置ける）", () => {
    // git は a と a/b を同時に置けない（ref のディレクトリとファイルがぶつかる）。feature ブランチの名前は / を持たないので起きない
    for (const name of [featureBranchOf("e3"), featureBranchOf("e3", "login")])
      expect(name).not.toContain("/");
    expect(featureBranchOf("e3", "login").startsWith(`${featureBranchOf("e3")}/`)).toBe(false);
  });

  it("まだ名前の決まっていない feature ブランチは、<value> を残した形で表す（実在のブランチ名と取り違えない）", () => {
    expect(featureBranchFormOf("e3")).toBe("e3-<value>");
    expect(featureBranchFormOf("s5")).toBe("s5-<value>");
  });

  it("単位が epic なら Epic から、iteration なら Iteration から導き、単位でないほうは見ない", () => {
    expect(derivedBaseOf(facts({ unit: "epic", value: "login" }))).toEqual({
      from: "epic",
      id: "e3",
      base: "e3-login",
    });
    expect(derivedBaseOf(facts({ unit: "iteration", value: "search" }))).toEqual({
      from: "iteration",
      id: "s5",
      base: "s5-search",
    });
    // 値を省いた claim は ID だけの名前
    expect(derivedBaseOf(facts({ unit: "epic" }))?.base).toBe("e3");
    expect(derivedBaseOf(facts({ unit: "iteration" }))?.base).toBe("s5");
  });

  it("単位の Epic・Iteration に dg が作った記録（base を外した後に残った base_created）があれば、値に関わらずその記録のブランチを導く", () => {
    // 記録を持つ側が単位のときだけ読む。値を渡しても省いても同じ名前で、記録から導いたこと（recorded）を返す
    const recorded = { id: "e3", open: true, created: "e3-login" };
    for (const value of [undefined, "auth", "e3-auth", "login"])
      expect(derivedBaseOf(facts({ epic: recorded, value })), String(value)).toEqual({
        from: "epic",
        id: "e3",
        base: "e3-login",
        recorded: true,
      });
    expect(
      derivedBaseOf(
        facts({
          unit: "iteration",
          iteration: { id: "s5", open: true, created: "s5-search" },
          value: "x",
        }),
      ),
    ).toEqual({ from: "iteration", id: "s5", base: "s5-search", recorded: true });
    // 人が書いた base を dg が作った記録（ID で始まらない名前）も、同じに戻る
    expect(
      derivedBaseOf(facts({ epic: { id: "e3", open: true, created: "feature/pay" } }))?.base,
    ).toBe("feature/pay");
    // 単位でないほうの記録は読まない
    expect(
      derivedBaseOf(
        facts({ unit: "epic", iteration: { id: "s5", open: true, created: "s5-x" }, value: "a" }),
      ),
    ).toEqual({ from: "epic", id: "e3", base: "e3-a" });
    // 記録があっても、導かないとき（閉じている・切らない・github-flow）は導かない
    expect(derivedBaseOf(facts({ epic: { ...recorded, open: false } }))).toBeUndefined();
    expect(derivedBaseOf(facts({ epic: recorded, cutsBranch: false }))).toBeUndefined();
    expect(derivedBaseOf(facts({ epic: recorded, mode: "github-flow" }))).toBeUndefined();
  });

  it("記録から導いた base は、決めた base に recorded を付けて返す（値から導いた base には付けない）", () => {
    expect(
      decideTicketBase({
        derived: { from: "epic", id: "e3", base: "e3-login", recorded: true },
        fallback: "main",
      }),
    ).toEqual({ base: "e3-login", from: "epic", derived: true, recorded: true });
    expect(
      decideTicketBase({ derived: { from: "epic", id: "e3", base: "e3-auth" }, fallback: "main" }),
    ).toEqual({ base: "e3-auth", from: "epic", derived: true });
  });

  it("値を渡しても、導かないとき（github-flow・切らない・単位の外・閉じている）は導かない", () => {
    const value = "login";
    expect(derivedBaseOf(facts({ mode: "github-flow", value }))).toBeUndefined();
    expect(derivedBaseOf(facts({ cutsBranch: false, value }))).toBeUndefined();
    expect(derivedBaseOf(facts({ epic: undefined, value }))).toBeUndefined();
    expect(derivedBaseOf(facts({ epic: { id: "e3", open: false }, value }))).toBeUndefined();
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
      "e3",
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
