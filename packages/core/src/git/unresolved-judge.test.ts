// 単体：解いていない競合が残っているかの判定（unresolved-judge.ts）。git を動かさず、読んだ事実の組み合わせを確かめる。
// git を通す経路の代表は packages/cli/src/sync-uncommitted-conflict.test.ts

import { describe, expect, it } from "vitest";
import {
  committedMarkersError,
  hasConflictMarkers,
  isUnmergedStatus,
  judgeIntegration,
  judgePutBack,
  judgeSetAsideLeft,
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
    // rebase の終了コード, 未解決のファイル, 追跡していないファイルと相手の足したファイルの重なり, 結果, 競合として返すファイル
    [0, [], [], "done", undefined],
    // 0 で終わったら、ほかの 2 つは読まない（渡されても見ない）
    [0, ["config.yaml"], ["labels.yaml"], "done", undefined],
    [1, ["tickets/t1.md"], [], "conflict", ["tickets/t1.md"]],
    // 未解決のファイルがあれば、コミットの競合
    [1, ["tickets/t1.md"], ["labels.yaml"], "conflict", ["tickets/t1.md"]],
    [1, [], ["labels.yaml"], "untracked", ["labels.yaml"]],
    [128, [], ["labels.yaml", "workflow.yaml"], "untracked", ["labels.yaml", "workflow.yaml"]],
    // 競合も重なりもない失敗は、成功にも競合にもしない（競合のファイルが空の失敗を作らない）
    [1, [], [], "failed", undefined],
    [128, [], [], "failed", undefined],
    // 時間切れ（-1）も同じ
    [-1, [], [], "failed", undefined],
  ] as const)(
    "終了コード %i・未解決 %j・重なり %j → %s %j",
    (code, unmerged, blocked, kind, files) => {
      expect(judgeIntegration({ code, unmerged, halfway: false, blocked })).toEqual(
        files === undefined ? { kind } : { kind, files },
      );
    },
  );

  it.each([
    // rebase の終了コード, 未解決のファイル, 重なり, 結果（中止できずに途中の状態が残ったとき）
    [1, [], [], { kind: "halfway" }],
    // 重なりは読んでいない（渡されても、途中の状態が先）
    [1, [], ["labels.yaml"], { kind: "halfway" }],
    // 競合で止まって中止できなかったときは、競合のファイルを返す
    [1, ["tickets/t1.md"], [], { kind: "conflict", files: ["tickets/t1.md"] }],
    // 0 で終わっていれば見ない
    [0, [], [], { kind: "done" }],
  ] as const)(
    "途中の状態が残った：終了コード %i・未解決 %j・重なり %j → %j",
    (code, unmerged, blocked, expected) => {
      expect(judgeIntegration({ code, unmerged, halfway: true, blocked })).toEqual(expected);
    },
  );
});

describe("judgePutBack", () => {
  it.each([
    // stash apply の終了コード, 未解決のファイル, 退けた変更のファイル, 結果, 競合として返すファイル
    [0, [], [], "back", undefined],
    [1, ["config.yaml"], ["config.yaml", "workflow.yaml"], "conflict", ["config.yaml"]],
    // 未解決のファイルがないのに戻せなかったとき（ぶつかり方が分からない）は、退けた変更のファイル
    [1, [], ["config.yaml", "workflow.yaml"], "conflict", ["config.yaml", "workflow.yaml"]],
    // 0 で終わっても未解決のファイルが残っていれば、戻っていない
    [0, ["config.yaml"], ["config.yaml"], "conflict", ["config.yaml"]],
    [1, [], [], "failed", undefined],
  ] as const)(
    "終了コード %i・未解決 %j・退けた変更 %j → %s %j",
    (code, unmerged, changed, kind, files) => {
      expect(judgePutBack({ code, unmerged, changed })).toEqual(
        files === undefined ? { kind } : { kind, files },
      );
    },
  );
});

describe("judgeSetAsideLeft", () => {
  it.each([
    // dg の ref が残っているか, 作業ツリーが退けた変更と同じか, 追跡しているファイルに変更があるか, 結果
    [true, false, false, "apply"],
    // 別の変更があるところには戻さない（混ざる）
    [true, false, true, "stop"],
    // もう作業ツリーにある（退けた直後か、取り込む前に戻した直後に落ちた）
    [true, true, true, "clear"],
    [true, true, false, "clear"],
    // 人が ref を消して、片付いたと伝えた
    [false, false, false, "clear"],
    [false, false, true, "clear"],
  ] as const)(
    "ref %s・作業ツリーにある %s・ほかの変更 %s → %s",
    (refKept, inWorktree, dirty, expected) => {
      expect(judgeSetAsideLeft({ refKept, inWorktree, dirty })).toBe(expected);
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
  it("書かない理由とファイルと、人が直す手順（dg adopt・dg commit・dg sync）を示す", () => {
    const e = committedMarkersError(["config.yaml"]);
    expect(e.code).toBe("SYNC_CONFLICT");
    expect(e.message).toContain("dg does not write, commit, or push: config.yaml.");
    expect(e.message).toContain("Do not resolve them yourself; tell the human");
    for (const step of ["dg adopt", "dg commit", "dg sync"]) expect(e.message).toContain(step);
  });
});
