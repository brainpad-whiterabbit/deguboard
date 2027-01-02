// dg merge の決定の組み合わせ（squash してよいか・記録の済んだマージの残り・メッセージと記録の形）を、git なしで確かめる。
// git を通す経路（squash のコミット・base の早送り・push・片付け・照合）は merge.test.ts の代表の件が見る
import { describe, expect, it } from "vitest";
import {
  decideResume,
  decideSquash,
  mergeRecordOf,
  misplacedMergeOption,
  pushRefused,
  squashMessage,
  type ResumeFacts,
  type SquashFacts,
} from "./merge-judge.js";

const HEAD = "a".repeat(40);
const BASE = "c".repeat(40);
const TREE = "d".repeat(40);
const LOCAL = "e".repeat(40);
const COMMIT = "f".repeat(40);

/** 既定は、検査を判定する段で、先端が base の今の先端を含み、ローカルの base がその先端にある */
const squash = (over: Partial<SquashFacts> = {}): SquashFacts => ({
  ticket: "t1",
  baseBranch: "main",
  head: HEAD,
  requiresBase: true,
  squash: { kind: "read", base: BASE, contained: true, tree: TREE },
  localBase: { tip: BASE, behind: true },
  ...over,
});

describe("squash してよいか（decideSquash）", () => {
  it("base の今の先端を親に、マージの結果の tree で squash する。ローカルの base がない・遅れているだけなら進める", () => {
    const merge = { kind: "merge", base: BASE, tree: TREE };
    expect(decideSquash(squash())).toEqual(merge);
    expect(decideSquash(squash({ localBase: undefined }))).toEqual(merge);
    expect(decideSquash(squash({ localBase: { tip: LOCAL, behind: true } }))).toEqual(merge);
  });

  it("free（base を条件にしない段）は、先端が base の今の先端を含まなくても、衝突しなければ squash する", () => {
    const moved = { kind: "read", base: BASE, contained: false, tree: TREE } as const;
    expect(decideSquash(squash({ requiresBase: false, squash: moved }))).toEqual({
      kind: "merge",
      base: BASE,
      tree: TREE,
    });
  });

  it("ゲートの判定の後に base が進んでいれば、検査を判定する段は base を理由に GATE_FAILED で止める（衝突しなくても）", () => {
    const moved = { kind: "read", base: BASE, contained: false, tree: TREE } as const;
    const stop = decideSquash(squash({ squash: moved }));
    expect(stop).toMatchObject({ kind: "stop", code: "GATE_FAILED" });
    if (stop.kind !== "stop") throw new Error("止まるはず");
    expect(stop.message).toBe(
      "t1 stopped meeting the quality gate (dg gate merge t1) between the judgment and the merge, so the work branch is not merged",
    );
    expect(stop.detail).toContain(
      "base: The latest commit of the work branch (aaaaaaaa) does not contain the current tip of base (cccccccc)",
    );
    expect(stop.detail).toContain("then run dg merge t1 again. Nothing was merged");
  });

  describe("統合チケット：先端が base（to）の今の先端を含まないときの to の側の事実（品質ゲートの base の条件と同じに決める。t1346）", () => {
    const moved = { kind: "read", base: BASE, contained: false, tree: TREE } as const;
    const stopOf = (promote: SquashFacts["promote"]) => {
      const stop = decideSquash(squash({ squash: moved, promote }));
      expect(stop).toMatchObject({ kind: "stop", code: "GATE_FAILED" });
      if (stop.kind !== "stop") throw new Error("止まるはず");
      expect(stop.detail.startsWith("base:")).toBe(true);
      expect(stop.detail).toContain("(a promote ticket)");
      // from には直に merge しないので、普通のチケットの手（base を作業ブランチに merge する）を言わない
      expect(stop.detail).not.toContain("Merge base into the work branch");
      expect(stop.detail).toContain(
        "Bring base into the branch as dg next t1 says, then run dg merge t1 again. Nothing was merged",
      );
      return stop.detail;
    };

    it("to に自分のコミットがなく、マージの結果が from の先端と同じ中身なら、含まなくても squash する", () => {
      expect(
        decideSquash(
          squash({ squash: moved, promote: { kind: "read", ownCommits: 0, merge: "same" } }),
        ),
      ).toEqual({ kind: "merge", base: BASE, tree: TREE });
    });

    it("to に自分のコミットがあれば、base を理由に止める", () => {
      expect(stopOf({ kind: "read", ownCommits: 2, merge: null })).toContain(
        "base has 2 commit(s) of its own that the branch lacks (merge commits not counted)",
      );
    });

    it("マージコミットだけでも、マージの結果が from の先端と違う中身・作れないなら、base を理由に止める", () => {
      expect(stopOf({ kind: "read", ownCommits: 0, merge: "differs" })).toContain(
        "merging the branch into base does not give the tree of the branch's latest commit",
      );
      expect(stopOf({ kind: "read", ownCommits: 0, merge: "none" })).toContain(
        "merging the branch into base conflicts or could not be made",
      );
    });

    it("to の側の事実を読めなければ、base を理由に止める", () => {
      expect(stopOf({ kind: "unreadable", reason: "git rev-list failed: bad" })).toContain(
        "what base has that the branch lacks cannot be read (git rev-list failed: bad)",
      );
    });

    it("含むとき・base を条件にしない段は、to の側の事実によらず squash する", () => {
      const own = { kind: "read", ownCommits: 2, merge: null } as const;
      const merge = { kind: "merge", base: BASE, tree: TREE };
      expect(decideSquash(squash({ promote: own }))).toEqual(merge);
      expect(decideSquash(squash({ requiresBase: false, squash: moved, promote: own }))).toEqual(
        merge,
      );
    });
  });

  it("衝突する・base を読めないときは、段によらず mergeable を理由に GATE_FAILED で止める", () => {
    for (const requiresBase of [true, false]) {
      const conflict = decideSquash(
        squash({
          requiresBase,
          // 検査を判定する段は、含まない時点で base の理由が先に出る。衝突の理由は、含まないことを条件にしない段で出る
          squash: { kind: "read", base: BASE, contained: false, tree: null },
        }),
      );
      expect(conflict).toMatchObject({ kind: "stop", code: "GATE_FAILED" });
      if (conflict.kind !== "stop") throw new Error("止まるはず");
      expect(conflict.detail.startsWith(requiresBase ? "base:" : "mergeable:")).toBe(true);
      const unread = decideSquash(
        squash({ requiresBase, squash: { kind: "unreadable", reason: "git fetch failed" } }),
      );
      expect(unread).toMatchObject({ kind: "stop", code: "GATE_FAILED" });
      if (unread.kind !== "stop") throw new Error("止まるはず");
      expect(unread.detail).toContain("mergeable: Cannot read the current tip of base");
      expect(unread.detail).toContain("(git fetch failed)");
    }
  });

  it("ローカルの base に、判定した base の先端にないコミットがある（祖先でない・読めない）ときは、巻き込まずに REJECTED で止める", () => {
    for (const behind of [false, undefined]) {
      const stop = decideSquash(squash({ localBase: { tip: LOCAL, behind } }));
      expect(stop).toMatchObject({ kind: "stop", code: "REJECTED" });
      if (stop.kind !== "stop") throw new Error("止まるはず");
      expect(stop.message).toContain(
        "Local main (eeeeeeee) has commits that are not in the tip of base that the gate judged (cccccccc)",
      );
      expect(stop.detail).toContain("Nothing was merged");
    }
  });
});

