// ticket claim の拒否ともう一度の claim かどうかの決定の組み合わせ（status・担当・PR・仮番号・--retry-reason・--branch）を、
// git なしで確かめる。取り込んだ後の値で決める経路（古い索引・push に負けた後のやり直し）と、Run を開いて前の手直しを閉じる経路は
// commands-flow-reclaim.test.ts の代表の件が見る。境目の方針と担当の付け替えの許可は commands-flow-ticket.test.ts。
// claim したセッションの記録が効くか・別のセッションの操作を拒むかの組み合わせもここで確かめ、記録を読み書きする経路は claim-sessions.test.ts。
// claim の前の予約（Plan とチケット）も同じ関数が決めるので、その組み合わせもここで確かめる（読み書きする経路は reservations.test.ts）。
// `--reserve` と claim が予約を書くか（呼んだセッションの記録を書けるかを含む）・取れなかった claim の予約をどう戻すかの
// 組み合わせも、ここで確かめる
import { describe, expect, it } from "vitest";
import { OperationError, UsageError } from "../errors.js";
import { STATUSES } from "../model/common.js";
import {
  claimRejectionError,
  decideClaim,
  decideClaimReservation,
  decideReclaim,
  decideReservation,
  decideReservationRollback,
  decideSessionClaim,
  featureBranchValueUnused,
  holdingReservation,
  recordableSession,
  requireFeatureBranchValue,
  sessionClaimHolds,
  workBranchName,
  type FeatureBranchValueFacts,
  type ClaimFacts,
  type ClaimRejection,
  type ClaimReservationFacts,
  type ReclaimFacts,
  type ReservationCandidate,
  type ReservationFacts,
  type SessionClaim,
  type SessionClaimFacts,
  type SessionSigns,
} from "./claim-judge.js";

/** 既定：担当のない todo のチケットを、eiki の AI が claim する */
const claim = (ticket: Partial<ClaimFacts["ticket"]> = {}, over: Partial<ClaimFacts> = {}) =>
  decideClaim({
    ticket: { id: "t1", status: "todo", ...ticket },
    actor: "eiki/agent",
    retryReasons: false,
    ...over,
  });

const NO_PR =
  "t1 is claimed by you (eiki/agent) and has no PR yet. To keep implementing, use run start. To stop, use ticket unclaim";
const NO_PR_WITH_HOOKS =
  "t1 is claimed by you (eiki/agent) and has no PR yet. To keep implementing, ask a sub-agent with the brief from dg next (it has the mark, and the hook opens and closes the Run), not run start. To stop, use ticket unclaim";

