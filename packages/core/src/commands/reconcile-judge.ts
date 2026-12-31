// 照合（dg sync）が行うことの決定（ST-4〜ST-6・IT-4・RN-6・MT-6、ADR-028）。事実を受け取って行うことの列（ReconcileAction）を
// 返すだけで、git・gh・ファイルを読まない（import は型と定数と純粋な関数だけ）。決めるのは 3 つ：
//   - decideTicketReconcile：対象のチケット（作業ブランチを持ち、終わっていない）ごとに行うこと
//   - decideOpenRunReconcile：その後も開いたままの実行中の Run（対象にならなかったチケットの Run と、上で閉じなかった Run）を
//     どう閉じるか。対象のチケットへの書き込みの後の値で決めるので、分けてある
//   - decideBaseRetargets：done になったチケットの作業ブランチを base にしているチケット（積み上げた作業）の base を、
//     どこへ付け替えるか（TK-15）。これも対象のチケットへの書き込みの後の値で決める。付け替えた後に PR の向き先を変えて
//     新しい base を取り込むのは base-retarget.ts で、取り込む先の決定（decideBaseTakeIn）と警告の文もここに置く
// 事実を集めるのは sync.ts の collectReconcileFacts（ロックの外）と reconcileAll（ロックの中の読み直し）で、列を上から順に行うのも
// reconcileAll。決定の組み合わせ（PR の有無と作成時刻と Run の開始の前後・前の作業の PR・止められた遷移・done への前進と消えたブランチ・
// 手直しの Run の区切りと finished_at・終わった・戻った・取られたチケットの Run）は reconcile-judge.test.ts が git なしで確かめ、
// git を通すテスト（sync-reconcile.test.ts・ticket-claim-again.test.ts）は経路の代表だけを見る
//   - 列の順は警告と書き込みの順になる（sync の warnings の並びと、1 件のチケットへの書き込みが 1 回であること）
//   - 持ち主のない保留の見直しは、書く位置（record_reviews）だけを列に置く（数え方は orphan-review-judge.ts）

import type { BranchFacts, PrLines } from "../git/facts.js";
import { sameUser } from "../model/actor.js";
import { isTerminal, type Status } from "../model/common.js";
import { OPENED_STEPS, type Run, type RunId } from "../model/run.js";
import type { Iteration } from "../model/iteration.js";
import { workHandlingOf } from "../model/promote.js";
import { ticketBaseOf } from "../model/ticket-base.js";
import type { Ticket } from "../model/ticket.js";
import { shellQuote as q } from "../shell-quote.js";
import {
  reconcileStatus,
  regressionWarnings,
  type ReconcileOutcome,
} from "../workflow/reconcile.js";
import type { ResolvedWorkflow } from "../workflow/resolve.js";
import {
  fixRunFinishedAt,
  type CloseRunAction,
  RECONCILE_TAKEN_ERROR,
  RECONCILE_TODO_ERROR,
  runsClosedByMove,
} from "./run-close-judge.js";
import {
  decideWorkIteration,
  unstartedWays,
  WORK_ITERATION_RULE_WITH_OVERRIDE_NOTE,
  workRouteOfMove,
} from "./work-iteration-judge.js";

/** 決定が読む Run の項目（実行中の Run と、索引にある記録済みの Run） */
export type ReconcileRunFact = Pick<Run, "id" | "ticket" | "step" | "started_at">;

/**
 * 作業ブランチに最後に push したコミットの時刻（git/facts.ts の lastPushedAt。push がない・読めない・作業ブランチのない
 * チケットは at が undefined）。開いたままの手直しの Run を閉じる finished_at にする
 */
export interface LastPushFact {
  at: string | undefined;
}

/** 開いたままの手直しの Run の区切りと finished_at を決めるのに要る事実（対象のチケットと、その後も開いたままの Run で同じ） */
export interface FixRunFacts {
  /** このマシンで実行中の Run（ほかのチケットのものと、この照合が閉じたものを含んでよい） */
  running: readonly ReconcileRunFact[];
  /** チケットの記録済みの Run（索引にあるもの）。手直しの Run の次の Run を探す。チケットに開いたままの手直しの Run がなければ空でよい */
  recorded: readonly ReconcileRunFact[];
  /**
   * チケットの今の作業ブランチで、ロックの外で読んだ最後の push。読んでいない（集めた後に手直しの Run を開いた・作業ブランチを
   * 付け替えた）ときは undefined で、手直しの Run は閉じずに次の sync に回す
   */
  lastPush: LastPushFact | undefined;
}

