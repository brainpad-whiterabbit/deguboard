// 照合が読む事実の判定（branch_merged と前の作業の PR）の組み合わせを、git・gh なしで確かめる。
// 値を読む経路（ref と SHA の読み方、merge-base を聞くか、gh の呼び方、警告と記録）は facts.test.ts と
// commands-flow-reconcile.test.ts の代表の件が見る
import { describe, expect, it } from "vitest";
import type { Status } from "../model/common.js";
import {
  autoMergeRoute,
  basesOutsideRefspecs,
  baseMergeChain,
  baseMergeParents,
  branchAncestryNeeded,
  isEarlierWorkPr,
  judgeBranchMerged,
  mergedBaseOnto,
  mergeTreeOutcome,
  nextInBaseMergeChain,
  worktreeMergeOutcome,
  type BranchMergeFacts,
  type TipMerge,
} from "./facts-judge.js";

const BASE = "b".repeat(40);
const TIP = "c".repeat(40);
const START = "d".repeat(40);

/** branch_merged の材料。既定は、起点から作業を積んで push した in_progress のブランチで、base の祖先ではない */
const branch = (over: Partial<BranchMergeFacts> = {}): BranchMergeFacts => ({
  tip: TIP,
  base: BASE,
  pushed: true,
  start: START,
  status: "in_progress",
  ancestor: false,
  ...over,
});

/** 祖先を聞いた後の値（聞かない形なら ancestor を渡さずに決める） */
const judge = (facts: BranchMergeFacts): boolean | undefined =>
  judgeBranchMerged(branchAncestryNeeded(facts) ? facts : { ...facts, ancestor: undefined });

