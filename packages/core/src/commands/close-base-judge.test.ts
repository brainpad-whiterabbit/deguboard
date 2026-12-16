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

const unmerged: PromotionRead = { kind: "read", commits: 3, changes: true, promoted: false };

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

  it("終わっていない作業のチケットがあれば、拒む文がそれを名指しし、統合の前に終えるか移すよう先に言う。統合チケットを起票する前も後も、Epic も Iteration も同じ", () => {
    for (const group of [epic(), iteration()])
      for (const openPromote of [undefined, "t40"]) {
        const judged = judgeCloseBase(facts({ group, openPromote, unfinished: ["t3", "t4"] }));
        const label = `${group.id} ${openPromote}`;
        expect(judged.kind, label).toBe("refuse");
        if (judged.kind !== "refuse") continue;
        expect(judged.message, label).toContain(
          `has changes that main does not have (3 commits), and t3, t4 not finished`,
        );
        expect(judged.how, label).toMatch(
          new RegExp(
            `^t3, t4 of ${group.kind === "epic" ? "Epic" : "Iteration"} ${group.id} not finished: finish them, or have a person move them out of ${group.id}, before the promote`,
          ),
        );
        // 統合の手順は、その後に続く
        const merge =
          openPromote === undefined
            ? "Then: Merge it with a promote ticket first"
            : "Then: Merge it first: advance the promote ticket t40 to done";
        expect(judged.how.indexOf(merge), label).toBeGreaterThan(0);
        expect(judged.how, label).toContain(`close ${group.id} again`);
      }
  });

  it("終わっていない作業のチケットがなければ（空・省略）、拒む文はチケットに触れない", () => {
    for (const unfinished of [[], undefined]) {
      const judged = judgeCloseBase(facts({ unfinished }));
      expect(judged.kind).toBe("refuse");
      if (judged.kind !== "refuse") continue;
      expect(judged.message).not.toContain("not finished");
      expect(judged.how).toMatch(/^Merge it with a promote ticket first/);
    }
  });

  it("終わっていない作業のチケットがあっても、base に統合するものがなければ base を理由に拒まない（閉じるかは呼び手の規則）", () => {
    const merged: PromotionRead[] = [
      { kind: "read", commits: 3, changes: false, promoted: false },
      { kind: "read", commits: 3, changes: true, promoted: true },
      { kind: "missing" },
    ];
    for (const read of merged)
      expect(judgeCloseBase(facts({ read, unfinished: ["t3"] })), JSON.stringify(read)).toEqual({
        kind: "pass",
      });
  });

  it("統合するものがなければ通す：同じ先端・squash で統合済み（コミットは残るがマージしても変わらない）・終わった統合チケットが統合した先端のまま（その後に既定の base が同じ行を変えて、マージが変わる・競合すると読んでも）・ブランチがない（統合の後に消した）", () => {
    const merged: PromotionRead[] = [
      { kind: "read", commits: 0, changes: false, promoted: false },
      { kind: "read", commits: 3, changes: false, promoted: false },
      { kind: "read", commits: 3, changes: true, promoted: true },
      { kind: "missing" },
    ];
    for (const read of merged)
      for (const group of [epic(), iteration()])
        expect(judgeCloseBase(facts({ group, read })), JSON.stringify(read)).toEqual({
          kind: "pass",
        });
  });

  it("確かめられなかった（リモートに届かない・自動マージで git が失敗した）ときは、通して警告し、理由を出す", () => {
    for (const reason of [
      "git fetch origin feature/s5 failed: timeout",
      "git merge failed (exit 128): fatal: unable to write new index file",
    ]) {
      const judged = judgeCloseBase(
        facts({ group: iteration(), read: { kind: "unreadable", reason } }),
      );
      expect(judged.kind, reason).toBe("pass");
      expect(judged.kind === "pass" ? judged.warning : "", reason).toContain(
        `Could not check whether feature/s5, the base branch that dg created for Iteration s5, has changes that main does not have (${reason}), so s5 was closed without that check`,
      );
    }
  });

  it("終わった統合チケットの PR を読めずに、今の先端どうしの比べで変更があると読んだときは、拒んで、その PR と理由を文に出す。Epic も Iteration も、統合チケットを起票する前も後も同じ", () => {
    const unread = [
      { source: "pull request #12 of the done promote ticket t40", reason: "gh is not installed" },
      { source: "pull request #9 of the done promote ticket t31", reason: "HTTP 502" },
    ];
    for (const group of [epic(), iteration()])
      for (const openPromote of [undefined, "t50"]) {
        const judged = judgeCloseBase(facts({ group, openPromote, read: { ...unmerged, unread } }));
        const label = `${group.id} ${openPromote}`;
        expect(judged.kind, label).toBe("refuse");
        if (judged.kind !== "refuse") continue;
        expect(judged.message, label).toBe(
          `${group.id} cannot be closed: ${group.base}, the base branch that dg created for ${group.kind === "epic" ? "Epic" : "Iteration"} ${group.id}, has changes that main does not have (3 commits). dg could not read pull request #12 of the done promote ticket t40 (gh is not installed), pull request #9 of the done promote ticket t31 (HTTP 502), so it could not tell whether that merge already covered the current tip of ${group.base}`,
        );
        // 手順は、読めるようにして閉じ直す道を先に言い、統合の手順はその後に続く
        expect(judged.how, label).toMatch(
          new RegExp(
            `^If that pull request already merged ${group.base}, resolve what kept dg from reading it \\(the reason above\\) and close ${group.id} again\\. Otherwise: Merge it `,
          ),
        );
        expect(judged.how, label).toContain(
          openPromote === undefined ? "ticket create" : "advance the promote ticket t50 to done",
        );
      }
  });

  it("読めなかった PR があっても、統合した先端と合った（promoted）・変更がないと読んだ事実は通す。読めなかった PR がなければ、拒む文は PR に触れない", () => {
    const unread = [{ source: "pull request #12 of the done promote ticket t40", reason: "x" }];
    expect(
      judgeCloseBase(
        facts({ read: { kind: "read", commits: 3, changes: false, promoted: false, unread } }),
      ),
    ).toEqual({ kind: "pass" });
    expect(
      judgeCloseBase(
        facts({ read: { kind: "read", commits: 3, changes: true, promoted: true, unread } }),
      ),
    ).toEqual({ kind: "pass" });
    for (const read of [unmerged, { ...unmerged, unread: [] }]) {
      const judged = judgeCloseBase(facts({ read }));
      expect(judged.kind).toBe("refuse");
      if (judged.kind !== "refuse") continue;
      expect(judged.message).not.toContain("could not read");
      expect(judged.how).toMatch(/^Merge it with a promote ticket first/);
    }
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
