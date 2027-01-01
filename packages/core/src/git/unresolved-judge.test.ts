// 単体：解いていない競合をデータに残さない・送らないための判定（unresolved-judge.ts）。git を動かさず、読んだ事実の組み合わせを確かめる。
// git を通す経路の代表は packages/cli/src/sync-uncommitted-conflict.test.ts

import { describe, expect, it } from "vitest";
import {
  committedMarkersError,
  hasConflictMarkers,
  isUnmergedStatus,
  judgeIntegration,
  judgeUncommitted,
  uncommittedError,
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

describe("judgeIntegration（rebase が 0 以外で終わった後）", () => {
  it.each([
    // 未解決のファイル, 中止した後も途中の状態が残っているか, 結果
    [["tickets/t1.md"], false, { kind: "conflict", files: ["tickets/t1.md"] }],
    [
      ["config.yaml", "tickets/t1.md"],
      false,
      { kind: "conflict", files: ["config.yaml", "tickets/t1.md"] },
    ],
    // 競合で止まって中止できなかったときも、競合のファイルを返す
    [["tickets/t1.md"], true, { kind: "conflict", files: ["tickets/t1.md"] }],
    // 未解決のファイルのない失敗は、成功にも競合にもしない（競合のファイルが空の失敗を作らない）
    [[], false, { kind: "failed" }],
    [[], true, { kind: "halfway" }],
  ] as const)("未解決 %j・途中の状態が残った %s → %j", (unmerged, halfway, expected) => {
    expect(judgeIntegration({ unmerged, halfway })).toEqual(expected);
  });
});

describe("judgeUncommitted", () => {
  const go = { kind: "go" };
  it.each([
    // コミットしていないファイル, 取り込んでいないコミット数, リモートが変えたファイル, 結果
    // コミットしていない変更がなければ、リモートに何があっても進む
    [[], 0, [], go],
    [[], 3, ["config.yaml"], go],
    [[], undefined, undefined, go],
    // リモートに新しい変更がなければ、コミットしていない変更を残したまま進む
    [["config.yaml"], 0, [], go],
    [["config.yaml", "labels.yaml"], 0, undefined, go],
    // 両方あれば止まる。重なるファイルがあってもなくても同じ（項目がぶつかるかは見ない）
    [
      ["config.yaml"],
      1,
      ["config.yaml"],
      { kind: "stop", files: ["config.yaml"], overlapping: ["config.yaml"] },
    ],
    [
      ["tickets/t1.md", "config.yaml", "labels.yaml"],
      2,
      ["tickets/t1.md", "tickets/t2.md", "labels.yaml"],
      {
        kind: "stop",
        files: ["config.yaml", "labels.yaml", "tickets/t1.md"],
        overlapping: ["labels.yaml", "tickets/t1.md"],
      },
    ],
    [
      ["config.yaml"],
      1,
      ["tickets/t1.md"],
      { kind: "stop", files: ["config.yaml"], overlapping: [] },
    ],
    // リモートが変えたファイルを読めなくても止まる（重なりは分からない）
    [
      ["config.yaml"],
      1,
      undefined,
      { kind: "stop", files: ["config.yaml"], overlapping: undefined },
    ],
    // 取り込んでいないコミットを数えられなかったときは、あるものとして止まる
    [
      ["config.yaml"],
      undefined,
      ["config.yaml"],
      { kind: "stop", files: ["config.yaml"], overlapping: ["config.yaml"] },
    ],
    [
      ["config.yaml"],
      undefined,
      undefined,
      { kind: "stop", files: ["config.yaml"], overlapping: undefined },
    ],
  ] as const)(
    "未コミット %j・未取り込み %s・リモートの変更 %j → %j",
    (uncommitted, behind, remoteChanged, expected) => {
      expect(judgeUncommitted({ uncommitted, behind, remoteChanged })).toEqual(expected);
    },
  );
});

describe("uncommittedError", () => {
  const lead = "so the sync stopped before taking them in: config.yaml, tickets/t1.md. ";
  const after =
    "Nothing was taken in, pushed, or reconciled, and the local files are as they were. Do not commit them yourself; tell the human. The human commits them with dg commit, and then runs dg sync (";

  it.each([
    // リモートも変えたファイル, コミットしていないファイルの後に続く文
    [
      ["tickets/t1.md"],
      "The remote also changed these files, so they may conflict once committed: tickets/t1.md. ",
    ],
    [[], "The remote changed none of these files. "],
    [undefined, ""],
  ] as const)(
    "リモートも変えたファイル %j：ファイルと、先にコミットする手順を示す",
    (overlapping, middle) => {
      const e = uncommittedError({ files: ["config.yaml", "tickets/t1.md"], overlapping });
      expect(e.code).toBe("UNCOMMITTED_CHANGES");
      expect(e.exitCode).toBe(1);
      expect(e.message).toContain(`${lead}${middle}${after}`);
    },
  );
});

describe("unresolvedError", () => {
  it("書かない理由とファイルと、人が解く手順（git add・dg adopt・dg sync）を示し、stash を捨てる案内はしない", () => {
    const e = unresolvedError(["config.yaml", "tickets/t1.md"]);
    expect(e.code).toBe("SYNC_CONFLICT");
    expect(e.message).toContain("dg does not write, commit, or push: config.yaml, tickets/t1.md.");
    expect(e.message).toContain("Do not resolve them yourself; tell the human");
    for (const step of ["git add <file>", "dg adopt", "dg sync"]) expect(e.message).toContain(step);
    expect(e.message).not.toContain("stash");
  });
});

describe("committedMarkersError", () => {
  it.each([
    // コミット済みの config.yaml：書くことも止める
    ["writes", ["config.yaml"], "so dg does not write, commit, or push: config.yaml. Do not"],
    // まだ送っていないコミットのほかのファイル：push だけを止める。先にコミットしたかもしれないので、書かない・コミットしないとは言わない
    [
      "push",
      ["tickets/t1.md"],
      "so dg does not push: tickets/t1.md. What this command committed before the push stays locally. Do not",
    ],
  ] as const)(
    "止めるもの %s：理由とファイルと、人が直す手順（dg adopt・dg commit・dg sync）を示す",
    (stops, files, reason) => {
      const e = committedMarkersError(files, stops);
      expect(e.code).toBe("SYNC_CONFLICT");
      expect(e.message).toContain("hold conflict markers");
      expect(e.message).toContain(reason);
      if (stops === "push") expect(e.message).not.toContain("does not write");
      expect(e.message).toContain("Do not resolve them yourself; tell the human");
      for (const step of ["dg adopt", "dg commit", "dg sync"]) expect(e.message).toContain(step);
    },
  );
});