describe("claim の拒否と、もう一度の claim かどうか（ST-3・ST-9）", () => {
  it("担当のない todo と、自分（同じユーザの人と AI）に割り当てた todo は、新しい claim に進む", () => {
    expect(claim()).toEqual({ kind: "claim" });
    expect(claim({ assignee: "eiki" })).toEqual({ kind: "claim" });
    expect(claim({ assignee: "eiki/agent" })).toEqual({ kind: "claim" });
    // todo に残った前の作業の PR の記録は、手直しにしない
    expect(claim({ assignee: "eiki", pr: 41 })).toEqual({ kind: "claim" });
  });

  it("ほかのユーザに割り当てた todo は、前の担当を付けて新しい claim に進む（担当の付け替え）", () => {
    expect(claim({ assignee: "taro" })).toEqual({ kind: "claim", reassignedFrom: "taro" });
    expect(claim({ assignee: "taro/agent" })).toEqual({
      kind: "claim",
      reassignedFrom: "taro/agent",
    });
  });

  it("自分が claim 済みで PR のある in_progress・review は、人でも AI でも、もう一度の claim になる", () => {
    for (const status of ["in_progress", "review"] as const)
      for (const assignee of ["eiki", "eiki/agent"])
        for (const actor of ["eiki", "eiki/agent"])
          expect(
            claim({ status, assignee, pr: 41, branch: "t1" }, { actor }),
            `${status} ${assignee} ${actor}`,
          ).toEqual({ kind: "reclaim" });
    // --retry-reason はもう一度の claim で使える（拒まない）
    expect(
      claim({ status: "review", assignee: "eiki/agent", pr: 41 }, { retryReasons: true }),
    ).toEqual({ kind: "reclaim" });
  });

  it("ほかのユーザが claim したチケットは、PR があっても、どの status でも CLAIM_LOST", () => {
    for (const status of STATUSES.filter((s) => s !== "todo"))
      expect(claim({ status, assignee: "taro/agent", pr: 41 }), status).toEqual({
        kind: "reject",
        code: "CLAIM_LOST",
        message: "t1 is already claimed by taro/agent",
      });
  });

  it("自分の claim でも PR のない in_progress・review は手直しにならず、続け方を案内して CLAIM_LOST。フックが届くセッションの案内は run start を勧めない", () => {
    for (const status of ["in_progress", "review"] as const) {
      expect(claim({ status, assignee: "eiki/agent", branch: "t1" }), status).toEqual({
        kind: "reject",
        code: "CLAIM_LOST",
        message: NO_PR,
        messageWithHooks: NO_PR_WITH_HOOKS,
      });
      // PR の要らない作業（branch なし）は親が自分で進める。フックが届くセッションでは run start が拒まれるので、そのまま続けさせる
      expect(claim({ status, assignee: "eiki/agent" }), status).toEqual({
        kind: "reject",
        code: "CLAIM_LOST",
        message: NO_PR,
        messageWithHooks:
          "t1 is claimed by you (eiki/agent) and was started with no branch. Keep working on it yourself: dg hooks reach this session, so the work keeps no Run and run start is refused. To stop, use ticket unclaim",
      });
    }
  });

  it("終わったチケットと、担当のない todo でないチケットは TRANSITION_REJECTED。自分が担当の終わったチケットも同じ", () => {
    const rejected = (status: string) => ({
      kind: "reject",
      code: "TRANSITION_REJECTED",
      message: `t1 is ${status}, so it cannot be claimed`,
    });
    for (const status of STATUSES.filter((s) => s !== "todo"))
      expect(claim({ status }), status).toEqual(rejected(status));
    for (const status of ["done", "abandoned"] as const) {
      expect(claim({ status, assignee: "eiki/agent" }), status).toEqual(rejected(status));
      expect(claim({ status, assignee: "eiki/agent", pr: 41 }), status).toEqual(rejected(status));
    }
  });

  it("仮番号のチケットは、todo でもほかのユーザの claim でも、番号を確定させるよう知らせて拒む。もう一度の claim はその前に決まる", () => {
    const provisional = {
      kind: "reject",
      code: "REJECTED",
      message: expect.stringContaining("t1 has a provisional number that is not pushed yet"),
    };
    expect(claim({ provisional: true })).toEqual(provisional);
    expect(claim({ provisional: true, status: "in_progress", assignee: "taro" })).toEqual(
      provisional,
    );
    expect(claim({ provisional: true, status: "review", assignee: "eiki", pr: 41 })).toEqual({
      kind: "reclaim",
    });
  });

  it("todo の claim に --retry-reason は渡せない（使い方の誤り）。todo でない拒否は --retry-reason より先に決まる", () => {
    expect(claim({}, { retryReasons: true })).toEqual({
      kind: "reject",
      code: "INVALID_INPUT",
      message:
        "retry_reason can be used only when claiming again a ticket that you have claimed and that has a PR (t1 is todo)",
    });
    expect(
      claim({ status: "in_progress", assignee: "taro" }, { retryReasons: true }),
    ).toMatchObject({ code: "CLAIM_LOST" });
    expect(
      claim({ status: "in_progress", assignee: "eiki/agent" }, { retryReasons: true }),
    ).toMatchObject({ code: "CLAIM_LOST", message: NO_PR });
  });

  it("拒否は code のとおりの dg のエラーになり、フックが届くセッションでは、その案内があるときだけ文を差し替える", () => {
    const lost: ClaimRejection = { kind: "reject", code: "CLAIM_LOST", message: "plain" };
    const error = claimRejectionError(lost, true);
    expect(error).toBeInstanceOf(OperationError);
    expect(error).toMatchObject({ code: "CLAIM_LOST", message: "plain", exitCode: 1 });
    const withHooks = { ...lost, messageWithHooks: "with hooks" };
    expect(claimRejectionError(withHooks, true).message).toBe("with hooks");
    expect(claimRejectionError(withHooks, false).message).toBe("plain");
    const usage = claimRejectionError(
      { kind: "reject", code: "INVALID_INPUT", message: "m" },
      false,
    );
    expect(usage).toBeInstanceOf(UsageError);
    expect(usage).toMatchObject({ code: "INVALID_INPUT", message: "m", exitCode: 2 });
  });
});

/** 既定：ブランチ t1-fix-login と PR #41 を記録した自分のチケットを、eiki の AI がもう一度 claim する */
const reclaim = (over: Partial<ReclaimFacts> = {}) =>
  decideReclaim({
    ticket: { id: "t1", branch: "t1-fix-login", pr: 41, assignee: "eiki/agent" },
    branch: undefined,
    withoutBranch: false,
    ...over,
  });

const NOTICE =
  "t1 is already claimed by you (eiki/agent) and has PR #41, so this is treated as the start of a fix and the ticket is not changed";

describe("もう一度の claim（ST-9）", () => {
  it("手直しの始まりとして知らせる（Run を開くかは run-open-judge.ts が決める）", () => {
    expect(reclaim()).toEqual({ kind: "fix", notice: NOTICE });
  });

  it("--branch は、最初の claim と同じ値（<id>- を付ける前の値）でも、記録済みの名前でも通る（ST-3）", () => {
    for (const branch of ["fix-login", "t1-fix-login"])
      expect(reclaim({ branch }), branch).toMatchObject({ kind: "fix" });
    // <id>- を付ける前の版が記録した名前は、組み立ての規則に合わなくても、記録済みの名前そのものなら通る
    expect(
      decideReclaim({
        ticket: { id: "t1", branch: "feature/x", pr: 41, assignee: "eiki" },
        branch: "feature/x",
        withoutBranch: false,
      }),
    ).toMatchObject({ kind: "fix" });
  });

  it("前の版が接頭辞を付けて記録した名前は、記録済みの名前そのものだけが通り、接頭辞のない値は別の名前として拒む（ST-3）", () => {
    const prefixed = (branch: string) =>
      decideReclaim({
        ticket: { id: "t1", branch: "hotfix/t1-fix-login", pr: 41, assignee: "eiki" },
        branch,
        withoutBranch: false,
      });
    expect(prefixed("hotfix/t1-fix-login")).toMatchObject({ kind: "fix" });
    for (const branch of ["fix-login", "t1-fix-login"])
      expect(prefixed(branch), branch).toMatchObject({ kind: "reject", code: "INVALID_INPUT" });
    // 記録済みの名前そのものでない / を含む値は、組み立ての規則の誤り
    expect(() => prefixed("feature/t1-fix-login")).toThrow(UsageError);
  });

  it("別の名前になる --branch と --without-branch は、ブランチは変えられないと拒む（使い方の誤り）", () => {
    const rejected = {
      kind: "reject",
      code: "INVALID_INPUT",
      message:
        "t1 is already claimed (branch t1-fix-login, PR #41). Claiming again cannot change the branch",
    };
    expect(reclaim({ branch: "login" })).toEqual(rejected);
    expect(reclaim({ withoutBranch: true })).toEqual(rejected);
    // 同じ名前の --branch を付けても、--without-branch は拒む
    expect(reclaim({ branch: "fix-login", withoutBranch: true })).toEqual(rejected);
    // 作業ブランチのないチケット（PR の要らない作業に PR を記録した）は none と書く
    expect(
      decideReclaim({
        ticket: { id: "t1", pr: 41, assignee: "eiki" },
        branch: "x",
        withoutBranch: false,
      }),
    ).toMatchObject({
      message:
        "t1 is already claimed (branch none, PR #41). Claiming again cannot change the branch",
    });
  });

  it("名前に使えない --branch の値は、組み立ての規則の誤りとして拒む", () => {
    expect(() => reclaim({ branch: "Fix Login" })).toThrow(UsageError);
    expect(() => reclaim({ branch: "t2-fix-login" })).toThrow(
      "starts with another ticket's ID (t2)",
    );
  });
});

