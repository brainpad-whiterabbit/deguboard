// 単体：解いていない競合が残っているかの判定（unresolved-judge.ts）。git を動かさず、読んだ事実の組み合わせを確かめる。
// git を通す経路の代表は packages/cli/src/sync-uncommitted-conflict.test.ts

import { describe, expect, it } from "vitest";
import {
  hasConflictMarkers,
  isUnmergedStatus,
  judgeIntegration,
  unresolvedError,
  unresolvedFiles,
} from "./unresolved-judge.js";

const conflict = (ours: string, theirs: string, names = ["Updated upstream", "Stashed changes"]) =>
  `<<<<<<< ${names[0]}\n${ours}\n=======\n${theirs}\n>>>>>>> ${names[1]}\n`;

describe("isUnmergedStatus", () => {
  it.each(["DD", "AU", "UD", "UA", "DU", "AA", "UU"])("%s は未解決", (xy) => {
    expect(isUnmergedStatus(xy)).toBe(true);
  });

  it.each([" M", "M ", "MM", "A ", " D", "D ", "R ", "??", "!!", "AD", "AM"])(
    "「%s」は未解決ではない",
    (xy) => {
      expect(isUnmergedStatus(xy)).toBe(false);
    },
  );
});

describe("hasConflictMarkers", () => {
  it.each([
    [
      "config.yaml",
      `git:\n  remote: origin\n${conflict("merge:\n  method: merge", "merge:\n  method: rebase")}`,
    ],
    ["workflow.yaml", conflict("a: 1", "a: 2", ["ours", "theirs"])],
    ["labels.yaml", conflict("a: 1", "a: 2")],
    ["iterations/s1.yaml", conflict("name: A", "name: B")],
    ["plans/p1.yaml", conflict("title: A", "title: B")],
    ["reviews/t1.yaml", conflict("- a", "- b")],
    ["runs/r20270101-000000-aaaa.json", conflict("{}", '{"a":1}')],
  ])("YAML・JSON（%s）は、全体で印を探す", (file, text) => {
    expect(hasConflictMarkers(file, text)).toBe(true);
  });

  it("frontmatter の中の印は、チケットと Epic でも数える", () => {
    const text = `---\nid: t1\n${conflict("title: 相手の題", "title: 自分の題", ["ours", "theirs"])}status: todo\n---\n\n## Summary\n`;
    expect(hasConflictMarkers("tickets/t1.md", text)).toBe(true);
    expect(hasConflictMarkers("epics/e1.md", text)).toBe(true);
  });

  it("ファイルの全体がぶつかった（frontmatter で始まらない）Markdown は、全体で印を探す", () => {
    const text = conflict("---\nid: t1\ntitle: A\n---\n本文", "---\nid: t1\ntitle: B\n---\n本文");
    expect(hasConflictMarkers("tickets/t1.md", text)).toBe(true);
  });

  it("frontmatter から本文にまたがる競合（始まりの印が frontmatter にある）は数える", () => {
    const text = `---\nid: t1\n<<<<<<< ours\ntitle: A\n---\n本文 A\n=======\ntitle: B\n---\n本文 B\n>>>>>>> theirs\n`;
    expect(hasConflictMarkers("tickets/t1.md", text)).toBe(true);
  });

  it("チケットの本文に書いた印は数えない（競合の説明を書いたチケットを止めない）", () => {
    const text = `---\nid: t1\ntitle: 競合の説明\n---\n\n## Summary\n\n${conflict("title: A", "title: B", ["ours", "theirs"])}`;
    expect(hasConflictMarkers("tickets/t1.md", text)).toBe(false);
    expect(hasConflictMarkers("epics/e1.md", text)).toBe(false);
  });

  it.each([
    ["印がない", "git:\n  remote: origin\n"],
    ["空", ""],
    ["始まりの印だけ（終わりの印がない）", "<<<<<<< ours\na: 1\n=======\n"],
    ["終わりの印が始まりより前", ">>>>>>> theirs\na: 1\n<<<<<<< ours\n"],
    ["字下げした印（値の続きの行）", "note: |\n  <<<<<<< ours\n  =======\n  >>>>>>> theirs\n"],
    ["行の途中の印", "note: see <<<<<<< ours and >>>>>>> theirs\n"],
    ["7 つより長い記号の行", "<<<<<<<< x\n========\n>>>>>>>> y\n"],
    ["印に空白なしで字が続く行", "<<<<<<<ours\n=======\n>>>>>>>theirs\n"],
  ])("YAML でも数えない：%s", (_, text) => {
    expect(hasConflictMarkers("config.yaml", text)).toBe(false);
  });

  it("名前のない印（行が印だけ）と CRLF の行も数える", () => {
    expect(hasConflictMarkers("config.yaml", "<<<<<<<\na: 1\n=======\na: 2\n>>>>>>>\n")).toBe(true);
    expect(
      hasConflictMarkers(
        "config.yaml",
        "<<<<<<< ours\r\na: 1\r\n=======\r\na: 2\r\n>>>>>>> theirs\r\n",
      ),
    ).toBe(true);
  });
});

