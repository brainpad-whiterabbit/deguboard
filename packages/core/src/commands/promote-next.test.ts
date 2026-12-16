// dg next の統合チケットの案内を決める判定（promote-next.ts。EX-13・TK-16）。git もファイルも読まない。
// git から事実を読む経路と dg next を通す経路の代表は next-promote.test.ts

import { describe, expect, it } from "vitest";
import {
  backMergeStep,
  promoteCandidatesOf,
  promoteSuggestionStep,
  promotionKeyOf,
  suggestPromotes,
  unmergedCommitsOf,
  type PromoteBoardFacts,
  type PromoteCandidate,
  type PromoteGroupFacts,
} from "./promote-next.js";
import type { PromotionRead } from "../git/promotion.js";

/** dg が base（feature/x）を作った、チケットがすべて done の開いた Epic */
const epic = (over: Partial<PromoteGroupFacts> = {}): PromoteGroupFacts => ({
  id: "e1",
  open: true,
  base: "feature/x",
  baseCreated: "feature/x",
  tickets: [{ status: "done" }, { status: "done" }],
  ...over,
});

/** dg が base（feature/s5）を作った、チケットがすべて done の閉じていない Iteration */
const iteration = (over: Partial<PromoteGroupFacts> = {}): PromoteGroupFacts => ({
  id: "s5",
  open: true,
  base: "feature/s5",
  baseCreated: "feature/s5",
  tickets: [{ status: "done" }, { status: "done" }],
  ...over,
});

const board = (over: Partial<PromoteBoardFacts> = {}): PromoteBoardFacts => ({
  defaultBase: "main",
  openPromotes: [],
  ...over,
});

const fromEpic: PromoteCandidate = {
  from: "feature/x",
  to: "main",
  group: { kind: "epic", id: "e1" },
};
const fromIteration: PromoteCandidate = {
  from: "feature/s5",
  to: "main",
  group: { kind: "iteration", id: "s5" },
};

describe("統合の候補（promoteCandidatesOf）", () => {
  it("Epic にも Iteration にも入っていないチケットには、候補はない", () => {
    expect(promoteCandidatesOf(board())).toEqual([]);
  });

  it("Epic のチケットがすべて done で base が dg の作ったブランチなら、base を既定の base へ統合する候補にする", () => {
    expect(promoteCandidatesOf(board({ epic: epic() }))).toEqual([fromEpic]);
  });

  it("Iteration も Epic と同じ条件で候補にする。両方が候補なら Epic・Iteration の順に並べ、同じ base なら Epic の 1 つにする", () => {
    expect(promoteCandidatesOf(board({ iteration: iteration() }))).toEqual([fromIteration]);
    expect(promoteCandidatesOf(board({ epic: epic(), iteration: iteration() }))).toEqual([
      fromEpic,
      fromIteration,
    ]);
    expect(
      promoteCandidatesOf(
        board({
          epic: epic(),
          iteration: iteration({ base: "feature/x", baseCreated: "feature/x" }),
        }),
      ),
    ).toEqual([fromEpic]);
    // 片方が条件を欠いても、もう片方は候補のまま
    expect(
      promoteCandidatesOf(
        board({ epic: epic({ tickets: [{ status: "todo" }] }), iteration: iteration() }),
      ),
    ).toEqual([fromIteration]);
  });

  it("候補は、Epic でも Iteration でも、どの条件が欠けても出ない：終わっていないチケット・人が用意した base・base がない・作った記録が別のブランチ・閉じたまとまり・チケットがない", () => {
    const missing: Array<Partial<PromoteGroupFacts>> = [
      { tickets: [{ status: "done" }, { status: "todo" }] },
      { tickets: [{ status: "done" }, { status: "in_progress" }] },
      { tickets: [{ status: "done" }, { status: "review" }] },
      { baseCreated: undefined },
      { base: undefined },
      { base: "feature/y" },
      { open: false },
      { tickets: [] },
    ];
    for (const over of missing) {
      expect(promoteCandidatesOf(board({ epic: epic(over) })), JSON.stringify(over)).toEqual([]);
      expect(
        promoteCandidatesOf(board({ iteration: iteration(over) })),
        JSON.stringify(over),
      ).toEqual([]);
    }
  });

  it("abandoned のチケットと統合チケットは、チケットがすべて done かに数えない。それだけのまとまりは候補にしない", () => {
    const promote = { from: "feature/x", to: "main" };
    expect(
      promoteCandidatesOf(
        board({
          epic: epic({
            tickets: [{ status: "done" }, { status: "abandoned" }, { status: "done", promote }],
          }),
        }),
      ),
    ).toEqual([fromEpic]);
    expect(
      promoteCandidatesOf(
        board({ epic: epic({ tickets: [{ status: "abandoned" }, { status: "done", promote }] }) }),
      ),
    ).toEqual([]);
    // 前の統合のチケット（別の組）が Iteration に残っていても、作業のチケットがすべて done なら候補にする
    expect(
      promoteCandidatesOf(
        board({
          iteration: iteration({
            tickets: [{ status: "done" }, { status: "in_progress", promote }],
          }),
        }),
      ),
    ).toEqual([fromIteration]);
  });

  it("Epic の base の統合する先は既定の base。base が統合する先と同じなら候補にしない", () => {
    expect(promoteCandidatesOf(board({ epic: epic(), defaultBase: "trunk" }))).toEqual([
      { ...fromEpic, to: "trunk" },
    ]);
    expect(
      promoteCandidatesOf(board({ epic: epic({ base: "main", baseCreated: "main" }) })),
    ).toEqual([]);
  });

  it("同じ from と to の終わっていない統合チケットがある候補は外す。from か to が違う統合チケットでは外さない", () => {
    const facts = board({ epic: epic() });
    expect(
      promoteCandidatesOf({ ...facts, openPromotes: [{ from: "feature/x", to: "main" }] }),
    ).toEqual([]);
    expect(
      promoteCandidatesOf({
        ...facts,
        openPromotes: [
          { from: "feature/x", to: "develop" },
          { from: "staging", to: "main" },
        ],
      }),
    ).toEqual([fromEpic]);
  });
});