describe("作業ブランチの名前の組み立て（ST-3）", () => {
  it("値の前に <id>- を付け、自分の ID で始まる値と ID だけの値はそのまま使う", () => {
    expect(workBranchName("t12", "fix-login")).toBe("t12-fix-login");
    expect(workBranchName("t12", "t12-fix-login")).toBe("t12-fix-login");
    expect(workBranchName("t12", "t12")).toBe("t12");
    // 別のチケットの ID に見えても、ID の後が - か終わりでなければ値の一部
    expect(workBranchName("t12", "t1x")).toBe("t12-t1x");
  });

  it("別のチケットの ID で始まる値・使えない文字を含む値・長すぎる値は使い方の誤り", () => {
    expect(() => workBranchName("t12", "t1-fix")).toThrow("starts with another ticket's ID (t1)");
    expect(() => workBranchName("t12", "t1")).toThrow("starts with another ticket's ID (t1)");
    expect(() => workBranchName("t12", "feat/x")).toThrow("has characters that cannot be used");
    expect(() => workBranchName("t12", "-x")).toThrow(UsageError);
    expect(() => workBranchName("t12", "a".repeat(200))).toThrow("characters long");
  });

  it("種類を前に付けた名前（hotfix/x）は付けられず、ID を付ける前の値の長さに上限が掛かる", () => {
    for (const value of ["hotfix/fix", "hotfix/t12-fix", "feat/x"])
      expect(() => workBranchName("t12", value), value).toThrow(
        "has characters that cannot be used. Give short English words in lowercase letters, digits, and hyphens (dg records the branch as t12-<value>)",
      );
    expect(() => workBranchName("t12", "t1-fix")).toThrow(
      'The branch value "t1-fix" starts with another ticket\'s ID (t1). Leave the ID out: dg puts t12- in front of the value',
    );
    expect(workBranchName("t12", "a".repeat(50))).toBe(`t12-${"a".repeat(50)}`);
    expect(() => workBranchName("t12", "a".repeat(51))).toThrow("51 characters long");
  });
});

