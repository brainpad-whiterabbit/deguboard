// 照合が done にしたチケットの残りを消してよいかの判定（branch-cleanup-judge.ts）と、手で消すコマンドの文。git もファイルも
// 読まない。git を通す経路の代表は merge.test.ts・commands-flow-reconcile.test.ts・base-retarget.test.ts

import { describe, expect, it } from "vitest";
import {
  cleanupByHand,
  cleanupTargetsOf,
  judgeMergedCleanup,
  type CleanupTargetFacts,
  type CleanupTargets,
  type MergedCleanupFacts,
  type WorktreeState,
} from "./branch-cleanup-judge.js";

const MERGED = "aaaaaaa1111111111111111111111111111111111";
const OTHER = "bbbbbbb2222222222222222222222222222222222";
const DIR = "/work/t1-one";
const ALL_BY_HAND =
  "git worktree remove --force /work/t1-one, git branch -D t1-one, git push origin --delete t1-one";

describe("手で消すコマンド（cleanupByHand）", () => {
  it("残っているものだけを、worktree・ローカル・リモートの順に並べる", () => {
    expect(
      cleanupByHand({
        worktree: { dir: "/work/t1-one", force: false },
        localBranch: "t1-one",
        remoteBranch: { remote: "origin", branch: "t1-one" },
      }),
    ).toBe(
      "git worktree remove /work/t1-one, git branch -D t1-one, git push origin --delete t1-one",
    );
    expect(cleanupByHand({ worktree: null, localBranch: "t1-one", remoteBranch: null })).toBe(
      "git branch -D t1-one",
    );
  });

  it("空白や $ を含むパスとブランチ名は、そのまま打てるように囲む（t1525）", () => {
    expect(
      cleanupByHand({
        worktree: { dir: "/my work/t1-$one", force: true },
        localBranch: "t1-$one",
        remoteBranch: { remote: "origin", branch: "t1-$one" },
      }),
    ).toBe(
      "git worktree remove --force '/my work/t1-$one', git branch -D 't1-$one', git push origin --delete 't1-$one'",
    );
  });
});

/** worktree・ローカル・リモートがすべて残っていて、メインの作業ツリーから呼んだ */
const targetFacts = (over: Partial<CleanupTargetFacts> = {}): CleanupTargetFacts => ({
  id: "t1",
  branch: "t1-one",
  remote: "origin",
  calledFrom: "/work/main",
  worktree: DIR,
  localTip: MERGED,
  remoteTip: MERGED,
  leftPrs: [],
  ...over,
});

type Left = Extract<CleanupTargets, { kind: "left" }>;
const left = (over: Partial<CleanupTargetFacts> = {}): Left => {
  const targets = cleanupTargetsOf(targetFacts(over));
  if (targets.kind !== "left") throw new Error("片付けの対象がない");
  return targets;
};

