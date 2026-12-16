// Epic・Iteration を閉じてよいかを base から決める判定（close-base-judge.ts。EP-4・IT-6）。git もファイルも読まない。
// git から事実を読む経路と、dg epic close・dg iteration close を通す経路の代表は close-base.test.ts

import { describe, expect, it } from "vitest";
import type { PromotionRead } from "../git/promotion.js";
import {
  closeBaseOf,
  judgeCloseBase,
  type CloseBaseFacts,
  type CloseGroupFacts,
} from "./close-base-judge.js";

/** dg が base（feature/e3）を作った Epic */
const epic = (over: Partial<CloseGroupFacts> = {}): CloseGroupFacts => ({
  kind: "epic",
  id: "e3",
  base: "feature/e3",
  baseCreated: "feature/e3",
  ...over,
});

/** dg が base（feature/s5）を作った Iteration */
const iteration = (over: Partial<CloseGroupFacts> = {}): CloseGroupFacts => ({
  kind: "iteration",
  id: "s5",
  base: "feature/s5",
  baseCreated: "feature/s5",
  ...over,
});

const unmerged: PromotionRead = { kind: "read", commits: 3, changes: true };

const facts = (over: Partial<CloseBaseFacts> = {}): CloseBaseFacts => ({
  group: epic(),
  defaultBase: "main",
  read: unmerged,
  ...over,
});

describe("閉じる前に比べる組（closeBaseOf）", () => {
  it("dg が作った base は、既定の base と比べる。Epic も Iteration も同じ", () => {
    expect(closeBaseOf(epic(), "main")).toEqual({ from: "feature/e3", to: "main" });
    expect(closeBaseOf(iteration(), "trunk")).toEqual({ from: "feature/s5", to: "trunk" });
  });

  it("base がない・人が用意した base（作った記録がない）・記録と違う base（base を変えた後）・既定の base 自身は、比べない", () => {
    for (const group of [epic, iteration]) {
      expect(closeBaseOf(group({ base: undefined }), "main")).toBeUndefined();
      expect(closeBaseOf(group({ baseCreated: undefined }), "main")).toBeUndefined();
      expect(closeBaseOf(group({ base: "release/1.x" }), "main")).toBeUndefined();
      expect(closeBaseOf(group({ base: "main", baseCreated: "main" }), "main")).toBeUndefined();
    }
  });
});

describe("閉じてよいか（judgeCloseBase）", () => {
  it("dg が作った base に既定の base にない変更があれば拒み、理由と、統合チケットを人の承認で起票して進める手順を返す。Epic も Iteration も同じ", () => {
    const ofEpic = judgeCloseBase(facts());
    expect(ofEpic).toMatchObject({
      kind: "refuse",
      message:
        "e3 cannot be closed: feature/e3, the base branch that dg created for Epic e3, has changes that main does not have (3 commits)",
    });
    const how = ofEpic.kind === "refuse" ? ofEpic.how : "";
    expect(how).toContain("ask a person whether to file one");
    expect(how).toContain(
      "dg --json --actor agent ticket create 'Merge feature/e3 into main' --promote-from feature/e3 --promote-to main --epic e3 --created-by human --approved-by human",
    );
    expect(how).toContain("dg --json --actor agent next <new-id> --reserve");
    expect(how).toContain("close e3 again");
    expect(how).toContain("a person removes its base first (dg epic update e3 --base none)");

    const ofIteration = judgeCloseBase(facts({ group: iteration() }));
    expect(ofIteration).toMatchObject({
      kind: "refuse",
      message:
        "s5 cannot be closed: feature/s5, the base branch that dg created for Iteration s5, has changes that main does not have (3 commits)",
    });
    const howIteration = ofIteration.kind === "refuse" ? ofIteration.how : "";
    expect(howIteration).toContain(
      "--promote-from feature/s5 --promote-to main --iteration s5 --created-by human",
    );
    expect(howIteration).toContain("dg iteration update s5 --base none");
  });

  it("同じ組の終わっていない統合チケットがあれば、起票ではなくそのチケットを進める手順を返す", () => {
    const judged = judgeCloseBase(facts({ openPromote: "t40" }));
    expect(judged.kind).toBe("refuse");
    const how = judged.kind === "refuse" ? judged.how : "";
    expect(how).toContain("advance the promote ticket t40 to done");
    expect(how).toContain("dg --json --actor agent next t40 --reserve");
    expect(how).not.toContain("ticket create");
  });

  it("統合するものがなければ通す：同じ先端・squash で統合済み（コミットは残るがマージしても変わらない）・ブランチがない（統合の後に消した）", () => {
    const merged: PromotionRead[] = [
      { kind: "read", commits: 0, changes: false },
      { kind: "read", commits: 3, changes: false },
      { kind: "missing" },
    ];
    for (const read of merged)
      for (const group of [epic(), iteration()])
        expect(judgeCloseBase(facts({ group, read })), JSON.stringify(read)).toEqual({
          kind: "pass",
        });
  });

  it("確かめられなかった（リモートに届かない）ときは、通して警告する", () => {
    const judged = judgeCloseBase(
      facts({
        group: iteration(),
        read: { kind: "unreadable", reason: "git fetch origin feature/s5 failed: timeout" },
      }),
    );
    expect(judged.kind).toBe("pass");
    expect(judged.kind === "pass" ? judged.warning : "").toContain(
      "Could not check whether feature/s5, the base branch that dg created for Iteration s5, has changes that main does not have (git fetch origin feature/s5 failed: timeout), so s5 was closed without that check",
    );
  });

  it("dg の作った base でなければ、変更があると読んだ事実を渡されても通す：人が用意した base・base がない・記録と違う base・既定の base 自身", () => {
    const notDgs: Array<Partial<CloseGroupFacts>> = [
      { baseCreated: undefined },
      { base: undefined },
      { base: "release/1.x" },
      { base: "main", baseCreated: "main" },
    ];
    for (const over of notDgs)
      for (const group of [epic(over), iteration(over)])
        expect(judgeCloseBase(facts({ group })), JSON.stringify(over)).toEqual({ kind: "pass" });
  });

  it("比べる組があるのに事実がない（読まなかった）ときは通す", () => {
    expect(judgeCloseBase(facts({ read: undefined }))).toEqual({ kind: "pass" });
  });
});
