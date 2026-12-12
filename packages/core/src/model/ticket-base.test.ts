// チケットの base を決める判定（model/ticket-base.ts）。ファイルも git も読まない。
// コマンドを通す経路（claim が記録する・update が変える・config set が前の値を書き込む）は commands/ticket-base.test.ts

import { describe, expect, it } from "vitest";
import {
  BASE_SOURCES,
  basesInUse,
  decideTicketBase,
  designatedBase,
  labelBasesProblem,
  needsBasePin,
  parseLabelBase,
  releasedBasePatch,
  ticketBaseOf,
  type BaseSource,
} from "./ticket-base.js";

describe("base を優先順で決める（decideTicketBase）", () => {
  // 出どころごとの値。ある・ないの 2^5 通りをすべて作り、いちばん強い出どころの値になることを確かめる
  const values = {
    promote: "from-promote",
    ticket: "from-ticket",
    label: "from-label",
    epic: "from-epic",
    iteration: "from-iteration",
  } as const;
  const optional = ["promote", "ticket", "label", "epic", "iteration"] as const;

  it("統合チケットの統合する先＞チケットの指定＞ラベルの決まり＞Epic＞Iteration＞既定の順で、ある・ないのすべての組み合わせを決める", () => {
    for (let bits = 0; bits < 1 << optional.length; bits += 1) {
      const present = optional.filter((_, i) => (bits & (1 << i)) !== 0);
      const has = (source: BaseSource) => (present as readonly BaseSource[]).includes(source);
      const decided = decideTicketBase({
        promote: has("promote") ? values.promote : undefined,
        ticket: has("ticket") ? values.ticket : undefined,
        labels: ["core", "hotfix"],
        labelBases: has("label") ? [`hotfix=${values.label}`] : [],
        epic: has("epic") ? values.epic : undefined,
        iteration: has("iteration") ? values.iteration : undefined,
        fallback: "main",
      });
      // BASE_SOURCES の並びが優先順。ある出どころのうち最初のものが勝ち、どれもなければ既定
      const winner: BaseSource = BASE_SOURCES.find((s) => s !== "default" && has(s)) ?? "default";
      expect(decided, `ある出どころ: ${present.join(", ") || "なし"}`).toEqual({
        base: winner === "default" ? "main" : values[winner],
        from: winner,
        ...(winner === "label" ? { label: "hotfix" } : {}),
      });
    }
  });

  it("優先順は BASE_SOURCES の並びと同じ", () => {
    expect(BASE_SOURCES).toEqual(["promote", "ticket", "label", "epic", "iteration", "default"]);
  });

  const withLabels = (labels: string[], labelBases: string[]) =>
    decideTicketBase({ labels, labelBases, epic: "epic-base", fallback: "main" });

  it("ラベルの決まりは、チケットが持つラベルに当たるものだけを使う", () => {
    expect(withLabels(["core"], ["hotfix=release"])).toEqual({ base: "epic-base", from: "epic" });
    expect(withLabels([], ["hotfix=release"])).toEqual({ base: "epic-base", from: "epic" });
    expect(withLabels(["hotfix"], [])).toEqual({ base: "epic-base", from: "epic" });
  });

  it("いくつも当たるときは、決まりの並びで最初のものを使う（チケットのラベルの並びは見ない）", () => {
    const rules = ["hotfix=release/1.x", "core=develop"];
    const expected = { base: "release/1.x", from: "label", label: "hotfix" };
    expect(withLabels(["core", "hotfix"], rules)).toEqual(expected);
    expect(withLabels(["hotfix", "core"], rules)).toEqual(expected);
    expect(withLabels(["core"], rules)).toEqual({ base: "develop", from: "label", label: "core" });
  });

  it("ラベルは大文字と小文字を区別せずに当て、形に合わない決まりは読み飛ばす", () => {
    expect(withLabels(["HotFix"], ["Hotfix=release"])).toMatchObject({ base: "release" });
    expect(withLabels(["hotfix"], ["hotfix", "hotfix=bad name", "hotfix=release"])).toMatchObject({
      base: "release",
      from: "label",
    });
  });
});

