// ticket claim の拒否と、もう一度の claim（reclaim）かどうかの決定（ST-3・ST-9・RN-5、ADR-031）。チケットの今の値と主体を
// 受け取って決めるだけで、git・ファイルを読まない（import は型と定数と純粋な関数だけ）。決めるのは 3 つ：
//   - decideSessionClaim：別のセッションが claim して進めているチケットへの、もう一度の claim・unclaim を拒むか（SY-5。
//     記録が効くかは sessionClaimHolds。記録とフックの時刻を読むのは claim-sessions.ts）。claim の前の予約（PL-7。
//     効いている予約は holdingReservation、読み書きは reservations.ts）が claim・予約・dg next を止めるかも、同じ関数で決める。
//     `--reserve` の予約は decideReservation、claim が push の前に書く予約は decideClaimReservation、取れなかった claim の
//     予約の戻し方は decideReservationRollback。呼んだセッションの記録（予約と claim の記録）を書けるかは recordableSession
//   - decideClaim：新しい claim に進むか・もう一度の claim か・拒否か。ticket-claim.ts の ticketClaim が、書き込みの中（取り込みと索引の
//     読み直しの後）で呼ぶ。push が拒否されて最新の状態からやり直す（git/write.ts の cas）たびに、やり直した後の値で決め直される
//   - decideReclaim：もう一度の claim を拒むか（ブランチは変えられない）、手直しの始まりとして進めるか
//     （Run を開くかは run-open-judge.ts の decideRunOpen）
// 境目の方針（requires・decide）と担当の付け替えの許可、ブランチ名が使えるか（ticket.ts の requireBranchAvailable）は、事実を読むので ticket-claim.ts が確かめる。
// 前の手直しの Run の閉じ方は run-close-judge.ts の decidePreviousFixRunClose。組み合わせは claim-judge.test.ts が git なしで確かめ、
// git を通すテスト（ticket-claim-again.test.ts）は経路の代表だけを見る

import { OperationError, UsageError, type DeguboardError } from "../errors.js";
import { sameUser, type ActorKind } from "../model/actor.js";
import { BRANCH_VALUE_MAX, type Ticket } from "../model/ticket.js";
import { SESSION_ID } from "./hook-records.js";

/**
 * 作業ブランチの名前を `<id>-<値>` に組み立てる（ST-3）。ブランチからチケットを ID で探せるように、dg が ID を付ける。
 * 自分の ID と `-` で始まる値（と ID だけの値）はそのまま使い、別のチケットの ID で始まる値は取り違えるので拒む。
 * 値は英小文字・数字・ハイフンだけ（`/` を含む `feat/x` のような名前も拒む）。使えない値は UsageError を投げる
 */
export function workBranchName(ticketId: string, value: string): string {
  const lead = `${ticketId}-`;
  requireBranchValue(value, lead);
  if (value === ticketId || value.startsWith(lead)) return value;
  const otherId = /^t\d+(?=-|$)/.exec(value)?.[0];
  if (otherId) {
    throw new UsageError(
      `The branch value "${value}" starts with another ticket's ID (${otherId}). Leave the ID out: dg puts ${lead} in front of the value`,
    );
  }
  return `${lead}${value}`;
}

/** ブランチ名の値（`<id>-<値>` の値）に書けるもの：長さと、英小文字・数字・ハイフン。作業ブランチと feature ブランチで同じ */
function requireBranchValue(value: string, lead: string): void {
  if (value.length > BRANCH_VALUE_MAX) {
    throw new UsageError(
      `The branch value is ${value.length} characters long. Give short English words, up to ${BRANCH_VALUE_MAX} characters`,
    );
  }
  if (!/^[a-z0-9][a-z0-9-]*$/.test(value)) {
    throw new UsageError(
      `The branch value "${value}" has characters that cannot be used. Give short English words in lowercase letters, digits, and hyphens (dg records the branch as ${lead}<value>)`,
    );
  }
}

/**
 * claim の `--feature-branch` の値（feature モードが Epic・Iteration ごとに作るブランチの `<ID>-<値>` の値）を確かめる。書けるものは
 * 作業ブランチの値と同じ。groupId は名前を付ける Epic・Iteration で、まだわからないとき（書き込みの前）は省いて形だけを確かめる。
 * わかるときは、別の ID（チケット・Epic・Iteration）で始まる値を、取り違えるので拒む。自分の ID で始まる値はそのまま使う
 * （組み立ては model/ticket-base.ts の featureBranchOf）。使えない値は UsageError を投げる
 */