/** 対象のチケット 1 件の照合を決めるのに要る事実 */
export interface TicketReconcileFacts extends FixRunFacts {
  /** 照合の対象のチケット（作業ブランチを持ち、終わっていない）の、ロックの中で読み直した今の値 */
  ticket: Pick<Ticket, "id" | "status" | "pr" | "lines" | "merged"> &
    Pick<Partial<Ticket>, "promote"> & { branch: string };
  /** 未チェックの受け入れ条件の番号（done にしたときに知らせる。TK-5） */
  unchecked: readonly number[];
  /** 依存するチケットがすべて終わっているか（事実の deps_done） */
  depsDone: boolean;
  workflow: ResolvedWorkflow;
  /** 作業ブランチの事実（git/facts.ts の collectBranchFacts がこのチケットの今の入力で読んだもの） */
  branch: BranchFacts;
  /** config の merge.delete_branch（done にしたチケットの残りの worktree とブランチを消すか） */
  deleteBranch: boolean;
  /** チケットの Iteration の今の値（なければ undefined）。todo を作業中へ進めてよいかを見る（IT-4） */
  iteration: Pick<Iteration, "id" | "status"> | undefined;
  /** チケットの Iteration のほかに active の Iteration の ID（model/iteration.ts の otherActiveOf）。なければ undefined */
  otherActive: string | undefined;
}

/** ロックの外で読んだ PR の作成時刻（git/facts.ts の fetchPrCreatedAt。読めなければ理由） */
type PrCreatedFact = { createdAt: string } | { createdAt?: undefined; reason: string };

/** 対象のチケットを照合した後も開いたままの実行中の Run 1 件を、どう閉じるか決めるのに要る事実 */
export interface OpenRunFacts extends FixRunFacts {
  /** このマシンで実行中の Run のうち、この照合がまだ閉じていないもの */
  run: ReconcileRunFact;
  /** その Run のチケットの今の値（対象のチケットへの書き込みの後） */
  ticket: Pick<Ticket, "id" | "status" | "pr" | "branch" | "assignee">;
  /** sync を呼んだ主体の ID。同じユーザ（人とその AI）の claim の Run は閉じない */
  actor: string;
  /** チケットの pr の作成時刻。集めていなければ（集めた後に PR のある done になった）undefined */
  prCreated: PrCreatedFact | undefined;
}

/** 照合がチケットを進めるときの前後の Status と、当てはまったきっかけの条件 */
interface ReconcileAdvance {
  from: Status;
  to: Status;
  when: string[];
}

/** 照合が行うことの 1 つ。行う側は列を上から順に行う */
export type ReconcileAction =
  /**
   * 実行中の Run を閉じる（RN-6。形は run-close-judge.ts の CloseRunAction で、Run を開く操作が前の手直しの Run を閉じる決定と同じ）。
   * 別の文脈が先に閉じていたら、行う側は閉じずに警告して次へ進む（closeOpenedRunUnlessClosed）。note は sync の warnings に足す
   */
  | CloseRunAction
  /**
   * sync の warnings に足す文（チケットの ID で始まる）。run は、閉じずに次の sync に回すと決めた Run
   * （行う側は、その Run を同じ照合でもう一度決めない。settledRuns）
   */
  | { kind: "warn"; message: string; run?: RunId }
  /** チケットを 1 回の書き込みで書き換える：見つけた PR の番号（ST-6）・マージされた PR の行数（MT-6）・前進（ST-4） */
  | { kind: "update_ticket"; pr?: number; lines?: PrLines; advance?: ReconcileAdvance }
  /** done にしたチケットの残りの worktree とブランチを、ロックを放した後に消す（ST-4。t849） */
  | { kind: "remove_merged_work"; branch: string; mergedHead: string | undefined }
  /** フックが記録しなかった見直し（持ち主のない保留）を、見直しの記録として書く（RN-9。数え方は orphan-review-judge.ts） */
  | { kind: "record_reviews" };

/** Run を閉じるかどうかの決定が返す行うこと（閉じる・知らせる） */
export type RunAction = Extract<ReconcileAction, { kind: "close_run" | "warn" }>;

const warn = (id: string, text: string): RunAction => ({
  kind: "warn",
  message: `${id}: ${text}`,
});

/**
 * 開いたままの手直しの Run（もう一度の claim が開いた step。RN-5）を、区切りがあれば閉じる（RN-6）。手直しにはチケットの操作が
 * ないので、照合が区切りを見たときに、それまでの最後の push の時刻で閉じる。区切りは上から順に：
 *   - 同じチケットの次の Run の開始（実行中・記録済みを問わず、手直しの Run と同じ秒か後に始まったもののうち最も早いもの。
 *     普段は開いた openRun が先に閉じている。同じ秒を数える理由は run-close-judge.ts の startsAtOrAfterFixRun）
 *   - PR の ready（review への前進）・マージ（done への前進）。照合が今回進めるときに見る（advancedTo）
 *   - チケットが終わっている（別のマシンの照合や ticket move で done・abandoned になっていた）
 * finished_at は、この Run の開始より後で区切りまでの最後の push の時刻。その push がなければ区切りの時刻、マージの区切りでは
 * PR のマージ時刻（mergedAt）、それもなければ今（finishedAt は undefined）。区切りがなければ何もしない。
 * 最後の push を今の作業ブランチで読んでいなければ、閉じずに知らせる（ロックの中で git に聞き直さない）
 */
