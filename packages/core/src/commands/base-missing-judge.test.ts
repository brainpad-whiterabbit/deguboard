// 既定の base のブランチがないリポジトリの扱い（dg init が書く base と、worktree を作れなかった claim の警告）の組み合わせ。
// git を読まない関数なので、事実を直に渡して確かめる

import { describe, expect, it } from "vitest";
import {
  dataBranchOnCodeRemote,
  decideInitBase,
  worktreeFailureWarning,
  type InitBaseFacts,
  type WorktreeFailureFacts,
} from "./base-missing-judge.js";

describe("decideInitBase（dg init が新しいボードに書く git.base_branch）", () => {
  const facts = (over: Partial<InitBaseFacts>): InitBaseFacts => ({
    fallback: "main",
    fallbackExists: false,
    dataBranch: "deguboard",
    unborn: false,
    ...over,
  });

  it("--base-branch を渡したときは、ほかの事実によらずその値で、何も知らせない", () => {
    for (const over of [
      {},
      { fallbackExists: true },
      { remote: "origin", remoteDefault: "master" },
      { unborn: true, current: "master" },
    ])
      expect(decideInitBase(facts({ ...over, given: "trunk" }))).toEqual({ base: "trunk" });
    // main のないリポジトリで main を渡しても、渡した値のまま
    expect(
      decideInitBase(facts({ given: "main", remote: "origin", remoteDefault: "master" })),
    ).toEqual({ base: "main" });
  });

  it("main があるときは、リモートの既定のブランチが別でも main で、何も知らせない", () => {
    for (const over of [
      {},
      { remote: "origin" },
      { remote: "origin", remoteDefault: "develop" },
      { current: "develop" },
      { remote: "origin", remoteDefault: "deguboard" },
    ])
      expect(decideInitBase(facts({ ...over, fallbackExists: true }))).toEqual({ base: "main" });
  });

  it("main がなく、リモートの既定のブランチがわかるときは、それを書いて、書いた値と変え方を知らせる", () => {
    const decided = decideInitBase(
      facts({ remote: "origin", remoteDefault: "master", current: "topic" }),
    );
    expect(decided.base).toBe("master");
    expect(decided.note).toBe(
      "Neither this repository nor origin has a branch named main, so config's git.base_branch is master, the default branch of origin: work branches are cut from it and merged into it. To use another branch (for example, when master holds the kanban data of a dg board, not code), run dg config set git.base_branch <branch>",
    );
    // コミットのない clone でも、リモートの既定がわかれば同じ
    expect(
      decideInitBase(facts({ remote: "origin", remoteDefault: "master", unborn: true })).base,
    ).toBe("master");
  });

  it("main がなく、リモートの既定のブランチがデータのブランチ（使う名前か deguboard）のときは main を書き、わからないときと同じ直し方を知らせる", () => {
    const lead =
      "Config's git.base_branch is main, the branch that work branches are cut from and merged into, but";
    for (const [dataBranch, remoteDefault] of [
      ["deguboard", "deguboard"],
      ["kanban", "kanban"],
      // 別の名前のデータのブランチを使うボードでも、deguboard はほかのボードのデータとみなす
      ["kanban", "deguboard"],
    ] as const) {
      const data = { dataBranch, remote: "origin", remoteDefault };
      const fix = `${lead} there is no branch named main in this repository or on origin, and the default branch of origin, ${remoteDefault}, is a branch for kanban data. Before the first claim, set it to the branch that work starts from: dg config set git.base_branch <branch>`;
      expect(decideInitBase(facts({ ...data, current: "topic" }))).toEqual({
        base: "main",
        note: `${fix} (this checkout is on topic)`,
      });
      // データのブランチを checkout していても、作業の元の候補として示さない
      expect(decideInitBase(facts({ ...data, current: remoteDefault })).note).toBe(fix);
      expect(decideInitBase(facts({ ...data, unborn: true, current: "main" }))).toEqual({
        base: "main",
        note: `${lead} this repository has no commits yet. Before the first claim, make the first commit and push it to origin`,
      });
    }
    // 使っていない名前は、データのブランチとはわからない
    expect(decideInitBase(facts({ remote: "origin", remoteDefault: "kanban" })).base).toBe(
      "kanban",
    );
  });

  it("データが別のリポジトリにある（dataBranch なし）ときは、データのブランチと同じ名前でも既定のブランチを書く。deguboard は書かない", () => {
    const place = {
      codeRemote: "origin",
      dataRemote: "data",
      dataBranch: "master",
      remotes: [
        { name: "origin", url: "https://example.com/team/code.git" },
        { name: "data", url: "https://example.com/team/kanban.git" },
      ],
    };
    const elsewhere = { dataBranch: dataBranchOnCodeRemote(place), remote: "origin" };
    const decided = decideInitBase(
      facts({ ...elsewhere, remoteDefault: "master", current: "master" }),
    );
    expect(decided.base).toBe("master");
    expect(decided.note).toContain("git.base_branch is master, the default branch of origin");
    // 既定を読めないときは、checkout しているブランチを候補として示し、データのブランチとは言わない
    const unread = decideInitBase(facts({ ...elsewhere, current: "master" }));
    expect(unread.base).toBe("main");
    expect(unread.note).toContain("the default branch of origin could not be read");
    expect(unread.note).toContain("(this checkout is on master)");
    const other = decideInitBase(facts({ ...elsewhere, remoteDefault: "deguboard" }));
    expect(other.base).toBe("main");
    expect(other.note).toContain("deguboard, is a branch for kanban data");
  });

  it("リモートの既定のブランチがわからない・main と同じ名前（空のリモート）・ブランチ名に使えないときは main を書き、直し方を知らせる", () => {
    for (const over of [
      { remote: "origin" },
      { remote: "origin", remoteDefault: "main" },
      { remote: "origin", remoteDefault: "-x" },
      // リモートがなければ、既定のブランチは読まない
      { remoteDefault: "master" },
    ]) {
      const decided = decideInitBase(facts(over));
      expect(decided.base).toBe("main");
      expect(decided.note).toContain("dg config set git.base_branch <branch>");
    }
    expect(decideInitBase(facts({ remote: "origin", current: "master" })).note).toBe(
      "Config's git.base_branch is main, the branch that work branches are cut from and merged into, but there is no branch named main in this repository or on origin, and the default branch of origin could not be read. Before the first claim, set it to the branch that work starts from: dg config set git.base_branch <branch> (this checkout is on master)",
    );
    // リモートのないリポジトリ。手元のブランチは知らせるだけで、config には書かない
    expect(decideInitBase(facts({ current: "master" }))).toEqual({
      base: "main",
      note: "Config's git.base_branch is main, the branch that work branches are cut from and merged into, but there is no branch named main in this repository. Before the first claim, set it to the branch that work starts from: dg config set git.base_branch <branch> (this checkout is on master)",
    });
    // HEAD を外している
    expect(decideInitBase(facts({})).note).not.toContain("this checkout");
  });

  it("コミットのないリポジトリは main を書き、最初のコミットを先にするよう知らせる（別のブランチにいれば、その名前にする方法も）", () => {
    expect(decideInitBase(facts({ unborn: true, current: "main" }))).toEqual({
      base: "main",
      note: "Config's git.base_branch is main, the branch that work branches are cut from and merged into, but this repository has no commits yet. Before the first claim, make the first commit",
    });
    expect(decideInitBase(facts({ unborn: true, current: "main", remote: "origin" })).note).toBe(
      "Config's git.base_branch is main, the branch that work branches are cut from and merged into, but this repository has no commits yet. Before the first claim, make the first commit and push it to origin",
    );
    expect(decideInitBase(facts({ unborn: true, current: "master" })).note).toBe(
      "Config's git.base_branch is main, the branch that work branches are cut from and merged into, but this repository has no commits yet and its checkout is on master. Before the first claim, make the first commit, and when it is not on main, set git.base_branch to its branch: dg config set git.base_branch master",
    );
  });
});

