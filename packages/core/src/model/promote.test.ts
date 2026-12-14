// 統合チケットの特別な扱いを決める判定（model/promote.ts。TK-16）。ファイルも git も読まない。
// コマンドを通す経路（起票・claim・マージ・照合の片付け）は commands/promote.test.ts

import { describe, expect, it } from "vitest";
import {
  decideBranchDeletion,
  epicPromoteTargetOf,
  parsePromotion,
  promoteBranchKeptWarning,
  promoteProblem,
  promotionsProblem,
  workHandlingOf,
  type WorkHandling,
} from "./promote.js";

const promote = { from: "develop", to: "main" };

describe("特別な扱いをするかは promote 欄だけで決まる（workHandlingOf）", () => {
  const usual: WorkHandling = {
    promote: undefined,
    composesBranchName: true,
    checksLeftover: true,
    createsWorktree: true,
    checkRunsIn: "work_worktree",
    deletesBranch: "asked",
    retargetsStackedWork: true,
    warnsEarlierPr: true,
  };
  const special: WorkHandling = {
    promote,
    composesBranchName: false,
    checksLeftover: false,
    createsWorktree: false,
    checkRunsIn: "temporary_worktree",
    deletesBranch: "asked_and_created_by_dg",
    retargetsStackedWork: false,
    warnsEarlierPr: false,
  };

  it("promote のないチケットは、どの扱いも普通のまま", () => {
    expect(workHandlingOf({})).toEqual(usual);
    expect(workHandlingOf({ promote: undefined })).toEqual(usual);
  });

  it("promote のあるチケットは、名前を組み立てず、残りを検査せず、worktree を作らず、検査を一時の worktree で回し、dg が作ったブランチだけ消し、付け替えず、前の PR を警告しない", () => {
    expect(workHandlingOf({ promote })).toEqual(special);
  });

  it("ほかの項目（ブランチ名・base・出どころ・ラベル・状態）は、ある・ないのどの組み合わせでも結果を変えない", () => {
    // promote と同じ値や、統合チケットに見える値を持たせても、promote 欄がなければ普通のチケット。あれば統合チケット
    const others = [
      { branch: "develop" },
      { base: "main" },
      { base_from: "promote" },
      { labels: ["promote"] },
      { status: "in_progress" },
    ];
    for (let bits = 0; bits < 1 << others.length; bits += 1) {
      const extra = Object.assign({}, ...others.filter((_, i) => (bits & (1 << i)) !== 0));
      expect(workHandlingOf(extra), JSON.stringify(extra)).toEqual(usual);
      expect(workHandlingOf({ ...extra, promote }), JSON.stringify(extra)).toEqual(special);
    }
  });
});

describe("マージの後に作業ブランチを消すか（decideBranchDeletion）", () => {
  // チケット（普通・統合）× 言われたか × dg が作った記録（ない・別のブランチ・from）のすべて
  const cases: Array<{
    name: string;
    ticket: { promote?: typeof promote };
    asked: boolean;
    createdByDg: string[];
    expected: ReturnType<typeof decideBranchDeletion>;
  }> = [];
  for (const asked of [true, false]) {
    // fromRecorded は、統合チケットの from（develop）が dg の作った記録にあるか（期待する結果を、記録の中身から計算し直さない）
    const records: Array<[string, string[], boolean]> = [
      ["記録なし", [], false],
      ["別のブランチの記録", ["feature/y"], false],
      ["from の記録", ["feature/y", "develop"], true],
    ];
    for (const [recorded, createdByDg, fromRecorded] of records) {
      cases.push({
        name: `普通のチケット・${asked ? "言われた" : "言われていない"}・${recorded}`,
        ticket: {},
        asked,
        createdByDg: [...createdByDg],
        expected: { delete: asked },
      });
      cases.push({
        name: `統合チケット・${asked ? "言われた" : "言われていない"}・${recorded}`,
        ticket: { promote },
        asked,
        createdByDg: [...createdByDg],
        expected: !asked
          ? { delete: false }
          : fromRecorded
            ? { delete: true }
            : { delete: false, kept: "develop" },
      });
    }
  }

  it.each(cases)("$name", ({ ticket, asked, createdByDg, expected }) => {
    expect(decideBranchDeletion({ ticket, asked, createdByDg })).toEqual(expected);
  });

  it("dg が作った記録は from と比べる（to の記録では消さない）", () => {
    expect(
      decideBranchDeletion({ ticket: { promote }, asked: true, createdByDg: ["main"] }),
    ).toEqual({ delete: false, kept: "develop" });
  });

  it("消さなかった警告は、チケットとブランチと、手で消さないことを言う", () => {
    const warning = promoteBranchKeptWarning("t3", "develop");
    expect(warning).toContain("t3: branch develop was not deleted");
    expect(warning).toContain("Do not delete it by hand");
  });
});