describe("branch_merged の判定", () => {
  it("base がなければ不明（事実を置かない）で、祖先を聞かない", () => {
    for (const tip of [TIP, undefined]) {
      const facts = branch({ tip, base: undefined, ancestor: true });
      expect(branchAncestryNeeded(facts)).toBe(false);
      expect(judgeBranchMerged(facts)).toBeUndefined();
    }
  });

  it("ブランチの ref がどこにもなければ、マージ済みとは言えないので偽で、祖先を聞かない", () => {
    const facts = branch({ tip: undefined, ancestor: true });
    expect(branchAncestryNeeded(facts)).toBe(false);
    expect(judgeBranchMerged(facts)).toBe(false);
  });

  it("先端が base と同じ（切ったばかり・ff マージの直後）は、Status と push に関わらず偽で、祖先を聞かない", () => {
    const statuses: Array<Status | undefined> = ["in_progress", "review", undefined];
    for (const status of statuses)
      for (const pushed of [true, false, undefined]) {
        const facts = branch({ tip: BASE, status, pushed, start: undefined, ancestor: true });
        expect(branchAncestryNeeded(facts)).toBe(false);
        expect(judgeBranchMerged(facts)).toBe(false);
      }
  });

  it("in_progress で push していないブランチは、祖先でも作業がないとみなして偽（t38）", () => {
    const facts = branch({ pushed: false, start: undefined, ancestor: true });
    expect(branchAncestryNeeded(facts)).toBe(false);
    expect(judgeBranchMerged(facts)).toBe(false);
  });

  it("push していなくても in_progress のほか（review・Status を渡さない）は祖先かで決める（ローカルで ff マージした形）", () => {
    for (const status of ["review", undefined] as const) {
      expect(branchAncestryNeeded(branch({ status, pushed: false }))).toBe(true);
      expect(judge(branch({ status, pushed: false, ancestor: true }))).toBe(true);
      expect(judge(branch({ status, pushed: false, ancestor: false }))).toBe(false);
    }
  });

  it("リモートを持たないリポジトリ（pushed が undefined）の in_progress は祖先かで決める", () => {
    expect(judge(branch({ pushed: undefined, ancestor: true }))).toBe(true);
  });

  it("先端が記録した起点と同じなら、push して main が進み祖先になっても作業がないとみなして偽（t764）", () => {
    const facts = branch({ tip: START, ancestor: true });
    expect(branchAncestryNeeded(facts)).toBe(false);
    expect(judgeBranchMerged(facts)).toBe(false);
  });

  it("起点を記録していない前からのチケットは、コミットのないブランチでも祖先かだけで決める（t764）", () => {
    expect(judge(branch({ tip: START, start: undefined, ancestor: true }))).toBe(true);
  });

  it("作業を積んで push し ff マージしたブランチは、起点を記録していても main が進めば真（t764）", () => {
    expect(judge(branch({ ancestor: true }))).toBe(true);
  });

  it("作業がある形は祖先かで決め、git が答えなかった（undefined）ときは不明", () => {
    expect(branchAncestryNeeded(branch())).toBe(true);
    expect(judgeBranchMerged(branch({ ancestor: true }))).toBe(true);
    expect(judgeBranchMerged(branch({ ancestor: false }))).toBe(false);
    expect(judgeBranchMerged(branch({ ancestor: undefined }))).toBeUndefined();
  });

  it("dg merge が記録した squash のコミットが base に入っていれば、先端が祖先でなくても・ブランチが消えていても・作業がないとみなす形でも真（t1242）", () => {
    // squash した作業ブランチの先端は base の祖先にならない
    expect(judgeBranchMerged(branch({ status: "review", ancestor: false, recorded: true }))).toBe(
      true,
    );
    // マージの後にブランチを消した
    expect(judgeBranchMerged(branch({ tip: undefined, ancestor: undefined, recorded: true }))).toBe(
      true,
    );
    // push していない in_progress（ready を飛ばしたマージ）
    expect(judgeBranchMerged(branch({ pushed: false, ancestor: undefined, recorded: true }))).toBe(
      true,
    );
  });

  it("記録のコミットが base にまだない（push を拒まれた）・読めない（この clone にない）ときは、ほかの事実で決める。base がなければ不明のまま", () => {
    for (const recorded of [false, undefined]) {
      expect(judgeBranchMerged(branch({ ancestor: false, recorded }))).toBe(false);
      expect(judgeBranchMerged(branch({ tip: undefined, recorded }))).toBe(false);
      expect(judgeBranchMerged(branch({ ancestor: true, recorded }))).toBe(true);
    }
    expect(judgeBranchMerged(branch({ base: undefined, recorded: true }))).toBeUndefined();
  });
});

describe("前の作業の PR を外す判定", () => {
  const BRANCH_AT = "2026-11-02T05:00:00Z";
  const BEFORE = "2026-10-31T10:00:00Z";
  const AFTER = "2026-11-02T06:30:00Z";
  const byBranch = { recorded: false, branchAt: BRANCH_AT };

  it("ブランチ名で引いて、記録より前に作られ開いていない PR（マージ済みも閉じたものも）は外す（t206・t747）", () => {
    for (const state of ["MERGED", "CLOSED"])
      expect(isEarlierWorkPr({ state, createdAt: BEFORE }, byBranch)).toBe(true);
  });

  it("開いたままの PR は、記録より前に作られていても今の作業の PR として使う（t747）", () => {
    expect(isEarlierWorkPr({ state: "OPEN", createdAt: BEFORE }, byBranch)).toBe(false);
  });

  it("記録の後に作られた PR は、マージ済みも閉じたものも使う（同じ名前で claim し直して出した新しい PR。t206・t747）", () => {
    for (const state of ["MERGED", "CLOSED", "OPEN"])
      expect(isEarlierWorkPr({ state, createdAt: AFTER }, byBranch)).toBe(false);
  });

  it("記録した時刻と同じ時刻に作られた PR は外さない（より前のものだけ外す）", () => {
    expect(isEarlierWorkPr({ state: "MERGED", createdAt: BRANCH_AT }, byBranch)).toBe(false);
  });

  it("統合チケットの元のブランチ（統合をくり返す develop など）で引いた、同じ head の前の統合の PR は外し、claim の後に出した今回の PR は使う（TK-16）", () => {
    // 統合チケットの branch は promote.from そのもので、branch_at はその claim の時刻。前の統合の PR は同じ head で
    // それより前に作られ、マージ済みか閉じているので外れる。今回の PR は claim の後に作るので、マージ済みでも使う。
    // sync を通す経路は commands/promote.test.ts
    for (const state of ["MERGED", "CLOSED"])
      expect(isEarlierWorkPr({ state, createdAt: BEFORE }, byBranch)).toBe(true);
    for (const state of ["OPEN", "MERGED"])
      expect(isEarlierWorkPr({ state, createdAt: AFTER }, byBranch)).toBe(false);
  });

  it("記録した番号で引いた PR・ブランチの記録の時刻がない・作成の時刻が読めないときは外さない", () => {
    const old = { state: "MERGED", createdAt: BEFORE };
    expect(isEarlierWorkPr(old, { recorded: true, branchAt: BRANCH_AT })).toBe(false);
    expect(isEarlierWorkPr(old, { recorded: false, branchAt: undefined })).toBe(false);
    expect(isEarlierWorkPr({ state: "MERGED", createdAt: undefined }, byBranch)).toBe(false);
  });
});