function fixRunActions(
  f: FixRunFacts,
  input: {
    ticket: string;
    /** チケットの今の Status（今回進めるなら進めた先） */
    status: Status;
    run: ReconcileRunFact;
    advancedTo?: Status | undefined;
    mergedAt?: string | undefined;
  },
): RunAction[] {
  const { ticket, run } = input;
  const later = [...f.running, ...f.recorded]
    .filter((r) => r.id !== run.id && r.ticket === ticket && r.started_at >= run.started_at)
    .sort((a, b) => a.started_at.localeCompare(b.started_at))[0];
  const boundary: { at?: string; why: string } | undefined = later
    ? { at: later.started_at, why: `start of the next Run ${later.id}` }
    : input.advancedTo !== undefined
      ? { why: `advance to ${input.advancedTo}` }
      : isTerminal(input.status)
        ? { why: `ticket finished (${input.status})` }
        : undefined;
  if (!boundary) return [];
  if (!f.lastPush)
    return [
      {
        ...warn(
          ticket,
          `the last push of its work branch was not read for its current state, so the fix Run ${run.id} is closed at the next sync`,
        ),
        run: run.id,
      },
    ];
  const { finishedAt, pushed } = fixRunFinishedAt({
    pushedAt: f.lastPush.at,
    startedAt: run.started_at,
    boundaryAt: boundary.at,
    fallback: input.mergedAt,
  });
  const basis = pushed
    ? "time of the last push"
    : boundary.at !== undefined
      ? "time of the boundary, since there was no push before it"
      : input.mergedAt !== undefined
        ? "PR merge time, since there was no push"
        : "current time, since there was no push";
  return [
    {
      kind: "close_run",
      run: run.id,
      opener: "reclaim",
      result: "success",
      finishedAt,
      ...(boundary.at !== undefined ? { boundaryAt: boundary.at } : {}),
      note: `${ticket}: closed with ${boundary.why} as the boundary (${basis})`,
    },
  ];
}

/**
 * 作業ブランチの PR があれば実装は終わっている。実行中の実装の Run を PR の作成時刻で閉じる（RN-6）。
 * 実装は PR を作るまでなので、PR がマージされずに閉じていても success にする。
 * 記録済みの番号で引いた PR でも閉じる（番号を記録したときに閉じられなかった Run の拾い直し）。
 * PR より後に開き直した Run は PR では終わらないので、閉じずに知らせる（PR の後の作業はもう一度の claim で手直しの Run にする）。
 * 作成時刻を読めなかった PR では、今の時刻で閉じる（finishedAt は undefined）
 */
function implementationRunActions(f: TicketReconcileFacts): ReconcileAction[] {
  const { pr, prCreatedAt } = f.branch;
  if (pr === undefined) return [];
  const implementing = f.running.find(
    (r) => r.ticket === f.ticket.id && r.step === OPENED_STEPS.claim,
  );
  if (!implementing) return [];
  if (prCreatedAt !== undefined && prCreatedAt < implementing.started_at)
    return [
      warn(
        f.ticket.id,
        `implementation Run ${implementing.id} started after PR #${pr} was created (${prCreatedAt}), so reconcile does not close it. When it is finished, close it with run finish (work after the PR becomes a fix Run, by claiming again)`,
      ),
    ];
  return [
    {
      kind: "close_run",
      run: implementing.id,
      opener: "claim",
      result: "success",
      finishedAt: prCreatedAt,
    },
  ];
}

/** 照合が todo を作業中へ進めるのを、チケットの Iteration が止めたときの、Iteration の状態と人の出口（IT-4） */
interface IterationBlock {
  iteration: string;
  state: string;
  ways: string;
}

/**
 * todo から作業中（in_progress・review）への前進を、チケットの Iteration が止めるか（IT-4。決定は work-iteration-judge.ts）。
 * 着手の操作（claim・ticket move）と違い、照合は planned の Iteration を開始しない：Iteration を始めるのは人か着手の操作が決めることで、
 * 作業ブランチが見えただけで始めない。Iteration のないチケットと、作業中へ入らない前進（todo から done）は止めない
 */
function iterationBlockOf(f: TicketReconcileFacts, to: Status): IterationBlock | undefined {
  const { ticket, iteration: it } = f;
  if (!it || workRouteOfMove(ticket.status, to) !== "move") return undefined;
  const decision = decideWorkIteration({
    route: "move",
    ticket: ticket.id,
    iteration: it,
    otherActive: f.otherActive,
  });
  if (decision.kind === "go") return undefined;
  if (decision.kind === "reject")
    return { iteration: it.id, state: decision.state, ways: decision.ways };
  return { iteration: it.id, state: "planned", ways: unstartedWays(ticket.id, it.id, to) };
}

/** 照合が止めた前進（境目の方針か、チケットの Iteration が止めたもの） */
type BlockedAdvance = Pick<
  Extract<ReconcileOutcome, { kind: "blocked" }>,
  "to" | "trigger" | "policy" | "unmet" | "humanOnly"
> & { iteration?: IterationBlock | undefined };

/**
 * きっかけは当てはまったが、境目の方針かチケットの Iteration（IT-4）が止めたチケットの、止めた理由と人の進め方（ST-4）。
 * Iteration が止めたときは、Iteration を active にする出口を先に案内する（それまでは ticket move も拒否されるため）
 */
