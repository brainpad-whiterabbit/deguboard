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
  fallbackTip: TIP,
  ...over,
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
      for (const fallbackTip of [TIP, undefined])
        expect(decideBaseCreation(facts({ presence: "present", tracked, fallbackTip }))).toEqual({
          kind: "exists",
        });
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

  it("base がなく、既定の base の先端が読めなければ作れず、手で作るコマンドと base を変える逃げ道を示す", () => {
    const decision = cannot({ fallbackTip: undefined });
    expect(decision.reason).toBe(
      "Branch feature/pay (the base of e1) is not on origin, and dg could not create it, because config's git.base_branch (main), which it would start from, could not be read on origin",
    );
    expect(decision.how).toBe(
      "Create the branch yourself (git push origin origin/main:refs/heads/feature/pay), or give e1 another base (dg epic update e1 --base <branch>), then claim again",
    );
    // リモートがなければローカルに作る案内。Iteration の base は iteration update を案内する
    const local = cannot({
      fallbackTip: undefined,
      remote: undefined,
      base: "release/1.2",
      group: { kind: "iteration", id: "s3" },
    });
    expect(local.reason).toContain("is not in this repository");
    expect(local.how).toBe(
      "Create the branch yourself (git branch release/1.2 main), or give s3 another base (dg iteration update s3 --base <branch>), then claim again",
    );
  });

  it("手で作るコマンドは、$ を含むブランチ名をそのまま打てるように囲む（t1525）", () => {
    expect(baseCreationHow(facts({ base: "feature/$pay" }))).toContain(
      "(git push origin 'origin/main:refs/heads/feature/$pay')",
    );
    expect(baseCreationHow(facts({ base: "feature/$pay", remote: undefined }))).toContain(
      "(git branch 'feature/$pay' main)",
    );
  });

  it("base が既定の base と同じ名前なら、元にするブランチがないので作れない（先端が読めていても）", () => {
    const decision = cannot({ base: "main" });
    expect(decision.reason).toBe(
      "Branch main (the base of e1) is not on origin, and it is also config's git.base_branch, so there is no branch to create it from",
    );
    expect(decision.how).toBe(
      "Create branch main and push it to origin, or give e1 another base (dg epic update e1 --base <branch>), then claim again",
    );
    expect(baseCreationHow(facts({ base: "main", remote: undefined }))).toBe(
      "Create branch main, or give e1 another base (dg epic update e1 --base <branch>), then claim again",
    );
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
