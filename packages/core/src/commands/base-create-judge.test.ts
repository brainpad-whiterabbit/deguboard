import { describe, expect, it } from "vitest";
import { BASE_SOURCES } from "../model/ticket-base.js";
import {
  baseCreationHow,
  baseRecordTarget,
  createsBaseFor,
  decideBaseCreation,
  decideGroupBaseWrite,
  leavesBaseUnrecorded,
  supersededCreatedBase,
  type BaseCreationFacts,
  type CreatedBaseFacts,
  type FallbackBranch,
} from "./base-create-judge.js";

const TIP = "1111111111111111111111111111111111111111";

/** Epic e1 の base feature/pay がリモートになく、既定の base の先端が読めている形（作る） */
const facts = (over: Partial<BaseCreationFacts> = {}): BaseCreationFacts => ({
  base: "feature/pay",
  group: { kind: "epic", id: "e1" },
  fallback: "main",
  remote: "origin",
  presence: "absent",
  tracked: false,
  fallbackBranch: { kind: "tip", tip: TIP },
  ...over,
});

/** 既定の base のブランチがリモートになく、手元は master にいる形 */
const absent = (over: Partial<Extract<FallbackBranch, { kind: "absent" }>> = {}) => ({
  fallbackBranch: {
    kind: "absent" as const,
    local: false,
    current: "master",
    unborn: false,
    ...over,
  },
});

const cannot = (over: Partial<BaseCreationFacts>) => {
  const decision = decideBaseCreation(facts(over));
  if (decision.kind !== "cannot") throw new Error(`cannot でない: ${decision.kind}`);
  return decision;
};

describe("claim が base を作る対象か（createsBaseFor）", () => {
  it("作業ブランチを持つ claim の、出どころが Epic・Iteration の base だけを対象にする", () => {
    for (const from of BASE_SOURCES) {
      expect(createsBaseFor({ from, withBranch: true })).toBe(
        from === "epic" || from === "iteration",
      );
      expect(createsBaseFor({ from, withBranch: false })).toBe(false);
    }
  });
});