export function requireFeatureBranchValue(value: string, groupId?: string): void {
  requireBranchValue(value, `${groupId ?? "<ID>"}-`);
  if (groupId === undefined || value === groupId || value.startsWith(`${groupId}-`)) return;
  const otherId = /^[est]\d+(?=-|$)/.exec(value)?.[0];
  if (otherId) {
    throw new UsageError(
      `The feature branch value "${value}" starts with another ID (${otherId}). Leave the ID out: dg puts ${groupId}- in front of the value`,
    );
  }
}

/** `--feature-branch` の値が使われたかを決める事実 */
export interface FeatureBranchValueFacts {
  /** 渡した値（省いたら undefined） */
  value: string | undefined;
  /** config の git.branching.mode */
  mode: string;
  /** claim が決めた base と、その出どころ・導いたか（model/ticket-base.ts の decideTicketBase） */
  base: { base: string; from: string; derived?: true; recorded?: true };
  /** base の出どころの Epic・Iteration の ID（出どころがほかなら undefined） */
  group: string | undefined;
}

/**
 * 渡した `--feature-branch` の値が使われなかったときの警告（使われたか、渡していなければ undefined）。値が名前になるのは、
 * feature モードが単位から base を導いた claim だけ。書いてある base（人が書いたものと、前の claim が書いたもの）はそのまま使うので、
 * 値は効かない。base を外したまとまりに dg が作った記録が残っているときも、名前はその記録のブランチなので効かない（base.recorded）。
 * 黙って捨てると、渡した名前のブランチができたと呼び手が思い込むので知らせる。同時の claim で後に push した側の
 * やり直しも、ここを通る（先に書かれた base を読む）
 */
export function featureBranchValueUnused(f: FeatureBranchValueFacts): string | undefined {
  if (f.value === undefined || (f.base.derived && !f.base.recorded)) return undefined;
  // dg が作った記録のブランチに戻る回：base のないまとまりなので、下の「base のないまとまりにだけ名前を付ける」は当たらない
  if (f.base.recorded)
    return `--feature-branch ${f.value} was not used: ${f.group ?? "the Epic or the Iteration"} has a feature branch that dg created before (${f.base.base}, its base_created), and this claim writes that branch as its base again (dg ticket claim --help)`;
  const reason =
    f.mode !== "feature"
      ? `config's git.branching.mode is ${f.mode}, so claim names no feature branch`
      : f.group !== undefined
        ? `${f.group} already has the base ${f.base.base}, which is used as it is`
        : `the ticket's base is ${f.base.base} (base_from ${f.base.from}), not a feature branch that this claim names`;
  return `--feature-branch ${f.value} was not used: ${reason}. The value names only the branch that a claim writes as the base of an Epic or an Iteration with no base in the feature mode (dg ticket claim --help)`;
}

/** claim を拒む、という決定。code は dg のエラーの code（INVALID_INPUT は使い方の誤り） */
export interface ClaimRejection {
  kind: "reject";
  code: "REJECTED" | "CLAIM_LOST" | "TRANSITION_REJECTED" | "INVALID_INPUT";
  message: string;
  /**
   * このセッションに dg のフックが届いているときに、message の代わりに出す文（続け方の案内が変わる。t717）。
   * あるときだけ、行う側がフックが届いているかを読む
   */
  messageWithHooks?: string;
}

/** ticket claim を呼んだときに行うこと */
type ClaimDecision =
  /** 新しい claim に進む。reassignedFrom は、ほかのユーザに割り当てた todo を取るときの前の担当（担当の付け替え。governance.reassign） */
  | { kind: "claim"; reassignedFrom?: string }
  /** もう一度の claim（手直しの始まり）。チケットは変えない */
  | { kind: "reclaim" }
  | ClaimRejection;

/** decideClaim に要る事実 */
export interface ClaimFacts {
  /** 取り込みと索引の読み直しの後の、チケットの今の値 */
  ticket: Pick<Ticket, "id" | "status" | "assignee" | "pr" | "branch" | "provisional">;
  /** claim を呼んだ主体の ID（`eiki` か `eiki/agent`） */
  actor: string;
  /** --retry-reason を渡したか（もう一度の claim でだけ使える） */
  retryReasons: boolean;
}