describe("squash のコミットのメッセージと、チケットの記録", () => {
  const ticket = { id: "t1", title: "ログインを直す" };

  it("件名は渡されたものか、チケットの題と ID。本文には、まとめたコミットが 2 つ以上のときだけ件名を並べる", () => {
    expect(squashMessage(ticket, [])).toBe("ログインを直す (t1)");
    expect(squashMessage(ticket, ["直す"])).toBe("ログインを直す (t1)");
    expect(squashMessage(ticket, ["直す", "テストを足す"])).toBe(
      "ログインを直す (t1)\n\n* 直す\n* テストを足す\n",
    );
    expect(squashMessage(ticket, ["直す"], " ログインの検証を直す（t1） ")).toBe(
      "ログインの検証を直す（t1）",
    );
    expect(squashMessage(ticket, [], "  ")).toBe("ログインを直す (t1)");
  });

  it("記録は squash のコミット・先端・時刻・主体を持ち、承認者・--auto・越えた条件は、あるときだけ持つ", () => {
    const input = {
      commit: COMMIT,
      head: HEAD,
      at: "2026-11-30T00:00:00Z",
      by: "eiki/agent",
      approver: null,
      auto: false,
      overridden: [],
    };
    const plain = { commit: COMMIT, head: HEAD, at: input.at, by: "eiki/agent" };
    expect(mergeRecordOf(input)).toEqual(plain);
    expect(mergeRecordOf({ ...input, approver: "eiki", overridden: ["verify", "review"] })).toEqual(
      {
        ...plain,
        approved_by: "eiki",
        overridden: ["verify", "review"],
      },
    );
    expect(mergeRecordOf({ ...input, approver: "eiki/agent", auto: true })).toEqual({
      ...plain,
      approved_by: "eiki/agent",
      auto: true,
    });
  });
});