describe("片付けの対象（cleanupTargetsOf）", () => {
  it("すべて残っていれば、すべてが対象で、警告はない", () => {
    expect(cleanupTargetsOf(targetFacts())).toEqual({
      kind: "left",
      warnings: [],
      worktree: DIR,
      calledFromWorktree: false,
      localTip: MERGED,
      remoteTip: MERGED,
      byHand: ALL_BY_HAND,
    });
  });

  it("何も残っていなければ none。リモートにブランチがない（null）ことは警告しない", () => {
    expect(
      cleanupTargetsOf(targetFacts({ worktree: null, localTip: undefined, remoteTip: null })),
    ).toEqual({ kind: "none", warnings: [] });
  });

  it.each<[string, Partial<CleanupTargetFacts>, Partial<Left>]>([
    [
      "worktree だけ",
      { localTip: undefined, remoteTip: null },
      { localTip: undefined, remoteTip: undefined, byHand: `git worktree remove --force ${DIR}` },
    ],
    [
      "ローカルだけ",
      { worktree: null, remoteTip: null },
      { worktree: null, remoteTip: undefined, byHand: "git branch -D t1-one" },
    ],
    [
      "リモートだけ",
      { worktree: null, localTip: undefined },
      { worktree: null, localTip: undefined, byHand: "git push origin --delete t1-one" },
    ],
  ])("残っているものだけを対象と手で消すコマンドに入れる：%s", (_name, over, expected) => {
    expect(cleanupTargetsOf(targetFacts(over))).toEqual({ ...left(), ...expected });
  });

  it("呼んだ作業ツリーがその worktree かは、パスを正規化して比べる。worktree がなければ false", () => {
    expect(left({ calledFrom: DIR }).calledFromWorktree).toBe(true);
    expect(left({ calledFrom: `${DIR}/../t1-one/` }).calledFromWorktree).toBe(true);
    expect(left({ calledFrom: `${DIR}/sub` }).calledFromWorktree).toBe(false);
    expect(left({ worktree: null, calledFrom: DIR }).calledFromWorktree).toBe(false);
  });

  describe("リモートを読めなかった（undefined）", () => {
    const unread =
      "t1: could not read the remote to see whether work branch t1-one remains. If it does, delete it with git push origin --delete t1-one";

    it("残っているかもしれないと警告し、手元の分は対象のまま（リモートは対象にしない）", () => {
      expect(cleanupTargetsOf(targetFacts({ remoteTip: undefined }))).toEqual({
        ...left(),
        warnings: [unread],
        remoteTip: undefined,
        byHand: `git worktree remove --force ${DIR}, git branch -D t1-one`,
      });
    });

    it("手元に何も残っていなくても警告する", () => {
      expect(
        cleanupTargetsOf(
          targetFacts({ worktree: null, localTip: undefined, remoteTip: undefined }),
        ),
      ).toEqual({ kind: "none", warnings: [unread] });
    });

    it("リモートのないリポジトリでは警告しない", () => {
      expect(
        cleanupTargetsOf(
          targetFacts({
            remote: undefined,
            worktree: null,
            localTip: undefined,
            remoteTip: undefined,
          }),
        ),
      ).toEqual({ kind: "none", warnings: [] });
      expect(left({ remote: undefined, remoteTip: undefined })).toMatchObject({
        warnings: [],
        byHand: `git worktree remove --force ${DIR}, git branch -D t1-one`,
      });
    });
  });

  describe("このブランチを向いたままの PR がある（leftPrs）", () => {
    const leftPrs = [
      { pr: 12, to: "main" },
      { pr: 13, to: "main" },
    ];
    const kept =
      "t1: remote branch origin/t1-one was kept, because PR #12, PR #13 could not be pointed at the new base and still targets it (GitHub closes a PR when the branch it targets is deleted). First change the base of PR #12, PR #13 (gh pr edit 12 --base main (or gh api --method PATCH repos/{owner}/{repo}/pulls/12 -f base=main); gh pr edit 13 --base main (or gh api --method PATCH repos/{owner}/{repo}/pulls/13 -f base=main)), then delete the branch with git push origin --delete t1-one";

    it("リモートのブランチは対象から外して警告する。worktree とローカルは対象のまま", () => {
      expect(cleanupTargetsOf(targetFacts({ leftPrs }))).toEqual({
        ...left(),
        warnings: [kept],
        remoteTip: undefined,
        byHand: `git worktree remove --force ${DIR}, git branch -D t1-one`,
      });
    });

    it("手元に何も残っていなければ、警告だけ出して none", () => {
      expect(
        cleanupTargetsOf(targetFacts({ leftPrs, worktree: null, localTip: undefined })),
      ).toEqual({ kind: "none", warnings: [kept] });
    });

    it("リモートにブランチがない（null）ときは、残す警告を出さない", () => {
      expect(left({ leftPrs, remoteTip: null }).warnings).toEqual([]);
    });

    it("リモートを読めなかったときは、残す警告ではなく、読めなかった警告を出す", () => {
      const { warnings } = left({ leftPrs, remoteTip: undefined });
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain("could not read the remote");
    });
  });
});