describe("feature ブランチの名前の値（claim の --feature-branch）", () => {
  it("値に書けるものは作業ブランチの値と同じ（英小文字・数字・ハイフン、50 字まで）で、まとまりがわかる前は形だけを確かめる", () => {
    for (const value of ["login", "search-page", "v2", "a".repeat(50)])
      expect(() => requireFeatureBranchValue(value), value).not.toThrow();
    expect(() => requireFeatureBranchValue("feature/login")).toThrow(
      'The branch value "feature/login" has characters that cannot be used. Give short English words in lowercase letters, digits, and hyphens (dg records the branch as <ID>-<value>)',
    );
    for (const value of ["Login", "-x", "ログイン", "a b", "a_b"])
      expect(() => requireFeatureBranchValue(value), value).toThrow(UsageError);
    expect(() => requireFeatureBranchValue("a".repeat(51))).toThrow("51 characters long");
    // まとまりがわからないうちは、ID で始まる値を拒まない（自分の ID かもしれない）
    expect(() => requireFeatureBranchValue("e3-login")).not.toThrow();
  });

  it("まとまりがわかれば、自分の ID で始まる値は通し、別の ID（チケット・Epic・Iteration）で始まる値は拒む", () => {
    for (const value of ["login", "e3-login", "e3", "e30x", "s", "t"])
      expect(() => requireFeatureBranchValue(value, "e3"), value).not.toThrow();
    for (const [value, other] of [
      ["e30-login", "e30"],
      ["e4", "e4"],
      ["s5-search", "s5"],
      ["t12-fix", "t12"],
    ] as const)
      expect(() => requireFeatureBranchValue(value, "e3"), value).toThrow(
        `The feature branch value "${value}" starts with another ID (${other}). Leave the ID out: dg puts e3- in front of the value`,
      );
    expect(() => requireFeatureBranchValue("feat/x", "s5")).toThrow(
      "dg records the branch as s5-<value>",
    );
  });

  describe("値が使われなかったときの警告（featureBranchValueUnused）", () => {
    const derived = { base: "e3-login", from: "epic", derived: true } as const;
    const unused = (over: Partial<FeatureBranchValueFacts>) =>
      featureBranchValueUnused({
        value: "login",
        mode: "feature",
        base: derived,
        group: "e3",
        ...over,
      });

    it("値を渡していないか、導いた base の名前になったときは、何も言わない", () => {
      expect(unused({})).toBeUndefined();
      for (const base of [
        derived,
        { base: "e3-auth", from: "epic" },
        { base: "main", from: "default" },
      ])
        expect(unused({ value: undefined, base }), base.base).toBeUndefined();
      expect(unused({ value: undefined, mode: "github-flow" })).toBeUndefined();
    });

    it("Epic・Iteration に base が書いてある（人が書いた・前の claim か同時の claim が書いた）：その base をそのまま使うと言う", () => {
      expect(unused({ base: { base: "e3-auth", from: "epic" } })).toBe(
        "--feature-branch login was not used: e3 already has the base e3-auth, which is used as it is. The value names only the branch that a claim writes as the base of an Epic or an Iteration with no base in the feature mode (dg ticket claim --help)",
      );
      // 単位でないほうに人が書いた base が先に使われたときも、その持ち主を言う
      expect(unused({ base: { base: "release/1.x", from: "iteration" }, group: "s5" })).toContain(
        "s5 already has the base release/1.x, which is used as it is",
      );
    });

    it("base を外したまとまりに dg が作った記録が残っている：claim はその記録のブランチに戻るので、値は使われなかったと言う", () => {
      expect(
        unused({
          value: "auth",
          base: { base: "e3-login", from: "epic", derived: true, recorded: true },
        }),
      ).toBe(
        "--feature-branch auth was not used: e3 has a feature branch that dg created before (e3-login, its base_created), and this claim writes that branch as its base again (dg ticket claim --help)",
      );
      // 値を渡していなければ、何も言わない
      expect(
        unused({
          value: undefined,
          base: { base: "e3-login", from: "epic", derived: true, recorded: true },
        }),
      ).toBeUndefined();
    });

    it("チケットの指定・単位の外・閉じたまとまり：チケットの base と出どころを言う", () => {
      expect(unused({ base: { base: "hotfix", from: "ticket" }, group: undefined })).toContain(
        "the ticket's base is hotfix (base_from ticket), not a feature branch that this claim names",
      );
      expect(unused({ base: { base: "main", from: "default" }, group: undefined })).toContain(
        "the ticket's base is main (base_from default)",
      );
    });

    it("github-flow：モードが feature ブランチに名前を付けないと言う（base の出どころが何でも）", () => {
      for (const [base, group] of [
        [{ base: "main", from: "default" }, undefined],
        [{ base: "e3-auth", from: "epic" }, "e3"],
      ] as const)
        expect(unused({ mode: "github-flow", base, group })).toContain(
          "config's git.branching.mode is github-flow, so claim names no feature branch",
        );
    });
  });
});

const IDLE_MS = 30 * 60_000;
const CLAIMED_AT = "2026-11-06T00:00:00Z";
const RECORD: SessionClaim = { session: "sess-a", claimed_at: CLAIMED_AT };
/** CLAIMED_AT から分だけ後の時刻 */
const after = (minutes: number) => new Date(Date.parse(CLAIMED_AT) + minutes * 60_000);
const iso = (minutes: number) => after(minutes).toISOString();

/** 既定：sess-a が記録して 10 分後で、フックは届いていない */
const holds = (over: Partial<SessionSigns> = {}, record: SessionClaim = RECORD) =>
  sessionClaimHolds(record, {
    lastHookAt: undefined,
    endedAt: undefined,
    now: after(10),
    idleMs: IDLE_MS,
    ...over,
  });

/** 既定：sess-a が記録して 10 分後（5 分後にフックが届いた）に、別のセッション sess-b の AI がもう一度 claim する */
const sessionClaim = (over: Partial<SessionClaimFacts> = {}) =>
  decideSessionClaim({
    ticket: "t1",
    operation: "claim",
    record: RECORD,
    lastHookAt: iso(5),
    endedAt: undefined,
    now: after(10),
    idleMs: IDLE_MS,
    actorKind: "agent",
    session: "sess-b",
    takeOver: false,
    ...over,
  });

const HOLDER = `session sess-a (it claimed t1 at ${CLAIMED_AT}; its last dg hook arrived at ${iso(5)})`;

describe("claim したセッションの記録が効くか（SY-5）", () => {
  it("最後の知らせ（記録した時刻と最後に届いたフックの新しいほう）から 30 分より前は効き、30 分ちょうどから無視する", () => {
    expect(holds()).toBe(true);
    expect(holds({ now: after(29) })).toBe(true);
    expect(holds({ now: after(30) })).toBe(false);
    // フックが届いていれば、そこから数える
    expect(holds({ now: after(50), lastHookAt: iso(25) })).toBe(true);
    expect(holds({ now: after(55), lastHookAt: iso(25) })).toBe(false);
    // 記録より前に届いたフックは、記録した時刻より古いので使わない
    expect(holds({ now: after(29), lastHookAt: iso(-60) })).toBe(true);
    expect(holds({ now: after(30), lastHookAt: iso(-60) })).toBe(false);
    // 時計が戻って今が記録より前でも効く
    expect(holds({ now: after(-5) })).toBe(true);
  });

  it("最後の知らせの後（同じ時刻を含む）に SessionEnd が届いた記録は無視し、終わりの後にフックが届いていれば（同じ ID の再開）効く", () => {
    expect(holds({ endedAt: iso(5) })).toBe(false);
    expect(holds({ lastHookAt: iso(5), endedAt: iso(5) })).toBe(false);
    expect(holds({ lastHookAt: iso(3), endedAt: iso(5) })).toBe(false);
    expect(holds({ lastHookAt: iso(8), endedAt: iso(5) })).toBe(true);
    // 記録より前の終わり（終わったセッションを再開してから claim した）は、記録の時刻が新しいので効く
    expect(holds({ endedAt: iso(-5) })).toBe(true);
    // 記録と同じ時刻の終わりは無視する
    expect(holds({ endedAt: iso(0) })).toBe(false);
  });

  it("読めない時刻は、記録なら無視し、フックと終わりならないものとして扱う", () => {
    expect(holds({}, { session: "sess-a", claimed_at: "いつか" })).toBe(false);
    expect(holds({ lastHookAt: "x", endedAt: "y" })).toBe(true);
    expect(holds({ now: after(30), lastHookAt: "x" })).toBe(false);
  });
});