/** もう一度の claim になる条件：自分（同じユーザの人と AI）が claim 済みで PR のある in_progress・review のチケット（ST-9） */
function isReclaim({ ticket, actor }: ClaimFacts): boolean {
  return (
    (ticket.status === "in_progress" || ticket.status === "review") &&
    ticket.assignee !== undefined &&
    sameUser(ticket.assignee, actor) &&
    ticket.pr !== undefined
  );
}

/**
 * ticket claim が新しい claim に進むか・もう一度の claim か・拒否かを決める（ST-3・ST-9）。上から順に：
 *   - 自分が claim 済みで PR のある in_progress・review はもう一度の claim
 *   - 仮番号のチケットは拒む（dg sync で振り直されることがあり、claim するとブランチ名に仮番号が残る。DT-5）
 *   - todo でないチケット：ほかのユーザの claim は CLAIM_LOST。自分の claim でも PR のない in_progress・review は手直しにならない
 *     （実装の途中。続け方を案内して CLAIM_LOST）。ほか（担当のない in_progress・done・abandoned など）は TRANSITION_REJECTED
 *   - todo に --retry-reason は渡せない（使い方の誤り）
 */
export function decideClaim(f: ClaimFacts): ClaimDecision {
  const { ticket, actor } = f;
  if (isReclaim(f)) return { kind: "reclaim" };
  if (ticket.provisional)
    return {
      kind: "reject",
      code: "REJECTED",
      message: `${ticket.id} has a provisional number that is not pushed yet, and the number may change. Run dg sync when the remote is reachable to fix the number, then claim the ticket by its fixed ID`,
    };
  const owner = ticket.assignee;
  const own = owner !== undefined && sameUser(owner, actor);
  if (ticket.status !== "todo") {
    if (owner && !own)
      return {
        kind: "reject",
        code: "CLAIM_LOST",
        message: `${ticket.id} is already claimed by ${owner}`,
      };
    if (own && (ticket.status === "in_progress" || ticket.status === "review"))
      return {
        kind: "reject",
        code: "CLAIM_LOST",
        message: `${ticket.id} is claimed by you (${owner}) and has no PR yet. To keep implementing, use run start. To stop, use ticket unclaim`,
        // フックが届くセッションでは agent の run start は拒まれる（run-open-judge.ts）ので、run start を案内しない（t717・t1303）。
        // ブランチのある作業は印の brief をサブエージェントに渡して続けさせ、PR の要らない作業（branch なし）は親がそのまま続ける
        messageWithHooks: ticket.branch
          ? `${ticket.id} is claimed by you (${owner}) and has no PR yet. To keep implementing, ask a sub-agent with the brief from dg next (it has the mark, and the hook opens and closes the Run), not run start. To stop, use ticket unclaim`
          : `${ticket.id} is claimed by you (${owner}) and was started with no branch. Keep working on it yourself: dg hooks reach this session, so the work keeps no Run and run start is refused. To stop, use ticket unclaim`,
      };
    return {
      kind: "reject",
      code: "TRANSITION_REJECTED",
      message: `${ticket.id} is ${ticket.status}, so it cannot be claimed`,
    };
  }
  if (f.retryReasons)
    return {
      kind: "reject",
      code: "INVALID_INPUT",
      message: `retry_reason can be used only when claiming again a ticket that you have claimed and that has a PR (${ticket.id} is todo)`,
    };
  return { kind: "claim", ...(owner && !own ? { reassignedFrom: owner } : {}) };
}

/** 拒否の決定を、dg のエラーにする。hooksReach は、呼んだ agent のセッションに dg のフックが届いているか（agentHooksReach。messageWithHooks があるときだけ読む） */
export function claimRejectionError(
  rejection: ClaimRejection,
  hooksReach: boolean,
): DeguboardError {
  const message =
    hooksReach && rejection.messageWithHooks !== undefined
      ? rejection.messageWithHooks
      : rejection.message;
  return rejection.code === "INVALID_INPUT"
    ? new UsageError(message)
    : new OperationError(rejection.code, message);
}

