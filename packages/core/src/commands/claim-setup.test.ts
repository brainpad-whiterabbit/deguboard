// 着手（claim・todo からの ticket move）でチケットを入れる Iteration の決定（decideIterationToJoin）の組み合わせ
// （lint.require_iteration × チケットの Iteration の有無 × Iteration の並び：active・planned 1 つ・planned 複数・closed だけ・なし）を、
// git・ファイルなしで確かめる。索引と config を読んで claim と ticket move に渡す経路は commands-claim-setup.test.ts の代表の件が見る
import { describe, expect, it } from "vitest";
import type { Iteration } from "../model/iteration.js";
import type { Doc } from "../storage/documents.js";
import { decideIterationToJoin, type IterationToJoinFacts } from "./claim-setup.js";

const it_ = (id: string, status: Iteration["status"]) =>
  ({ id, data: { status } }) as Doc<Iteration>;

const decide = (over: Partial<IterationToJoinFacts>) =>
  decideIterationToJoin({
    ticket: "t7",
    iteration: undefined,
    requireIteration: true,
    iterations: [],
    ...over,
  });

describe("decideIterationToJoin", () => {
  it("active があればそれに入れる（planned より先）", () => {
    expect(
      decide({ iterations: [it_("s1", "planned"), it_("s2", "active"), it_("s3", "closed")] }),
    ).toEqual({ iteration: "s2", warning: "Added t7 to s2" });
  });

  it("active がなく planned が 1 つなら、それに入れる。closed は数えない", () => {
    expect(decide({ iterations: [it_("s1", "closed"), it_("s4", "planned")] })).toEqual({
      iteration: "s4",
      warning: "Added t7 to s4",
    });
  });

  it("active がなく planned が複数なら入れず、候補を ID の順に挙げて人に頼む", () => {
    const decided = decide({ iterations: [it_("s10", "planned"), it_("s2", "planned")] });
    expect(decided.iteration).toBeUndefined();
    expect(decided.warning).toBe(
      "There is no active Iteration, and 2 are planned (s2, s10), so t7 was not added to any. Ask the human which Iteration to add it to (going on without adding it gives lint_iteration_missing)",
    );
  });

  it("入れ先がない（Iteration がない・closed だけ）なら入れず、Iteration を作るよう人に頼む", () => {
    for (const iterations of [[], [it_("s1", "closed")]]) {
      const decided = decide({ iterations });
      expect(decided.iteration).toBeUndefined();
      expect(decided.warning).toBe(
        "There is no Iteration (active or planned) to add t7 to. Ask the human to create an Iteration and add it (going on without adding it gives lint_iteration_missing)",
      );
    }
  });

  it("require_iteration が false か、もう Iteration に入っていれば、今の Iteration のままで何も知らせない", () => {
    const iterations = [it_("s1", "active"), it_("s2", "planned")];
    expect(decide({ requireIteration: false, iterations })).toEqual({ iteration: undefined });
    expect(decide({ requireIteration: false, iteration: "s2", iterations })).toEqual({
      iteration: "s2",
    });
    expect(decide({ iteration: "s2", iterations })).toEqual({ iteration: "s2" });
    expect(decide({ iteration: "s9", iterations: [] })).toEqual({ iteration: "s9" });
  });
});