describe("unresolvedFiles", () => {
  it("未解決のファイルと印の残るファイルを、重ねずにパスの順で返す", () => {
    expect(
      unresolvedFiles({
        unmerged: ["tickets/t2.md", "config.yaml"],
        marked: ["config.yaml", "labels.yaml"],
      }),
    ).toEqual(["config.yaml", "labels.yaml", "tickets/t2.md"]);
  });

  it("どちらもなければ空", () => {
    expect(unresolvedFiles({ unmerged: [], marked: [] })).toEqual([]);
  });
});

describe("judgeIntegration", () => {
  it.each([
    // rebase の終了コード, 変更を退けたか, 未解決のファイル, git が退けた変更を stash に残したか, 結果
    [0, false, [], false, "done"],
    [0, true, [], false, "done"],
    [0, true, ["config.yaml"], true, "uncommitted_conflict"],
    // 片方だけでも、退けた変更は作業ツリーに戻っていない
    [0, true, ["config.yaml"], false, "uncommitted_conflict"],
    [0, true, [], true, "uncommitted_conflict"],
    // 退けていなければ、0 で終わった rebase の後のこの 2 つは読まない（渡されても見ない）
    [0, false, ["config.yaml"], false, "done"],
    [0, false, [], true, "done"],
    [0, false, ["config.yaml"], true, "done"],
    // rebase が止まったときは、退けたかによらずコミットの競合（中止すると、git が退けた変更を戻す）
    [1, false, [], false, "conflict"],
    [1, false, ["tickets/t1.md"], false, "conflict"],
    [1, true, [], false, "conflict"],
    [1, true, ["tickets/t1.md"], false, "conflict"],
    [1, true, ["tickets/t1.md"], true, "conflict"],
    [128, true, [], false, "conflict"],
    // 時間切れ（-1）も、取り込めなかった扱い
    [-1, false, [], false, "conflict"],
  ] as const)(
    "終了コード %i・退けた %s・未解決 %j・stash に残した %s → %s",
    (code, autostash, unmerged, keptInStash, expected) => {
      expect(judgeIntegration({ code, autostash, unmerged, keptInStash })).toBe(expected);
    },
  );
});

describe("unresolvedError", () => {
  it("書かない理由とファイルと、人が解く手順（git add・dg adopt・dg sync）を示す", () => {
    const e = unresolvedError(["config.yaml", "tickets/t1.md"]);
    expect(e.code).toBe("SYNC_CONFLICT");
    expect(e.message).toContain("dg does not write, commit, or push: config.yaml, tickets/t1.md.");
    expect(e.message).toContain("Do not resolve them yourself; tell the human");
    for (const step of ["git add <file>", "dg adopt", "dg sync", "git stash list"])
      expect(e.message).toContain(step);
  });
});