describe("別のセッションが claim したチケットへの、もう一度の claim・unclaim（SY-5）", () => {
  it("生きている別のセッションの記録があると、AI のもう一度の claim と unclaim を拒み、記録したセッションと越え方を示す", () => {
    expect(sessionClaim()).toEqual({
      kind: "reject",
      code: "REJECTED",
      message: `t1 is being worked on by another session of yours: ${HOLDER}. This session (sess-b) cannot claim it again while that session is alive. Leave the ticket to that session. If that session has stopped, or a person told you to take the work over, add --take-over (the record moves to this session). The record is ignored once SessionEnd reaches that session or no dg hook has reached it for 30 minutes`,
    });
    expect(sessionClaim({ operation: "unclaim" })).toEqual({
      kind: "reject",
      code: "REJECTED",
      message: `t1 is being worked on by another session of yours: ${HOLDER}. This session (sess-b) cannot unclaim it while that session is alive. Leave the ticket to that session. If that session has stopped, or a person told you to take the work over, add --take-over. The record is ignored once SessionEnd reaches that session or no dg hook has reached it for 30 minutes`,
    });
    // フックが届いていないセッションの記録も、記録から 30 分の間は拒む
    expect(sessionClaim({ lastHookAt: undefined })).toMatchObject({
      kind: "reject",
      message: expect.stringContaining(
        `session sess-a (it claimed t1 at ${CLAIMED_AT}; no dg hook has reached it)`,
      ),
    });
  });

  it("記録がない・記録したセッション自身・無視する記録（SessionEnd・30 分）は、操作・主体・--take-over がどれでも黙って通す", () => {
    const passing: Partial<SessionClaimFacts>[] = [
      { record: undefined },
      { session: "sess-a" },
      { endedAt: iso(5) },
      { now: after(35) },
    ];
    for (const pass of passing)
      for (const operation of ["claim", "unclaim"] as const)
        for (const actorKind of ["agent", "human"] as const)
          for (const takeOver of [false, true])
            for (const session of pass.session ? ["sess-a"] : ["sess-b", undefined])
              expect(
                sessionClaim({ ...pass, operation, actorKind, takeOver, session }),
                JSON.stringify({ pass, operation, actorKind, takeOver, session }),
              ).toEqual({ kind: "pass" });
  });

  it("人の操作は、生きている別のセッションの記録があっても拒まずに知らせる（セッションと --take-over によらない）", () => {
    for (const session of ["sess-b", undefined])
      for (const takeOver of [false, true]) {
        expect(sessionClaim({ actorKind: "human", session, takeOver })).toEqual({
          kind: "pass",
          warning: `t1 is being worked on by an agent in ${HOLDER}. A person's claim is not stopped, so it was done as asked; tell that session if it should stop`,
        });
        expect(
          sessionClaim({ actorKind: "human", session, takeOver, operation: "unclaim" }),
        ).toEqual({
          kind: "pass",
          warning: `t1 is being worked on by an agent in ${HOLDER}. A person's unclaim is not stopped, so it was done as asked; tell that session if it should stop`,
        });
      }
  });

  it("セッションがわからない AI の呼び出しは、--take-over がなくても拒まずに知らせる", () => {
    for (const takeOver of [false, true]) {
      expect(sessionClaim({ session: undefined, takeOver })).toEqual({
        kind: "pass",
        warning: `t1 is being worked on by ${HOLDER}. The session calling dg is unknown (the agent sets no session ID), so this claim could not be checked against it and was done as asked`,
      });
      expect(sessionClaim({ session: undefined, takeOver, operation: "unclaim" })).toEqual({
        kind: "pass",
        warning: `t1 is being worked on by ${HOLDER}. The session calling dg is unknown (the agent sets no session ID), so this unclaim could not be checked against it and was done as asked`,
      });
    }
  });

  it("--take-over は、別のセッションの AI のもう一度の claim と unclaim を通し、引き継いだことを知らせる", () => {
    for (const operation of ["claim", "unclaim"] as const)
      expect(sessionClaim({ takeOver: true, operation })).toEqual({
        kind: "pass",
        warning: `Took t1 over from ${HOLDER} with --take-over`,
        takenOver: true,
      });
  });
});

/** sess-a が Plan p1 を予約した記録の文（予約の対象を名指しする） */
const RESERVER = `session sess-a (it reserved p1 at ${CLAIMED_AT}; its last dg hook arrived at ${iso(5)})`;
/** 予約が止める操作 */
const RESERVED_OPERATIONS = ["start", "claim", "reserve", "next"] as const;
/** 既定：sess-a が p1 を予約して 10 分後に、別のセッション sess-b の AI が p1 のチケット t1 を claim する */
const reserved = (over: Partial<SessionClaimFacts> = {}) =>
  sessionClaim({ operation: "start", reserved: "p1", ...over });
