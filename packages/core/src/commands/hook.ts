// harness のフックの出来事を Run の操作に写す（AG-1・AG-9・AG-10・RN-6〜RN-8、ADR-025）。入力の形は Adapter の hooks.parse が製品ごとに読み、
// ここは製品によらない出来事（HookEvent）だけを見る（AG-5）。フックはエージェントの作業を止めないよう、失敗は警告にして成功で返す。
//   - session_start：以後の Bash の環境に DEGUBOARD_ACTOR=agent・DEGUBOARD_SESSION・DEGUBOARD_TRANSCRIPT を export で書く
//     （届くのは親の Bash だけ。サブエージェントの claim・run start のセッションは Adapter の sessionFromEnv が補う）
//   - subagent_launched：頼んだ文の先頭の印（deguboard: ticket=<id> step=<step>）があれば、その Run を開いて記録の場所をサブエージェントの記録にする（RN-7）。
//     同じチケットで落ちたセッションに残った Run を先に interrupted で閉じる（見直しの起動は別のセッションの見直しの Run、
//     どの起動も別のセッションのサブエージェントの記録が古い Run。closeStaleRuns）。
//     前景の見直し役が動いている間に、その保留から sync・pr ready が見直しの記録（capture: none）を書いていたら、開かずにその記録を引き取る。
//     開いたままの前の手直しの Run は、ほかの Run を開くときと同じく openRun が区切りとして閉じる（引き取るときも同じ区切りで閉じる。RN-6）。
//     バックグラウンドの起動は、止まるまで動いている印（live）を付ける。印のある間は run finish が interrupted のほかで閉じない（RN-7）
//   - subagent_started：同じ記録の開いた Run（親への質問で止まっていたもの）を続きとして使い、止まって待っている印と書き終わり待ちの印を消し、動いている印を付ける
//   - subagent_stopped：記録の場所で Run を引き、記録の最初の文の印で照らしてから、step を終えた事実があれば記録の書き終わりを待って
//     記録の全体から数えて閉じる。事実がなければ閉じずに止まって待っている印を付ける。
//     前景のサブエージェントが Run のないうちに保留にした見直しの結果とやり直しの理由は、閉じる前の Run に結び付ける。
//     起動のフックが開いた Run がなければ何もしない（サブエージェントが自分で開いた Run は拾わない。理由は subagentStopped のコメント）
//   - session_end：このセッションのサブエージェントの Run のうち開いたままのものをすべて閉じる。親が自分で開いた Run は残す
//   - tool_requested：.git/deguboard/ への書き込みと、dg を経由しない gh pr ready・merge を粗く拒む（ストアを開かない。t554）。
//     記録と判定は pre-tool-use.ts にあり、2 つの入口（bin/dg.js と同梱の dg.mjs の入口 cli/src/bundle.ts）の速い経路（fast-hook.ts）も
//     同じものを呼ぶ（t768・t769）。ツールのたびに呼ばれるので、止まった Run の掃除はしない
//   - turn_stopped：データのリポジトリの dg の外の変更（SY-7）を確かめ、見つけたら止まらずに続けさせて伝える（続けさせた後の Stop では伝えない）。
//     ストアを開かず（t770）、config のリモートの名前だけを読む文脈で確かめる（storelessRemote）。Stop は応答のたびに呼ばれ、ストアを開くと遅いため。
//     記録と確かめは turn-stopped.ts にあり、2 つの入口の速い経路も同じものを呼ぶ（t786）。
//     dg の外の変更の検査は、ほかのイベントでは runCommand でも行わない（フックで作業を止めない。ownsOutsideCheck）
//   どのイベントでも、扱うイベントなら読む項目の有無と時刻を deguboard-local/hook-inputs/ に残す（t542。dg hooks check が読む）。
//   届いた出来事の種類と、フックの中で出た警告は deguboard-local/hook-sessions/ にセッションごとに残し、next・brief・hooks check が後で知らせる（t756）
//   どのフックでも、前のフックで書き終わりを待ちきれずに残した Run を閉じ、止まった Run の扱いが途中で失敗して残った Run の扱いを
//   やり直す（closeStoppedRuns。dg sync も同じ）。起動のフックは Run を開く前に、ほかのフックは自分の処理の後に行う

import { appendFile } from "node:fs/promises";
import { z } from "zod";
import {
  collectRunUsage,
  collectRunWaits,
  hookAgentNames,
  hooksOf,
  type HookEvent,
} from "../agents/index.js";
import { OperationError } from "../errors.js";
import { collectBranchFacts, reviewTip } from "../git/facts.js";
import { workHandlingOf } from "../model/promote.js";
import { prUnused } from "../model/review-mode.js";
import { withWrite } from "../git/write.js";
import { toIsoDateTime } from "../model/common.js";
import { ticketIdSchema, type TicketId } from "../model/id.js";
import {
  FINDING_CAUSES,
  FINDING_SEVERITIES,
  OPENED_STEPS,
  REVIEW_STEP,
  waitedSeconds,
  type Run,
  type RunResult,
  type RunReview,
} from "../model/run.js";
import type { Ticket } from "../model/ticket.js";
import {
  adoptPendingRounds,
  amendRunning,
  bindPendingRetryReasons,
  bindReviewIfNone,
  bindTranscript,
  dropPendingReview,
  finishRun,
  markStopFailed,
  moveReviewToPending,
  readPendingReview,
  readRunningRuns,
  readStopFailed,
  readTranscriptPaths,
} from "../run/record.js";
import { defineCommand, ok, type CommandContext } from "./define.js";
import { repoOfTicket } from "./ticket-base.js";
import { recordAroundHook } from "./hook-records.js";
import {
  pruneHookSessions,
  recordMarkedLaunch,
  subagentStopMissingWarning,
} from "./hook-sessions.js";
import { runToolRequested } from "./pre-tool-use.js";
import { runTurnStopped } from "./turn-stopped.js";
import { dropAdoptedRounds } from "./orphan-review.js";
import { adoptableReviewRecord } from "./orphan-review-judge.js";
import {
  closePreviousFixRunOrWarn,
  crashedSubagentRunAt,
  isSubagentTranscript,
  OPEN_AT_SESSION_END_ERROR,
  openRun,
  transcriptUnderRoot,
  usageContext,
} from "./run.js";
import { openedInOtherSession, STALE_SESSION_ERROR } from "./run-close-judge.js";
import { hookRunResult, reviewRunResult } from "./hook-run-judge.js";

/** 頼んだ文の先頭の印。最初の空でない行が `deguboard: ticket=<id> step=<step>` のとき */
export function parseMarker(prompt: string): { ticket: TicketId; step: string } | undefined {
  const first = prompt.split(/\r?\n/).find((l) => l.trim() !== "");
  const m = /^\s*deguboard:\s*ticket=(\S+)\s+step=(\S+)\s*$/.exec(first ?? "");
  if (!m) return undefined;
  const ticket = ticketIdSchema.safeParse(m[1]);
  return ticket.success ? { ticket: ticket.data, step: m[2]! } : undefined;
}