describe("Epic・Iteration の base を作るかの決定（decideBaseCreation）", () => {
  it("base がなく、既定の base の先端が読めれば、その先端から作る（リモートの有無によらない）", () => {
    expect(decideBaseCreation(facts())).toEqual({ kind: "create", start: TIP });
    expect(decideBaseCreation(facts({ remote: undefined }))).toEqual({
      kind: "create",
      start: TIP,
    });
    // リモートで消えたブランチの追跡 ref が手元に残っていても、リモートにないなら作る
    expect(decideBaseCreation(facts({ tracked: true }))).toEqual({ kind: "create", start: TIP });
  });

  it("base があれば作らない", () => {
    for (const tracked of [true, false])
      expect(
        decideBaseCreation(facts({ presence: "present", tracked, fallbackBranch: undefined })),
      ).toEqual({ kind: "exists" });
  });

  it("リモートに届かないとき、手元に base の ref があればあるものとして進め、なければ作れない", () => {
    expect(decideBaseCreation(facts({ presence: "unknown", tracked: true }))).toEqual({
      kind: "exists",
    });
    const decision = cannot({
      presence: "unknown",
      unknownReason: "git fetch origin feature/pay failed: could not resolve host",
    });
    expect(decision.reason).toBe(
      "Could not check whether branch feature/pay (the base of e1) is on origin (git fetch origin feature/pay failed: could not resolve host), so it was not created",
    );
    expect(decision.how).toBe(
      "Claim again when origin is reachable: dg creates the branch if it is still missing then",
    );
    // 理由が読めなくても文は崩れない
    expect(cannot({ presence: "unknown" }).reason).toBe(
      "Could not check whether branch feature/pay (the base of e1) is on origin, so it was not created",
    );
  });

  it("既定の base を確かめられない（リモートに届かない）ときは、理由を添え、届いてから claim し直す案内だけを出す", () => {
    const decision = cannot({
      fallbackBranch: { kind: "unknown", reason: "git fetch origin main failed: timed out" },
    });
    expect(decision.reason).toBe(
      "Branch feature/pay (the base of e1) is not on origin, and dg could not create it, because config's git.base_branch (main), which it would start from, could not be read on origin (git fetch origin main failed: timed out)",
    );
    expect(decision.how).toBe(
      "Claim again when origin is reachable: dg creates the branch if it is still missing then",
    );
    // 理由が読めなくても文は崩れない
    expect(cannot({ fallbackBranch: { kind: "unknown", reason: undefined } }).reason).toMatch(
      /could not be read on origin$/,
    );
  });

  const SET = "dg config set git.base_branch <branch>";
  const ON_ORIGIN = "the branch that work starts from, a branch that is on origin";
  const IN_REPO = "the branch that work starts from, a branch that this repository has";
  const E1 = "give e1 a branch that is on origin as its base (dg epic update e1 --base <branch>)";
  const AGAIN = "then claim again: dg creates the base if it is still missing then";

  it("既定の base のブランチがないときは、git.base_branch の直し方と、もうあるブランチを base にする逃げ道を示す", () => {
    const decision = cannot(absent());
    expect(decision.reason).toBe(
      "Branch feature/pay (the base of e1) is not on origin, and dg could not create it, because the branch of config's git.base_branch (main), which it would start from, is not on origin either",
    );
    expect(decision.how).toBe(
      `Set config's git.base_branch to ${ON_ORIGIN} (${SET}; this checkout is on master), or ${E1}, ${AGAIN}`,
    );
    // リモートがなければ手元のブランチの話にする。Iteration の base は iteration update を案内する
    const local = cannot({
      ...absent(),
      remote: undefined,
      base: "release/1.2",
      group: { kind: "iteration", id: "s3" },
    });
    expect(local.reason).toContain("is not in this repository either");
    expect(local.how).toBe(
      `Set config's git.base_branch to ${IN_REPO} (${SET}; this checkout is on master), or give s3 a branch that this repository has as its base (dg iteration update s3 --base <branch>), ${AGAIN}`,
    );
  });

  it("今いるブランチは、わからないとき・既定の base か作る base と同じときは書かない", () => {
    for (const current of [undefined, "main", "feature/pay"])
      expect(cannot(absent({ current })).how).toContain(`(${SET}),`);
  });

  it("既定の base が手元にだけあるときは、push を先に示す（HEAD にコミットがなくても同じ）", () => {
    for (const unborn of [true, false])
      expect(cannot(absent({ local: true, current: "main", unborn })).how).toBe(
        `Push main to origin (git push origin main), or set config's git.base_branch to ${ON_ORIGIN} (${SET}), or ${E1}, ${AGAIN}`,
      );
    expect(cannot({ ...absent({ local: true }), fallback: "$trunk" }).how).toContain(
      "(git push origin '$trunk')",
    );
  });

  it("最初のコミットの前なら、最初のコミットを先に示す。リモートのないリポジトリでは、base にできるブランチがないので逃げ道を出さない", () => {
    expect(cannot(absent({ unborn: true, current: "main" })).how).toBe(
      `Make the first commit on main and push it to origin, or set config's git.base_branch to ${ON_ORIGIN} (${SET}), or ${E1}, ${AGAIN}`,
    );
    expect(cannot({ ...absent({ unborn: true, current: "main" }), remote: undefined }).how).toBe(
      `Make the first commit on main, ${AGAIN}`,
    );
    expect(cannot({ ...absent({ unborn: true }), remote: undefined }).how).toBe(
      `Make the first commit on main, or commit on master, which this checkout is on, and set config's git.base_branch to it (dg config set git.base_branch master), ${AGAIN}`,
    );
  });

  it("最初のコミットの前に既定の base でないブランチにいるときは、git.base_branch をそれに変える前に、コミット（リモートがあれば push も）が要ると示す", () => {
    const UNBORN =
      "this checkout is on master, which has no commits yet: unless origin already has master, commit there and push it to origin first";
    expect(cannot(absent({ unborn: true })).how).toBe(
      `Make the first commit on main and push it to origin, or set config's git.base_branch to ${ON_ORIGIN} (${SET}; ${UNBORN}), or ${E1}, ${AGAIN}`,
    );
    expect(cannot(absent({ unborn: true, local: true })).how).toBe(
      `Push main to origin (git push origin main), or set config's git.base_branch to ${ON_ORIGIN} (${SET}; ${UNBORN}), or ${E1}, ${AGAIN}`,
    );
    // 作る base と同じブランチにいるときと、今いるブランチがわからないときは、それを git.base_branch の候補として示さない
    for (const current of ["feature/pay", undefined]) {
      expect(cannot({ ...absent({ unborn: true, current }), remote: undefined }).how).toBe(
        `Make the first commit on main, ${AGAIN}`,
      );
      expect(cannot(absent({ unborn: true, current })).how).toContain(`(${SET}),`);
    }
  });

  it("既定の base のブランチがなければ、どの原因でも、そこから base を作るコマンドを勧めない", () => {
    for (const remote of ["origin", undefined])
      for (const base of ["feature/pay", "main"])
        for (const local of remote ? [true, false] : [false])
          for (const unborn of [true, false]) {
            const { how } = cannot({ ...absent({ local, unborn }), remote, base });
            expect(how).not.toMatch(/Create the branch yourself|git branch |:refs\/heads\//);
            // リモートのない最初のコミットの前は、もうあるブランチがないので、今いるブランチにコミットしてから変えるよう示す
            expect(how).toContain(
              !remote && unborn
                ? "commit on master, which this checkout is on, and set config's git.base_branch to it (dg config set git.base_branch master)"
                : SET,
            );
          }
  });

  it("手で作るコマンドは、$ を含むブランチ名をそのまま打てるように囲む（t1525）", () => {
    expect(baseCreationHow(facts({ base: "feature/$pay" }))).toContain(
      "(git push origin 'origin/main:refs/heads/feature/$pay')",
    );
    expect(baseCreationHow(facts({ base: "feature/$pay", remote: undefined }))).toContain(
      "(git branch 'feature/$pay' main)",
    );
  });

  it("base が既定の base と同じ名前なら、理由でそのことを言い、直し方は既定の base がないときと同じにする", () => {
    const decision = cannot({ ...absent(), base: "main" });
    expect(decision.reason).toBe(
      "Branch main (the base of e1) is not on origin, and it is also config's git.base_branch, so there is no branch to create it from",
    );
    expect(decision.how).toBe(cannot(absent()).how);
  });
});

describe("作った base を記録する先（baseRecordTarget）", () => {
  const group = { kind: "epic", id: "e1" } as const;

  it("この claim が作った base が今の回の base なら、その出どころの Epic・Iteration に記録する", () => {
    expect(baseRecordTarget({ created: "feature/pay", base: "feature/pay", group })).toEqual(group);
  });

  it("作っていなければ記録せず、やり直しの間に base が変わったときも記録しない", () => {
    expect(baseRecordTarget({ created: undefined, base: "feature/pay", group })).toBeUndefined();
    expect(baseRecordTarget({ created: "feature/pay", base: "feature/other", group })).toBe(
      undefined,
    );
    // base は同じ名前でも、出どころが Epic・Iteration でなくなった（チケットの指定などに変わった）
    expect(
      baseRecordTarget({ created: "feature/pay", base: "feature/pay", group: undefined }),
    ).toBeUndefined();
  });
});

describe("claim が Epic・Iteration に書くもの（decideGroupBaseWrite）", () => {
  const group = { kind: "epic", id: "e3" } as const;
  const base = "e3-login";

  it("導いた base を今作った：base と作った記録を同じ書き込みで書く", () => {
    expect(decideGroupBaseWrite({ created: base, base, group, derived: true })).toEqual({
      group,
      base,
      created: true,
    });
  });

  it("導いた base がリモートに既にあった：base だけを書き、作った記録は書かない（dg は記録のないブランチを消さない）", () => {
    expect(decideGroupBaseWrite({ created: undefined, base, group, derived: true })).toEqual({
      group,
      base,
      created: false,
    });
  });

  it("base を外した後に、dg が作った記録のブランチを導いた：ブランチがあれば base だけを書き（記録はそのまま残る）、なくなっていて作り直したら同じ名前で記録を書き直す", () => {
    // 導く名前は model/ticket-base.ts の derivedBaseOf が記録から決めるので、ここに来る base は記録のブランチ
    expect(decideGroupBaseWrite({ created: undefined, base, group, derived: true })).toEqual({
      group,
      base,
      created: false,
    });
    expect(leavesBaseUnrecorded({ group, base, created: false }, base)).toBe(false);
    expect(decideGroupBaseWrite({ created: base, base, group, derived: true })).toEqual({
      group,
      base,
      created: true,
    });
  });

  it("書いてある base から決めた（同じ Epic の 2 枚目から後）：何も書かない", () => {
    expect(
      decideGroupBaseWrite({ created: undefined, base, group, derived: false }),
    ).toBeUndefined();
  });

  it("同時の claim で、別の claim が先に base を書いた後のやり直し：base は書かず（上書きしない）、この claim が作ったブランチなら作った記録だけを書く", () => {
    expect(decideGroupBaseWrite({ created: base, base, group, derived: false })).toEqual({
      group,
      base: undefined,
      created: true,
    });
  });

  it("やり直しの間に人が別の base を書いた：base も作った記録も書かない", () => {
    expect(
      decideGroupBaseWrite({ created: base, base: "release/2", group, derived: false }),
    ).toBeUndefined();
  });

  it("人が書いた base を作った（今までの動き）：作った記録だけを書く", () => {
    expect(
      decideGroupBaseWrite({
        created: "feature/pay",
        base: "feature/pay",
        group,
        derived: false,
      }),
    ).toEqual({ group, base: undefined, created: true });
  });

  it("出どころが Epic・Iteration でなければ、何も書かない", () => {
    for (const derived of [true, false])
      expect(
        decideGroupBaseWrite({ created: base, base, group: undefined, derived }),
      ).toBeUndefined();
  });
});

describe("導いた base に dg が作った記録がないか（leavesBaseUnrecorded）", () => {
  for (const group of [
    { kind: "epic", id: "e3" },
    { kind: "iteration", id: "s3" },
  ] as const) {
    const base = `${group.id}-login`;
    const write = (created: string | undefined, derived = true) =>
      decideGroupBaseWrite({ created, base, group, derived });

    it(`${group.kind}：前からあったブランチで、記録がないか別のブランチの記録なら、ない`, () => {
      expect(leavesBaseUnrecorded(write(undefined), undefined)).toBe(true);
      expect(leavesBaseUnrecorded(write(undefined), "feature/pay")).toBe(true);
    });

    it(`${group.kind}：前の claim が作った記録が残っている（base を none にした後）か、この claim が作ったなら、ある`, () => {
      expect(leavesBaseUnrecorded(write(undefined), base)).toBe(false);
      expect(leavesBaseUnrecorded(write(base), undefined)).toBe(false);
      expect(leavesBaseUnrecorded(write(base), "feature/pay")).toBe(false);
    });

    it(`${group.kind}：導いた base を書かない claim では知らせない`, () => {
      expect(leavesBaseUnrecorded(write(undefined, false), undefined)).toBe(false);
      expect(leavesBaseUnrecorded(write(base, false), undefined)).toBe(false);
    });
  }
});

// 真のとき claim は、作ったブランチを消さずに、残したことを警告で知らせる
describe("この claim が作った feature ブランチが、同時の claim に負けてまとまりの base にならなかったか（supersededCreatedBase）", () => {
  const group = { kind: "epic", id: "e3" } as const;
  /** e3 に e3-auth を導いて作った後の、やり直しの回 */
  const superseded = (over: Partial<CreatedBaseFacts> = {}) =>
    supersededCreatedBase({
      created: { branch: "e3-auth", group, derived: true },
      base: "e3-login",
      group,
      derived: false,
      ...over,
    });

  it("同時の claim が同じ Epic に別の名前の base を先に書いた：負けた", () => {
    expect(superseded()).toBe(true);
    // Iteration でも同じ
    const s5 = { kind: "iteration", id: "s5" } as const;
    expect(
      superseded({
        created: { branch: "s5", group: s5, derived: true },
        base: "s5-search",
        group: s5,
      }),
    ).toBe(true);
  });

  it("作っていない・同じ名前（同じ値を渡した 2 人。作った記録だけを書く）・今の回も導いた（最初の回）なら、負けていない", () => {
    expect(superseded({ created: undefined })).toBe(false);
    expect(superseded({ base: "e3-auth" })).toBe(false);
    expect(superseded({ base: "e3-auth", derived: true })).toBe(false);
  });

  it("人が書いた base を作ったときは、やり直しの間に base が変わっても、同時の claim に負けたとは扱わない（base が変わった一般の警告に任せる）", () => {
    expect(
      superseded({ created: { branch: "feature/pay", group, derived: false }, base: "release/2" }),
    ).toBe(false);
  });

  it("まとまりに base が書かれていない（チケットがまとまりを出た・指定が付いた・まとまりが閉じた）なら、負けたとは扱わない（同じ一般の警告に任せる）", () => {
    expect(superseded({ base: "main", group: undefined })).toBe(false);
    expect(superseded({ base: "hotfix", group: undefined })).toBe(false);
    // 別のまとまりの base に変わった（単位でないほうに人が base を書いた）ときも、作ったまとまりには base がまだない
    expect(superseded({ base: "release/1.x", group: { kind: "iteration", id: "s5" } })).toBe(false);
    expect(superseded({ base: "e4-pay", group: { kind: "epic", id: "e4" } })).toBe(false);
  });
});
