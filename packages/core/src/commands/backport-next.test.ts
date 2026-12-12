// dg next の backport チケットの起票の勧めを決める判定（backport-next.ts。EX-13・TK-17）。git もファイルも読まない。
// コマンドを通す経路の代表（起票・claim・dg next・指標）は backport.test.ts

import { describe, expect, it } from "vitest";
import type { Status } from "../model/common.js";
import {
  backportSuggestionStep,
  joinSuggestionSteps,
  suggestBackports,
  type BackportFacts,
} from "./backport-next.js";

/** main にマージされて done になった、release/1.x と release/2.x への backport を宣言したチケット t1 */
const facts = (
  ticket: Partial<BackportFacts["ticket"]> = {},
  backports: BackportFacts["backports"] = [],
): BackportFacts => ({
  ticket: {
    id: "t1",
    status: "done",
    base: "main",
    backportTo: ["release/1.x", "release/2.x"],
    ...ticket,
  },
  backports,
});

describe("起票を勧める backport（suggestBackports）", () => {
  it("done のチケットの宣言した入れ先のうち、backport チケットのないものを宣言の順で勧める", () => {
    expect(suggestBackports(facts())).toEqual([
      { of: "t1", to: "release/1.x" },
      { of: "t1", to: "release/2.x" },
    ]);
  });

  it("宣言のないチケットと空の宣言は勧めない", () => {
    expect(suggestBackports(facts({ backportTo: undefined }))).toEqual([]);
    expect(suggestBackports(facts({ backportTo: [] }))).toEqual([]);
  });

  it("done でないチケットは、どの Status でも勧めない（マージの前は写す中身が決まらず、abandoned は入らなかった変更）", () => {
    const others: Status[] = ["todo", "in_progress", "review", "abandoned"];
    for (const status of others) expect(suggestBackports(facts({ status }))).toEqual([]);
  });

  it("backport チケットのある入れ先は外す。作業の前（todo）・作業中・done のどれでも数える", () => {
    const filed: Status[] = ["todo", "in_progress", "review", "done"];
    for (const status of filed)
      expect(suggestBackports(facts({}, [{ status, base: "release/1.x" }]))).toEqual([
        { of: "t1", to: "release/2.x" },
      ]);
    expect(
      suggestBackports(
        facts({}, [
          { status: "done", base: "release/1.x" },
          { status: "todo", base: "release/2.x" },
        ]),
      ),
    ).toEqual([]);
  });

  it("abandoned の backport チケットと、base が別のブランチかない backport チケットは、その入れ先の起票に数えない", () => {
    const all = [
      { of: "t1", to: "release/1.x" },
      { of: "t1", to: "release/2.x" },
    ];
    expect(suggestBackports(facts({}, [{ status: "abandoned", base: "release/1.x" }]))).toEqual(
      all,
    );
    expect(suggestBackports(facts({}, [{ status: "todo", base: "release/3.x" }]))).toEqual(all);
    expect(suggestBackports(facts({}, [{ status: "todo", base: undefined }]))).toEqual(all);
    // やめた後に起票し直した入れ先は、起票し直したチケットで数える
    expect(
      suggestBackports(
        facts({}, [
          { status: "abandoned", base: "release/1.x" },
          { status: "todo", base: "release/1.x" },
        ]),
      ),
    ).toEqual([{ of: "t1", to: "release/2.x" }]);
  });

  it("元のチケットの base と同じ入れ先は外し、同じ入れ先は 1 つにまとめる", () => {
    expect(suggestBackports(facts({ backportTo: ["main", "release/1.x", "release/1.x"] }))).toEqual(
      [{ of: "t1", to: "release/1.x" }],
    );
    // release/2.x へ入れたチケットが、main と release/1.x へ入れる宣言を持つ（base は記録した値で比べる）
    expect(
      suggestBackports(facts({ base: "release/2.x", backportTo: ["main", "release/2.x"] })),
    ).toEqual([{ of: "t1", to: "main" }]);
  });
});

describe("done の手に載せる文（backportSuggestionStep）", () => {
  it("勧めるものがなければ null", () => {
    expect(backportSuggestionStep([])).toBeNull();
  });

  it("人に聞く文は元のチケットと入れ先を示し、コマンドは入れ先ごとに、backport_of と base を付けた起票を承認の後の手として返す", () => {
    const step = backportSuggestionStep(suggestBackports(facts()));
    expect(step?.ask).toContain(
      "t1 is done and declares backports (backport_to) to release/1.x, release/2.x, which have no backport ticket yet",
    );
    expect(step?.ask).toContain("Ask a person whether to file a backport ticket for each branch");
    expect(step?.ask).toContain("Ask even in a flow that a person started with --auto");
    expect(step?.commands).toHaveLength(2);
    expect(step?.commands[0]).toMatch(/^Only after a person approves filing it: /);
    expect(step?.commands[0]).toContain(
      "ticket create 'Backport t1 to release/1.x' --backport-of t1 --base release/1.x --created-by human --approved-by human",
    );
    expect(step?.commands[1]).toContain(
      "--backport-of t1 --base release/2.x --created-by human --approved-by human",
    );
    const one = backportSuggestionStep([{ of: "t1", to: "release/1.x" }]);
    expect(one?.ask).toContain("to release/1.x, which has no backport ticket yet");
  });
});

describe("勧めを 1 つの手にまとめる（joinSuggestionSteps）", () => {
  const promote = { commands: ["p"], ask: "promote" };
  const backport = { commands: ["b1", "b2"], ask: "backport" };

  it("どちらもなければ null、片方だけならそのまま", () => {
    expect(joinSuggestionSteps([null, undefined])).toBeNull();
    expect(joinSuggestionSteps([promote, null])).toEqual(promote);
    expect(joinSuggestionSteps([undefined, backport])).toEqual(backport);
  });

  it("両方あれば、コマンドを並べ、聞く文をつなぐ", () => {
    expect(joinSuggestionSteps([promote, backport])).toEqual({
      commands: ["p", "b1", "b2"],
      ask: "promote. Also: backport",
    });
  });
});