/**
 * claim したセッションの記録（deguboard-local/claim-sessions/<チケット>.json。t1148）。同じユーザのセッションは主体の ID が
 * どれも `<ユーザ>/agent` で、Git のデータでは見分けられないので、このマシンにだけ置く。読み書きは claim-sessions.ts
 */
export interface SessionClaim {
  /** claim を呼んだセッション（run.ts の sessionOf。サブエージェントの claim では起動した親） */
  session: string;
  /** 記録した時刻 */
  claimed_at: string;
}

/** 記録したセッションが生きているかを決める事実 */
export interface SessionSigns {
  /** 記録したセッションに最後にフックが届いた時刻（届いていなければ undefined） */
  lastHookAt: string | undefined;
  /** 記録したセッションに SessionEnd が届いた時刻（届いていなければ undefined） */
  endedAt: string | undefined;
  now: Date;
  /** 最後の知らせからこの時間が過ぎた記録は無視する（run.ts の CRASHED_SUBAGENT_IDLE_MS。dg next が落ちたセッションの Run を見分ける時間） */
  idleMs: number;
}

const msOf = (iso: string | undefined): number | undefined => {
  const ms = iso === undefined ? Number.NaN : Date.parse(iso);
  return Number.isNaN(ms) ? undefined : ms;
};

/**
 * 記録が今も効くか（記録したセッションが生きているとみなすか）。最後の知らせは、記録した時刻と最後に届いたフックの新しいほう
 * （フックが届かないセッションの記録も、記録から idleMs の間は効く）。無視するのは：
 *   - 最後の知らせの後（同じ時刻を含む）に SessionEnd が届いた。終わりの後にフックが届いていれば、同じ ID で再開したセッションなので効く
 *   - 最後の知らせから idleMs が過ぎた（落ちたセッション。SessionEnd は届かない）
 * 読めない時刻の記録は無視する
 */
export function sessionClaimHolds(record: SessionClaim, signs: SessionSigns): boolean {
  const claimed = msOf(record.claimed_at);
  if (claimed === undefined) return false;
  const last = Math.max(claimed, msOf(signs.lastHookAt) ?? claimed);
  const ended = msOf(signs.endedAt);
  if (ended !== undefined && ended >= last) return false;
  return signs.now.getTime() - last < signs.idleMs;
}

/**
 * 別のセッションの記録で止める操作。claim の記録が止めるのは claim（もう一度の claim）と unclaim。予約（t1149）が止めるのは
 * claim・start（todo の新しい claim）・reserve（`plan show`・`next` の --reserve）・next（--reserve のない `dg next`）
 */
export type SessionOperation = "claim" | "unclaim" | "start" | "reserve" | "next";

/** 予約の候補：予約の対象（チケットか Plan の ID）と記録、記録したセッションのフックの時刻 */
export interface ReservationCandidate extends Pick<SessionSigns, "lastHookAt" | "endedAt"> {
  target: string;
  record: SessionClaim;
}

/**
 * チケットに今効いている予約（t1149）。候補は優先の順（チケット自身の予約、それを含む開いた Plan の予約）に渡し、効く
 * （sessionClaimHolds。claim の記録と同じ条件）最初のものを返す。チケット自身の予約を先に見るのは、Plan を予約したセッションから
 * --take-over でチケットを引き継いだ予約を、Plan の予約の更新で取り返させないため。
 * own は、チケットの claim の記録と呼んだセッション。claim の記録が呼んだセッションのものなら、予約より claim の記録を優先して
 * 効く予約はないとする（claim して進めているセッションを、後から書かれた別のセッションの予約で止めない。別のセッションの
 * もう一度の claim は claim の記録が拒むので、予約で止めると --take-over までどちらも進められなくなる）。
 * fresh は、チケットが todo（次の claim は新しい作業の周期）であること。そのときの claim の記録は前の作業の周期の残り
 * （unclaim せずに todo へ戻したチケットなど）なので数えず、予約が効く（recordSessionClaim の fresh と同じ扱い）
 */
export function holdingReservation(
  candidates: readonly ReservationCandidate[],
  clock: Pick<SessionSigns, "now" | "idleMs">,
  own?: { claim: SessionClaim | undefined; session: string | undefined; fresh?: boolean },
): ReservationCandidate | undefined {
  if (!own?.fresh && own?.claim !== undefined && own.claim.session === own.session)
    return undefined;
  return candidates.find((c) =>
    sessionClaimHolds(c.record, { ...clock, lastHookAt: c.lastHookAt, endedAt: c.endedAt }),
  );
}