function blockedWarning(
  ticket: TicketReconcileFacts["ticket"],
  outcome: BlockedAdvance,
): ReconcileAction {
  const unmet = outcome.unmet.length > 0;
  const policyWhy = [
    ...(unmet ? [`the conditions are not met: ${outcome.unmet.join(", ")}`] : []),
    ...(outcome.humanOnly ? ["the Workflow limits the move to a person (human_only)"] : []),
  ].join(", and ");
  const it = outcome.iteration;
  const why = [
    ...(policyWhy ? [`${policyWhy} (${outcome.policy})`] : []),
    ...(it
      ? [
          `${ticket.id} is in ${it.iteration} (${it.state}), and ${WORK_ITERATION_RULE_WITH_OVERRIDE_NOTE}`,
        ]
      : []),
  ].join(", and ");
  const move = `ticket move ${ticket.id} ${outcome.to}`;
  const policyHow = outcome.humanOnly
    ? `A person moves it with ${move}${unmet ? ' --override "reason"' : ""}`
    : `It advances at a sync after the conditions are met; a person can go ahead without them with ${move} --override "reason"`;
  const how = it
    ? `It advances at a sync after its Iteration is active; ask a person which to do: ${it.ways}` +
      (policyWhy ? `. Then: ${policyHow}` : "")
    : policyHow;
  return warn(
    ticket.id,
    `the facts (${outcome.trigger.when.join(", ")}) point from ${ticket.status} to ${outcome.to}, but reconcile does not advance it, because ${why}. ${how}`,
  );
}

/**
 * 対象のチケット 1 件について、照合が行うことの列を決める。順は次のとおり：
 *   1. PR による実装の Run（閉じるか、PR より後に始まったと知らせる）
 *   2. 警告：外した前の作業の PR、止められた遷移、後退を指す事実（消えたブランチ・閉じた PR）
 *   3. チケットの書き換え（pr・lines・前進を 1 回で）と、done にしたチケットの片付け
 *   4. 開いたままの手直しの Run（区切りがあれば閉じる）と、持ち主のない保留の見直し
 *   5. done にしたときに残っていた受け入れ条件の知らせ
 */
export function decideTicketReconcile(f: TicketReconcileFacts): ReconcileAction[] {
  const { ticket } = f;
  const { pr, prMergedHead, prLines, prMissing, ignoredPr } = f.branch;
  const facts = { ...f.branch.facts, deps_done: f.depsDone };
  const actions: ReconcileAction[] = [...implementationRunActions(f)];
  // 統合チケットの元のブランチを head にした前の統合の PR は、あるのが普通なので、外したことを毎回は知らせない（TK-16）
  if (ignoredPr && workHandlingOf(ticket).warnsEarlierPr)
    actions.push(
      warn(
        ticket.id,
        `PR #${ignoredPr.number}, found by branch name, is ${ignoredPr.state.toLowerCase()} and was created (${ignoredPr.createdAt}) before the branch was recorded. It is taken as a PR of earlier work with the same name, so reconcile does not use it. If this PR belongs to this ticket, record it with ticket update ${ticket.id} --pr ${ignoredPr.number}, then run sync again to reconcile it. If it belongs to earlier work, do nothing`,
      ),
    );
  const outcome = reconcileStatus(f.workflow, ticket.status, facts, { pr: ticket.pr ?? pr });
  // todo を作業中へ進めるきっかけは、チケットの Iteration が active でなければ止める（IT-4）
  const iteration =
    outcome.kind === "advance" || outcome.kind === "blocked"
      ? iterationBlockOf(f, outcome.to)
      : undefined;
  // きっかけは当てはまったが境目の方針か Iteration が止めたチケットは、書き換えずに同じ形で知らせる
  if (outcome.kind === "blocked") actions.push(blockedWarning(ticket, { ...outcome, iteration }));
  else if (outcome.kind === "advance" && iteration)
    actions.push(
      blockedWarning(ticket, {
        to: outcome.to,
        trigger: outcome.trigger,
        policy: "",
        unmet: [],
        humanOnly: false,
        iteration,
      }),
    );
  const advance: ReconcileAdvance | undefined =
    outcome.kind === "advance" && !iteration
      ? { from: ticket.status, to: outcome.to, when: [...outcome.trigger.when] }
      : undefined;
  // done に進むなら、消えたブランチは正常（マージ後に消した）なので警告しない
  if (advance?.to !== "done") {
    for (const w of regressionWarnings(ticket.status, facts, { prMissing }))
      actions.push(warn(ticket.id, w));
  }
  // ブランチ名で見つけた PR の番号は、状態が進まなくても記録する（記録済みなら触れない）。
  // マージされた PR の行数も、状態が done に進まなくても記録する（記録済みなら触れない。MT-6）
  const recordPr = pr !== undefined && ticket.pr === undefined ? pr : undefined;
  const recordLines = prLines !== undefined && ticket.lines === undefined ? prLines : undefined;
  if (recordPr !== undefined || recordLines !== undefined || advance)
    actions.push({
      kind: "update_ticket",
      ...(recordPr !== undefined ? { pr: recordPr } : {}),
      ...(recordLines !== undefined ? { lines: recordLines } : {}),
      ...(advance ? { advance } : {}),
    });
  // done にしたチケットの残りの worktree とブランチは、ロックを放した後に消す（設定が true のときだけ。t849）。
  // dg merge が手元で squash したチケットは、記録した作業ブランチの先端をマージ済みの先端にする（先端は base の祖先でない）
  if (advance?.to === "done" && f.deleteBranch)
    actions.push({
      kind: "remove_merged_work",
      branch: ticket.branch,
      mergedHead: prMergedHead ?? ticket.merged?.head,
    });
  // 開いたままの手直しの Run は、次の Run の開始・PR の ready・マージの区切りで閉じる（RN-6）
  const fixing = f.running.find((r) => r.ticket === ticket.id && r.step === OPENED_STEPS.reclaim);
  if (fixing)
    actions.push(
      ...fixRunActions(f, {
        ticket: ticket.id,
        status: advance?.to ?? ticket.status,
        run: fixing,
        advancedTo: advance?.to,
        mergedAt: f.branch.prMergedAt,
      }),
    );
  actions.push({ kind: "record_reviews" });
  // 遷移は止めず、受け入れ条件の確認が残っていることだけ知らせる（TK-5）
  if (advance?.to === "done" && f.unchecked.length > 0)
    actions.push(
      warn(
        ticket.id,
        `acceptance criteria items ${f.unchecked.join(", ")} were left unchecked when the ticket became done`,
      ),
    );
  return actions;
}

