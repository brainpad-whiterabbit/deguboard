// なくした config の項目の警告の組み合わせ。validate・config.show と消す操作を通す経路は commands/commands.test.ts が見る

import { describe, expect, it } from "vitest";
import { configFields, defaultConfig, nestedConfigValue } from "../model/config.js";
import { REMOVED_CONFIG_KEYS, removedConfigIssues } from "./removed-config-keys.js";

/** 既定の config に、渡した項目（ドット区切り → 値）を書いた形 */
function configWith(entries: Record<string, unknown>): unknown {
  return Object.entries(entries).reduce<unknown>(
    (config, [key, value]) => nestedConfigValue(config, key.split("."), value),
    defaultConfig(),
  );
}

describe("removedConfigIssues", () => {
  it.each(REMOVED_CONFIG_KEYS)("%s が残っていれば、名前と消し方を挙げて警告する", (key) => {
    const issues = removedConfigIssues(configWith({ [key]: ["a=b"] }));
    expect(issues).toEqual([
      {
        severity: "warning",
        code: "removed_config_key",
        path: "config.yaml",
        message: `${key} is no longer used, and its value has no effect. Remove it with \`dg config unset ${key}\``,
      },
    ]);
  });

  it("残っている項目の数だけ、決まった順に警告する", () => {
    const issues = removedConfigIssues(
      configWith({ "merge.base_methods": ["main=merge"], "git.label_bases": ["hotfix=main"] }),
    );
    expect(issues.map((i) => i.message.split(" ")[0])).toEqual([
      "git.label_bases",
      "merge.base_methods",
    ]);
    const all = configWith(Object.fromEntries(REMOVED_CONFIG_KEYS.map((key) => [key, ["a=b"]])));
    expect(removedConfigIssues(all)).toHaveLength(REMOVED_CONFIG_KEYS.length);
  });

  it.each(REMOVED_CONFIG_KEYS)("%s の値が空の一覧か null なら警告しない", (key) => {
    for (const value of [[], null])
      expect(removedConfigIssues(configWith({ [key]: value }))).toEqual([]);
  });

  it.each([["hotfix=main"], [""], [false], [0], [{}], [[""]]])(
    "空の一覧と null のほかの値（%j）は、形が違っても警告する",
    (value) => {
      expect(removedConfigIssues(configWith({ "git.label_bases": value }))).toHaveLength(1);
    },
  );

  it("書いていなければ警告しない（使っている項目・ほかの未知の項目・入れ子でない値）", () => {
    expect(removedConfigIssues(defaultConfig())).toEqual([]);
    expect(removedConfigIssues(configWith({ "git.extra": 1, label_bases: [] }))).toEqual([]);
    for (const value of [undefined, null, {}, { git: null }, { git: "label_bases" }])
      expect(removedConfigIssues(value)).toEqual([]);
  });

  it("なくした項目は、今の項目の一覧にない", () => {
    const current = configFields().map((f) => f.key);
    expect(REMOVED_CONFIG_KEYS.filter((key) => current.includes(key))).toEqual([]);
  });
});
