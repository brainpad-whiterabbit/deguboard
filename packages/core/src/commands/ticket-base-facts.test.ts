// 索引と config の値からチケットの base を決める decideBaseFor（ticket-base.ts。TK-15）。git もファイルも読まない。
// 優先順と feature モードの組み合わせは model/ticket-base.test.ts が網羅する。ここは、Epic・Iteration の状態・作った記録と config の値を
// 判定へ正しく渡すことを確かめる。コマンドを通す経路は ticket-base.test.ts と ticket-claim-setup.test.ts

import { describe, expect, it } from "vitest";
import { configSchema } from "../model/config.js";
import { epicSchema, type Epic } from "../model/epic.js";
import { iterationSchema, type Iteration } from "../model/iteration.js";
import type { Store } from "../storage/store.js";
import { decideBaseFor } from "./ticket-base.js";

const AT = "2026-12-01T00:00:00Z";
const created = (branch: string) => ({ branch, at: AT, by: "eiki", ticket: "t1" });

/** Epic e1 と Iteration s1 だけがある索引。decideBaseFor が読むのはこの 2 つの索引だけ */
function storeOf(epic: Partial<Epic> = {}, iteration: Partial<Iteration> = {}): Store {
  const e1 = epicSchema.parse({
    id: "e1",
    title: "E",
    status: "open",
    created_at: AT,
    updated_at: AT,
    ...epic,
  });
  const s1 = iterationSchema.parse({ id: "s1", name: "S", status: "active", ...iteration });
  return {
    epics: new Map([["e1", { data: e1 }]]),
    iterations: new Map([["s1", { data: s1 }]]),
  } as unknown as Store;
}

/** 既定の base は、config の既定（main）と取り違えないように develop にする */
const configOf = (mode: "github-flow" | "feature", unit: "epic" | "iteration" = "epic") =>
  configSchema.parse({ git: { base_branch: "develop", branching: { mode, unit } } });

const STRATEGIES = [
  ["github-flow", configOf("github-flow")],
  ["feature（単位は epic）", configOf("feature", "epic")],
  ["feature（単位は iteration）", configOf("feature", "iteration")],
] as const;

const inBoth = { epic: "e1", iteration: "s1" } as const;

describe("索引と config から base を決める（decideBaseFor）", () => {
  it.each(STRATEGIES)(
    "%s：どこにも base がなく、まとまりにも入っていなければ、main でなく config の git.base_branch",
    (_, config) => {
      expect(decideBaseFor(storeOf(), config, {}, undefined, true)).toEqual({
        base: "develop",
        from: "default",
      });
    },
  );

  it.each(STRATEGIES)(
    "%s：書いてある base は、Epic・Iteration の状態によらず使う（閉じていても既定にしない）",
    (_, config) => {
      for (const status of ["open", "closed"] as const)
        expect(
          decideBaseFor(storeOf({ status, base: "feature/e" }), config, inBoth, undefined, true),
          status,
        ).toEqual({ base: "feature/e", from: "epic" });
      for (const status of ["planned", "active", "closed"] as const)
        expect(
          decideBaseFor(
            storeOf({}, { status, base: "release/s" }),
            config,
            inBoth,
            undefined,
            true,
          ),
          status,
        ).toEqual({ base: "release/s", from: "iteration" });
    },
  );

  it.each(STRATEGIES)(
    "%s：統合チケットの統合する先とチケットの指定は、Epic・Iteration の base より先に使う",
    (_, config) => {
      const store = storeOf({ base: "feature/e" }, { base: "release/s" });
      expect(decideBaseFor(store, config, inBoth, "hotfix", true)).toEqual({
        base: "hotfix",
        from: "ticket",
      });
      const promote = { from: "feature/e", to: "main" };
      expect(decideBaseFor(store, config, { ...inBoth, promote }, undefined, true)).toEqual({
        base: "main",
        from: "promote",
      });
    },
  );

  it("feature：単位のまとまりが閉じていなければ（Iteration は planned でも active でも）導き、閉じていれば既定の base", () => {
    const fallback = { base: "develop", from: "default" };
    const byEpic = (status: Epic["status"]) =>
      decideBaseFor(storeOf({ status }), configOf("feature", "epic"), inBoth, undefined, true, "x");
    expect(byEpic("open")).toEqual({ base: "e1-x", from: "epic", derived: true });
    expect(byEpic("closed")).toEqual(fallback);

    const byIteration = (status: Iteration["status"]) =>
      decideBaseFor(
        storeOf({}, { status }),
        configOf("feature", "iteration"),
        inBoth,
        undefined,
        true,
        "x",
      );
    for (const status of ["planned", "active"] as const)
      expect(byIteration(status), status).toEqual({
        base: "s1-x",
        from: "iteration",
        derived: true,
      });
    expect(byIteration("closed")).toEqual(fallback);
  });

  it("feature：base を外した単位のまとまりに dg が作った記録があれば、そのブランチに戻る", () => {
    const store = storeOf(
      { base_created: created("e1-login") },
      { base_created: created("s1-search") },
    );
    const decide = (unit: "epic" | "iteration") =>
      decideBaseFor(store, configOf("feature", unit), inBoth, undefined, true, "x");
    expect(decide("epic")).toEqual({
      base: "e1-login",
      from: "epic",
      derived: true,
      recorded: true,
    });
    expect(decide("iteration")).toEqual({
      base: "s1-search",
      from: "iteration",
      derived: true,
      recorded: true,
    });
  });

  it("feature：作業ブランチを切ると渡さなければ（ticket update）導かず、書いてある base か既定で決める", () => {
    for (const unit of ["epic", "iteration"] as const) {
      const config = configOf("feature", unit);
      expect(decideBaseFor(storeOf(), config, inBoth, undefined), unit).toEqual({
        base: "develop",
        from: "default",
      });
      expect(
        decideBaseFor(storeOf({ base: "feature/e" }), config, inBoth, undefined),
        unit,
      ).toEqual({ base: "feature/e", from: "epic" });
    }
  });
});