describe("promote の値の誤り（promoteProblem）", () => {
  it("ブランチ名に使える、違う 2 つの名前は通す", () => {
    expect(promoteProblem(promote)).toBeUndefined();
    expect(promoteProblem({ from: "feature/x", to: "release/1.x" })).toBeUndefined();
  });

  it("ブランチ名に使えない値は、どちらの値かを言って弾く", () => {
    expect(promoteProblem({ from: "-x", to: "main" })).toContain('promote.from "-x"');
    expect(promoteProblem({ from: "develop", to: "a..b" })).toContain('promote.to "a..b"');
    expect(promoteProblem({ from: "", to: "main" })).toContain("promote.from");
  });

  it("from と to が同じブランチは弾く", () => {
    expect(promoteProblem({ from: "main", to: "main" })).toContain("the same branch (main)");
  });
});

describe("統合の流れの宣言の形（parsePromotion・promotionsProblem。config の git.promotions）", () => {
  it("<from>=<to> を最初の = で分けて読み、前後の空白を落とす", () => {
    expect(parsePromotion("develop=main")).toEqual(promote);
    expect(parsePromotion(" feature/x = release/1.x ")).toEqual({
      from: "feature/x",
      to: "release/1.x",
    });
  });

  it("= がない・片方が空・ブランチ名に使えない値・同じブランチは読まない", () => {
    for (const entry of ["develop", "=main", "develop=", "-x=main", "develop=a..b", "main=main"])
      expect(parsePromotion(entry), entry).toBeUndefined();
  });

  it("一覧は、形に合わない項目と同じ組の 2 つ目を弾く。from が同じで to が違う組は通す", () => {
    expect(promotionsProblem([])).toBeUndefined();
    expect(promotionsProblem(["develop=staging", "staging=main", "develop=main"])).toBeUndefined();
    expect(promotionsProblem(["develop=main", "oops"])).toContain(
      '"oops" is not in the form <from>=<to>',
    );
    expect(promotionsProblem(["develop=main", " develop = main "])).toBe(
      "develop=main is listed more than once",
    );
  });
});

describe("Epic の base を統合する先（epicPromoteTargetOf。dg next の勧めと config.branching のグラフが読む）", () => {
  const declared = [{ from: "feature/x", to: "develop" }];

  it("dg が作った base は、宣言があればその to、なければ既定の base へ統合する", () => {
    expect(
      epicPromoteTargetOf({ base: "feature/x", baseCreated: "feature/x" }, declared, "main"),
    ).toBe("develop");
    expect(
      epicPromoteTargetOf({ base: "feature/y", baseCreated: "feature/y" }, declared, "main"),
    ).toBe("main");
  });

  it("base がない・人が用意した base・記録と違う base・統合する先が base 自身のときは決めない", () => {
    expect(epicPromoteTargetOf({}, declared, "main")).toBeUndefined();
    expect(epicPromoteTargetOf({ base: "feature/x" }, declared, "main")).toBeUndefined();
    expect(
      epicPromoteTargetOf({ base: "feature/x", baseCreated: "feature/old" }, declared, "main"),
    ).toBeUndefined();
    expect(epicPromoteTargetOf({ base: "main", baseCreated: "main" }, [], "main")).toBeUndefined();
  });
});