describe("dataBranchOnCodeRemote（データのブランチ名をコードのリモートのブランチと比べるか）", () => {
  const code = { name: "origin", url: "https://example.com/team/code.git" };
  const at = (
    codeRemote: string | null,
    dataRemote: string | null,
    remotes: { name: string; url: string }[] = [],
  ) => dataBranchOnCodeRemote({ codeRemote, dataRemote, dataBranch: "kanban", remotes });

  it("データのリモートがコードのリモートと同じか、ないときは比べる", () => {
    expect(at("origin", "origin")).toBe("kanban");
    expect(at("origin", null)).toBe("kanban");
    expect(at(null, null)).toBe("kanban");
  });

  it("名前の違うリモートは、同じリポジトリを指すときだけ比べる", () => {
    const data = (url: string) => at("origin", "data", [code, { name: "data", url }]);
    expect(data(code.url)).toBe("kanban");
    expect(data("git@example.com:team/code.git")).toBe("kanban");
    expect(data("https://example.com/team/kanban.git")).toBeUndefined();
  });

  it("コードのリモートがないか、URL がわからなければ、別のリポジトリとみなして比べない", () => {
    expect(at(null, "data", [{ ...code, name: "data" }])).toBeUndefined();
    expect(at("origin", "data", [code])).toBeUndefined();
    expect(at("origin", "data")).toBeUndefined();
  });
});