/** 記録のファイル名に使えない形のセッション ID（SESSION_ID に合わない） */
const BAD_SESSION_ID = "sess/b";

describe("呼んだセッションの記録（予約と claim の記録）を書けるか", () => {
  it("書けるのはセッションがわかる agent の呼び出しで、ID が記録に使える形のときだけ。書けないときは人か、セッションがわからないかを返す", () => {
    expect(recordableSession("agent", "sess-b")).toEqual({ recordable: true, session: "sess-b" });
    for (const session of [undefined, BAD_SESSION_ID, "", "a".repeat(129)])
      expect(recordableSession("agent", session), String(session)).toEqual({
        recordable: false,
        reason: "unknown_session",
      });
    for (const session of ["sess-b", undefined, BAD_SESSION_ID])
      expect(recordableSession("human", session), String(session)).toEqual({
        recordable: false,
        reason: "person",
      });
  });
});

describe("別のセッションが予約したチケットと Plan への操作（SY-5。claim の記録と同じ関数で決める）", () => {
  it("生きている別のセッションの予約があると、AI の claim・予約・dg next を拒み、予約したセッションと対象、操作ごとの越え方を示す", () => {
    const rejected = (cannot: string, how: string) => ({
      kind: "reject",
      code: "REJECTED",
      message: `t1 is being worked on by another session of yours: ${RESERVER}. This session (sess-b) cannot ${cannot} while that session is alive. Leave the ticket to that session. If that session has stopped, or a person told you to take the work over, add --take-over${how}. The record is ignored once SessionEnd reaches that session or no dg hook has reached it for 30 minutes`,
    });
    const moves = " (the reservation moves to this session)";
    expect(reserved()).toEqual(rejected("claim it", moves));
    expect(reserved({ operation: "reserve" })).toEqual(rejected("reserve it", moves));
    expect(reserved({ operation: "next" })).toEqual(
      rejected("advance it", ` to the call, together with --reserve${moves}`),
    );
    // もう一度の claim は、claim の記録と同じ言い回しで、予約の対象を名指しする
    expect(reserved({ operation: "claim" })).toEqual(
      rejected("claim it again", " (the record moves to this session)"),
    );
  });

  it("予約がない・予約したセッション自身・無視する予約（SessionEnd・30 分）は、操作・主体・--take-over がどれでも黙って通す", () => {
    const passing: Partial<SessionClaimFacts>[] = [
      { record: undefined },
      { session: "sess-a" },
      { endedAt: iso(5) },
      { now: after(35) },
    ];
    for (const pass of passing)
      for (const operation of RESERVED_OPERATIONS)
        for (const actorKind of ["agent", "human"] as const)
          for (const takeOver of [false, true])
            for (const session of pass.session ? ["sess-a"] : ["sess-b", undefined])
              expect(
                reserved({ ...pass, operation, actorKind, takeOver, session }),
                JSON.stringify({ pass, operation, actorKind, takeOver, session }),
              ).toEqual({ kind: "pass" });
  });

  it("人の操作とセッションがわからない AI の呼び出しは拒まずに知らせ、--take-over は越えて引き継いだことを返す", () => {
    for (const operation of RESERVED_OPERATIONS) {
      const did = operation === "start" || operation === "claim" ? "claim" : "call";
      for (const takeOver of [false, true]) {
        for (const session of ["sess-b", undefined])
          expect(reserved({ operation, actorKind: "human", session, takeOver })).toEqual({
            kind: "pass",
            warning: `t1 is being worked on by an agent in ${RESERVER}. A person's ${did} is not stopped, so it was done as asked; tell that session if it should stop`,
          });
        expect(reserved({ operation, session: undefined, takeOver })).toEqual({
          kind: "pass",
          warning: `t1 is being worked on by ${RESERVER}. The session calling dg is unknown (the agent sets no session ID), so this ${did} could not be checked against it and was done as asked`,
        });
      }
      expect(reserved({ operation, takeOver: true })).toEqual({
        kind: "pass",
        warning: `Took t1 over from ${RESERVER} with --take-over`,
        takenOver: true,
      });
    }
  });
});

