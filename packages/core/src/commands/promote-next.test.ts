// dg next の統合チケットの案内を決める判定（promote-next.ts。EX-13・TK-16）。git もファイルも読まない。
// git から事実を読む経路と dg next を通す経路の代表は next-promote.test.ts

import { describe, expect, it } from "vitest";
import {
  backMergeStep,
  groupTicketsOf,
  promoteCandidatesOf,
  promoteSuggestionStep,
  promotedSourcesOf,
  promotionKeyOf,
  suggestPromotes,
  unfinishedWorkOf,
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

const read = (commits: number, changes: boolean, promoted = false): PromotionRead => ({
  kind: "read",
  commits,
  changes,
  promoted,
});

describe("まとまりのチケットと、終わっていない作業のチケット（groupTicketsOf・unfinishedWorkOf。勧めと、閉じるのを拒む判定が同じチケットを読む）", () => {
  const promote = { from: "feature/s5", to: "main" };
  const tickets = [
    { id: "t1", status: "done", epic: "e1", iteration: "s5", labels: [] },
    { id: "t2", status: "todo", epic: "e1", labels: [] },
    { id: "t3", status: "in_progress", iteration: "s5", labels: ["release-s5"] },
    { id: "t4", status: "review", iteration: "s5", labels: ["release-s4"] },
    { id: "t5", status: "todo", iteration: "s5", labels: [], promote },
    { id: "t6", status: "abandoned", epic: "e1", iteration: "s5", labels: [] },
    { id: "t7", status: "todo", epic: "e2", iteration: "s6", labels: [] },
  ] as const;
  const ids = (found: readonly { id: string }[]) => found.map((t) => t.id);

  it("Epic はその Epic のチケット。Iteration はその Iteration のチケットから、リリースのチケット（release-<その Iteration>）を除く", () => {
    expect(ids(groupTicketsOf({ kind: "epic", id: "e1" }, tickets))).toEqual(["t1", "t2", "t6"]);
    // ほかの Iteration のリリースのラベル（release-s4）は除かない
    expect(ids(groupTicketsOf({ kind: "iteration", id: "s5" }, tickets))).toEqual([
      "t1",
      "t4",
      "t5",
      "t6",
    ]);
    expect(groupTicketsOf({ kind: "epic", id: "e9" }, tickets)).toEqual([]);
  });

  it("終わっていない作業のチケットは、done でも abandoned でも統合チケットでもないもの。勧めの候補が出ないのと同じチケット", () => {
    const ofEpic = groupTicketsOf({ kind: "epic", id: "e1" }, tickets);
    const ofIteration = groupTicketsOf({ kind: "iteration", id: "s5" }, tickets);
    expect(unfinishedWorkOf(ofEpic)).toEqual(["t2"]);
    expect(unfinishedWorkOf(ofIteration)).toEqual(["t4"]);
    expect(unfinishedWorkOf([])).toEqual([]);
    // 終わっていない作業のチケットがなければ候補が出て、あれば出ない（同じ数え方）
    for (const group of [ofEpic, ofIteration, ofEpic.filter((t) => t.id !== "t2")])
      expect(promoteCandidatesOf(board({ epic: epic({ tickets: group }) })).length === 0).toBe(
        unfinishedWorkOf(group).length > 0,
      );
  });
});

describe("終わった統合チケットが統合した先端の出どころ（promotedSourcesOf）", () => {
  const pair = { from: "feature/s5", to: "main" };
  const head = "a".repeat(40);
  const other = "b".repeat(40);

  it("同じ from と to の done の統合チケットから、dg merge の記録した先端（merged.head）を採り、記録のないチケットは PR の番号を返す", () => {
    expect(
      promotedSourcesOf(pair, [
        { status: "done", promote: pair, merged: { head } },
        { status: "done", promote: pair, pr: 12 },
        // 記録があれば PR は読まない
        { status: "done", promote: pair, merged: { head: other }, pr: 13 },
      ]),
    ).toEqual({ heads: [head, other], prs: [12] });
  });

  it("終わっていない・abandoned・from か to が違う・統合チケットでない・記録も PR もないチケットからは、何も採らない", () => {
    const none: Parameters<typeof promotedSourcesOf>[1] = [
      { status: "review", promote: pair, merged: { head }, pr: 12 },
      { status: "in_progress", promote: pair, pr: 12 },
      { status: "abandoned", promote: pair, merged: { head }, pr: 12 },
      { status: "done", promote: { from: "feature/s4", to: "main" }, merged: { head } },
      { status: "done", promote: { from: "feature/s5", to: "develop" }, pr: 12 },
      { status: "done", merged: { head }, pr: 12 },
      { status: "done", promote: pair },
    ];
    for (const ticket of none)
      expect(promotedSourcesOf(pair, [ticket]), JSON.stringify(ticket)).toEqual({
        heads: [],
        prs: [],
      });
    expect(promotedSourcesOf(pair, [])).toEqual({ heads: [], prs: [] });
  });
});

describe("統合するものがあるか（unmergedCommitsOf。勧めと、閉じるのを拒む判定が同じ答えを読む）", () => {
  it("to にないコミットがあり、マージすると to が変わり、from の先端が統合した先端でないときだけ、コミットの数を返す", () => {
    expect(unmergedCommitsOf(read(3, true))).toBe(3);
  });

  it("from の先端が、終わった統合チケットの統合した先端のまま（promoted）なら、マージで to が変わる・競合すると読んでも、ないとする（squash で統合した後に to が同じ行を変えた）", () => {
    expect(unmergedCommitsOf(read(3, true, true))).toBeUndefined();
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
    expect(suggestPromotes([candidate], reads(read(3, true, true)))).toEqual([]);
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