/** すべて残っていて、worktree に変更がなく、先端はどちらもマージされた先端 */
const facts = (
  over: Partial<Omit<MergedCleanupFacts, "targets">> = {},
  targets: Partial<CleanupTargetFacts> = {},
): MergedCleanupFacts => ({
  id: "t1",
  branch: "t1-one",
  base: "main",
  mergedHead: MERGED,
  targets: left(targets),
  worktreeState: "clean",
  localInBase: false,
  remoteInBase: false,
  ...over,
});

const keptBecause = (reasons: string, byHand = ALL_BY_HAND): unknown => ({
  kind: "keep",
  warning: `t1: the worktree and work branch t1-one were not deleted, because ${reasons}. Move anything you need out, then delete them by hand: ${byHand}`,
});

const DIRTY = `worktree ${DIR} has uncommitted changes`;
const UNREADABLE = `the state of worktree ${DIR} could not be read`;
const CALLED = `it was called from the worktree of the branch (${DIR})`;
const LOCAL_DIFFERS =
  "the tip of the local branch (bbbbbbb) differs from the commit that was merged (aaaaaaa)";
const REMOTE_DIFFERS =
  "the tip of the remote branch (bbbbbbb) differs from the commit that was merged (aaaaaaa)";

describe("残りを消してよいか（judgeMergedCleanup）", () => {
  it("変更がなく、先端がどちらもマージされた先端なら、すべて消す", () => {
    expect(judgeMergedCleanup(facts())).toEqual({
      kind: "delete",
      worktree: DIR,
      localBranch: true,
      remoteTip: MERGED,
    });
  });

  it.each<[string, Partial<CleanupTargetFacts>, object]>([
    [
      "worktree だけ",
      { localTip: undefined, remoteTip: null },
      { worktree: DIR, localBranch: false, remoteTip: undefined },
    ],
    [
      "ローカルだけ",
      { worktree: null, remoteTip: null },
      { worktree: null, localBranch: true, remoteTip: undefined },
    ],
    [
      "リモートだけ",
      { worktree: null, localTip: undefined },
      { worktree: null, localBranch: false, remoteTip: MERGED },
    ],
    [
      "PR のために残すリモートは消さない",
      { leftPrs: [{ pr: 12, to: "main" }] },
      { worktree: DIR, localBranch: true, remoteTip: undefined },
    ],
  ])("消すのは対象だけ：%s", (_name, targets, expected) => {
    expect(judgeMergedCleanup(facts({}, targets))).toEqual({ kind: "delete", ...expected });
  });

  describe("worktree の状態", () => {
    it("コミットしていない変更があれば、何も消さない", () => {
      expect(judgeMergedCleanup(facts({ worktreeState: "dirty" }))).toEqual(keptBecause(DIRTY));
    });

    it("状態を読めなければ、何も消さない。事実がない（読み落とし）ときも同じ", () => {
      expect(judgeMergedCleanup(facts({ worktreeState: "unreadable" }))).toEqual(
        keptBecause(UNREADABLE),
      );
      expect(judgeMergedCleanup(facts({ worktreeState: undefined }))).toEqual(
        keptBecause(UNREADABLE),
      );
    });

    it("呼んだ作業ツリーがその worktree なら、何も消さない。状態は見ない", () => {
      for (const worktreeState of ["clean", "dirty", "unreadable", undefined] as const)
        expect(judgeMergedCleanup(facts({ worktreeState }, { calledFrom: DIR }))).toEqual(
          keptBecause(CALLED),
        );
    });

    it("worktree がなければ、状態の事実がなくても消す", () => {
      expect(judgeMergedCleanup(facts({ worktreeState: undefined }, { worktree: null }))).toEqual({
        kind: "delete",
        worktree: null,
        localBranch: true,
        remoteTip: MERGED,
      });
    });
  });

  describe("先端がマージ済みか", () => {
    // [マージされた先端がわかるか, 先端がそれと同じか, base に入っているか] → 消してよいか
    it.each<[boolean, boolean, boolean, boolean]>([
      [true, true, false, true],
      [true, true, true, true],
      [true, false, true, true],
      [true, false, false, false],
      [false, false, true, true],
      [false, false, false, false],
    ])(
      "マージされた先端がわかる=%s・同じ=%s・base に入っている=%s → 消す=%s（ローカルもリモートも同じ）",
      (known, same, inBase, ok) => {
        const mergedHead = known ? MERGED : undefined;
        const tip = same ? MERGED : OTHER;
        const local = judgeMergedCleanup(
          facts({ mergedHead, localInBase: inBase }, { localTip: tip, remoteTip: null }),
        );
        const remote = judgeMergedCleanup(
          facts({ mergedHead, remoteInBase: inBase }, { localTip: undefined, remoteTip: tip }),
        );
        expect(local.kind).toBe(ok ? "delete" : "keep");
        expect(remote.kind).toBe(ok ? "delete" : "keep");
      },
    );

    it("ローカルの事実とリモートの事実を取り違えない", () => {
      const targets = { localTip: OTHER, remoteTip: OTHER };
      expect(
        judgeMergedCleanup(facts({ localInBase: true, remoteInBase: false }, targets)),
      ).toEqual(keptBecause(REMOTE_DIFFERS));
      expect(
        judgeMergedCleanup(facts({ localInBase: false, remoteInBase: true }, targets)),
      ).toEqual(keptBecause(LOCAL_DIFFERS));
    });

    it("マージされた先端がわからないときは、base に入っていないことを理由にする", () => {
      expect(
        judgeMergedCleanup(
          facts(
            { mergedHead: undefined, base: "feature/x" },
            { localTip: OTHER, remoteTip: OTHER },
          ),
        ),
      ).toEqual(
        keptBecause(
          "the tip of the local branch (bbbbbbb) is not in feature/x, and the tip of the remote branch (bbbbbbb) is not in feature/x",
        ),
      );
    });

    it("リモートの先端だけがマージ済みでなくても、worktree とローカルを含めて何も消さない", () => {
      expect(judgeMergedCleanup(facts({}, { remoteTip: OTHER }))).toEqual(
        keptBecause(REMOTE_DIFFERS),
      );
    });

    it("PR のために残すリモートの先端は確かめない（マージ済みでなくても、手元の分は消す）", () => {
      expect(
        judgeMergedCleanup(facts({}, { remoteTip: OTHER, leftPrs: [{ pr: 12, to: "main" }] })),
      ).toEqual({ kind: "delete", worktree: DIR, localBranch: true, remoteTip: undefined });
    });
  });

  describe("理由の組み合わせ", () => {
    const worktreeCases: [
      string,
      WorktreeState | undefined,
      Partial<CleanupTargetFacts>,
      string?,
    ][] = [
      ["変更なし", "clean", {}],
      ["変更あり", "dirty", {}, DIRTY],
      ["読めない", "unreadable", {}, UNREADABLE],
      ["呼んだ場所", undefined, { calledFrom: DIR }, CALLED],
      ["worktree なし", undefined, { worktree: null }],
    ];
    const table = worktreeCases.flatMap(([name, worktreeState, targets, reason]) =>
      [true, false].flatMap((localOk) =>
        [true, false].map((remoteOk) => ({
          name: `${name}・ローカル=${localOk ? "マージ済み" : "未マージ"}・リモート=${remoteOk ? "マージ済み" : "未マージ"}`,
          worktreeState,
          targets: {
            ...targets,
            localTip: localOk ? MERGED : OTHER,
            remoteTip: remoteOk ? MERGED : OTHER,
          },
          reasons: [
            ...(reason === undefined ? [] : [reason]),
            ...(localOk ? [] : [LOCAL_DIFFERS]),
            ...(remoteOk ? [] : [REMOTE_DIFFERS]),
          ],
        })),
      ),
    );

    it.each(table)(
      "当たった理由をすべて、worktree・ローカル・リモートの順に並べる：$name",
      ({ worktreeState, targets, reasons }) => {
        const f = facts({ worktreeState }, targets);
        const judged = judgeMergedCleanup(f);
        if (reasons.length === 0)
          expect(judged).toEqual({
            kind: "delete",
            worktree: f.targets.worktree,
            localBranch: true,
            remoteTip: MERGED,
          });
        else expect(judged).toEqual(keptBecause(reasons.join(", and "), f.targets.byHand));
      },
    );
  });
});