describe("ラベルの決まりの形（parseLabelBase・labelBasesProblem）", () => {
  it("<label>=<branch> を最初の = で分け、ラベルを小文字にそろえる", () => {
    expect(parseLabelBase("hotfix=release/1.x")).toEqual({ label: "hotfix", base: "release/1.x" });
    expect(parseLabelBase(" Hotfix = release ")).toEqual({ label: "hotfix", base: "release" });
    expect(parseLabelBase("a=b=c")).toEqual({ label: "a", base: "b=c" });
  });

  it("= がない・ラベルが空・ブランチ名に使えない値は読まない", () => {
    for (const entry of ["hotfix", "=release", "hotfix=", "hotfix=bad name", "hotfix=-x", "h=a..b"])
      expect(parseLabelBase(entry), entry).toBeUndefined();
  });

  it("一覧は、形に合わない項目と同じラベルの 2 つ目を、その項目を名指しして弾く", () => {
    expect(labelBasesProblem([])).toBeUndefined();
    expect(labelBasesProblem(["hotfix=release", "core=develop"])).toBeUndefined();
    expect(labelBasesProblem(["hotfix=release", "oops"])).toContain('"oops" is not in the form');
    expect(labelBasesProblem(["hotfix=release", "HOTFIX=develop"])).toBe(
      "The label hotfix is listed more than once",
    );
  });
});

describe("チケットの指定と記録の見分け（designatedBase・releasedBasePatch・needsBasePin）", () => {
  it("base_from が ticket の base と、base_from のない base だけを指定として読む", () => {
    expect(designatedBase({})).toBeUndefined();
    expect(designatedBase({ base: "release", base_from: "ticket" })).toBe("release");
    expect(designatedBase({ base: "release" })).toBe("release");
    for (const from of ["label", "epic", "iteration", "default", "unknown"])
      expect(designatedBase({ base: "release", base_from: from }), from).toBeUndefined();
  });

  it("todo に戻すときは、指定を残し、決まりから記録した base を消す", () => {
    expect(releasedBasePatch({ base: "release", base_from: "ticket" })).toEqual({
      base: "release",
      base_from: "ticket",
    });
    expect(releasedBasePatch({ base: "release" })).toEqual({
      base: "release",
      base_from: "ticket",
    });
    for (const from of ["label", "epic", "iteration", "default"])
      expect(releasedBasePatch({ base: "release", base_from: from }), from).toEqual({
        base: undefined,
        base_from: undefined,
      });
    expect(releasedBasePatch({})).toEqual({ base: undefined, base_from: undefined });
  });

  it("既定を変える前に前の値を書き込むのは、base のない in_progress と review だけ", () => {
    for (const status of ["in_progress", "review"]) {
      expect(needsBasePin({ status }), status).toBe(true);
      expect(needsBasePin({ status, base: "main" }), status).toBe(false);
    }
    for (const status of ["todo", "done", "abandoned"])
      expect(needsBasePin({ status }), status).toBe(false);
  });
});

describe("チケットが使う base（ticketBaseOf・basesInUse）", () => {
  it("記録した base があればそれを、なければ既定を使う", () => {
    expect(ticketBaseOf({ base: "release/1.x" }, "main")).toBe("release/1.x");
    expect(ticketBaseOf({}, "main")).toBe("main");
    // 既定と同じ名前を記録したチケットも、記録のほうを読む（既定を変えても動かない）
    expect(ticketBaseOf({ base: "main" }, "develop")).toBe("main");
  });

  it("照合の前に取り込む base は、作業ブランチを持つ終わっていないチケットの base を、重複なく名前の順に並べたもの", () => {
    const t = (status: string, branch: string | undefined, base?: string) => ({
      status,
      branch,
      base,
    });
    expect(
      basesInUse(
        [
          t("in_progress", "t1", "release/1.x"),
          t("review", "t2", "develop"),
          t("in_progress", "t3", "release/1.x"),
          // base の記録がないチケットは既定を使う
          t("in_progress", "t4"),
          // todo に戻したがブランチの記録が残るチケットも、照合の対象なので数える
          t("todo", "t5", "feature/x"),
        ],
        "main",
      ),
    ).toEqual(["develop", "feature/x", "main", "release/1.x"]);
  });

  it("終わったチケットと、作業ブランチのないチケットの base は取り込まない（照合の対象でない）", () => {
    expect(
      basesInUse(
        [
          { status: "done", branch: "t1", base: "release/1.x" },
          { status: "abandoned", branch: "t2", base: "release/2.x" },
          { status: "in_progress", branch: undefined, base: "develop" },
          { status: "todo", branch: undefined },
        ],
        "main",
      ),
    ).toEqual([]);
  });
});