describe("チケットに効いている予約（チケット自身、それを含む Plan の順）", () => {
  const CLOCK = { now: after(10), idleMs: IDLE_MS };
  const candidate = (
    target: string,
    session: string,
    over: Partial<ReservationCandidate> = {},
  ): ReservationCandidate => ({
    target,
    record: { session, claimed_at: CLAIMED_AT },
    lastHookAt: undefined,
    endedAt: undefined,
    ...over,
  });

  it("候補がなければなく、効く最初の候補を返す（チケットの予約が Plan の予約より先）", () => {
    expect(holdingReservation([], CLOCK)).toBeUndefined();
    const ticket = candidate("t1", "sess-b");
    const plan = candidate("p1", "sess-a");
    expect(holdingReservation([plan], CLOCK)).toBe(plan);
    expect(holdingReservation([ticket, plan], CLOCK)).toBe(ticket);
  });

  it("効かない予約（SessionEnd・30 分・読めない時刻）は飛ばし、次の候補を見る。どれも効かなければない", () => {
    const plan = candidate("p1", "sess-a");
    const dead: ReservationCandidate[] = [
      candidate("t1", "sess-b", { endedAt: iso(5) }),
      candidate("t1", "sess-b", { record: { session: "sess-b", claimed_at: iso(-30) } }),
      candidate("t1", "sess-b", { record: { session: "sess-b", claimed_at: "いつか" } }),
    ];
    for (const ticket of dead) {
      expect(holdingReservation([ticket, plan], CLOCK), JSON.stringify(ticket)).toBe(plan);
      expect(holdingReservation([ticket], CLOCK), JSON.stringify(ticket)).toBeUndefined();
    }
    // フックが届いていれば、記録から 30 分を過ぎても効く（候補ごとのフックの時刻で見る）
    const alive = candidate("t1", "sess-b", {
      record: { session: "sess-b", claimed_at: iso(-30) },
      lastHookAt: iso(5),
    });
    expect(holdingReservation([alive, plan], CLOCK)).toBe(alive);
  });

  it("チケットの claim の記録が呼んだセッションのものなら、別のセッションの予約（チケット・Plan）があっても効く予約はない。記録がない・別のセッションの記録・セッションがわからない呼び出しでは予約が効く", () => {
    const ticket = candidate("t1", "sess-b");
    const plan = candidate("p1", "sess-b");
    const claimBy = (session: string): SessionClaim => ({ session, claimed_at: CLAIMED_AT });
    for (const candidates of [[ticket], [plan], [ticket, plan]]) {
      const first = candidates[0];
      // claim の記録は呼んだセッション自身のもの：記録の古さによらず（呼んでいるので生きている）予約より優先する
      for (const claim of [claimBy("sess-a"), { session: "sess-a", claimed_at: iso(-600) }])
        expect(holdingReservation(candidates, CLOCK, { claim, session: "sess-a" })).toBeUndefined();
      const others: { claim: SessionClaim | undefined; session: string | undefined }[] = [
        { claim: undefined, session: "sess-a" },
        { claim: claimBy("sess-c"), session: "sess-a" },
        { claim: claimBy("sess-a"), session: undefined },
        { claim: undefined, session: undefined },
      ];
      for (const own of others)
        expect(holdingReservation(candidates, CLOCK, own), JSON.stringify(own)).toBe(first);
    }
  });

  it("todo のチケット（新しい claim）では、呼んだセッションの claim の記録が残っていても前の作業の周期のものとして数えず、別のセッションの予約が効いて claim を拒む", () => {
    const own = { claim: { session: "sess-b", claimed_at: CLAIMED_AT }, session: "sess-b" };
    for (const held of [candidate("t1", "sess-a"), candidate("p1", "sess-a")]) {
      expect(holdingReservation([held], CLOCK, { ...own, fresh: true })).toBe(held);
      // todo でなければ（もう一度の claim など）、同じ記録が予約より優先される
      expect(holdingReservation([held], CLOCK, { ...own, fresh: false })).toBeUndefined();
      const decision = reserved({
        record: held.record,
        reserved: held.target,
        lastHookAt: held.lastHookAt,
      });
      expect(decision.kind).toBe("reject");
    }
  });
});

describe("claim が push の前に書くチケットの予約（PL-7。t1158）", () => {
  /** 既定：sess-a が p1 を予約して 10 分後に、別のセッション sess-b の AI（予約を書ける）が p1 のチケット t1 を新しく claim する */
  const claimReservation = (over: Partial<ClaimReservationFacts> = {}) =>
    decideClaimReservation({
      ticket: "t1",
      operation: "start",
      record: { session: "sess-a", claimed_at: CLAIMED_AT },
      reserved: "p1",
      lastHookAt: iso(5),
      endedAt: undefined,
      now: after(10),
      idleMs: IDLE_MS,
      actorKind: "agent",
      session: "sess-b",
      takeOver: false,
      ...over,
    });
  const OPERATIONS = ["start", "claim"] as const;
  /** 効いている予約がない：予約がない・SessionEnd が届いた・30 分が過ぎた */
  const NOT_HELD: Partial<ClaimReservationFacts>[] = [
    { record: undefined },
    { endedAt: iso(5) },
    { now: after(35) },
  ];

  it("生きている別のセッションの予約があると、decideSessionClaim と同じ拒否を返し、予約は書かない", () => {
    // 記録に使えない形の ID のセッションも、別のセッションとは言えるので拒む
    for (const operation of OPERATIONS)
      for (const session of ["sess-b", BAD_SESSION_ID])
        expect(claimReservation({ operation, session })).toEqual(reserved({ operation, session }));
  });

  it("効いている予約がない新しい claim は、予約を書ける呼び出しなら予約を書く。もう一度の claim は書かない", () => {
    for (const none of NOT_HELD) {
      const label = JSON.stringify(none);
      for (const takeOver of [false, true]) {
        expect(claimReservation({ ...none, takeOver }), label).toEqual({
          kind: "pass",
          write: true,
        });
        expect(claimReservation({ ...none, takeOver, operation: "claim" }), label).toEqual({
          kind: "pass",
          write: false,
        });
      }
    }
  });

  it("呼んだセッションの予約がすでに効いている claim は、書かない（--take-over を付けても）", () => {
    for (const operation of OPERATIONS)
      for (const takeOver of [false, true])
        expect(claimReservation({ operation, session: "sess-a", takeOver })).toEqual({
          kind: "pass",
          write: false,
        });
  });

  it("--take-over で越えた claim は、新しい claim でももう一度の claim でも、引き継いだことを知らせて予約を書く", () => {
    for (const operation of OPERATIONS)
      expect(claimReservation({ operation, takeOver: true })).toEqual({
        kind: "pass",
        warning: `Took t1 over from ${RESERVER} with --take-over`,
        write: true,
      });
  });

  it("予約を書けない呼び出し（人・セッションのわからない AI・記録に使えないセッションの ID）は、予約があってもなくても書かず、知らせは decideSessionClaim のまま返す", () => {
    const callers: Partial<ClaimReservationFacts>[] = [
      { actorKind: "human" },
      { actorKind: "human", session: undefined },
      { session: undefined },
      // 記録に使えない形の ID のセッション（別のセッションとは言えるので、--take-over で越える）
      { session: BAD_SESSION_ID, takeOver: true },
    ];
    for (const caller of callers)
      for (const operation of OPERATIONS) {
        const facts = { ...caller, operation };
        const told = reserved({ ...caller, operation });
        expect(told).toMatchObject({ kind: "pass", warning: expect.any(String) });
        expect(claimReservation(facts), JSON.stringify(facts)).toEqual({
          kind: "pass",
          warning: (told as { warning: string }).warning,
          write: false,
        });
        for (const none of NOT_HELD)
          expect(claimReservation({ ...facts, ...none }), JSON.stringify(facts)).toEqual({
            kind: "pass",
            write: false,
          });
      }
  });
});