/** シェルの単一引用符で囲む */
const quote = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;

export interface HookView {
  event: string;
  /** 行ったこと（1 件 1 行） */
  done: string[];
  /** フックが標準出力に書く文（ツールの使用を拒むときの製品の形。Adapter の denyOutput が作る） */
  output?: string;
}

/** フックを持つエージェント名。省けば、フックを持つ Adapter が 1 つならそれ、なければ空 */
function hookAgentOf(agent: string | undefined): string {
  const names = hookAgentNames();
  return agent ?? (names.length === 1 ? names[0]! : "");
}

/** 入力の出来事の種類（扱わない入力・フックを持たない Adapter は undefined）。storeless の判定に使う */
function eventKindOf(
  input: {
    agent?: string | undefined;
    event: string;
    payload?: Record<string, unknown> | undefined;
  },
  env: Readonly<Record<string, string | undefined>>,
): HookEvent["kind"] | undefined {
  return hooksOf(hookAgentOf(input.agent))?.parse(input.event, input.payload ?? {}, env)?.kind;
}

export const hook = defineCommand({
  name: "hook",
  positionals: ["event"],
  group: "hook",
  summary:
    "Called by the harness hooks (dg hooks install writes them into the settings; people do not run it). Reads the hook input (JSON) from stdin with --payload -. At the start of a session, puts the actor, session ID, and record path into the environment. For a sub-agent whose prompt starts with the marker `deguboard: ticket=<id> step=<step>`, opens a Run when it starts " +
    "(if a Run for the same ticket and step is still open, it does not open one and warns. Before opening, it closes as interrupted the open Runs of the same ticket that are left over from a crashed session: for a review, a review Run from a different session; for any step, a Run of any step tied to the record of a sub-agent of a different session whose record has not been written for 30 minutes, closed at the time its record was last written so the time after the crash is not counted (a newer record is taken as a sub-agent still running in parallel, and a Run the parent opened itself, or one whose session is not known, is left open). A review result written to that Run after a foreground start is held and linked to the new Run. When a foreground reviewer returns and dg sync or dg pr ready has already written its held result as a review record (capture: none) in the same session after the start, it does not open a Run; it ties the transcript to that record, re-reads its usage, removes capture: none, and replaces its result with a result held after the record was written. In both cases, an earlier fix Run still open on the same ticket is closed at the start boundary, as run start does). When it stops, if the step was finished, it closes the Run (an implementation is finished when a PR exists, or, when config's review.mode is local, when the tip of the work branch has a commit at or after the Run's start: the remote tip when the code has a remote, otherwise the local tip; with review.mode local, a promote ticket's implementation is finished when its sub-agent stops, as it has nothing to commit; a review when its result is recorded; a fix when a push came after its start, or, when config's review.mode is local and the code has no remote, a commit on the local work branch. Otherwise it marks the Run as stopped and waiting, and resuming continues it. Only the Run that the marker opened is handled: in a session that dg hooks have reached an agent cannot open a Run itself, see dg run start --help). If handling a stopped sub-agent's Run fails midway (for example, a lock cannot be taken), the Run stays open and the next hook of the session (a launch does this before it opens a Run) or dg sync handles it again, and closes it at the time of the first failure. At the end of the session it closes the open Runs of that session's sub-agents. " +
    "Before a tool is used (PreToolUse), it rejects writes under .git/deguboard/ by writing tools, and Bash containing the word .git/deguboard (including read-only commands, and text inside quotes or comments), and points to dg's read and write commands instead " +
    "(writes that do not show the word are not seen; a miss is found as a change outside dg the next time dg runs, and at Stop). " +
    "It rejects gh pr ready and gh pr merge run outside dg (including the same operations through gh api) and points to dg pr ready and dg pr merge " +
    "(it does not read the PR argument. Without parsing the tokens, it stops if the rest, after removing dg pr ready, dg pr merge, and gh pr ready --undo, contains the words gh, pr, merge, or ready. " +
    "It does not hide text inside quotes, here-documents, or comments; it advises writing the body to a file and passing it with --body-file or git commit -F). " +
    "PreToolUse is called for every tool, so it decides only from the path and command string, without opening the store (tickets, Plans, Epics, Iterations, config), and does not check for changes outside dg. " +
    "When an agent finishes its response (Stop), it checks the data repository for changes outside dg (uncommitted changes, and commits with no dg mark) without opening the store, reading only the data remote's name from config; if it finds any, it keeps the agent going instead of stopping, and reports which files and how to restore or adopt them (dg adopt). A Stop after the agent was already kept going does not report them again. Other events do not stop work even when there are changes outside dg. " +
    "For each event it keeps, in deguboard-local/hook-inputs/, the presence of the input fields it reads and the time, as the latest one entry per event (no values are kept; dg hooks check reads it), and, in deguboard-local/hook-sessions/, the time a hook last reached each session and each kind of event that reached it (kept for 30 days; dg next, dg brief, and dg ticket claim --no-run warn when no hook has reached the calling session). " +
    "Other failures are turned into warnings and return success, so they do not stop work. The warnings are also kept per session in deguboard-local/hook-sessions/, and dg next, dg brief, and dg hooks check report the ones not reported yet (from any session on this machine). " +
    "When a Run was opened from the marker but no SubagentStop has reached the session (seen at a foreground launch or at the end of the session; background launches alone may still be running, so they are not judged), it adds a warning once per session",
  input: z.object({
    event: z
      .string()
      .min(1)
      .describe("Hook event name (the product's event name; written by dg hooks install)"),
    agent: z
      .string()
      .min(1)
      .optional()
      .describe(
        `Agent name with hooks (${hookAgentNames().join(", ")}). Can be omitted when exactly one Adapter has hooks`,
      ),
    payload: z
      .record(z.string(), z.unknown())
      .meta({ cliFile: "payload" })
      .optional()
      .describe("Hook input (JSON). On the CLI, read from stdin with --payload -"),
  }),
  write: true,
  needs: "store",
  // dg の外の変更は Stop でだけ確かめて伝える。ほかのイベントでフックが止まらないよう、runCommand では確かめない
  ownsOutsideCheck: true,
  // PreToolUse（tool_requested）はツールのたびに呼ばれるので、ストアを開かない文脈で動く（t554）。判定に使うのは repo の場所と入力だけ。
  // Stop（turn_stopped）も応答のたびに呼ばれるので、ストアを開かずに dg の外の変更を確かめる（t770）。読むのは config のリモートの名前だけ
  storeless: (input, env) => {
    const kind = eventKindOf(input, env);
    return kind === "tool_requested" || kind === "turn_stopped";
  },
  storelessRemote: (input, env) => eventKindOf(input, env) === "turn_stopped",
  async run(ctx, input) {
    const view: HookView = { event: input.event, done: [] };
    const agent = hookAgentOf(input.agent);
    const hooks = hooksOf(agent);
    if (!hooks) return ok(view, undefined, [`agent ${agent} has no hooks`]);
    const env = ctx.env ?? process.env;
    const payload = input.payload ?? {};
    const event = hooks.parse(input.event, payload, env);
    // PreToolUse は記録から判定までを、2 つの入口（bin/dg.js と同梱の dg.mjs）の速い経路と同じ関数で行う（t768。同じ出力と記録になる）
    if (event?.kind === "tool_requested") {
      const r = await runToolRequested({
        hooks,
        eventName: input.event,
        payload,
        event,
        repo: ctx.repo,
        now: () => ctx.now(),
      });
      return ok(
        { ...view, done: r.done, ...(r.output !== undefined ? { output: r.output } : {}) },
        undefined,
        r.warnings,
      );
    }
    // Stop も、2 つの入口の速い経路と同じ関数で行う（t786）。リモートの名前は storelessRemote の文脈が読んだもの。
    // 応答のたびに呼ばれるので、止まった Run の掃除（closeStoppedRuns）はしない
    if (event?.kind === "turn_stopped") {
      const r = await runTurnStopped({
        hooks,
        eventName: input.event,
        payload,
        event,
        repo: ctx.repo,
        now: () => ctx.now(),
      });
      return ok(
        { ...view, done: r.done, ...(r.output !== undefined ? { output: r.output } : {}) },
        undefined,
        r.warnings,
      );
    }
    // 記録の流れは PreToolUse と同じ recordAroundHook（hook-records.ts）。フックの入力の項目の有無をイベントごとの最新の 1 件に残し
    // （dg hooks check が読む。扱うイベントの名前だけを使う）、このセッションにフックが届いたことと届いた種類を残し
    // （next・brief・claim --no-run が、届いていないセッションを警告する。t697・t756）、警告をセッションごとに残す
    // （警告は標準エラーに出るだけで誰にも届かないので、next・brief・hooks check が後で知らせる。t756）。失敗で作業を止めない
    const warnings = await recordAroundHook({
      localDir: ctx.repo.localDir,
      eventName: input.event,
      ...(hooks.events.some((e) => e.event === input.event)
        ? { inputFields: () => hooks.inputFields(input.event, payload) }
        : {}),
      payload,
      event,
      at: toIsoDateTime(ctx.now()),
      body: async (event, warnings) => {
        if (event.kind === "session_start") {
          try {
            await pruneHookSessions(ctx.repo.localDir, ctx.now());
          } catch (e) {
            warnings.push(
              `Could not prune old hook session records (${e instanceof Error ? e.message : String(e)})`,
            );
          }
        }
        await handle(ctx, agent, event, view, warnings);
      },
    });
    return ok(view, undefined, warnings);
  },
});

