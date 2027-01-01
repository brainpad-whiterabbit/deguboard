// 単体：dg sync が取り込みの競合で止まったときの警告の文（sync-conflict-judge.ts）。git を動かさず、事実の組み合わせを確かめる。
// 文が示すコマンドを実際に動かす確かめは packages/cli/src/sync-uncommitted-conflict.test.ts と guidance-run.test.ts

import { describe, expect, it } from "vitest";
import type { ConflictField } from "../git/sync.js";
import { CONFLICT_REMEDY, unresolvableRemedy, UNTRACKED_REMEDY } from "../git/write.js";
import { syncConflictWarning, type SyncConflictFacts } from "./sync-conflict-judge.js";

const repo = { dataRemote: "team data", dataBranch: "deguboard-app" };
const title: ConflictField = {
  file: "tickets/t1.md",
  field: "title",
  base: "元の題",
  local: "自分の題",
  remote: "相手の題",
};

const warning = (f: Partial<SyncConflictFacts>) =>
  syncConflictWarning({
    conflicts: ["tickets/t1.md"],
    fields: [],
    resolve: undefined,
    uncommitted: false,
    untracked: false,
    repo,
    ...f,
  });

/** 文が案内する直し方：choose は人に側を選んでもらう、by_hand は手で解く、commit_first は dg commit から始めて手で解く */
function remedyOf(text: string): "choose" | "by_hand" | "commit_first" {
  if (text.includes(CONFLICT_REMEDY)) return "choose";
  if (text.includes(unresolvableRemedy(repo, { uncommitted: true }))) return "commit_first";
  if (text.includes(unresolvableRemedy(repo))) return "by_hand";
  throw new Error(`直し方がない：${text}`);
}

describe("syncConflictWarning", () => {
  it.each([
    // --resolve, コミットしていない変更か, 競合したフィールドがあるか, 直し方
    [undefined, false, false, "by_hand"],
    [undefined, false, true, "choose"],
    [undefined, true, false, "commit_first"],
    [undefined, true, true, "choose"],
    // --resolve の後に残る競合は、選んでも解けないので手で解く（--resolve はまとめ待ちを先にコミットするので、コミットの競合）
    ["remote", false, false, "by_hand"],
    ["remote", false, true, "by_hand"],
    ["local", false, false, "by_hand"],
    ["local", false, true, "by_hand"],
  ] as const)(
    "--resolve %s・コミットしていない変更 %s・フィールドあり %s → %s",
    (resolve, uncommitted, withFields, expected) => {
      const text = warning({ resolve, uncommitted, fields: withFields ? [title] : [] });
      expect(remedyOf(text)).toBe(expected);
      expect(text).toContain("tickets/t1.md");
    },
  );

  it("コミットしていない変更の競合は、何も取り込まず変更を元のまま残したことを伝える（コミットの競合では言わない）", () => {
    const kept = "Nothing was taken in, and the uncommitted changes are as they were.";
    for (const fields of [[], [title]]) {
      expect(warning({ uncommitted: true, fields })).toContain(kept);
      expect(warning({ uncommitted: true, fields })).toMatch(/^Uncommitted changes conflict/);
      expect(warning({ uncommitted: false, fields })).not.toContain(kept);
      expect(warning({ uncommitted: false, fields })).toMatch(/^Conflicts with remote changes/);
    }
  });

  it("フィールドがあれば、コミットしていない変更でも両側の値を載せ、--resolve がまとめ待ちを先にコミットすることを添える", () => {
    const text = warning({ uncommitted: true, fields: [title] });
    expect(text).toContain(
      'tickets/t1.md title (local "自分の題", remote "相手の題", base "元の題")',
    );
    expect(text).toContain("--resolve commits the uncommitted changes before");
    expect(warning({ uncommitted: false, fields: [title] })).not.toContain(
      "--resolve commits the uncommitted changes before",
    );
  });

  it("競合したファイルをすべて並べる", () => {
    expect(warning({ conflicts: ["config.yaml", "workflow.yaml"], uncommitted: true })).toContain(
      ": config.yaml, workflow.yaml. ",
    );
  });

  it("手で解く手順は、取り込みが使ったリモートとブランチを引用符で囲んで示し、コミットしていない変更なら dg commit から始める", () => {
    expect(unresolvableRemedy(repo)).toContain(
      "The human starts git rebase 'team data/deguboard-app' in",
    );
    const first = unresolvableRemedy(repo, { uncommitted: true });
    expect(first).toContain(
      "The human commits the uncommitted changes with dg commit, starts git rebase 'team data/deguboard-app' in",
    );
    for (const step of ["git add <file>", "git rebase --continue", "dg adopt", "dg sync"]) {
      expect(unresolvableRemedy(repo)).toContain(step);
      expect(first).toContain(step);
    }
  });

  it("追跡していないファイルと相手の足したファイルが重なったときは、ファイルを並べ、コミットして同期し直す手順を示す（側を選ぶ手順も rebase も案内しない）", () => {
    const text = warning({
      conflicts: ["labels.yaml"],
      uncommitted: true,
      untracked: true,
      fields: [],
    });
    expect(text).toContain(": labels.yaml. Nothing was taken in, and the files are as they were.");
    expect(text).toContain(UNTRACKED_REMEDY);
    expect(text).toContain("dg commit, and then runs dg sync");
    expect(text).not.toContain("--resolve");
    expect(text).not.toContain("git rebase");
  });
});