const read = (commits: number, changes: boolean): PromotionRead => ({
  kind: "read",
  commits,
  changes,
});

describe("統合するものがあるか（unmergedCommitsOf。勧めと、閉じるのを拒む判定が同じ答えを読む）", () => {
  it("to にないコミットがあり、マージすると to が変わるときだけ、コミットの数を返す", () => {
    expect(unmergedCommitsOf(read(3, true))).toBe(3);
  });

  it("to にないコミットがない・マージしても to が変わらない（squash で統合済み）・ブランチがない・確かめられなかった・事実がないときは、ないとする", () => {
    expect(unmergedCommitsOf(read(0, false))).toBeUndefined();
    expect(unmergedCommitsOf(read(3, false))).toBeUndefined();
    expect(unmergedCommitsOf({ kind: "missing" })).toBeUndefined();
    expect(unmergedCommitsOf({ kind: "unreadable", reason: "git fetch failed" })).toBeUndefined();
    expect(unmergedCommitsOf(undefined)).toBeUndefined();
  });
});

describe("起票を勧めるか（suggestPromotes）", () => {
  const candidate: PromoteCandidate = {
    from: "feature/y",
    to: "main",
    group: { kind: "epic", id: "e2" },
  };
  const reads = (r: PromotionRead | undefined) => new Map([[promotionKeyOf(candidate), r]]);

  it("from に to にない変更があれば勧め、コミットの数を付ける", () => {
    expect(suggestPromotes([candidate], reads(read(3, true)))).toEqual([
      { ...candidate, commits: 3 },
    ]);
  });

  it("統合するものがない候補（unmergedCommitsOf）と、事実がない候補は勧めない", () => {
    expect(suggestPromotes([candidate], reads(read(0, false)))).toEqual([]);
    expect(suggestPromotes([candidate], reads(read(3, false)))).toEqual([]);
    expect(suggestPromotes([candidate], reads({ kind: "missing" }))).toEqual([]);
    expect(suggestPromotes([candidate], reads({ kind: "unreadable", reason: "x" }))).toEqual([]);
    expect(suggestPromotes([candidate], reads(undefined))).toEqual([]);
    expect(suggestPromotes([candidate], new Map())).toEqual([]);
  });

  it("候補ごとに、その組の事実で決める", () => {
    expect(
      suggestPromotes(
        [fromEpic, candidate, fromIteration],
        new Map([
          ["feature/x=main", read(2, true)],
          ["feature/y=main", read(0, false)],
          ["feature/s5=main", read(4, true)],
        ]),
      ),
    ).toEqual([
      { ...fromEpic, commits: 2 },
      { ...fromIteration, commits: 4 },
    ]);
  });
});