async function handle(
  ctx: CommandContext,
  agent: string,
  event: Exclude<HookEvent, { kind: "tool_requested" | "turn_stopped" }>,
  view: HookView,
  warnings: string[],
): Promise<void> {
  const called = ctx.now();
  const calledAt = toIsoDateTime(called);
  switch (event.kind) {
    case "session_start":
      return sessionStart(event, view, warnings);
    case "subagent_launched":
      // 起動では、Run を開く前に掃除する。止まった Run の扱いが途中で失敗して開いたまま残った Run（同じチケットの前の見直しなど）を
      // 先に閉じないと、同じ step の起動が二重の起動として拒まれ、次の見直し役の結果がその Run に入って前の結果を置き換える。
      // 開く Run の開始は、掃除の前に取った時刻（called）から決める。掃除（書き終わりの待ち・gh と fetch・ロックの待ち）の後の時刻に
      // すると開始が実際の起動より後ろにずれ、前景の手直し役が起動の直後に置いた理由が、開始より前のものとして結び付かずに消える
      await closeStoppedRuns(ctx, warnings, view, {
        session: event.session,
        markedBefore: calledAt,
      });
      return subagentLaunched(ctx, agent, event, view, warnings, called);
    case "subagent_started":
      await subagentStarted(ctx, agent, event, view);
      break;
    case "subagent_stopped":
      await subagentStopped(ctx, agent, event, view, warnings);
      break;
    case "session_end":
      return sessionEnd(ctx, event, view, warnings);
  }
  // 記録の書き終わりを待ちきれずに残した Run と、止まった Run の扱いが途中で失敗して残った Run を、次のフックの機会に閉じる（RN-7）
  await closeStoppedRuns(ctx, warnings, view, { session: event.session, markedBefore: calledAt });
}

async function sessionStart(
  event: Extract<HookEvent, { kind: "session_start" }>,
  view: HookView,
  warnings: string[],
): Promise<void> {
  if (!event.envFile) {
    warnings.push(
      "No file to write the environment to was given, so the actor and session ID are not put in the environment",
    );
    return;
  }
  // export を付けないとシェルの変数になるだけで、dg に届かない
  const lines = [
    "export DEGUBOARD_ACTOR=agent",
    `export DEGUBOARD_SESSION=${quote(event.session)}`,
    ...(event.transcript ? [`export DEGUBOARD_TRANSCRIPT=${quote(event.transcript)}`] : []),
  ];
  await appendFile(event.envFile, `${lines.join("\n")}\n`);
  view.done.push(
    "Put the actor (agent), the session ID, and the transcript path into the environment of later Bash calls",
  );
}

