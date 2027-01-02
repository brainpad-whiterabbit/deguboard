import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createLocalOnlyRepo, git } from "../../test/helpers/git-fixture.js";
import { buildHistory, parseLog, readHistory } from "./history.js";

const M = "\x1e";
const S = "\x1f";

describe("経過の読み取り", () => {
  it("frontmatter の行だけを読み、本文の `status:` の行は拾わない。行の増減で frontmatter の範囲を追う", () => {
    const log = [
      `${M}c1${S}2026-01-01T00:00:00Z${S}a${S}t1 を作成`,
      "",
      "diff --git a/tickets/t1.md b/tickets/t1.md",
      "new file mode 100644",
      "--- /dev/null",
      "+++ b/tickets/t1.md",
      "@@ -0,0 +1,5 @@",
      "+---",
      "+id: t1",
      "+status: todo",
      "+---",
      "+status: 本文の行",
      `${M}c2${S}2026-01-02T00:00:00Z${S}a${S}変更をまとめてコミット`,
      "",
      "diff --git a/tickets/t1.md b/tickets/t1.md",
      "--- a/tickets/t1.md",
      "+++ b/tickets/t1.md",
      "@@ -3,0 +4 @@ status: todo",
      "+epic: e1",
      "@@ -6 +7 @@",
      "-status: 本文の行",
      "+status: 本文を直した",
      `${M}c3${S}2026-01-03T00:00:00Z${S}a${S}t1 を done に`,
      "",
      "diff --git a/tickets/t1.md b/tickets/t1.md",
      "--- a/tickets/t1.md",
      "+++ b/tickets/t1.md",
      "@@ -3 +3 @@ id: t1",
      "-status: todo",
      "+status: done",
      "@@ -6 +6 @@",
      "-status: 本文を直した",
      "+status: 本文をまた直した",
      "",
    ].join("\n");
    const result = buildHistory(parseLog(log));
    expect(result.shallow).toBe(false);
    expect(result.events.map((e) => [e.commit, e.type, e.changes])).toEqual([
      ["c1", "created", [{ field: "status", from: null, to: "todo" }]],
      ["c2", "changed", [{ field: "epic", from: null, to: "e1" }]],
      ["c3", "changed", [{ field: "status", from: "todo", to: "done" }]],
    ]);
  });

  describe("Iteration の関所の記録", () => {
    let repo: { dir: string; cleanup(): Promise<void> } | undefined;
    afterEach(async () => {
      await repo?.cleanup();
      repo = undefined;
    });

    /** 一時のリポジトリで Iteration を作り、checkpoints に行を足すコミットを重ねて、その経過を読む */
    async function historyOf(added: readonly string[]) {
      repo = await createLocalOnlyRepo();
      const file = path.join(repo.dir, "iterations", "s1.yaml");
      const base = ["id: s1", "title: s1", "status: active", "checkpoints:"];
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, `${base.join("\n")}\n`);
      await git(repo.dir, ["add", "."]);
      await git(repo.dir, ["commit", "-qm", "s1 を作成"]);
      await writeFile(file, `${[...base, ...added].join("\n")}\n`);
      await git(repo.dir, ["commit", "-qam", "Checkpoint s1"]);
      return (await readHistory(repo.dir)).events.filter((e) => e.type === "changed");
    }

    it("足された inspect と audit.enter の記録を、通った順に checkpoint の変更として出す（引用符の付いた名前も読む）", async () => {
      const events = await historyOf([
        "  - name: inspect",
        "    at: 2026-01-02T00:00:00Z",
        "    by: a/agent",
        '  - name: "audit.enter"',
        "    at: 2026-01-03T00:00:00Z",
        "    by: a/agent",
      ]);
      expect(events.map((e) => [e.kind, e.id, e.subject, e.changes])).toEqual([
        [
          "iteration",
          "s1",
          "Checkpoint s1",
          [
            { field: "checkpoint", from: null, to: "inspect" },
            { field: "checkpoint", from: null, to: "audit.enter" },
          ],
        ],
      ]);
    });
  });

  it("形に合わない名前の行（字下げや - のない行・入れ子の name・大文字や空白・.enter 以外の接尾辞・引用符の対が合わない）は checkpoint の変更として拾わない", () => {
    const added = [
      "  - name: inspect",
      "    at: 2026-01-02T00:00:00Z",
      "    basis:",
      "      name: inner",
      "name: top",
      "  - name: Audit",
      "  - name: audit enter",
      "  - name: audit.exit",
      "  - name: audit.enter.enter",
      `  - name: "audit'`,
    ];
    const log = [
      `${M}c1${S}2026-01-02T00:00:00Z${S}a${S}Checkpoint s1`,
      "",
      "diff --git a/iterations/s1.yaml b/iterations/s1.yaml",
      "--- a/iterations/s1.yaml",
      "+++ b/iterations/s1.yaml",
      `@@ -4,0 +5,${added.length} @@ checkpoints:`,
      ...added.map((l) => `+${l}`),
      "",
    ].join("\n");
    const events = buildHistory(parseLog(log)).events;
    expect(events.map((e) => [e.kind, e.id, e.changes])).toEqual([
      ["iteration", "s1", [{ field: "checkpoint", from: null, to: "inspect" }]],
    ]);
  });
});