/** decideSessionClaim に要る事実 */
export interface SessionClaimFacts extends SessionSigns {
  /** 操作の対象。チケットの ID（Plan を予約する呼び出しでは Plan の ID） */
  ticket: string;
  operation: SessionOperation;
  /** 対象の記録（なければ undefined）。claim の記録か、効いている予約（holdingReservation）の記録 */
  record: SessionClaim | undefined;
  /** record が予約のとき、予約の対象（チケットか Plan の ID）。claim の記録なら省く */
  reserved?: string;
  /** 呼んだ主体が人か AI か */
  actorKind: ActorKind;
  /** 呼んだセッション（sessionOf。わからなければ undefined） */
  session: string | undefined;
  /** --take-over */
  takeOver: boolean;
}

/**
 * 操作を、別のセッションの記録で止めるかの決定。warning は、通すときに warnings に入れる文。
 * takenOver は --take-over で越えたこと（行う側が記録を呼んだセッションに移す）
 */
export type SessionClaimDecision =
  | { kind: "pass"; warning?: string; takenOver?: true }
  | ClaimRejection;

/** 操作ごとの文の言い回し：did は通したときの呼び方、cannot は拒むときの動詞、moves は --take-over で移るもの */
const OPERATION_WORDS: Record<SessionOperation, { did: string; cannot: string; moves: string }> = {
  claim: { did: "claim", cannot: "claim it again", moves: " (the record moves to this session)" },
  unclaim: { did: "unclaim", cannot: "unclaim it", moves: "" },
  start: { did: "claim", cannot: "claim it", moves: " (the reservation moves to this session)" },
  reserve: {
    did: "call",
    cannot: "reserve it",
    moves: " (the reservation moves to this session)",
  },
  next: {
    did: "call",
    cannot: "advance it",
    moves: " to the call, together with --reserve (the reservation moves to this session)",
  },
};

/**
 * 別のセッションが進めているチケット（か Plan）への操作を拒むかを決める（SY-5）。claim の記録（t1148）も、claim の前の予約
 * （t1149。reserved がその対象）も同じ規則で決める。上から順に：
 *   - 記録がない・記録が効かない（sessionClaimHolds）・記録したセッション自身の呼び出しは通す
 *   - 人の操作は止めない（人は見て決められる）。進めているセッションがあることだけ知らせる
 *   - セッションがわからない呼び出し（フックもセッション ID もない製品）は、別のセッションと言えないので止めずに知らせる
 *   - --take-over は越えて、引き継いだことを知らせる
 *   - ほかは拒み、記録したセッションと越え方を示す
 * 記録を書く・移す・消すのは行う側（claim-sessions.ts・reservations.ts と ticket-claim.ts）
 */
export function decideSessionClaim(f: SessionClaimFacts): SessionClaimDecision {
  const { record, ticket } = f;
  if (!record || record.session === f.session || !sessionClaimHolds(record, f))
    return { kind: "pass" };
  const { did, cannot, moves } = OPERATION_WORDS[f.operation];
  const held = f.reserved === undefined ? `claimed ${ticket}` : `reserved ${f.reserved}`;
  const holder = `session ${record.session} (it ${held} at ${record.claimed_at}; ${
    f.lastHookAt === undefined
      ? "no dg hook has reached it"
      : `its last dg hook arrived at ${f.lastHookAt}`
  })`;
  if (f.actorKind !== "agent")
    return {
      kind: "pass",
      warning: `${ticket} is being worked on by an agent in ${holder}. A person's ${did} is not stopped, so it was done as asked; tell that session if it should stop`,
    };
  if (f.session === undefined)
    return {
      kind: "pass",
      warning: `${ticket} is being worked on by ${holder}. The session calling dg is unknown (the agent sets no session ID), so this ${did} could not be checked against it and was done as asked`,
    };
  if (f.takeOver)
    return {
      kind: "pass",
      warning: `Took ${ticket} over from ${holder} with --take-over`,
      takenOver: true,
    };
  const minutes = Math.round(f.idleMs / 60_000);
  return {
    kind: "reject",
    code: "REJECTED",
    message: `${ticket} is being worked on by another session of yours: ${holder}. This session (${f.session}) cannot ${cannot} while that session is alive. Leave the ticket to that session. If that session has stopped, or a person told you to take the work over, add --take-over${moves}. The record is ignored once SessionEnd reaches that session or no dg hook has reached it for ${minutes} minutes`,
  };
}