describe("base を取り込んだだけのマージコミットの判定（RN-10）", () => {
  const WORK = "1".repeat(40);
  const MAIN = "2".repeat(40);
  const THIRD = "3".repeat(40);
  const TREE = "e".repeat(40);
  const OTHER_TREE = "f".repeat(40);
  /** 既定は、作業の先端（WORK）に base のコミット（MAIN）を取り込み、tree が自動マージの結果と同じマージコミット */
  const merge = (over: Partial<TipMerge> = {}): TipMerge => ({
    parents: [WORK, MAIN],
    onBase: [MAIN],
    earlier: [],
    tree: TREE,
    autoTree: TREE,
    ...over,
  });

  it("親が 2 つで片方だけが base のコミットなら、base でない親を作業の先端とする。親の順は問わない", () => {
    expect(baseMergeParents(merge())).toEqual({ work: WORK, base: MAIN });
    expect(baseMergeParents(merge({ parents: [MAIN, WORK] }))).toEqual({ work: WORK, base: MAIN });
  });

  it("どちらの親も base のコミットでない・両方が base のコミット・親が 2 つでないなら、その形でない", () => {
    expect(baseMergeParents(merge({ onBase: [] }))).toBeUndefined();
    expect(baseMergeParents(merge({ onBase: [WORK, MAIN] }))).toBeUndefined();
    expect(baseMergeParents(merge({ parents: [WORK, MAIN, THIRD] }))).toBeUndefined();
    expect(baseMergeParents(merge({ parents: [WORK], onBase: [] }))).toBeUndefined();
    // base のコミットとして挙がった SHA が親にない
    expect(baseMergeParents(merge({ onBase: [THIRD] }))).toBeUndefined();
  });

  it("tree が自動マージの結果と同じなら、取り込む前の作業の先端を返す", () => {
    expect(mergedBaseOnto(merge())).toBe(WORK);
    expect(mergedBaseOnto(merge({ parents: [MAIN, WORK] }))).toBe(WORK);
  });

  it("マージコミットでない・tree が自動マージの結果と違う（競合を手で解いた）・自動マージの結果がない・親の形が違うなら返さない", () => {
    const cases: Array<TipMerge | undefined> = [
      undefined,
      merge({ tree: OTHER_TREE }),
      merge({ autoTree: null }),
      merge({ onBase: [] }),
      merge({ onBase: [WORK, MAIN] }),
      merge({ parents: [WORK, MAIN, THIRD] }),
    ];
    for (const c of cases) expect(mergedBaseOnto(c)).toBeUndefined();
  });

  describe("base を 2 回以上取り込んだ連なり", () => {
    const MID = "4".repeat(40);
    const MID2 = "5".repeat(40);
    const OLD_MAIN = "6".repeat(40);
    const OLDER_MAIN = "7".repeat(40);
    /** WORK に OLD_MAIN を取り込んだマージコミット（MID） */
    const mid = { sha: MID, parents: [WORK, OLD_MAIN], onBase: [OLD_MAIN] };
    /** 先端は MID に MAIN を取り込んだマージコミットで、その先が WORK（取り込みは 2 回） */
    const twice = (over: Partial<TipMerge> = {}): TipMerge =>
      merge({ parents: [MID, MAIN], earlier: [mid], ...over });
    /** 取り込みが 3 回：先端 → MID2 → MID → WORK */
    const thrice = (over: Partial<TipMerge> = {}): TipMerge =>
      merge({
        parents: [MID2, MAIN],
        earlier: [
          { sha: MID2, parents: [OLD_MAIN, MID], onBase: [OLD_MAIN] },
          { sha: MID, parents: [WORK, OLDER_MAIN], onBase: [OLDER_MAIN] },
        ],
        ...over,
      });

    it("連なりの先は最後のマージコミットの base でない親で、マージする base は先端の base の親（途中の base の親ではない）。親の順は問わない", () => {
      expect(baseMergeChain(merge())).toEqual({ work: WORK, base: MAIN });
      expect(baseMergeChain(twice())).toEqual({ work: WORK, base: MAIN });
      expect(baseMergeChain(thrice())).toEqual({ work: WORK, base: MAIN });
      expect(mergedBaseOnto(twice())).toBe(WORK);
      expect(mergedBaseOnto(thrice())).toBe(WORK);
    });

    it("途中のマージコミットが base を取り込んだ形でない・前のマージコミットの base でない親でない・先端がその形でないなら、連なりでない", () => {
      const broken: TipMerge[] = [
        // 途中が別のブランチのマージ（どちらの親も base のコミットでない）
        twice({ earlier: [{ ...mid, onBase: [] }] }),
        // 途中の親が両方 base のコミット
        twice({ earlier: [{ ...mid, onBase: [WORK, OLD_MAIN] }] }),
        // 途中の親が 3 つ
        twice({ earlier: [{ ...mid, parents: [WORK, OLD_MAIN, THIRD] }] }),
        // 途中のコミットが、先端の base でない親でない（つながっていない）
        twice({ earlier: [{ ...mid, sha: THIRD }] }),
        // 3 回の 2 つ目がつながっていない
        thrice({ earlier: [thrice().earlier[0]!, { ...mid, sha: THIRD }] }),
        // 先端が base を取り込んだ形でない
        twice({ onBase: [] }),
      ];
      for (const c of broken) {
        expect(baseMergeChain(c)).toBeUndefined();
        expect(mergedBaseOnto(c)).toBeUndefined();
        expect(nextInBaseMergeChain(c, [WORK])).toBeUndefined();
      }
    });

    it("連なりでも、先端の tree が自動マージの結果と違う（途中か先端で競合を手で解いた・変更を混ぜた）・結果がないなら返さない", () => {
      expect(mergedBaseOnto(twice({ tree: OTHER_TREE }))).toBeUndefined();
      expect(mergedBaseOnto(twice({ autoTree: null }))).toBeUndefined();
      expect(mergedBaseOnto(thrice({ autoTree: OTHER_TREE }))).toBeUndefined();
    });

    it("連なりの先が見直した SHA に着くまで、次に読むコミット（base でない親）を返す。着いたら返さない", () => {
      // 先端だけを読んだところ：base でない親（MID）は見直していないので、次に読む
      const tipOnly = merge({ parents: [MID, MAIN] });
      expect(nextInBaseMergeChain(tipOnly, [WORK])).toBe(MID);
      // MID を読むと、その先（WORK）が見直した SHA なので止まる
      expect(nextInBaseMergeChain(twice(), [WORK])).toBeUndefined();
      // 途中のマージコミット（MID）を見直していれば、先端だけで止まる
      expect(nextInBaseMergeChain(tipOnly, [THIRD, MID])).toBeUndefined();
      // 見直した SHA に着いていなければ、さらに先を返す（読む側は、それがマージコミットでなければ止める）
      expect(nextInBaseMergeChain(twice(), [THIRD])).toBe(WORK);
      expect(nextInBaseMergeChain(thrice({ earlier: [thrice().earlier[0]!] }), [WORK])).toBe(MID);
      expect(nextInBaseMergeChain(merge(), [])).toBe(WORK);
    });
  });
});