async function subagentLaunched(
  ctx: CommandContext,
  agent: string,
  event: Extract<HookEvent, { kind: "subagent_launched" }>,
  view: HookView,
  warnings: string[],
  /** フックが呼ばれた時刻（Run を開く前の掃除より前に取ったもの） */
  now: Date,
): Promise<void> {
  const marker = parseMarker(event.prompt);
  // 印のないサブエージェント（調べものなど）は Run にしない
  if (!marker) return;
  const ticket = ctx.store.tickets.get(marker.ticket);
  if (!ticket) {
    warnings.push(`The marked ticket ${marker.ticket} was not found, so no Run was opened`);
    return;
  }
  if (event.transcript && !(await underRoot(ctx, agent, event.transcript, warnings))) return;
  // 前景の起動は終わってから返るので、かかった時間だけ開始を前にする。かかった時間が渡されなければ、サブエージェントの記録の
  // 最初の行（頼んだ文）の時刻を起動の時刻にする（今の時刻にすると、見直し役が古い Run に書いた結果を起動より前のものと見誤る）
  const startedAt = !event.finished
    ? undefined
    : event.durationMs !== null
      ? new Date(now.getTime() - event.durationMs)
      : event.transcript
        ? await hooksOf(agent)!.firstLineTime(event.transcript)
        : undefined;
  // 前景の見直し役が動いている間に、その結果（保留）を別のプロセスの sync・pr ready が見直しの記録にしていたら、開かずに引き取る（t701）
  if (
    marker.step === REVIEW_STEP &&
    event.finished &&
    event.transcript &&
    startedAt &&
    (await adoptReviewRecord(ctx, agent, event, ticket.data, startedAt, view, warnings))
  )
    return;
  // 同じチケットで別のセッションに残った Run は、そのセッションが落ちた残り。閉じてから開く（RN-6）。
  // 同じセッションの Run を重ねて開くのは二重の起動なので、閉じずに下の openRun が拒否する
  await closeStaleRuns(ctx, marker, event.session, startedAt ?? now, view, warnings);
  // 開いたままの前の手直しの Run は、openRun がこの起動の開始を区切りとして閉じてから開く（RN-6）
  let run: Run;
  try {
    const opened = await openRun(ctx, ticket.data, {
      step: marker.step,
      agent,
      model: event.model ?? undefined,
      session: event.session,
      transcript: event.transcript ?? undefined,
      // バックグラウンドの起動も、掃除の前の時刻を開始にする
      startedAt: startedAt ?? now,
      reopensFix: true,
    });
    run = opened.run;
    warnings.push(...opened.warnings);
    view.done.push(`Opened the ${run.step} Run ${run.id} for ${run.ticket}`);
  } catch (e) {
    if (!(e instanceof OperationError)) throw e;
    warnings.push(`Could not open the ${marker.step} Run of ${marker.ticket}: ${e.message}`);
    return;
  }
  // 印で開いた起動を残し、SubagentStop が届かないと言えれば警告する（t756）。書けなくても Run の扱いは止めない
  try {
    await recordMarkedLaunch(ctx.repo.localDir, event.session, toIsoDateTime(now), event.finished);
    const stopMissing = await subagentStopMissingWarning(ctx.repo.localDir, event.session, {
      foreground: event.finished,
    });
    if (stopMissing) warnings.push(stopMissing);
  } catch (e) {
    warnings.push(
      `Could not write the marked launch record (${e instanceof Error ? e.message : String(e)})`,
    );
  }
  if (!event.transcript) return;
  // 前景の起動はもう終わっている（終わりの出来事は先に来て、閉じる Run がなかった）ので、ここで閉じる
  if (event.finished) await stopSubagentRun(ctx, agent, run, event.transcript, view, warnings);
  // バックグラウンドの起動は、止まるまで動いている印を付ける。印のある間は run finish が閉じない（t638）
  else await bindTranscript(ctx.repo, run.id, event.transcript, true);
}

/** 原因ごとの数が同じか。どちらにもなければ同じ、片方にだけあれば違う（キーの並びによらないよう、原因の種類ごとに比べる） */
const sameCauses = (a: RunReview["causes"], b: RunReview["causes"]) =>
  a === undefined || b === undefined
    ? a === b
    : FINDING_SEVERITIES.every((s) => FINDING_CAUSES.every((c) => a[s][c] === b[s][c]));

/**
 * 見直しの結果が同じか（数と通ったか、原因ごとの数）。記録と同じ秒に置いた保留の結果が呼び直しかを見分ける。
 * 原因ごとの数も比べるのは、数が同じで原因だけを直した呼び直しを古い結果のまま残さないため
 */
const sameReview = (a: RunReview, b: RunReview | null) =>
  b !== null &&
  a.heavy === b.heavy &&
  a.light === b.light &&
  a.passed === b.passed &&
  sameCauses(a.causes, b.causes);

/**
 * 前景の見直し役が返ったとき、その結果から先に書かれた見直しの記録（capture: none）を引き取る（t701。どの記録かは adoptableReviewRecord）。
 * 新しい Run は開かず、記録に会話記録を結び付け、起動から今までの Run として agent・開始・終了・モデル・使用量・ツールの回数を書き直し、
 * capture: none を外す（閉じた Run を書き換える RN-4 の例外）。結果（review・result）は記録のまま。ただし記録より後に置いた保留の結果
 * （記録を書いた後の run review-result の呼び直し）があれば、review をそれに置き換える。
 * 開始を起動の時刻、終了を今にするのは、会話記録を数える範囲（サブエージェントの記録は終了まで）に見直し役の最後の応答を入れるため。
 * ID は結果を書いた時刻のままにする（保留の回と Git の記録が ID で結び付いている）。
 * 保留の結果と保留の回は記録と同じ見直しなので消すか記録に結び付ける（残すと次の見直しの Run に結び付き、同じ見直しを 2 回数える）。
 * 引き取る記録がなければ false（呼び出し側が今までどおり Run を開く）
 */
async function adoptReviewRecord(
  ctx: CommandContext,
  agent: string,
  event: Extract<HookEvent, { kind: "subagent_launched" }>,
  target: Ticket,
  launchedAt: Date,
  view: HookView,
  warnings: string[],
): Promise<boolean> {
  const ticket = target.id;
  const transcript = event.transcript!;
  const startedAt = toIsoDateTime(launchedAt);
  const record = adoptableReviewRecord(
    [...ctx.store.runs.values()].map((d) => d.data),
    ticket,
    event.session,
    startedAt,
  );
  if (!record) return false;
  // 引き取りは openRun を通らないので、openRun と同じく起動の時刻を区切りに開いたままの前の手直しの Run を閉じる（RN-6）
  await closePreviousFixRunOrWarn(
    ctx,
    target,
    { step: REVIEW_STEP, session: event.session, startedAt: launchedAt },
    warnings,
  );
  await bindTranscript(ctx.repo, record.id, transcript);
  // 記録を書いた後に見直し役が run review-result を呼び直した結果は、記録（結果のある閉じた Run）に書けずに保留になっている。
  // 記録より後に置いた保留は同じ見直し役の新しい結果なので、記録の結果をそれに置き換える（捨てると記録が古い結果のまま残る）
  // 保留は、記録に書き終えるまで消さない（下の書き込みの後で消す。途中で失敗しても新しい結果を失わない）
  const pending = await readPendingReview(ctx.repo, ticket, startedAt);
  // 時刻は秒の精度なので、記録の元の結果と同じ秒に呼び直した結果は時刻だけでは見分けられない。同じ秒なら内容が違うかで見分ける
  const newer =
    pending &&
    (pending.at > record.started_at ||
      (pending.at === record.started_at && !sameReview(pending.review, record.review)))
      ? pending.review
      : undefined;
  await dropAdoptedRounds(
    ctx,
    ticket,
    await adoptPendingRounds(ctx.repo, ticket, record.id, startedAt, {
      relink: newer !== undefined,
    }),
    warnings,
  );
  if (!(await waitSettled(agent, transcript)))
    warnings.push(
      `The last response in the record of Run ${record.id} was not written within ${hookTiming.settleMs} ms, so its usage may miss it (dg run refresh ${record.id} reads it again)`,
    );
  const now = ctx.now();
  const finishedAt = toIsoDateTime(now < launchedAt ? launchedAt : now);
  const adopted: Run = {
    ...record,
    agent,
    model: event.model ?? record.model,
    started_at: startedAt,
    finished_at: finishedAt,
  };
  const { others } = await usageContext(ctx, (await readRunningRuns(ctx.repo)).runs);
  const query = {
    run: adopted,
    finishedAt,
    env: ctx.env ?? process.env,
    topLevel: ctx.repo.topLevel,
    others,
    transcript,
  };
  const collected = await collectRunUsage(ctx.config, query);
  const waits = await collectRunWaits(ctx.config, query);
  const written = await withWrite(
    ctx,
    async () => {
      const doc = ctx.store.runs.get(record.id);
      if (doc?.data.capture !== "none")
        throw new OperationError(
          "REJECTED",
          `The review record ${record.id} was already taken over during the write`,
        );
      return (
        await ctx.store.update("run", record.id, {
          capture: undefined,
          agent,
          model: collected.model ?? adopted.model,
          started_at: startedAt,
          finished_at: finishedAt,
          // 渡されなかったキー（undefined）は重ねない。usage の中の未知のキーは残す（DT-2）
          usage: {
            ...(doc.raw["usage"] as Record<string, unknown>),
            ...Object.fromEntries(
              Object.entries(collected.usage).filter(([, v]) => v !== undefined),
            ),
          },
          tools: collected.tools ?? doc.data.tools,
          // 引き取った記録も、閉じる Run と同じく待ちを範囲で切って書く
          waited_seconds: waitedSeconds(waits.intervals, startedAt, finishedAt),
          check_seconds: waitedSeconds(collected.checks, startedAt, finishedAt),
          ...(newer ? { review: newer } : {}),
        })
      ).data;
    },
    { message: (run) => `Take over review record ${run.id}: ${run.ticket} review ${run.result}` },
  );
  warnings.push(
    ...[...collected.warnings, ...waits.warnings].map((w) => `Run ${record.id}: ${w}`),
    ...written.write.warnings,
  );
  if (pending) await dropPendingReview(ctx.repo, ticket, pending);
  view.done.push(
    `Took over the review record ${record.id} for ${ticket}, written from the held result while the reviewer was running, instead of opening a new Run`,
  );
  return true;
}