/**
 * 対象のチケットの列が、もう決めた Run（閉じる・閉じずに次の sync に回す）。行う側は、その後も開いたままの Run を決めるときに
 * これらを飛ばす。飛ばさないと、今回 done に進んだチケットで閉じなかった手直しの Run（最後の push を読んでいない）と、
 * 別の文脈が先に閉じた Run を、終わったチケットの Run としてもう一度決めて、同じ警告が sync の warnings に 2 つ並ぶ
 */
export function settledRuns(actions: readonly ReconcileAction[]): RunId[] {
  return actions.flatMap((a) =>
    (a.kind === "close_run" || a.kind === "warn") && a.run !== undefined ? [a.run] : [],
  );
}

/**
 * 終わったチケットに開いたままの実装の Run（RN-6）。ticket move と同じ結果で閉じる（abandoned は failure、PR のない done は success）。
 * PR のある done は、PR を見つけた別のマシンの照合が done にした後の残りなので、PR の発見と同じく success で、finished_at は
 * PR の作成時刻（Run の開始より前なら使わず、読めなければ知らせて、今の時刻）。作成時刻を集めていなければ、閉じずに次の sync に回す
 */
function finishedTicketImplementationActions(f: OpenRunFacts): RunAction[] {
  const { ticket, run } = f;
  const ends = runsClosedByMove(ticket, ticket.status);
  if (ends?.openers.includes("claim"))
    return [
      {
        kind: "close_run",
        run: run.id,
        opener: "claim",
        result: ends.result,
        finishedAt: undefined,
      },
    ];
  if (ticket.status !== "done" || ticket.pr === undefined) return [];
  const created = f.prCreated;
  if (!created)
    return [
      warn(
        ticket.id,
        `the creation time of PR #${ticket.pr} was not read before the ticket was reconciled, so the implementation Run is closed at the next sync`,
      ),
    ];
  const finishedAt =
    created.createdAt !== undefined && created.createdAt >= run.started_at
      ? created.createdAt
      : undefined;
  return [
    ...(created.createdAt === undefined
      ? [
          warn(
            ticket.id,
            `cannot get the creation time of PR #${ticket.pr}, so the implementation Run is closed at the current time (${created.reason})`,
          ),
        ]
      : []),
    { kind: "close_run", run: run.id, opener: "claim", result: "success", finishedAt },
  ];
}

/**
 * 対象のチケットを照合した後も開いたままの実行中の Run 1 件を、どう閉じるか決める（RN-6）。照合の対象にならなかったチケット
 * （終わった・作業ブランチのない）の Run と、対象のチケットで閉じなかった Run を、チケットの今の値で見る：
 *   - 終わったチケットの手直しの Run は、次の Run の開始かチケットの終了を区切りに success（fixRunActions）
 *   - 終わったチケットの実装の Run は、ticket move と同じ結果。PR のある done は PR の作成時刻で success
 *   - todo に戻ったチケットと、ほかの主体の claim になったチケットの実装の Run は failure（unclaim と同じ）
 * 終わっていないチケットの手直しの Run と、自分のユーザの claim の実装の Run、ほかの step の Run は触らない
 */
export function decideOpenRunReconcile(f: OpenRunFacts): RunAction[] {
  const { ticket, run } = f;
  if (isTerminal(ticket.status)) {
    if (run.step === OPENED_STEPS.reclaim)
      return fixRunActions(f, { ticket: ticket.id, status: ticket.status, run });
    if (run.step === OPENED_STEPS.claim) return finishedTicketImplementationActions(f);
    return [];
  }
  if (run.step !== OPENED_STEPS.claim) return [];
  // error は定数の名前をここに書く（web の l10n.test.ts が、core のソースで error に渡す定数を拾って訳の表と突き合わせる）
  const failure = { kind: "close_run", run: run.id, opener: "claim", result: "failure" } as const;
  if (ticket.status === "todo")
    return [{ ...failure, finishedAt: undefined, error: RECONCILE_TODO_ERROR }];
  if (ticket.assignee !== undefined && !sameUser(ticket.assignee, f.actor))
    return [{ ...failure, finishedAt: undefined, error: RECONCILE_TAKEN_ERROR }];
  return [];
}