describe("自動マージの tree を作る経路の選び方", () => {
  it("git 2.38 以上は merge-tree、それより前は一時の worktree を選ぶ。末尾の付記（Apple Git など）は見ない", () => {
    const cases: Array<[string, "merge-tree" | "worktree"]> = [
      ["git version 2.30.0", "worktree"],
      ["git version 2.37.9", "worktree"],
      ["git version 1.99.0", "worktree"],
      ["git version 2.38.0", "merge-tree"],
      ["git version 2.39.3 (Apple Git-146)", "merge-tree"],
      ["git version 2.47.3", "merge-tree"],
      ["git version 2.100.1", "merge-tree"],
      ["git version 3.0.0", "merge-tree"],
      ["git version 2.45.1.windows.1", "merge-tree"],
    ];
    for (const [out, route] of cases) expect([out, autoMergeRoute(out)]).toEqual([out, route]);
  });

  it("版を読めない出力は、動かす条件の git でも動く一時の worktree を選ぶ", () => {
    expect(autoMergeRoute("")).toBe("worktree");
    expect(autoMergeRoute("git version unknown")).toBe("worktree");
  });
});

describe("自動マージの結果の読み方：競合（マージするものがある）と git の失敗（確かめられない）を分ける", () => {
  const OID = "a".repeat(40);
  const out = (code: number, stdout = "", stderr = "") => ({ code, stdout, stderr });

  it("merge-tree --write-tree：終了コード 0 は 1 行目の tree、1 は競合。ほかの終了コードと、tree の OID のない出力は失敗", () => {
    expect(mergeTreeOutcome(out(0, `${OID}\n`))).toEqual({ kind: "tree", tree: OID });
    // SHA-256 のリポジトリの OID（64 桁）
    expect(mergeTreeOutcome(out(0, `${"b".repeat(64)}\n`))).toEqual({
      kind: "tree",
      tree: "b".repeat(64),
    });
    expect(
      mergeTreeOutcome(
        out(1, `${OID}\n100644 ${OID} 1\ta.txt\n\nCONFLICT (content): Merge conflict in a.txt\n`),
      ),
    ).toEqual({ kind: "conflict" });
    const failures = [
      out(128, "", "fatal: refusing to merge unrelated histories\n"),
      out(128, "", `merge-tree: ${OID} - not something we can merge\n`),
      out(129, "", "usage: git merge-tree [--write-tree] ...\n"),
      // 終了コードが 0・1 でも、tree の OID がなければ結果がない
      out(0, ""),
      out(1, "", "error: something broke\n"),
      out(0, "not an oid\n"),
    ];
    for (const r of failures)
      expect(mergeTreeOutcome(r), JSON.stringify(r)).toMatchObject({ kind: "failed" });
    expect(mergeTreeOutcome(failures[0]!)).toEqual({
      kind: "failed",
      reason: "git merge-tree failed (exit 128): fatal: refusing to merge unrelated histories",
    });
  });

  it("一時の worktree でのマージ：終了コード 0 はマージできた、終了コード 1 で競合の行が出ていれば競合。競合の行のない終了コード 1 と、ほかの終了コードは失敗", () => {
    expect(
      worktreeMergeOutcome(out(0, "Automatic merge went well; stopped before committing\n")),
    ).toEqual({
      kind: "merged",
    });
    const conflicts = [
      "Auto-merging a.txt\nCONFLICT (content): Merge conflict in a.txt\nAutomatic merge failed; fix conflicts and then commit the result.\n",
      "CONFLICT (modify/delete): a.txt deleted in HEAD and modified in abc.\n",
      "Automatic merge failed; fix conflicts and then commit the result.\n",
    ];
    for (const stdout of conflicts)
      expect(worktreeMergeOutcome(out(1, stdout)), stdout).toEqual({ kind: "conflict" });
    const failures = [
      out(1, "", `merge: ${OID} - not something we can merge\n`),
      out(128, "", "fatal: refusing to merge unrelated histories\n"),
      // 競合の行が出ていても、終了コードが 1 でなければ競合と読まない
      out(128, "CONFLICT (content): Merge conflict in a.txt\n", "fatal: unable to write index\n"),
      out(2, "", "error: Merging is not possible\n"),
      out(1, ""),
    ];
    for (const r of failures)
      expect(worktreeMergeOutcome(r), JSON.stringify(r)).toMatchObject({ kind: "failed" });
    expect(worktreeMergeOutcome(failures[1]!)).toEqual({
      kind: "failed",
      reason: "git merge failed (exit 128): fatal: refusing to merge unrelated histories",
    });
    expect(worktreeMergeOutcome(out(1, ""))).toEqual({
      kind: "failed",
      reason: "git merge failed (exit 1)",
    });
  });
});