/**
 * 印の起動の前に、このマシンで開いたままの同じチケットの Run のうち、落ちたセッションの残りを interrupted で閉じる（RN-6）。残りとみなすのは次の 2 つ。
 *   - 見直しの起動では、別のセッションで開いた見直しの Run（記録の新しさによらない。見直しを別のセッションで並行して動かすことは想定しない）
 *   - どの step の起動でも、落ちたセッションに残ったサブエージェントの Run（crashedSubagentRunAt。step によらない。t765）。
 *     記録が新しい別のセッションの Run・親が自分で開いた Run は、並行して動いているかセッションをまたいで続くので閉じない
 * crashedSubagentRunAt が当てた Run は記録の最後の更新の時刻で閉じ、ほかの別のセッションの見直しの Run（記録が新しいか、ないもの）は今の時刻で閉じる。
 * 使用量はその Run の記録の場所から数える。前景の見直しの起動では見直し役が終わってからここに来るので、その間の run review-result は
 * 古い見直しの Run に書かれている。起動（launchedAt）より後に書かれた結果は古い Run から外して保留に移し、新しい Run を閉じるときに結び付ける。
 * 閉じられなければ警告して続ける（下の openRun が拒否して警告する）
 */
async function closeStaleRuns(
  ctx: CommandContext,
  marker: { ticket: TicketId; step: string },
  session: string,
  launchedAt: Date,
  view: HookView,
  warnings: string[],
): Promise<void> {
  const paths = await readTranscriptPaths(ctx.repo);
  for (const { data: stale } of (await readRunningRuns(ctx.repo)).runs) {
    if (stale.ticket !== marker.ticket || !openedInOtherSession(stale, session)) continue;
    const review = stale.step === REVIEW_STEP && marker.step === REVIEW_STEP;
    // 落ちた残りは記録の最後の更新の時刻で閉じる（落ちてから今の起動までの時間を Run の時間に入れない）
    const crashedAt = await crashedSubagentRunAt(stale, paths.get(stale.id), session, ctx.now());
    if (!review && crashedAt === undefined) continue;
    try {
      let run = stale;
      if (review && (await moveReviewToPending(ctx.repo, run.id, launchedAt))) {
        run = { ...run, review: null };
        view.done.push(
          `The review result for ${marker.ticket} was written by the current reviewer, so it was taken off Run ${run.id} and kept pending`,
        );
      }
      await closeSubagentRun(
        ctx,
        run,
        paths.get(run.id),
        { result: "interrupted", error: STALE_SESSION_ERROR, finishedAt: crashedAt },
        view,
        warnings,
      );
    } catch (e) {
      warnings.push(
        `Could not close Run ${stale.id}, which is still open in another session (${stale.session}) (${e instanceof Error ? e.message : String(e)})`,
      );
    }
  }
}

/** パスが agent の会話記録の置き場所の下か。外なら警告して false（HTTP・MCP から hook を呼んでも任意のファイルを読ませない） */
async function underRoot(
  ctx: CommandContext,
  agent: string,
  transcript: string,
  warnings: string[],
): Promise<boolean> {
  if (await transcriptUnderRoot(agent, transcript, ctx.env ?? process.env)) return true;
  warnings.push(
    `The record path is not under the place where ${agent} keeps conversation records, so it is not used`,
  );
  return false;
}

/**
 * サブエージェントが止まった。起動のフックが開いた Run（記録の場所がこのサブエージェントの記録）だけを扱う。
 * 印のないサブエージェントと、前景の起動（Run は後から来る起動のフックが開いて閉じる）には Run がないので何もしない。
 * サブエージェントが自分で開いた Run の受け皿は持たない（t1303）：フックが届くセッションでは agent の claim は Run を開かず、
 * agent の run start は拒まれる（run-open-judge.ts）。残るのは、サブエージェントが --actor agent を付けずに（人として）run start を
 * 呼ぶ経路と、agent を環境から判定できない経路だけで、どちらも手順の外なので拾わない。その Run は親が開いた Run と同じに扱われ、
 * 記録の場所は結び付かず、止まって待っている印も付かない
 */
async function subagentStopped(
  ctx: CommandContext,
  agent: string,
  event: Extract<HookEvent, { kind: "subagent_stopped" }>,
  view: HookView,
  warnings: string[],
): Promise<void> {
  const transcript = event.transcript;
  if (!transcript) {
    warnings.push(`No record path was given for subagent ${event.agentId}`);
    return;
  }
  if (!(await underRoot(ctx, agent, transcript, warnings))) return;
  const paths = await readTranscriptPaths(ctx.repo);
  const running = (await readRunningRuns(ctx.repo)).runs;
  // 起動のフックが開いた Run は、記録の場所がこのサブエージェントの記録のもの
  const opened = running.find(
    (r) =>
      r.data.agent === agent && paths.get(r.id) === transcript && r.data.session === event.session,
  );
  if (!opened) return;
  await stopSubagentRun(ctx, agent, opened.data, transcript, view, warnings);
}