/** base の付け替えを決めるのに読むチケットの項目 */
export type RetargetTicketFact = Pick<Ticket, "id" | "status" | "branch" | "base" | "pr"> &
  Pick<Partial<Ticket>, "promote">;

/** 照合が付け替える base の 1 件（積み上げた作業の、後のチケット） */
export interface BaseRetarget {
  /** base を付け替えるチケット（後のチケット） */
  ticket: string;
  /** 今の base（done になった前のチケットの作業ブランチ） */
  from: string;
  /** 付け替える先（前のチケットの base。前も積み上げていて、その前も done なら、さらにその base） */
  to: string;
  /** from を作業ブランチにして done になったチケット（to まで辿った順） */
  via: string[];
  /** 後のチケットの作業ブランチ（まだ着手していなければ undefined。新しい base を取り込む先） */
  branch: string | undefined;
  /** 後のチケットの PR（なければ undefined。向き先を変える PR） */
  pr: number | undefined;
}

/**
 * done になったチケットの作業ブランチを base にしているチケット（積み上げた作業。TK-15）の base を、どこへ付け替えるかを決める。
 * 前のチケットが base にマージされると、その作業ブランチは片付けで消え、後のチケットは切る元もマージの向き先もなくす。
 * 前の変更は前の base に入ったので、後のチケットの base を前の base にする。決まりは次のとおり：
 *   - 付け替えるのは、base を記録した終わっていないチケット。base が、done のチケットの作業ブランチの名前と同じときだけ
 *     （abandoned は見ない：マージされていない）。base の記録がないチケットは既定の base を使うので、対象にならない
 *   - 付け替える先は、前のチケットが使う base（記録がなければ fallback）。その base も done のチケットの作業ブランチなら、
 *     さらに辿る（3 段以上を積み、前の 2 つが同じ sync で done になったとき）
 *   - done の統合チケット（promote を持つ。TK-16）の作業ブランチは数えない：長く続くブランチは統合の後も残り、
 *     そこを base にしている作業は付け替えない
 *   - 終わっていないチケットが同じ名前の作業ブランチを持つなら、そのブランチは今も作業中なので、そこで止める
 *     （done のチケットが使った名前を、後のチケットが使い回している）
 *   - 同じ名前で done になったチケットの base が食い違う・辿ると元に戻る（循環）・辿った先が自分の作業ブランチのときは、
 *     付け替えない（どこへ向けるか決まらない。base は人が ticket update --base で直す）
 * tickets は索引のすべてのチケット（並びは結果の並びになる）、fallback は config の git.base_branch
 */
export function decideBaseRetargets(
  tickets: readonly RetargetTicketFact[],
  fallback: string,
): BaseRetarget[] {
  const working = new Set<string>();
  const done = new Map<string, RetargetTicketFact[]>();
  for (const t of tickets) {
    if (t.branch === undefined) continue;
    // 統合チケットの元のブランチ（長く続くブランチ）は done になっても残るので、done の作業ブランチに数えない：
    // そこを base にしている作業は、そのまま続く（model/promote.ts の retargetsStackedWork）
    if (t.status === "done") {
      if (workHandlingOf(t).retargetsStackedWork)
        done.set(t.branch, [...(done.get(t.branch) ?? []), t]);
    } else if (!isTerminal(t.status)) working.add(t.branch);
  }
  /** name を作業ブランチにして done になったチケットと、それが入った base。今も作業中・base が食い違うなら undefined */
  const mergedInto = (name: string): { ids: string[]; base: string } | undefined => {
    const previous = working.has(name) ? undefined : done.get(name);
    if (!previous) return undefined;
    const bases = [...new Set(previous.map((p) => ticketBaseOf(p, fallback)))];
    return bases.length === 1 ? { ids: previous.map((p) => p.id), base: bases[0]! } : undefined;
  };
  const retargets: BaseRetarget[] = [];
  for (const t of tickets) {
    if (isTerminal(t.status) || t.base === undefined) continue;
    const via: string[] = [];
    const seen = new Set([t.base]);
    let to = t.base;
    let settled = true;
    for (let step = mergedInto(to); step; step = mergedInto(to)) {
      via.push(...step.ids);
      to = step.base;
      if (seen.has(to)) {
        settled = false;
        break;
      }
      seen.add(to);
    }
    if (!settled || via.length === 0 || to === t.branch) continue;
    retargets.push({ ticket: t.id, from: t.base, to, via, branch: t.branch, pr: t.pr });
  }
  return retargets;
}

/** 新しい base を取り込む先の先端と、取り込んだコミットを push するか */
export interface BaseTakeIn {
  /** 取り込む先の先端（新しい base をここへマージする） */
  onto: string;
  /** 取り込んだマージコミットをリモートの作業ブランチへ push するか（リモートに作業ブランチがあるとき） */
  push: boolean;
}