describe("sync が名指しで取り込む base（basesOutsideRefspecs）", () => {
  const bases = ["develop", "main", "release/1.x"];

  it("既定の refspec（すべてのブランチ）なら、どの base ももう取り込んであるので空", () => {
    expect(basesOutsideRefspecs(bases, "origin", ["+refs/heads/*:refs/remotes/origin/*"])).toEqual(
      [],
    );
    // + のない refspec も取り込む
    expect(basesOutsideRefspecs(bases, "origin", ["refs/heads/*:refs/remotes/origin/*"])).toEqual(
      [],
    );
  });

  it("1 つのブランチだけを追う clone では、ほかの base が残る（並びは渡した順）", () => {
    expect(
      basesOutsideRefspecs(bases, "origin", ["+refs/heads/main:refs/remotes/origin/main"]),
    ).toEqual(["develop", "release/1.x"]);
  });

  it("refspec が 2 つ以上あれば、どれかが取り込む base を除く。前置きの付いた * も読む", () => {
    expect(
      basesOutsideRefspecs(bases, "origin", [
        "+refs/heads/main:refs/remotes/origin/main",
        "+refs/heads/release/*:refs/remotes/origin/release/*",
      ]),
    ).toEqual(["develop"]);
  });

  it("refspec がない・別のリモートの追跡ブランチへ入れる・別の名前へ入れる・除外・読めない形は、取り込まないものとして数える", () => {
    expect(basesOutsideRefspecs(bases, "origin", [])).toEqual(bases);
    expect(
      basesOutsideRefspecs(bases, "origin", ["+refs/heads/*:refs/remotes/upstream/*"]),
    ).toEqual(bases);
    expect(
      basesOutsideRefspecs(["main"], "origin", ["+refs/heads/main:refs/remotes/origin/trunk"]),
    ).toEqual(["main"]);
    expect(basesOutsideRefspecs(["main"], "origin", ["^refs/heads/main"])).toEqual(["main"]);
    expect(basesOutsideRefspecs(["main"], "origin", ["refs/heads/main"])).toEqual(["main"]);
    // タグだけを取り込む refspec はブランチを取り込まない
    expect(basesOutsideRefspecs(["main"], "origin", ["+refs/tags/*:refs/tags/*"])).toEqual([
      "main",
    ]);
  });
});