/** 記録の書き終わりを待つ間隔と上限（ミリ秒）。テストが短くする */
export const hookTiming: {
  settleMs: number;
  pollMs: number;
  /** 書き終わっていないと確かめて待つたびに、待つ前に呼ぶ（テストが、時刻に頼らず待ちに入ってから記録を書き足すため） */
  onWait?: (() => Promise<void>) | undefined;
  /** 待ちきれなかった直後に呼ぶ（テストが、その後の掃除の前に記録を書き足すため） */
  onGiveUp?: (() => Promise<void>) | undefined;
} = { settleMs: 3000, pollMs: 100 };

/**
 * サブエージェントが止まったときの Run の扱い（RN-7）。記録の最初の文の印で照らしてチケットと step を直し、記録の場所を
 * サブエージェントの記録にする。step を終えた事実（resultOf が success）があり、記録が書き終わっていれば閉じる。
 * 事実がなければ（親への質問で止まったなど）閉じずに止まって待っている印（waiting_since）を付ける。記録が書き終わらなければ
 * 書き終わり待ちの印（settling_since）を付けて残し、次のフック・sync・SessionEnd が閉じる（closeStoppedRuns）。settle が false なら書き終わりを待たない。
 *
 * 途中で失敗したら（保留を結び付ける回か Run のロック・閉じる書き込みのロックを取れないなど）、失敗の印を残して失敗を返す
 * （markStopFailed。t1593）。Run は開いたまま残り、次のフックか dg sync がこの扱いをやり直す（closeStoppedRuns）。印を残すのは、
 * 残った Run を次のフックが拾えるようにするため：拾わないと、結果のない見直しの Run が開いたまま残り、手直しを挟んだ次の見直し役の
 * 結果がその Run に入って、前の見直しの保留の結果を置き換える（2 回の見直しが 1 回になる）。
 * 印を別に持ち、「動いている印（live）も待ちの印もない開いた Run」を失敗の残りとはみなさない。その形は、この扱いの最中
 * （事実を読む gh・fetch と書き終わりの待ちで数秒かかる）と、起動のフックが Run を開いてから live を書くまでの間にもあり、並んで動く
 * 別のサブエージェントのフックがそれを拾うと、動いている Run に待ちの印を付けたり、書き終わりを待たずに閉じたりする。
 * フックのプロセスごと落ちたとき（印を残せない）は拾えず、今までどおりセッションの終わりが閉じる。
 * やり直しは、初めに失敗した時刻（failedAt）で閉じる。次のフックは手直しの後に来ることがあり、その時刻で閉じると、
 * 見直しの Run が後の手直しより後に終わったことになる
 */
async function stopSubagentRun(
  ctx: CommandContext,
  agent: string,
  opened: Run,
  transcript: string,
  view: HookView,
  warnings: string[],
  settle = true,
): Promise<void> {
  // 下の bindTranscript が印を消すので、先に読む
  const failedAt = await readStopFailed(ctx.repo, opened.id);
  try {
    await stopSubagentRunOnce(ctx, agent, opened, transcript, view, warnings, settle, failedAt);
  } catch (e) {
    // 印を残せなくても、もとの失敗を返す
    await markStopFailed(
      ctx.repo,
      opened.id,
      transcript,
      failedAt ?? toIsoDateTime(ctx.now()),
    ).catch(() => undefined);
    throw e;
  }
}

/** stopSubagentRun の 1 回分。failedAt は前の回が失敗した時刻（やり直しのとき） */
async function stopSubagentRunOnce(
  ctx: CommandContext,
  agent: string,
  opened: Run,
  transcript: string,
  view: HookView,
  warnings: string[],
  settle: boolean,
  failedAt: string | undefined,
): Promise<void> {
  const prompt = await hooksOf(agent)!.firstPrompt(transcript);
  const marker = prompt ? parseMarker(prompt) : undefined;
  let run = opened;
  if (marker && (marker.ticket !== run.ticket || marker.step !== run.step)) {
    // 並べて起動して取り違えた。記録の最初の文が正しい
    run = await amendRunning(ctx.repo, run.id, marker);
    warnings.push(
      `Corrected Run ${run.id} to ${marker.ticket} ${marker.step} to match the marker in its record`,
    );
  }
  await bindTranscript(ctx.repo, run.id, transcript);
  const ticket = ctx.store.tickets.get(run.ticket)?.data;
  run = await bindPending(ctx, run, ticket, view, warnings);
  const decided = await resultOf(ctx, run, ticket);
  if (decided.result !== "success") {
    // 書き終わり待ちで呼び直したときに事実が取れなかった（gh・fetch の一時的な失敗など）なら、書き終わり待ちをやめて答え待ちにする。
    // 両方の印を残すと、掃除がフックのたびに事実を取り直し続ける
    if (run.settling_since !== null)
      run = await amendRunning(ctx.repo, run.id, { settling_since: null });
    await markWaiting(ctx, run, view);
    return;
  }
  if (settle && !(await waitSettled(agent, transcript))) {
    await hookTiming.onGiveUp?.();
    if (run.settling_since === null)
      await amendRunning(ctx.repo, run.id, { settling_since: toIsoDateTime(ctx.now()) });
    warnings.push(
      `The last response in the record of Run ${run.id} was not written within ${hookTiming.settleMs} ms, so it is not closed yet (it is closed at the next hook, dg sync, or the end of the session)`,
    );
    return;
  }
  await closeSubagentRun(
    ctx,
    run,
    transcript,
    failedAt === undefined ? decided : { ...decided, finishedAt: failedAt },
    view,
    warnings,
  );
}

/**
 * 前景のサブエージェントが Run のないうちに保留にしたものを、閉じる前の Run に結び付ける。見直しは結果（RN-9）、
 * 手直しはやり直しの理由（RN-8）。どちらもその Run の開始より後に置いたものだけ
 */