describe("worktreeFailureWarning（claim が worktree を作れなかったときの警告）", () => {
  const facts = (over: Partial<WorktreeFailureFacts>): WorktreeFailureFacts => ({
    ticket: "t1",
    branch: "t1-work",
    dir: "/w/t1-work",
    reason: "git failed",
    base: "main",
    baseFrom: "default",
    baseAbsent: true,
    unborn: false,
    ...over,
  });
  const again =
    "then run dg ticket unclaim t1 and claim t1 again: that claim cuts the work branch and the worktree from the base";

  it("base があるとき（場所がふさがっている など）は、手で作る場所を示す", () => {
    for (const over of [{}, { unborn: true }, { remote: "origin" }])
      expect(worktreeFailureWarning(facts({ ...over, baseAbsent: false }))).toBe(
        "Could not create the worktree of branch t1-work (git failed). The claim is done, so create the worktree in /w/t1-work by hand and continue",
      );
  });

  it("既定の base のブランチがないときは、原因と git.base_branch の直し方、claim し直すことを示す", () => {
    expect(worktreeFailureWarning(facts({ remote: "origin", current: "master" }))).toBe(
      `Could not create the worktree of branch t1-work, because the ticket's base branch main does not exist on origin (git failed). The claim is done and nothing was cut. The base came from config's git.base_branch, so set it to the branch that work starts from (dg config set git.base_branch <branch>; this checkout is on master), ${again}`,
    );
    // リモートがない・出どころの記録がない（前の版の claim）・base にいる
    expect(worktreeFailureWarning(facts({ baseFrom: undefined, current: "main" }))).toBe(
      `Could not create the worktree of branch t1-work, because the ticket's base branch main does not exist in this repository (git failed). The claim is done and nothing was cut. The base came from config's git.base_branch, so set it to the branch that work starts from (dg config set git.base_branch <branch>), ${again}`,
    );
  });

  it("チケット・Epic・Iteration から来た base がないときは、ブランチを作るかチケットの base を直すよう示し、git.base_branch には触れない", () => {
    const sources = [
      ["ticket", "the ticket's own base"],
      ["epic", "the base of the ticket's Epic"],
      ["iteration", "the base of the ticket's Iteration"],
      ["label", "the ticket's record (base_from label)"],
    ] as const;
    for (const [baseFrom, text] of sources) {
      const warning = worktreeFailureWarning(
        facts({ baseFrom, base: "release/1.x", remote: "origin" }),
      );
      expect(warning).toBe(
        `Could not create the worktree of branch t1-work, because the ticket's base branch release/1.x does not exist on origin (git failed). The claim is done and nothing was cut. The base came from ${text}, so create branch release/1.x on origin, or give the ticket a base that exists (dg ticket update t1 --base <branch>), ${again}`,
      );
      expect(warning).not.toContain("git.base_branch");
    }
  });

  it("コミットのないリポジトリは、最初のコミットをしてから claim し直すよう示す", () => {
    expect(worktreeFailureWarning(facts({ unborn: true, current: "main" }))).toBe(
      `Could not create the worktree of branch t1-work, because this repository has no commits yet, so the ticket's base branch main does not exist (git failed). The claim is done and nothing was cut. Make the first commit on main, ${again}`,
    );
    expect(
      worktreeFailureWarning(facts({ unborn: true, current: "master", remote: "origin" })),
    ).toBe(
      `Could not create the worktree of branch t1-work, because this repository has no commits yet, so the ticket's base branch main does not exist (git failed). The claim is done and nothing was cut. Make the first commit on main and push it to origin (this checkout is on master: to start work from it instead, commit there and run dg config set git.base_branch master), ${again}`,
    );
    // チケットの指定の base は、今いるブランチに替える案内をしない
    expect(
      worktreeFailureWarning(
        facts({ unborn: true, current: "master", baseFrom: "ticket", base: "release/1.x" }),
      ),
    ).toBe(
      `Could not create the worktree of branch t1-work, because this repository has no commits yet, so the ticket's base branch release/1.x does not exist (git failed). The claim is done and nothing was cut. Make the first commit on release/1.x, ${again}`,
    );
  });
});
