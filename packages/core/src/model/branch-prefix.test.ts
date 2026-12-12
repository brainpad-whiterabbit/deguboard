// 作業ブランチの名前の接頭辞を決める判定（model/branch-prefix.ts）。ファイルも git も読まない。
// コマンドを通す経路（claim が記録する・config set が拒む）は commands/branch-prefix.test.ts

import { describe, expect, it } from "vitest";
import {
  blockedPrefixes,
  BRANCH_PREFIX_MAX,
  decideBranchPrefix,
  labelPrefixesProblem,
  parseLabelPrefix,
  prefixesOf,
  withBranchPrefix,
  withoutBranchPrefix,
} from "./branch-prefix.js";

describe("ラベルの決まりの形（parseLabelPrefix・labelPrefixesProblem）", () => {
  it("<label>=<prefix> を読み、ラベルを小文字にそろえる", () => {
    expect(parseLabelPrefix("hotfix=hotfix")).toEqual({ label: "hotfix", prefix: "hotfix" });
    expect(parseLabelPrefix(" Bug = fix-2 ")).toEqual({ label: "bug", prefix: "fix-2" });
    expect(parseLabelPrefix(`a=${"p".repeat(BRANCH_PREFIX_MAX)}`)).toMatchObject({ label: "a" });
  });

  it("= がない・ラベルが空・接頭辞に使えない値（/・大文字・記号・長すぎる・チケットの ID の形）は読まない", () => {
    for (const entry of [
      "hotfix",
      "=hotfix",
      "hotfix=",
      "hotfix=hot/fix",
      "hotfix=hotfix/",
      "hotfix=Hotfix",
      "hotfix=hot_fix",
      "hotfix=-x",
      "hotfix=a=b",
      `hotfix=${"p".repeat(BRANCH_PREFIX_MAX + 1)}`,
      // 先頭の ID を別のチケットと取り違える
      "hotfix=t12",
      "hotfix=t12-x",
    ])
      expect(parseLabelPrefix(entry), entry).toBeUndefined();
    // ID の形でなければ t で始まってよい
    expect(parseLabelPrefix("task=task")).toEqual({ label: "task", prefix: "task" });
    expect(parseLabelPrefix("x=t1x")).toEqual({ label: "x", prefix: "t1x" });
  });

  it("一覧は、形に合わない項目と同じラベルの 2 つ目を、その項目を名指しして弾く", () => {
    expect(labelPrefixesProblem([])).toBeUndefined();
    // 違うラベルが同じ接頭辞を使うのはよい
    expect(labelPrefixesProblem(["hotfix=hotfix", "bug=hotfix"])).toBeUndefined();
    expect(labelPrefixesProblem(["hotfix=hotfix", "bug=fix/x"])).toContain(
      '"bug=fix/x" is not in the form <label>=<prefix>',
    );
    expect(labelPrefixesProblem(["hotfix=hotfix", "HOTFIX=fix"])).toBe(
      "The label hotfix is listed more than once",
    );
  });
});

describe("チケットの接頭辞を決める（decideBranchPrefix）", () => {
  const rules = ["hotfix=hotfix", "core=feature"];

  it("チケットが持つラベルに当たる決まりの接頭辞を使い、当たらなければ接頭辞なし", () => {
    expect(decideBranchPrefix(["hotfix"], rules)).toBe("hotfix");
    expect(decideBranchPrefix(["core"], rules)).toBe("feature");
    expect(decideBranchPrefix(["docs"], rules)).toBeUndefined();
    expect(decideBranchPrefix([], rules)).toBeUndefined();
    expect(decideBranchPrefix(["hotfix"], [])).toBeUndefined();
  });

  it("いくつも当たるときは、決まりの並びで最初のものを使う（チケットのラベルの並びは見ない）", () => {
    expect(decideBranchPrefix(["core", "hotfix"], rules)).toBe("hotfix");
    expect(decideBranchPrefix(["hotfix", "core"], rules)).toBe("hotfix");
  });

  it("ラベルは大文字と小文字を区別せずに当て、形に合わない決まりは読み飛ばす", () => {
    expect(decideBranchPrefix(["HotFix"], ["Hotfix=hotfix"])).toBe("hotfix");
    expect(decideBranchPrefix(["hotfix"], ["hotfix", "hotfix=a/b", "hotfix=fix"])).toBe("fix");
  });
});

describe("接頭辞を付けた名前の組み立てと読み分け（withBranchPrefix・withoutBranchPrefix）", () => {
  it("接頭辞があれば <接頭辞>/<名前>、なければ名前のまま", () => {
    expect(withBranchPrefix("hotfix", "t12-fix")).toBe("hotfix/t12-fix");
    expect(withBranchPrefix(undefined, "t12-fix")).toBe("t12-fix");
  });

  it("接頭辞の形（1 語と /）で始まる 2 段の名前だけ、接頭辞を除いた部分を返す", () => {
    expect(withoutBranchPrefix("hotfix/t12-fix")).toBe("t12-fix");
    expect(withoutBranchPrefix("t12-fix")).toBe("t12-fix");
    // 3 段の名前・接頭辞の形でない先頭・空の残りは、そのまま
    for (const branch of ["a/b/c", "Feat/x", "/x", "hotfix/"])
      expect(withoutBranchPrefix(branch), branch).toBe(branch);
  });
});

describe("同じ名前のブランチがある接頭辞（prefixesOf・blockedPrefixes）", () => {
  it("決まりが使う接頭辞を、重複なく書いた順に出す", () => {
    expect(prefixesOf(["hotfix=hotfix", "bug=hotfix", "core=feature", "oops"])).toEqual([
      "hotfix",
      "feature",
    ]);
  });

  it("新しく書く接頭辞のうち、同じ名前のブランチがあるものだけを返す", () => {
    const next = ["hotfix=hotfix", "core=feature"];
    expect(blockedPrefixes([], next, ["hotfix", "main"])).toEqual(["hotfix"]);
    expect(blockedPrefixes([], next, ["feature", "hotfix"])).toEqual(["hotfix", "feature"]);
    expect(blockedPrefixes([], next, ["main", "hotfix/t1-x"])).toEqual([]);
    expect(blockedPrefixes([], [], ["hotfix"])).toEqual([]);
  });

  it("前から書いてある接頭辞は、同じ名前のブランチがあっても返さない（ラベルを替えただけの書き込みも同じ）", () => {
    const previous = ["hotfix=hotfix"];
    expect(blockedPrefixes(previous, ["hotfix=hotfix", "core=feature"], ["hotfix"])).toEqual([]);
    expect(blockedPrefixes(previous, ["bug=hotfix"], ["hotfix"])).toEqual([]);
    expect(blockedPrefixes(previous, ["hotfix=hotfix", "core=feature"], ["feature"])).toEqual([
      "feature",
    ]);
  });
});