describe("記録の済んだマージの残り（decideResume）", () => {
  const resume = (over: Partial<ResumeFacts> = {}): ResumeFacts => ({
    ticket: "t1",
    baseBranch: "main",
    commit: COMMIT,
    remote: "origin",
    onLocalBase: true,
    onRemoteBase: false,
    ...over,
  });

  it("ローカルの base にあってリモートの base にまだなければ push し、リモートにもうあれば push しない。リモートがなければ push しない", () => {
    expect(decideResume(resume())).toEqual({ kind: "finish", push: true });
    // リモートの base を読めなかった（undefined）ときも、push を試みる
    expect(decideResume(resume({ onRemoteBase: undefined }))).toEqual({
      kind: "finish",
      push: true,
    });
    for (const onLocalBase of [true, false, undefined])
      expect(decideResume(resume({ onLocalBase, onRemoteBase: true }))).toEqual({
        kind: "finish",
        push: false,
      });
    expect(decideResume(resume({ remote: undefined, onRemoteBase: undefined }))).toEqual({
      kind: "finish",
      push: false,
    });
  });

  it("どちらの base にもなければ（base を push できなかった別の clone のマージ）、何もせずに止めて、その clone で続けるよう伝える", () => {
    for (const remote of ["origin", undefined])
      for (const onLocalBase of [false, undefined]) {
        const stop = decideResume(resume({ remote, onLocalBase, onRemoteBase: undefined }));
        expect(stop.kind).toBe("stop");
        if (stop.kind !== "stop") throw new Error("止まるはず");
        expect(stop.message).toBe(
          "t1 is recorded as merged at ffffffff, but that commit is not in main here, so there is nothing to push from this clone",
        );
        expect(stop.detail).toContain("run dg merge t1 there");
      }
  });

  it("push を拒まれたときの文は、手元のマージと記録が残ることと、rebase でなくマージで取り込んで dg merge を呼び直すことを伝える", () => {
    const { message, detail } = pushRefused({
      ticket: "t1",
      baseBranch: "main",
      remote: "origin",
      commit: COMMIT,
      reason: "! [rejected] main -> main (fetch first)",
    });
    expect(message).toBe(
      "The work branch of t1 is merged into local main (ffffffff) and recorded on the ticket, but pushing main to origin was refused",
    );
    expect(detail.split("\n")[0]).toBe("! [rejected] main -> main (fetch first)");
    expect(detail).toContain("do not merge again");
    expect(detail).toContain("with a merge, not a rebase (git pull --no-rebase origin main");
    expect(detail).toContain("dg sync does not move t1 to done");
    // $ を含むブランチ名は、そのまま打てるように囲む（t1525）
    expect(
      pushRefused({
        ticket: "t1",
        baseBranch: "rel/$x",
        remote: "origin",
        commit: COMMIT,
        reason: "x",
      }).detail,
    ).toContain("git pull --no-rebase origin 'rel/$x' in");
  });
});

describe("その形では意味のないオプション（misplacedMergeOption。t1670）", () => {
  it("PR を使わない形の --method と、PR を使う形の --message だけを誤りにする", () => {
    expect(misplacedMergeOption(true, { method: "merge" })?.message).toContain("--method");
    expect(misplacedMergeOption(false, { message: "x" })?.message).toContain("--message");
    // その形のオプションと、どちらも渡さない呼び出しは通す
    expect(misplacedMergeOption(true, { message: "x" })).toBeUndefined();
    expect(misplacedMergeOption(false, { method: "merge" })).toBeUndefined();
    expect(misplacedMergeOption(true, {})).toBeUndefined();
    expect(misplacedMergeOption(false, {})).toBeUndefined();
  });
});