describe("`plan show --reserve`・`next --reserve` の予約（PL-7）", () => {
  /** 既定：sess-a が p1 を予約して 10 分後に、別のセッション sess-b の AI（予約を書ける）が p1 のチケット t1 を予約する */
  const reservation = (over: Partial<ReservationFacts> = {}) =>
    decideReservation({
      ticket: "t1",
      operation: "reserve",
      record: { session: "sess-a", claimed_at: CLAIMED_AT },
      reserved: "p1",
      lastHookAt: iso(5),
      endedAt: undefined,
      now: after(10),
      idleMs: IDLE_MS,
      actorKind: "agent",
      session: "sess-b",
      takeOver: false,
      ...over,
    });
  const NOT_HELD: Partial<ReservationFacts>[] = [
    { record: undefined },
    { endedAt: iso(5) },
    { now: after(35) },
  ];
  const notReserved = (target: string, why: string) =>
    `${target} was not reserved: ${why}, so other sessions are not stopped from advancing it`;
  const PERSON = "only an agent's session makes a reservation";
  const UNKNOWN = "the session calling dg is unknown (the agent sets no session ID)";

  it("生きている別のセッションの予約があると、decideSessionClaim と同じ拒否を返す（記録に使えない形の ID のセッションも）", () => {
    for (const session of ["sess-b", BAD_SESSION_ID])
      expect(reservation({ session })).toEqual(reserved({ operation: "reserve", session }));
  });

  it("予約を書ける呼び出しは、効いている予約がない・自分の予約なら黙って書き、--take-over で越えたら引き継いだことを知らせて書く", () => {
    for (const none of NOT_HELD)
      for (const takeOver of [false, true])
        expect(reservation({ ...none, takeOver }), JSON.stringify(none)).toEqual({
          kind: "pass",
          warnings: [],
          write: "sess-b",
        });
    expect(reservation({ session: "sess-a" })).toEqual({
      kind: "pass",
      warnings: [],
      write: "sess-a",
    });
    expect(reservation({ takeOver: true })).toEqual({
      kind: "pass",
      warnings: [`Took t1 over from ${RESERVER} with --take-over`],
      takenOver: true,
      write: "sess-b",
    });
  });

  it("予約を書けない呼び出しは書かず、decideSessionClaim の知らせの後に、予約しなかったことと理由（人か、セッションがわからないか）を知らせる", () => {
    const callers: { caller: Partial<ReservationFacts>; why: string }[] = [
      { caller: { actorKind: "human" }, why: PERSON },
      { caller: { actorKind: "human", session: undefined }, why: PERSON },
      { caller: { session: undefined }, why: UNKNOWN },
      { caller: { session: BAD_SESSION_ID, takeOver: true }, why: UNKNOWN },
    ];
    for (const { caller, why } of callers) {
      const label = JSON.stringify(caller);
      const told = reserved({ ...caller, operation: "reserve" }) as { warning: string };
      expect(told.warning, label).toEqual(expect.any(String));
      expect(reservation(caller), label).toEqual({
        kind: "pass",
        warnings: [told.warning, notReserved("t1", why)],
      });
      for (const none of NOT_HELD)
        expect(reservation({ ...caller, ...none }), label).toEqual({
          kind: "pass",
          warnings: [notReserved("t1", why)],
        });
    }
    // Plan の予約は Plan の ID で知らせる
    expect(reservation({ ticket: "p1", record: undefined, actorKind: "human" })).toEqual({
      kind: "pass",
      warnings: [notReserved("p1", PERSON)],
    });
  });
});

describe("claim が取れなかったときの、push の前に書いた予約の戻し方（t1158）", () => {
  const written: SessionClaim = { session: "sess-b", claimed_at: iso(10) };
  const previous: SessionClaim = { session: "sess-a", claimed_at: CLAIMED_AT };

  it("今の予約が書いたもののままなら、書く前の予約に戻し、なかったなら消す", () => {
    expect(decideReservationRollback({ written, previous, current: { ...written } })).toEqual({
      kind: "restore",
      record: previous,
    });
    expect(
      decideReservationRollback({ written, previous: undefined, current: { ...written } }),
    ).toEqual({ kind: "remove" });
  });

  it("今の予約が書いたものと違う（消えた・別のセッションが引き継いだ・同じセッションが書き直した）なら、触らない", () => {
    const changed: (SessionClaim | undefined)[] = [
      undefined,
      { session: "sess-c", claimed_at: written.claimed_at },
      { session: written.session, claimed_at: iso(12) },
    ];
    for (const current of changed)
      for (const before of [previous, undefined])
        expect(
          decideReservationRollback({ written, previous: before, current }),
          JSON.stringify({ current, before }),
        ).toEqual({ kind: "keep" });
  });
});