/**
 * 呼んだセッションの記録（claim の記録と予約）を書けるか。書けるのは、セッションがわかる agent の呼び出しで、セッションの ID が
 * 記録のファイル名に使える形（SESSION_ID）のときだけ。書けないときの reason は、人の呼び出し（person）か、agent でセッションが
 * わからないか ID が使えない形（unknown_session）か。予約（decideReservation）・claim の予約（decideClaimReservation）・
 * claim の記録（claim-sessions.ts の recordSessionClaim）が、この同じ条件で書くかを決める
 */
export type RecordableSession =
  | { recordable: true; session: string }
  | { recordable: false; reason: "person" | "unknown_session" };

export function recordableSession(
  actorKind: ActorKind,
  session: string | undefined,
): RecordableSession {
  if (actorKind !== "agent") return { recordable: false, reason: "person" };
  if (session === undefined || !SESSION_ID.test(session))
    return { recordable: false, reason: "unknown_session" };
  return { recordable: true, session };
}

/** decideReservation に要る事実。record は、対象に効いている予約（holdingReservation）の記録 */
export interface ReservationFacts extends SessionClaimFacts {
  operation: "reserve";
}

/**
 * `plan show --reserve`・`next --reserve` の予約の決定。warnings は通すときに warnings に入れる文（順に）。write は、
 * 対象の予約を書くセッション（書かないなら省く）。takenOver は、--take-over で越えて予約を書くこと（Plan なら、行う側がその
 * チケットに残る別のセッションの予約を消す）
 */
export type ReservationDecision =
  | ClaimRejection
  | { kind: "pass"; warnings: string[]; write?: string; takenOver?: true };

/**
 * 予約を別のセッションの予約で止めるか（decideSessionClaim と同じ規則）と、通すときに予約を書くかを決める（PL-7）。行う側
 * （reservations.ts の reserve）は、読む・これで決める・書くを予約のロックの中で行う。書くのは予約を書ける呼び出し
 * （recordableSession）だけで、人とセッションのわからない呼び出しは予約を作らず、そのことを知らせる
 */
export function decideReservation(f: ReservationFacts): ReservationDecision {
  const decision = decideSessionClaim(f);
  if (decision.kind === "reject") return decision;
  const warnings = decision.warning ? [decision.warning] : [];
  const caller = recordableSession(f.actorKind, f.session);
  if (!caller.recordable) {
    warnings.push(
      `${f.ticket} was not reserved: ${
        caller.reason === "unknown_session"
          ? "the session calling dg is unknown (the agent sets no session ID)"
          : "only an agent's session makes a reservation"
      }, so other sessions are not stopped from advancing it`,
    );
    return { kind: "pass", warnings };
  }
  return {
    kind: "pass",
    warnings,
    write: caller.session,
    ...(decision.takenOver ? { takenOver: true as const } : {}),
  };
}

/** decideClaimReservation に要る事実。record は、チケットに効いている予約（holdingReservation）の記録 */
export interface ClaimReservationFacts extends SessionClaimFacts {
  /** start は todo の新しい claim、claim はもう一度の claim */
  operation: "start" | "claim";
}

/** claim を予約で止めるかと、通すときにチケットの予約を呼んだセッションのものとして書くか */
export type ClaimReservationDecision =
  | ClaimRejection
  | { kind: "pass"; warning?: string; write: boolean };

/**
 * claim を別のセッションの予約で止めるか（decideSessionClaim と同じ規則）と、通すときにチケットの予約を呼んだセッションの
 * ものとして書くかを決める（PL-7。t1158）。行う側（reservations.ts の reserveForClaim）は、読む・これで決める・書くを予約の
 * ロックの中で、claim の push の前に行う。予約せずに claim したセッションも push の前に予約を持つので、push の間の別のセッションの
 * `next --reserve` と claim は、この予約で止まる。書くのは、予約を書ける呼び出し（recordableSession）の：
 *   - --take-over で越えた claim（予約を呼んだセッションに移す。新しい claim でも、もう一度の claim でも）
 *   - 効いている予約がない新しい claim（start）
 * 書かないのは、呼んだセッションの予約（チケット自身か、それを含む Plan の予約）がすでに効いている claim、--take-over なしの
 * もう一度の claim（チケットは claim 済みで、claim の記録が別のセッションを止める）、人とセッションのわからない呼び出し
 */