async function bindPending(
  ctx: CommandContext,
  run: Run,
  ticket: Ticket | undefined,
  view: HookView,
  warnings: string[],
): Promise<Run> {
  if (run.step === REVIEW_STEP) {
    // 保留の結果は、Run に書き終えてから消す。先に消すと、回か Run のロックを取れずに終わったとき結果がどこにも残らない。
    // 残った保留は、次にここを通る処理が書く（失敗の印を見た次のフック・dg sync のやり直しか、セッションの終わり）。書いた後、消す前に止まったやり直しは、
    // Run に結果があるので下の分岐で書かずに消すだけになり、まとめ終えた回ももう動かない（二重に記録しない）
    const pending = await readPendingReview(ctx.repo, run.ticket, run.started_at);
    await dropAdoptedRounds(
      ctx,
      run.ticket,
      await adoptPendingRounds(ctx.repo, run.ticket, run.id, run.started_at),
      warnings,
    );
    if (!pending) return run;
    // Run に結果があれば、保留の結果は同じ見直しの重なりなので消す（Run の結果を残す。t638）。
    // 渡された Run に結果がなくても、読んだ後に run review-result が書いていることがあるので、書く側がロックの中で確かめ直す
    let bound = run;
    if (run.review === null) {
      const tied = await bindReviewIfNone(ctx.repo, run.id, pending.review);
      bound = tied.run;
      if (tied.added)
        view.done.push(`Tied the pending review result for ${run.ticket} to Run ${run.id}`);
    }
    await dropPendingReview(ctx.repo, run.ticket, pending);
    return bound;
  }
  if (ticket && run.step === OPENED_STEPS.reclaim) {
    // 読む・Run に書く・消すの順と、やり直しで二重に書かない見分け方は bindPendingRetryReasons。ここで失敗して開いたまま残した Run を
    // 次の Run の開始か照合が先に閉じるときは、閉じる側（run.ts の closeOpenedRun）が同じ関数で結び付ける
    const bound = await bindPendingRetryReasons(ctx.repo, run.id, run.ticket, run.started_at);
    if (!bound) return run;
    if (bound.added > 0)
      view.done.push(`Tied the pending retry reasons for ${run.ticket} to Run ${run.id}`);
    return bound.run;
  }
  return run;
}

/** 止まって待っている印を付ける（付いていれば今のまま） */
async function markWaiting(ctx: CommandContext, run: Run, view: HookView): Promise<void> {
  if (run.waiting_since !== null) return;
  await amendRunning(ctx.repo, run.id, { waiting_since: toIsoDateTime(ctx.now()) });
  view.done.push(
    `The ${run.step} Run ${run.id} for ${run.ticket} has stopped and is waiting (not closed)`,
  );
}

/**
 * 記録の最後の api-request の後に使用量付きの応答が出るまで待つ。上限を過ぎたら false。
 * 待つのは最後の応答の使用量（多くは最も大きい）を欠かさないため。上限を置くのは、フックでエージェントの作業を止めないため
 */
async function waitSettled(agent: string, transcript: string): Promise<boolean> {
  const hooks = hooksOf(agent)!;
  const until = Date.now() + hookTiming.settleMs;
  for (;;) {
    if (await hooks.transcriptSettled(transcript)) return true;
    if (Date.now() >= until) return false;
    await hookTiming.onWait?.();
    await new Promise((r) => setTimeout(r, hookTiming.pollMs));
  }
}

/**
 * サブエージェントの Run を、記録の全体から数えて閉じる。見直しの成否はロックの中で読み直した記録で決める。
 * decided.finishedAt を渡せばその時刻で閉じ（落ちた残りの記録の最後の更新の時刻）、使用量と待ちもその時刻までを数える。なければ今の時刻
 */
async function closeSubagentRun(
  ctx: CommandContext,
  run: Run,
  transcript: string | undefined,
  decided: { result: RunResult; error?: string; finishedAt?: string | undefined },
  view: HookView,
  warnings: string[],
): Promise<void> {
  const { others } = await usageContext(ctx, (await readRunningRuns(ctx.repo)).runs);
  const now = ctx.now();
  const query = {
    run,
    finishedAt: decided.finishedAt ?? toIsoDateTime(now),
    env: ctx.env ?? process.env,
    topLevel: ctx.repo.topLevel,
    others,
    transcript,
  };
  const collected = await collectRunUsage(ctx.config, query);
  // 待ちは会話記録から数える。止まって待っている印（waiting_since）はフックの処理の時刻なので使わない
  const waits = await collectRunWaits(ctx.config, query);
  const closed = await finishRun(ctx, run.id, {
    result: decided.result,
    error: decided.error,
    // 見直しの成否は、閉じる直前にロックの中で読み直した記録の結果で決める（数えている間に書かれた結果を落とさない）
    decide:
      run.step === REVIEW_STEP && decided.result !== "interrupted"
        ? (r: Run) => reviewRunResult(r.review !== null)
        : undefined,
    model: collected.model ?? undefined,
    usage: collected.usage,
    tools: collected.tools,
    waits: waits.intervals,
    checks: collected.checks,
    finishedAt: decided.finishedAt,
    now,
  });
  warnings.push(
    ...[...collected.warnings, ...waits.warnings].map((w) => `Run ${run.id}: ${w}`),
    ...closed.write.warnings,
  );
  view.done.push(
    `Closed the ${run.step} Run ${run.id} for ${run.ticket} with ${closed.run.result}`,
  );
}

/**
 * 書き終わり待ちの印（settling_since）の付いたサブエージェントの Run のうち、記録が書き終わったものを閉じる（RN-7）。
 * 止まった Run の扱いが途中で失敗した印（markStopFailed）の付いた Run も同じに扱い、扱いをやり直す（保留の結び付けから。t1593）。
 * 失敗の印の Run は、記録が書き終わっていなくても次の機会に回さない：失敗から書き終わりを待つ上限（hookTiming.settleMs）までは
 * ここで待ち、書き終わらなくても閉じる（開いたまま残すと、次の見直し役の run review-result が拒まれる。run.ts の runReviewResult）。
 * フックのたびと dg sync が呼ぶ。止まって待っている印（質問への答え待ち）だけの Run は、再開で続くので閉じない。
 * session を渡せばそのセッションの Run だけ、markedBefore を渡せばその時刻より前に印を付けたものだけ（今のフックで残した Run を、
 * 同じフックの中で閉じない）。reviewSession を渡せば、書き終わり待ちの見直しの Run のうちそのセッションと別のセッションのものを閉じない（dg sync。
 * 落ちたセッションの見直しの Run には、前景で動いている今回の見直し役が結果を書いているかもしれない。次の見直しの起動が振り分けて閉じる）。
 * 失敗の印の見直しの Run は、別のセッションのものも閉じる：その Run には run review-result が書けない（拒んで dg sync を案内する）ので
 * 今回の結果は入っておらず、ここで閉じないと、前景の見直し役（起動のフックは返った後にしか来ない）の拒否を解く手がない
 */
