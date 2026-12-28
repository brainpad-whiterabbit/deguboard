import { describe, expect, it } from "vitest";
import {
  baseUpdateWarning,
  decideBaseUpdate,
  updatesBase,
  type BaseUpdateFacts,
} from "./base-update-judge.js";

const LOCAL = "1111111111111111111111111111111111111111";
const REMOTE = "2222222222222222222222222222222222222222";

/** ローカルの base がリモートの base より遅れていて、checkout した worktree のない形（早送りできる） */
const facts = (over: Partial<BaseUpdateFacts> = {}): BaseUpdateFacts => ({
  branch: "main",
  remote: "origin",
  fetchFailed: undefined,
  remoteTip: REMOTE,
  localTip: LOCAL,
  behind: true,
  contains: false,
  worktree: null,
  rebasing: null,
  ...over,
});

const warning = (over: Partial<BaseUpdateFacts>): string => {
  const decision = decideBaseUpdate(facts(over));
  if (decision.kind !== "warn") throw new Error(`warn でない: ${decision.kind}`);
  return decision.message;
};

describe("ローカルの base に触れてよいか（updatesBase。t1315）", () => {
  it("merge.update_base が true で、コードのリモートがあり、PR を使う形のときだけ試す", () => {
    const scope = { enabled: true, remote: "origin", prUnused: false };
    expect(updatesBase(scope)).toBe(true);
    expect(updatesBase({ ...scope, enabled: false })).toBe(false);
    expect(updatesBase({ ...scope, remote: null })).toBe(false);
    expect(updatesBase({ ...scope, prUnused: true })).toBe(false);
  });
});

describe("ローカルの base を早送りするか（decideBaseUpdate。t1315）", () => {
  it("ローカルの先端がリモートの先端の祖先なら、worktree があってもなくてもリモートの先端へ進める", () => {
    expect(decideBaseUpdate(facts())).toEqual({ kind: "advance", to: REMOTE });
    expect(decideBaseUpdate(facts({ worktree: "/repo" }))).toEqual({ kind: "advance", to: REMOTE });
  });

  it("ローカルの base がない・もう同じ先端・ローカルがリモートを含むなら、何もせず警告もしない", () => {
    expect(decideBaseUpdate(facts({ localTip: undefined, behind: undefined }))).toEqual({
      kind: "none",
    });
    expect(decideBaseUpdate(facts({ localTip: REMOTE }))).toEqual({ kind: "none" });
    expect(decideBaseUpdate(facts({ behind: false, contains: true }))).toEqual({ kind: "none" });
  });

  it("ローカルにだけあるコミット（未 push）があれば進めず、理由と手で rebase するコマンドを警告する", () => {
    const bare = warning({ behind: false });
    expect(bare).toContain("Local main was not fast-forwarded to origin/main");
    expect(bare).toContain(
      "local main (11111111) has commits that origin/main (22222222) does not have (unpushed commits)",
    );
    expect(bare).toContain("the merge is done (do not merge again)");
    expect(bare).toContain("git rebase origin/main main");
    expect(warning({ behind: false, worktree: "/repo" })).toContain(
      "git -C /repo rebase origin/main",
    );
  });

  it("base を rebase している途中の worktree があれば、早送りできる先端でも進めず、rebase の後のコマンドを警告する", () => {
    const message = warning({ rebasing: "/repo" });
    expect(message).toContain("main is being rebased in /repo");
    expect(message).toContain(
      "finish or abort the rebase, then git -C /repo merge --ff-only origin/main",
    );
  });

  it("base を取り込めない・リモートの先端を読めない・比べられないときは進めず、理由と手で進めるコマンドを警告する", () => {
    const failed = warning({ fetchFailed: "git fetch origin main failed: offline" });
    expect(failed).toContain("git fetch origin main failed: offline");
    expect(failed).toContain("by hand: git fetch origin main:main");
    // 取り込めなければ、手元の追跡 ref が進んで見えても信じない
    expect(decideBaseUpdate(facts({ fetchFailed: "offline" })).kind).toBe("warn");
    expect(warning({ remoteTip: undefined })).toContain("cannot read the tip of origin/main");
    expect(warning({ behind: undefined, contains: undefined, worktree: "/repo" })).toContain(
      "cannot compare local main (11111111) with origin/main (22222222)",
    );
  });

  it("手で進めるコマンドは、worktree があればそこでの ff-only のマージ、なければ ref だけを進める fetch", () => {
    const f = { branch: "main", remote: "origin" };
    expect(baseUpdateWarning({ ...f, worktree: "/repo" }, "refused")).toMatch(
      /by hand: git -C \/repo merge --ff-only origin\/main$/,
    );
    expect(baseUpdateWarning({ ...f, worktree: null }, "refused")).toMatch(
      /by hand: git fetch origin main:main$/,
    );
  });

  it("空白や $ を含むパスとブランチ名は、そのまま打てるように囲む（t1525）", () => {
    const f = { branch: "rel/$x", remote: "origin" };
    const dir = "/my repo";
    expect(baseUpdateWarning({ ...f, worktree: dir }, "refused")).toContain(
      "by hand: git -C '/my repo' merge --ff-only 'origin/rel/$x'",
    );
    expect(baseUpdateWarning({ ...f, worktree: null }, "refused")).toContain(
      "by hand: git fetch origin 'rel/$x:rel/$x'",
    );
    expect(warning({ ...f, rebasing: dir })).toContain(
      "git -C '/my repo' merge --ff-only 'origin/rel/$x'",
    );
    expect(warning({ ...f, behind: false, worktree: dir })).toContain(
      "git -C '/my repo' rebase 'origin/rel/$x' (",
    );
    expect(warning({ ...f, behind: false })).toContain("git rebase 'origin/rel/$x' 'rel/$x' (");
  });
});