/**
 * 付け替えた base を、作業ブランチのどの先端へ取り込むか。リモートに作業ブランチがあればその先端へ取り込んで push する
 * （PR が読むのはリモートの先端。手元のブランチは、その後に早送りできるときだけ進める）。リモートになければ手元の先端へ取り込む。
 * どちらもなければ（ブランチをまだ作っていない）取り込むものがない
 */
export function decideBaseTakeIn(tips: {
  remote: string | undefined;
  local: string | undefined;
}): BaseTakeIn | undefined {
  if (tips.remote !== undefined) return { onto: tips.remote, push: true };
  if (tips.local !== undefined) return { onto: tips.local, push: false };
  return undefined;
}

/** 付け替えた後の手順（PR の向き先・取り込み）が進まなかったときの警告を作るのに要るもの */
export interface RetargetStepFacts {
  retarget: Pick<BaseRetarget, "ticket" | "from" | "to" | "via">;
  /** 後のチケットの作業ブランチ */
  branch: string;
  /** 手で取り込むときに git merge に渡す新しい base の名前（origin/main など） */
  mergeRef: string;
}

const retargetLead = (r: RetargetStepFacts["retarget"]): string =>
  `${r.ticket}: its base was changed from ${r.from} to ${r.to} (${r.via.join(", ")} became done)`;

const mergeByHand = (f: RetargetStepFacts): string =>
  `in the worktree of ${f.branch}, run git merge ${q(f.mergeRef)}, then push`;

/**
 * 新しい base を競合なしに取り込めなかったときの警告。何も取り込まず、競合を解く作業を人か作業のエージェントに渡す
 * （照合は競合を解かない：どちらの変更を残すかは、その作業を知る側が決める）
 */
export function retargetConflictWarning(f: RetargetStepFacts): string {
  return `${retargetLead(f.retarget)}, but ${f.retarget.to} could not be merged into work branch ${f.branch} automatically (the changes conflict), so nothing was merged into it. Hand this to a person or to the agent working on ${f.retarget.ticket}: in the worktree of ${f.branch}, run git merge ${q(f.mergeRef)}, resolve the conflicts, commit, and push`;
}

/** 新しい base を取り込めなかった（base を読めない・コミットを作れない・push を拒まれた）ときの警告 */
export function retargetNotMergedWarning(f: RetargetStepFacts, reason: string): string {
  return `${retargetLead(f.retarget)}, but ${f.retarget.to} was not merged into work branch ${f.branch} (${reason}). To merge it by hand: ${mergeByHand(f)}`;
}

/** 取り込んだコミットはリモートに push したが、手元の作業ブランチを早送りできなかったときの警告 */
export function retargetLocalBehindWarning(
  f: RetargetStepFacts,
  reason: string,
  remoteBranch: string,
): string {
  return `${retargetLead(f.retarget)}, and ${f.retarget.to} was merged into ${remoteBranch}, but local ${f.branch} was not fast-forwarded to it (${reason}). Before working on it again: in the worktree of ${f.branch}, run git merge ${q(remoteBranch)}`;
}

/** PR の向き先を変えられなかったときの警告。how は手で変えるコマンド（pr-base.ts の prBaseEditHow） */
export function retargetPrWarning(
  r: RetargetStepFacts["retarget"],
  pr: number,
  reason: string,
  how: string,
): string {
  return `${retargetLead(r)}, but PR #${pr} could not be pointed at ${r.to} (${reason}). Point it there with ${how}; dg pr ready refuses a PR whose base is not the ticket's`;
}

/** マージするチケットの作業ブランチを base にしている、終わっていないチケット（積み上げた作業の、後のチケット） */
export interface StackedTicket {
  ticket: string;
  /** 後のチケットの PR（なければ undefined） */
  pr: number | undefined;
}

/**
 * merging（マージするチケット）の作業ブランチを base にしている、終わっていないチケット。1 件でもあれば、マージ（dg pr merge・
 * dg merge）は作業ブランチを消さずに残す：付け替え（decideBaseRetargets）は、マージしたチケットが done になった sync が行うので、
 * その前に消すと、後のチケットは base をなくし、後のチケットの PR は GitHub が閉じる（向いているブランチが消えた PR は閉じられる）。
 * 残したブランチは、付け替えた後に sync が消す（ST-11）。base の記録がないチケットは既定の base を使うので、数えない。
 * tickets は索引のすべてのチケット（並びは結果の並びになる）
 */
export function ticketsStackedOn(
  merging: { id: string; branch?: string | undefined },
  tickets: readonly RetargetTicketFact[],
): StackedTicket[] {
  if (merging.branch === undefined) return [];
  return tickets.flatMap((t) =>
    t.id !== merging.id && !isTerminal(t.status) && t.base === merging.branch
      ? [{ ticket: t.id, pr: t.pr }]
      : [],
  );
}

/**
 * 積み上げた作業が base にしているので、マージしたチケット（id）の作業ブランチを消さなかったときの警告。
 * byHand は、sync が消さないとき（config の merge.delete_branch が false）に、付け替えた後で手で消すコマンド
 */