export async function closeStoppedRuns(
  ctx: CommandContext,
  warnings: string[],
  view: HookView = { event: "", done: [] },
  only: {
    session?: string | undefined;
    markedBefore?: string | undefined;
    reviewSession?: string | undefined;
  } = {},
): Promise<void> {
  const { session, markedBefore, reviewSession } = only;
  const paths = await readTranscriptPaths(ctx.repo);
  for (const { data: run } of (await readRunningRuns(ctx.repo)).runs) {
    const transcript = paths.get(run.id);
    if (!isSubagentTranscript(transcript) || !hooksOf(run.agent)) continue;
    const failedAt = await readStopFailed(ctx.repo, run.id);
    const markedAt = failedAt ?? run.settling_since;
    if (markedAt === null) continue;
    if (session !== undefined && run.session !== session) continue;
    if (markedBefore !== undefined && markedAt >= markedBefore) continue;
    if (
      failedAt === undefined &&
      run.step === REVIEW_STEP &&
      openedInOtherSession(run, reviewSession)
    )
      continue;
    if (failedAt === undefined) {
      // まだ書き終わっていない記録は、待たずに次の機会に回す
      if (!(await hooksOf(run.agent)!.transcriptSettled(transcript))) continue;
    } else if (ctx.now().getTime() - new Date(failedAt).getTime() < hookTiming.settleMs) {
      // 失敗の印の Run は次の機会に回さない。失敗から上限までは書き終わりを待ち、書き終わらなくても閉じる
      await waitSettled(run.agent, transcript);
    }
    try {
      await stopSubagentRun(ctx, run.agent, run, transcript, view, warnings, false);
    } catch (e) {
      warnings.push(
        failedAt !== undefined
          ? `Could not finish handling Run ${run.id}, whose handling after its subagent stopped had failed (${e instanceof Error ? e.message : String(e)})`
          : `Could not close Run ${run.id}, which was waiting for its writing to finish (${e instanceof Error ? e.message : String(e)})`,
      );
    }
  }
}

/** サブエージェントがもう一度始まった（親の SendMessage で続きを頼まれた）。同じ記録の開いた Run を続きとして使い、印を消す */
async function subagentStarted(
  ctx: CommandContext,
  agent: string,
  event: Extract<HookEvent, { kind: "subagent_started" }>,
  view: HookView,
): Promise<void> {
  if (!event.transcript) return;
  const paths = await readTranscriptPaths(ctx.repo);
  const run = (await readRunningRuns(ctx.repo)).runs.find(
    (r) =>
      r.data.agent === agent &&
      paths.get(r.id) === event.transcript &&
      r.data.session === event.session,
  )?.data;
  // 初めての起動（Run は起動の呼び出しが返ってから開く）と、印のない Run は何もしない。
  // 止まった Run の扱いが失敗した印だけの Run も続きとして使う（印は下の bindTranscript が消し、次に止まったときに扱い直す）
  if (
    !run ||
    (run.waiting_since === null &&
      run.settling_since === null &&
      (await readStopFailed(ctx.repo, run.id)) === undefined)
  )
    return;
  await amendRunning(ctx.repo, run.id, { waiting_since: null });
  // 続きの作業があるので、書き終わり待ちもやめる（次の Stop がもう一度決める）
  if (run.settling_since !== null) await amendRunning(ctx.repo, run.id, { settling_since: null });
  // 次に止まるまで動いている（run finish が閉じない。t638）
  await bindTranscript(ctx.repo, run.id, event.transcript, true);
  view.done.push(
    `Uses the ${run.step} Run ${run.id} for ${run.ticket} as the continuation (removed the mark)`,
  );
}

/**
 * フックが閉じる Run の結果（RN-7）。工程ごとに要る事実だけを読み、決めるのは hook-run-judge.ts の hookRunResult
 */
async function resultOf(
  ctx: CommandContext,
  run: Run,
  ticket: Ticket | undefined,
): Promise<{ result: RunResult; error?: string }> {
  if (!ticket) return { result: "success" };
  const local = prUnused(ctx.repo);
  const implement = run.step === OPENED_STEPS.claim;
  // 先端を見るのは local の形の実装と手直し。見直しの新しさと同じ先端（コードのリモートがあればリモートの先端、なければローカルの先端）
  const promote = workHandlingOf(ticket).promote !== undefined;
  const needTip =
    ((implement && local && !promote) || run.step === OPENED_STEPS.reclaim) && ticket.branch;
  return hookRunResult({
    promote,
    step: run.step,
    local,
    codeRemote: ctx.repo.codeRemote !== null,
    startedAt: run.started_at,
    hasPr: implement && !local && (await hasPrOf(ctx, ticket)),
    tipAt: needTip
      ? (await reviewTip(ctx.repo, ticket.branch!, { fetch: true }).catch(() => undefined))?.at
      : undefined,
    reviewRecorded: run.review !== null,
  });
}

/** PR を使う形で、チケットの PR があるか。記録がなければ作業ブランチの PR を gh で読む（読めなければない） */
async function hasPrOf(ctx: CommandContext, ticket: Ticket): Promise<boolean> {
  if (ticket.pr !== undefined) return true;
  if (!ticket.branch) return false;
  const facts = await collectBranchFacts(repoOfTicket(ctx, ticket), ticket.branch, {
    needPr: true,
    status: ticket.status,
    since: ticket.branch_at,
  }).catch(() => undefined);
  return facts?.pr !== undefined;
}

/**
 * セッションの終わり（RN-7）。このセッションのサブエージェントの Run（記録の場所がサブエージェントの記録のもの）のうち開いたままのものを閉じる。
 * step を終えた事実があれば成功で閉じ、なければ見直し・手直しなどは interrupted、実装は PR（PR を使わない形は開始より後のコミット）がないので failure。親が自分で進める Run は残す。
 * 止まった Run の扱いが失敗した印の残った Run を成功で閉じるときは、ほかのやり直しと同じく、初めに失敗した時刻で閉じる
 */
async function sessionEnd(
  ctx: CommandContext,
  event: Extract<HookEvent, { kind: "session_end" }>,
  view: HookView,
  warnings: string[],
): Promise<void> {
  // 印で開いた起動があるのに SubagentStop が一度も届かなかったセッションは、終わりで警告を残す（次のセッションの next などが知らせる。t756）
  const stopMissing = await subagentStopMissingWarning(ctx.repo.localDir, event.session, {
    ending: true,
  }).catch(() => undefined);
  if (stopMissing) warnings.push(stopMissing);
  const paths = await readTranscriptPaths(ctx.repo);
  for (const { data: run } of (await readRunningRuns(ctx.repo)).runs) {
    const transcript = paths.get(run.id);
    if (run.session !== event.session || !isSubagentTranscript(transcript) || !hooksOf(run.agent))
      continue;
    try {
      const ticket = ctx.store.tickets.get(run.ticket)?.data;
      const failedAt = await readStopFailed(ctx.repo, run.id);
      const current = await bindPending(ctx, run, ticket, view, warnings);
      const decided = await resultOf(ctx, current, ticket);
      const claimStep = ticket ? OPENED_STEPS.claim : undefined;
      const closing =
        decided.result === "success"
          ? { ...decided, finishedAt: failedAt }
          : run.step === claimStep
            ? decided
            : { result: "interrupted" as const, error: OPEN_AT_SESSION_END_ERROR };
      await closeSubagentRun(ctx, current, transcript!, closing, view, warnings);
    } catch (e) {
      warnings.push(
        `Could not close Run ${run.id} at the end of the session (${e instanceof Error ? e.message : String(e)})`,
      );
    }
  }
}

export const hookCommands = [hook];