export function decideClaimReservation(f: ClaimReservationFacts): ClaimReservationDecision {
  const decision = decideSessionClaim(f);
  if (decision.kind === "reject") return decision;
  const held = f.record !== undefined && sessionClaimHolds(f.record, f);
  const write =
    recordableSession(f.actorKind, f.session).recordable &&
    (decision.takenOver === true || (f.operation === "start" && !held));
  return { kind: "pass", ...(decision.warning ? { warning: decision.warning } : {}), write };
}

/** claim の前に書いた予約を、claim が取れなかったときにどう戻すか */
export type ReservationRollback =
  | { kind: "keep" }
  | { kind: "remove" }
  | { kind: "restore"; record: SessionClaim };

/**
 * claim の前に書いた予約（written）を、claim が取れなかったとき（拒否・push の失敗・取り込み直しの途中のエラー）にどう戻すかを
 * 決める（t1158）。残すと、claim していないセッションの予約が別のセッションを止め続ける。
 *   - 今の予約（current）が書いたものと違う（別のセッションが引き継いだ・消えた・書き直された）なら、触らない
 *   - 書く前の予約（previous。--take-over で越えた別のセッションの予約など）があれば、それに戻す
 *   - なければ消す
 */
export function decideReservationRollback(f: {
  written: SessionClaim;
  previous: SessionClaim | undefined;
  current: SessionClaim | undefined;
}): ReservationRollback {
  const { written, previous, current } = f;
  if (
    current === undefined ||
    current.session !== written.session ||
    current.claimed_at !== written.claimed_at
  )
    return { kind: "keep" };
  return previous === undefined ? { kind: "remove" } : { kind: "restore", record: previous };
}

/** decideReclaim に要る事実 */
export interface ReclaimFacts {
  /** もう一度の claim と決まったチケット（自分が claim 済みで PR がある） */
  ticket: Pick<Ticket, "id" | "branch" | "pr" | "assignee">;
  /** --branch の値（省いたら undefined）と --without-branch */
  branch: string | undefined;
  withoutBranch: boolean;
}

/** もう一度の claim で行うこと */
type ReclaimDecision =
  | ClaimRejection
  /** 手直しの始まりとみなす。notice は warnings に入れる文。手直しの Run（fix）を開くかは run-open-judge.ts の decideRunOpen が決める */
  | { kind: "fix"; notice: string };

/**
 * もう一度の claim を拒むか、手直しの始まりとして進めるかを決める（ST-9）。チケットは変えないので、ブランチを変える指定
 * （--without-branch と、別の名前になる --branch）は拒む。--branch は最初の claim と同じ値（`fix-login`）でも通るように、
 * 組み立てた後の名前で比べる（ST-3）。記録済みの名前そのもの（`<id>-` を付ける前の版が記録した `feature/x` や、接頭辞を付けた
 * 前の版が記録した `hotfix/t12-fix` など）は、組み立てずに通す。名前に使えない値は、組み立ての規則の誤りとして workBranchName が
 * UsageError を投げる
 */
export function decideReclaim(f: ReclaimFacts): ReclaimDecision {
  const { ticket } = f;
  const sameBranch =
    f.branch === undefined ||
    f.branch === ticket.branch ||
    (ticket.branch !== undefined && workBranchName(ticket.id, f.branch) === ticket.branch);
  if (f.withoutBranch || !sameBranch)
    return {
      kind: "reject",
      code: "INVALID_INPUT",
      message: `${ticket.id} is already claimed (branch ${ticket.branch ?? "none"}, PR #${ticket.pr}). Claiming again cannot change the branch`,
    };
  return {
    kind: "fix",
    notice: `${ticket.id} is already claimed by you (${ticket.assignee}) and has PR #${ticket.pr}, so this is treated as the start of a fix and the ticket is not changed`,
  };
}