describe("勧めの文（promoteSuggestionStep）", () => {
  it("勧めるものがなければ null", () => {
    expect(promoteSuggestionStep([])).toBeNull();
  });

  it("人に聞く文は根拠と、承認のときだけ起票することを言い、コマンドは承認の後の、その Epic か Iteration に入れる起票を 1 つずつ返す", () => {
    const step = promoteSuggestionStep([
      { ...fromEpic, commits: 2 },
      { ...fromIteration, commits: 5 },
    ]);
    expect(step?.ask).toContain("feature/x has changes that main does not have (2 commits");
    expect(step?.ask).toContain("every ticket of Epic e1 is done, and dg created its base branch");
    expect(step?.ask).toContain("feature/s5 has changes that main does not have (5 commits");
    expect(step?.ask).toContain(
      "every ticket of Iteration s5 is done, and dg created its base branch",
    );
    expect(step?.ask).toContain("Ask a person whether to file a promote ticket");
    expect(step?.ask).toContain("when declined or not answered, file nothing");
    expect(step?.ask).toContain("Ask even in a flow that a person started with --auto");
    expect(step?.ask).toContain("dg refuses to close that Epic or Iteration");
    expect(step?.commands).toEqual([
      expect.stringContaining(
        "dg --json --actor agent ticket create 'Merge feature/x into main' --promote-from feature/x --promote-to main --epic e1 --created-by human --approved-by human",
      ),
      expect.stringContaining(
        "dg --json --actor agent ticket create 'Merge feature/s5 into main' --promote-from feature/s5 --promote-to main --iteration s5 --created-by human --approved-by human",
      ),
    ]);
    for (const command of step?.commands ?? [])
      expect(command).toMatch(/^Only after a person approves filing it: /);
  });
});

describe("from に to を入れる手順（backMergeStep）", () => {
  const facts = { id: "t5", promote: { from: "develop", to: "main" }, ref: "origin/main" };

  it("競合のとき：from に直に merge せず、from を base にしたチケットの作業ブランチで to を merge して直し、マージコミットの PR で from へ入れる", () => {
    const step = backMergeStep({ ...facts, conflict: true });
    expect(step.ask).toContain("The pull request of t5 (develop into main) conflicts with main");
    expect(step.ask).toContain("do not merge main into it directly and do not push to it");
    expect(step.ask).toContain("Ask a person whether to file a ticket");
    expect(step.commands).toEqual([
      expect.stringContaining(
        "dg --json --actor agent ticket create 'Merge main into develop' --base develop --created-by human --approved-by human",
      ),
      expect.stringContaining("git merge --no-ff origin/main"),
      expect.stringContaining("pr merge <new-id> --method merge --approved-by human"),
      expect.stringContaining("dg --json --actor agent next t5"),
    ]);
    expect(step.commands[0]).toMatch(/^Only after a person approves filing it: /);
    // 起票と base の記録は 1 手：後から ticket update で base を書く手を勧めない
    expect(step.commands[0]).not.toContain("ticket update");
    expect(step.commands[1]).toContain("resolve the conflict");
    expect(step.commands[1]).toContain("--base develop");
    expect(step.commands[2]).toContain("the conflict would come back");
  });

  it("競合はしないが from が to の先端を含まないとき：同じ手順で、競合を解く文がない", () => {
    const step = backMergeStep({ ...facts, conflict: false });
    expect(step.ask).toContain(
      "develop, the branch of t5, does not contain the current tip of main",
    );
    expect(step.ask).not.toContain("conflicts with");
    expect(step.commands).toHaveLength(4);
    expect(step.commands[1]).toContain("git merge --no-ff origin/main");
    expect(step.commands[1]).not.toContain("resolve the conflict");
  });
});
