// dg next の統合チケットの案内を決める判定（promote-next.ts。EX-13・TK-16）。git もファイルも読まない。
// git から事実を読む経路と dg next を通す経路の代表は next-promote.test.ts

import { describe, expect, it } from "vitest";
import {
  backMergeStep,
  mergeCommandOf,
  promoteCandidatesOf,
  promoteSuggestionStep,
  promotionKeyOf,
  suggestPromotes,
  type PromoteBoardFacts,
  type PromoteCandidate,
} from "./promote-next.js";

type EpicFacts = NonNullable<PromoteBoardFacts["epic"]>;

/** dg が base（feature/x）を作った、チケットがすべて done の開いた Epic */
const epic = (over: Partial<EpicFacts> = {}): EpicFacts => ({
  id: "e1",
  status: "open",
  base: "feature/x",
  baseCreated: "feature/x",
  tickets: [{ status: "done" }, { status: "done" }],
  ...over,
});

const board = (over: Partial<PromoteBoardFacts> = {}): PromoteBoardFacts => ({
  promotions: [],
  defaultBase: "main",
  openPromotes: [],
  ...over,
});

const fromEpic: PromoteCandidate = {
  from: "feature/x",
  to: "main",
  reason: "epic_done",
  epic: "e1",
};

describe("統合の候補（promoteCandidatesOf）", () => {
  it("Epic にも宣言にも当たらなければ、候補はない", () => {
    expect(promoteCandidatesOf(board())).toEqual([]);
  });

  it("Epic のチケットがすべて done で base が dg の作ったブランチなら、base を既定の base へ統合する候補にする", () => {
    expect(promoteCandidatesOf(board({ epic: epic() }))).toEqual([fromEpic]);
  });

  it("Epic の候補は、どの条件が欠けても出ない：終わっていないチケット・人が用意した base・base がない・作った記録が別のブランチ・閉じた Epic・チケットがない", () => {
    const missing: Array<Partial<EpicFacts>> = [
      { tickets: [{ status: "done" }, { status: "todo" }] },
      { tickets: [{ status: "done" }, { status: "in_progress" }] },
      { tickets: [{ status: "done" }, { status: "review" }] },
      { baseCreated: undefined },
      { base: undefined },
      { base: "feature/y" },
      { status: "closed" },
      { tickets: [] },
    ];
    for (const over of missing)
      expect(promoteCandidatesOf(board({ epic: epic(over) })), JSON.stringify(over)).toEqual([]);
  });

  it("abandoned のチケットと統合チケットは、Epic のチケットがすべて done かに数えない。それだけの Epic は候補にしない", () => {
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
  });

  it("Epic の base の統合する先は、宣言にその base を from とする項目があればその to、なければ既定の base。base が統合する先と同じなら候補にしない", () => {
    expect(promoteCandidatesOf(board({ epic: epic(), promotions: ["feature/x=develop"] }))).toEqual(
      [{ ...fromEpic, to: "develop" }],
    );
    expect(promoteCandidatesOf(board({ epic: epic(), defaultBase: "trunk" }))).toEqual([
      { ...fromEpic, to: "trunk" },
    ]);
    expect(
      promoteCandidatesOf(board({ epic: epic({ base: "main", baseCreated: "main" }) })),
    ).toEqual([]);
  });

  it("宣言の各項目は候補になる。形に合わない項目は読まない", () => {
    expect(
      promoteCandidatesOf(board({ promotions: ["develop=staging", "oops", "staging=main"] })),
    ).toEqual([
      { from: "develop", to: "staging", reason: "promotion" },
      { from: "staging", to: "main", reason: "promotion" },
    ]);
  });

  it("Epic の候補を先に置き、同じ組の宣言とは 1 つにまとめる", () => {
    expect(
      promoteCandidatesOf(board({ epic: epic(), promotions: ["develop=main", "feature/x=main"] })),
    ).toEqual([fromEpic, { from: "develop", to: "main", reason: "promotion" }]);
  });

  it("同じ from と to の終わっていない統合チケットがある候補は外す。from か to が違う統合チケットでは外さない", () => {
    const facts = board({ epic: epic(), promotions: ["develop=main"] });
    expect(
      promoteCandidatesOf({
        ...facts,
        openPromotes: [
          { from: "feature/x", to: "main" },
          { from: "develop", to: "main" },
        ],
      }),
    ).toEqual([]);
    expect(
      promoteCandidatesOf({
        ...facts,
        openPromotes: [
          { from: "feature/x", to: "develop" },
          { from: "staging", to: "main" },
        ],
      }),
    ).toHaveLength(2);
  });
});