export function stackedBranchKeptWarning(
  id: string,
  branch: string,
  stacked: readonly StackedTicket[],
  byHand: string,
): string {
  return `${id}: work branch ${branch} and its worktree were not deleted, because the branch is the base of ${stackedNames(stacked)} (work stacked on ${id}): deleting it now would leave that work with no base, and GitHub closes a PR when the branch it targets is deleted. Run dg sync: once ${id} is done, it moves that work to the base of ${id}, points its PR there, and then deletes this branch when config's merge.delete_branch is true. When it is false, delete it by hand after that sync: ${byHand}`;
}

/**
 * 統合チケット（id。TK-16）の元のブランチを、終わっていないチケットが base にしているので消さなかったときの警告。
 * 統合チケットが done になっても、照合はそこを base にしている作業を付け替えない（decideBaseRetargets）ので、sync を待たせず、
 * その作業が終わるか base を変えた後に手で消すところまで案内する
 */
export function promoteBranchInUseWarning(
  id: string,
  branch: string,
  stacked: readonly StackedTicket[],
  byHand: string,
): string {
  return `${id}: branch ${branch} and its worktree were not deleted, because the branch is the base of ${stackedNames(stacked)}, which is not finished: deleting it now would leave that work with no base, and GitHub closes a PR when the branch it targets is deleted. dg sync does not move work off the source branch of a promote ticket and does not delete the branch later. Once that work is finished or has another base (dg ticket update <id> --base <branch>), delete it by hand: ${byHand}`;
}

const stackedNames = (stacked: readonly StackedTicket[]): string =>
  stacked.map((s) => (s.pr === undefined ? s.ticket : `${s.ticket} (PR #${s.pr})`)).join(", ");

/**
 * done にしたチケット（id）の作業ブランチを、sync が消さなかったときの警告：この sync が付け替えなかった積み上げた作業が、
 * まだ base にしている（コードのリモートから取り込めなかった sync は付け替えを次に回す。done のチケットの base が食い違う・
 * 循環するときは decideBaseRetargets が付け替えない）。消すと、後のチケットは base をなくし、PR は GitHub が閉じて、
 * 次の sync の付け替えが向き先を変えられなくなる（ST-11）。片付けは done にした sync でしか行わないので、手で消すところまで案内する
 */
export function stackedBranchNotRetargetedWarning(
  id: string,
  branch: string,
  stacked: readonly StackedTicket[],
  byHand: string,
): string {
  return `${id}: work branch ${branch} and its worktree were not deleted, because the branch is still the base of ${stackedNames(stacked)} (work stacked on ${id} that this sync did not move to the base of ${id}): deleting it now would leave that work with no base, and GitHub closes a PR when the branch it targets is deleted. Run dg sync again to move that work; when it is still not moved (dg sync --help tells when nothing is retargeted), set its base with dg ticket update <id> --base <branch>. A later sync does not delete this branch, so delete it by hand after that: ${byHand}`;
}

/** 向き先を変えられず、前のチケットの作業ブランチを向いたままの PR と、その新しい向き先 */
export interface PrLeftOnBranch {
  pr: number;
  to: string;
}

/**
 * branch（done になった前のチケットの作業ブランチ）を向いたままの PR：付け替えたチケットのうち、前の base が branch で、
 * PR の向き先を変えられなかった（pr_retargeted が false）もの。1 件でもあれば、sync は branch をリモートから消さない：
 * PR が向いているブランチを消すと GitHub がその PR を閉じ、警告の「手で向き先を変える」が効かなくなる。
 * PR がない・PR を使わない形（null）と、変えられた（true）ものは数えない
 */
export function prsLeftOnBranch(
  branch: string,
  steps: readonly {
    retarget: Pick<BaseRetarget, "from" | "to" | "pr">;
    pr_retargeted: boolean | null;
  }[],
): PrLeftOnBranch[] {
  return steps.flatMap(({ retarget, pr_retargeted }) =>
    retarget.from === branch && pr_retargeted === false && retarget.pr !== undefined
      ? [{ pr: retarget.pr, to: retarget.to }]
      : [],
  );
}

/**
 * PR が向いたままなので、done になったチケット（id）のリモートの作業ブランチを消さなかったときの警告。
 * prs は向いたままの PR と、手で向き先を変えるコマンド（pr-base.ts の prBaseEditHow）。deleteHow は後で手で消すコマンド。
 * 次の sync は消し直さない（base の記録はもう書き換えてあり、付け替えは 1 回だけ）ので、手で消すところまで案内する
 */
export function remoteBranchKeptWarning(
  id: string,
  remoteBranch: string,
  prs: readonly { pr: number; how: string }[],
  deleteHow: string,
): string {
  const left = prs.map((p) => `PR #${p.pr}`).join(", ");
  const hows = prs.map((p) => p.how).join("; ");
  return `${id}: remote branch ${remoteBranch} was kept, because ${left} could not be pointed at the new base and still targets it (GitHub closes a PR when the branch it targets is deleted). First change the base of ${left} (${hows}), then delete the branch with ${deleteHow}`;
}