describe("起票を勧めるか（suggestPromotes）", () => {
  const candidate: PromoteCandidate = { from: "develop", to: "main", reason: "promotion" };
  const pending = (read: { commits: number; changes: boolean } | undefined) =>
    new Map([[promotionKeyOf(candidate), read]]);

  it("from に to にない変更があれば勧め、コミットの数を付ける", () => {
    expect(suggestPromotes([candidate], pending({ commits: 3, changes: true }))).toEqual([
      { ...candidate, commits: 3 },
    ]);
  });

  it("to にないコミットがない・マージしても to が変わらない（squash で統合済み）・読めなかった・事実がない候補は勧めない", () => {
    expect(suggestPromotes([candidate], pending({ commits: 0, changes: false }))).toEqual([]);
    expect(suggestPromotes([candidate], pending({ commits: 3, changes: false }))).toEqual([]);
    expect(suggestPromotes([candidate], pending(undefined))).toEqual([]);
    expect(suggestPromotes([candidate], new Map())).toEqual([]);
  });

  it("候補ごとに、その組の事実で決める", () => {
    expect(
      suggestPromotes(
        [fromEpic, candidate],
        new Map([
          ["feature/x=main", { commits: 2, changes: true }],
          ["develop=main", { commits: 0, changes: false }],
        ]),
      ),
    ).toEqual([{ ...fromEpic, commits: 2 }]);
  });
});

describe("勧めの文（promoteSuggestionStep）", () => {
  it("勧めるものがなければ null", () => {
    expect(promoteSuggestionStep([])).toBeNull();
  });

  it("人に聞く文は根拠と、承認のときだけ起票することを言い、コマンドは承認の後の起票を 1 つずつ返す。Epic の候補は Epic に入れる", () => {
    const step = promoteSuggestionStep([
      { ...fromEpic, commits: 2 },
      { from: "develop", to: "main", reason: "promotion", commits: 5 },
    ]);
    expect(step?.ask).toContain("feature/x has changes that main does not have (2 commits");
    expect(step?.ask).toContain("every ticket of Epic e1 is done, and dg created its base branch");
    expect(step?.ask).toContain("develop has changes that main does not have (5 commits");
    expect(step?.ask).toContain("config's git.promotions lists develop=main");
    expect(step?.ask).toContain("Ask a person whether to file a promote ticket");
    expect(step?.ask).toContain("when declined or not answered, file nothing");
    expect(step?.ask).toContain("Ask even in a flow that a person started with --auto");
    expect(step?.commands).toEqual([
      expect.stringContaining(
        'dg --json --actor agent ticket create --title "Merge feature/x into main" --promote-from feature/x --promote-to main --epic e1 --created-by human',
      ),
      expect.stringContaining(
        'dg --json --actor agent ticket create --title "Merge develop into main" --promote-from develop --promote-to main --created-by human',
      ),
    ]);
    for (const command of step?.commands ?? [])
      expect(command).toMatch(/^Only after a person approves filing it: /);
  });
});

describe("マージ待ちの手のマージ（mergeCommandOf）", () => {
  it("統合チケットの PR は --method merge でマージし、普通のチケットは方法を付けず config に任せる。local の dg merge には付けない", () => {
    expect(mergeCommandOf({ id: "t5", local: false, promote: true })).toBe(
      "pr merge t5 --method merge",
    );
    expect(mergeCommandOf({ id: "t5", local: false, promote: false })).toBe("pr merge t5");
    expect(mergeCommandOf({ id: "t5", local: true, promote: true })).toBe("merge t5");
    expect(mergeCommandOf({ id: "t5", local: true, promote: false })).toBe("merge t5");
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
      expect.stringContaining("ticket update <new-id> --base develop"),
      expect.stringContaining("git merge --no-ff origin/main"),
      expect.stringContaining("pr merge <new-id> --method merge --approved-by human"),
      expect.stringContaining("dg --json --actor agent next t5"),
    ]);
    expect(step.commands[0]).toMatch(/^Only after a person approves filing it: /);
    expect(step.commands[0]).toContain('ticket create --title "Merge main into develop"');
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
