// エージェントへの依頼文（ADR-027）。対象・頼むこと・指示・形式から、エージェントに貼る文を返す。読み取りだけで、データは書き換えない。
// 候補と文の組み立ては純粋な関数（askCandidates・buildAsk）に置き、ask コマンドは store から対象を引いて渡すだけ。
// web は core を実行時に取り込めないので、画面も CLI・HTTP・Webview と同じくこのコマンドを呼ぶ

import { access } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { agentSkillDirs } from "../agents/index.js";
import { UsageError } from "../errors.js";
import { isFinishedSet, isTerminal, STATUSES, type Status } from "../model/common.js";
import { configFields } from "../model/config.js";
import { idKindOf, parseId } from "../model/id.js";
import { peekRunningRuns } from "../run/record.js";
import type { Store } from "../storage/store.js";
import { judgeDecisions } from "../workflow/conditions.js";
import {
  commandsRejectedForAgent,
  DEFAULT_WORKFLOW,
  operationPolicy,
  workflowSections,
  type ResolvedWorkflow,
} from "../workflow/resolve.js";
import { defineCommand, ok } from "./define.js";
import { ticketsInIteration } from "./helpers.js";
import { WEBVIEW_CONTRACT } from "./client.js";

/**
 * 頼む場所（画面の行・見出しの種類。WEBVIEW_CONTRACT.askSections の名前）。場所によって候補が変わる。
 * 今は historyRow（履歴のタブの行・見出し）からだけ、閉じた Iteration に振り返るを候補に足す。細部はテストが正本。
 * configRow（設定画面の項目の行）は候補を変えない（その行の候補は、渡した設定の項目（AskConfigItem）が決める）
 */
const ASK_PLACES = WEBVIEW_CONTRACT.askSections;
export type AskPlace = (typeof ASK_PLACES)[number];

/** 頼むこと。どの対象で候補に出るかは askCandidates が決める */
export const ASK_ACTIONS = [
  "create",
  "create_iteration",
  "create_epic",
  "split",
  "remove",
  "change",
  "discuss",
  "assign",
  "plan",
  "approve",
  "work",
  "resume",
  "all",
  "done",
  "inspect",
  "release",
  "close",
  "reopen",
  "abandon",
  "undo_done",
  "status",
  "explain",
  "retro",
  "config",
  "free",
] as const;
export type AskAction = (typeof ASK_ACTIONS)[number];

const ASK_FORMATS = ["skill", "text"] as const;
export type AskFormat = (typeof ASK_FORMATS)[number];

export type PlanState = "pending_approval" | "approved" | "closed";

/** 依頼文の対象。本文は持たない（エージェントが dg で読む） */
export type AskSubject =
  | {
      kind: "ticket";
      id: string;
      title: string;
      status: string;
      iteration: string | null;
      /** 入っている Iteration の status（planned・active・closed）。Iteration がなければ null */
      iteration_status: string | null;
      /** 入っている Epic。なければ null */
      epic: string | null;
      /** 依存先がすべて done か abandoned か（WF-2） */
      deps_done: boolean;
      /** このマシンで実行中の Run があるか */
      running: boolean;
      /** 今の Status からの動きのうち、Workflow がエージェントに拒む行き先（権限の値が human_only。WF-1）。省けば拒む行き先なし */
      agent_denied?: string[];
    }
  | {
      kind: "iteration";
      id: string;
      title: string;
      status: string;
      /** 中のチケットが 1 件以上あり、すべて done か abandoned か */
      complete: boolean;
    }
  | { kind: "epic"; id: string; title: string; status: string }
  | {
      kind: "plan";
      id: string;
      status: PlanState;
      tickets: string[];
      /** チケットが 1 件以上あり、すべて done か abandoned か */
      complete: boolean;
    };

export type AskTarget = AskSubject & {
  /** 対象の ID とタイトル（と Status・Iteration）の 1 行。定型の文の言語で組み、画面の札のツールチップにそのまま出す。依頼文には入れない */
  line: string;
  /** 画面の札の小さな添え字。チケット・Iteration・Epic は Status、Plan は承認の状態の英語の表示名（Awaiting approval・Approved・Closed。画面が訳す） */
  sub: string;
};

/**
 * 設定画面の行から頼むときの設定の項目（ask の key）。対象の種類（チケット・Iteration・Epic・Plan）ではなく、対象なしの依頼に添える。
 * field は config.yaml の葉の項目（commit.mode）で、/dgconfig にキーを渡す。
 * perspective は振り返りの観点（retro.perspectives.<id>）で、/dgretro に観点の ID を渡す（観点は config set で書けず、dg retro が書くため）。
 * workflow は workflow.yaml の項目（workflow.flow）かその下の値（workflow.flow.assign）で、/dgconfig にキーを渡す
 * （設定画面の Workflow のタブは読むだけで、変更は Skill が人の承認を得て dg workflow set で書く）
 */
export type AskConfigItem =
  | { kind: "field"; key: string }
  | { kind: "perspective"; key: string; id: string }
  | { kind: "workflow"; key: string };

/** 振り返りの観点の key の頭。後ろに観点の ID を付ける（retro.perspectives.spec） */
export const ASK_PERSPECTIVE_KEY = "retro.perspectives.";

/** workflow.yaml の項目と値の key の頭。後ろに dg workflow show の sections の節か行の key を付ける（workflow.flow.assign） */
export const ASK_WORKFLOW_KEY = "workflow.";

/** key に受ける workflow.yaml の節と行（dg workflow show の sections の key。頭の workflow. は付けない） */
export function askWorkflowKeys(wf: ResolvedWorkflow): string[] {
  return workflowSections(wf).flatMap((s) => [s.key, ...s.rows.map((r) => r.key)]);
}

/**
 * key を確かめて設定の項目にする。スキーマの葉の項目（configFields）か、今の config にある振り返りの観点（perspectives はその ID）か、
 * 今の Workflow の節か行（workflowKeys。askWorkflowKeys）でなければ使い方の誤り。
 * config のまとまり（models など）は受けない（設定画面の行は葉の項目と観点と、Workflow の節と行だけ）
 */
export function askConfigItem(
  key: string,
  perspectives: readonly string[],
  workflowKeys: readonly string[],
): AskConfigItem {
  const name = key.trim();
  if (configFields().some((f) => f.key === name)) return { kind: "field", key: name };
  if (name.startsWith(ASK_WORKFLOW_KEY)) {
    if (workflowKeys.includes(name.slice(ASK_WORKFLOW_KEY.length)))
      return { kind: "workflow", key: name };
    throw new UsageError(
      `${name} is not an item of workflow.yaml`,
      `Pass ${ASK_WORKFLOW_KEY}<key>, with the key of a section or a row of sections in dg workflow show (such as ${ASK_WORKFLOW_KEY}flow or ${ASK_WORKFLOW_KEY}flow.assign)`,
    );
  }
  if (name.startsWith(ASK_PERSPECTIVE_KEY)) {
    const id = name.slice(ASK_PERSPECTIVE_KEY.length);
    if (perspectives.includes(id)) return { kind: "perspective", key: name, id };
    throw new UsageError(
      `${name} is not a perspective of the retrospective`,
      `Perspectives: ${perspectives.map((p) => `${ASK_PERSPECTIVE_KEY}${p}`).join(", ")}`,
    );
  }
  throw new UsageError(
    `${name} is not a settings item`,
    `Pass a key of dg config show --fields (such as commit.mode), a perspective of the retrospective as ${ASK_PERSPECTIVE_KEY}<id>, or an item of workflow.yaml as ${ASK_WORKFLOW_KEY}<key>`,
  );
}

export interface AskCandidate {
  action: AskAction;
  /** 候補の名前。dg の出力なので英語で返し、画面は表示言語に訳す（理由は web の l10n-core.ts の先頭のコメント） */
  label: string;
  /** 1 行目の Skill（`/dgdone`）。Skill を使わない頼むことは null */
  skill: string | null;
  /** その Skill が何をするかの 1 文（SKILL_SUMMARY）。Skill を使わない頼むことは null。札とボタンのツールチップに出す。依頼文（text）には入れない（UI-15） */
  skill_summary: string | null;
  /** 先頭の候補だけ true */
  recommended: boolean;
  /** 札の下に出す、この頼むことで何が起きるかの 1 文。対象があれば ID から始まり、Status を変えるものは行き先を含む。依頼文（text）には入れない（UI-15）。
   *  依頼文は agent が読む指示、この文は人が札の下で読む説明で言い回しが違うので、依頼文から組まずに別々に組む */
  meaning: string;
}

export interface AskView {
  targets: AskTarget[];
  /** 設定の項目から頼んだときの key（commit.mode、retro.perspectives.spec）。そうでなければ null。画面は札に出す */
  key: string | null;
  /** 対象の種類と状態（設定の項目から頼むときはその項目）から決めた候補。先頭がおすすめ */
  candidates: AskCandidate[];
  action: AskAction;
  label: string;
  skill: string | null;
  format: AskFormat;
  /** prompt はエージェントに貼る依頼文、command は人が打つ dg のコマンド（操作が 1 つに決まる頼むことで、Workflow の governance がその操作を人に限るか、Workflow が Status の動きを人に限るとき） */
  kind: "prompt" | "command";
  /** 当たった、Workflow の governance が人に限る（human_only の）操作のコマンド名 */
  human_only: string[];
  /** 当たった、Workflow が人に限る Status の動き（`t12: todo → abandoned`）。human_only とともに空なら kind は prompt */
  workflow_denied: string[];
  /** 依頼文か、人が打つコマンド（1 行に 1 つ） */
  text: string;
}

/** PATH に dg がないときの置き換えの案内。日本語の依頼文の文章だけの形式が使う（AG-2・AG-8） */
export const DG_PATH_NOTE =
  "PATH に `dg` がなければ、リポジトリの案内が書く呼び方（`mise run dg --` など）で `dg` を置き換える。手順の中の `dg` も同じ。";

/**
 * Skill（dg<トピック>）が何をするかの 1 文。SKILL.md の冒頭（dg skill install は en）と、頼む小窓の札・候補のツールチップ（候補の skill_summary）が、この 1 か所から出る（UI-15・AG-2）。
 * 文を別の場所に写さない。配る Skill のすべてに文があることは cli のテストが確かめる。Skill の guide の frontmatter の description を変えたら、この文も見直す
 */
export const SKILL_SUMMARY: Readonly<Record<string, Readonly<Record<AskLanguage, string>>>> = {
  dgimport: {
    ja: "会話で検討した内容や計画・設計書を、承認を得てからチケットに分けて起票します。",
    en: "Splits the discussed content, plan, or design into tickets and creates them after approval.",
  },
  dgassign: {
    ja: "チケットを Iteration（スプリント）と Epic に割り当てます。",
    en: "Assigns tickets to an Iteration (sprint) and an Epic.",
  },
  dginspect: {
    ja: "チケット・Epic・Iteration・Plan を点検し、直す案を示して承認を得てから直します。",
    en: "Inspects tickets, Epics, Iterations, and Plans, then fixes them after showing the proposed changes and getting approval.",
  },
  dgplan: {
    ja: "チケットを進める順を決めて Plan に記録し、人の承認を得ます。",
    en: "Decides the order to advance tickets, records it as a Plan, and gets human approval.",
  },
  dgwork: {
    ja: "承認済みの Plan かチケットを、着手できるものから実装して PR まで進めます。",
    en: "Implements the approved Plan or tickets, starting with the ones ready to start, up to a PR.",
  },
  dgall: {
    ja: "Iteration かチケットを、割り当てからリリース（か片付け）まで段階ごとに続けて進めます。",
    en: "Advances an Iteration or tickets stage by stage, from assignment through release (or cleanup).",
  },
  dgaudit: {
    ja: "Iteration の完了後、リポジトリ全体を観点ごとに見直し、承認を得た指摘をチケットにします。",
    en: "After an Iteration is done, reviews the whole repository by aspect and turns the findings approved by a human into tickets.",
  },
  dgdone: {
    ja: "マージ済みのチケットを照合して done を確かめ、受け入れ条件を確かめて後片付けをします。",
    en: "Reconciles merged tickets to done, checks the remaining acceptance criteria, and cleans up.",
  },
  dgrelease: {
    ja: "Iteration のチケットがすべて done かを確かめ、リリースの手順で進めて Iteration を閉じます。",
    en: "Checks that all tickets in an Iteration are done, follows the release steps, and closes the Iteration.",
  },
  dgchange: {
    ja: "人が頼んだ直す・閉じる・再開・やめる・done の取り消しを、前提を確かめてから dg の 1 回の呼び出しで行います。",
    en: "Carries out the edit, close, reopen, abandon, or undo done that a human asked for, with one dg call after checking the preconditions.",
  },
  dgdiscuss: {
    ja: "チケット・Epic・Iteration の論点を人と選択肢で決め、前後の差の承認を得てから反映します。",
    en: "Settles the open points of tickets, an Epic, or an Iteration with a human through choices, and reflects the result after approval of before → after.",
  },
  dgstatus: {
    ja: "進んでいるチケットの様子を、今の段階・止まった理由・次の一手で、データを書き換えずに教えます。",
    en: "Tells where an in-progress ticket is, why it has stopped, and the next step, without changing any data.",
  },
  dgexplain: {
    ja: "チケット・Epic・Iteration の中身を、要約・文字の図・具体例・用語の言い換えで、データもファイルも書き換えずに説明します。",
    en: "Explains what tickets, an Epic, or an Iteration are about with a summary, text diagrams, an example, and plain words, without changing any data or files.",
  },
  dgretro: {
    ja: "閉じた Iteration を数字の要約とチームの観点の指標から振り返り、根拠つきの Keep / Problem / Try を示して、承認を得た改善を起票します。",
    en: "Looks back on a closed Iteration from a summary of its numbers and the metrics of the team's perspectives, gives Keep / Problem / Try with a basis, and files the approved improvements as tickets.",
  },
  dgconfig: {
    ja: "deguboard の設定と Workflow の項目（意味・今の値・既定の値・範囲）を説明し、変更は前と後の差とチームか個人かを見せて、承認を得てから書きます。",
    en: "Explains the deguboard settings and Workflow (meaning, current value, default, scope), and changes them after showing before → after and team or personal and getting approval.",
  },
};

/** Skill（dg<トピック>）の 1 文。SKILL_SUMMARY に文がなければ例外 */
export function skillSummary(skill: string, lang: AskLanguage = "ja"): string {
  const text = SKILL_SUMMARY[skill]?.[lang];
  if (text === undefined) throw new Error(`No description text for the Skill: ${skill}`);
  return text;
}

/** Skill（commands/skill-files.ts の SKILL_TEMPLATE の {{dgPathNote}}）と英語の依頼文の文章だけの形式が同じ文を写す正本（DG_PATH_NOTE の英語） */
export const DG_PATH_NOTE_EN =
  "If `dg` is not on PATH, replace `dg` with the command the repository's guide tells you to use (such as `mise run dg --`). The same applies to `dg` in the steps.";

/** 文章だけの形式で、頼む 1 文の次に添える dg の呼び方（AG-1） */
export const ASK_DG_USAGE = `dg は \`dg … --json --actor agent\` で呼び、.git/deguboard/ のファイルは直接編集しないでください。${DG_PATH_NOTE}`;

/** 文章だけの形で対象のないとき、依頼文の頭に置く行（noTargetOk と free 以外）。何を対象にするかを先に聞いてから、指示のとおりに進めさせる */
export const ASK_FIRST = "対象はまだ決まっていないので、どれにするかを先に聞いてください。";
/** ASK_FIRST の英語 */
export const ASK_FIRST_EN = "No target is chosen yet, so ask me first which ones to use.";

/** ASK_DG_USAGE の英語 */
export const ASK_DG_USAGE_EN = `Call dg as \`dg … --json --actor agent\`, and do not edit the files under .git/deguboard/ directly. ${DG_PATH_NOTE_EN}`;

/**
 * 依頼文の定型の文の言語（UI-11）。英語の画面から日本語の定型の文が渡らないよう、画面の表示言語で組む。指示（note）とチケットの中身は書いた言葉のまま入れ、言語では変えない。
 * 言語を選べるのは依頼文と札の説明の定型の文（候補の 1 文・対象の 1 行）だけ。候補の名前・札の sub・人が打つコマンドの雛形は dg の出力なので、dg ask・ask-menu とも英語で返す
 */
const ASK_LANGUAGES = ["ja", "en"] as const;
export type AskLanguage = (typeof ASK_LANGUAGES)[number];

/** 言語に合わせて、日本語と英語の定型の文のどちらかを選ぶ */
const say = (lang: AskLanguage, ja: string, en: string) => (lang === "en" ? en : ja);
/** 頼む 1 文の終わり */
const end = (lang: AskLanguage) => say(lang, "。", ".");

const createdByHuman = (lang: AskLanguage) =>
  say(
    lang,
    "（人の指示なので --created-by human を付ける）",
    " (pass --created-by human, since this is a human's instruction)",
  );
const createdByHumanLater = (lang: AskLanguage) =>
  say(
    lang,
    "（チケットを起票するなら、人の指示なので --created-by human を付ける）",
    ". If you create tickets, pass --created-by human, since this is a human's instruction",
  );

type Subjects = readonly AskSubject[];
type TicketSubject = Extract<AskSubject, { kind: "ticket" }>;

const only = <K extends AskSubject["kind"]>(s: Subjects, kind: K) =>
  s.length > 0 && s.every((t) => t.kind === kind)
    ? (s as readonly Extract<AskSubject, { kind: K }>[])
    : undefined;
const single = <K extends AskSubject["kind"]>(s: Subjects, kind: K) =>
  s.length === 1 ? only(s, kind)?.[0] : undefined;
const ids = (s: Subjects) => s.map((t) => t.id);
const isStalled = (t: TicketSubject) => t.status === "in_progress" && !t.running;
const isWaiting = (t: TicketSubject) => t.status === "todo" && !t.deps_done;
/** done から戻す先。abandoned はやめるので、done の取り消しの戻す先に入れない */
const UNDO_DONE_TO = ["todo", "in_progress", "review"] as const;

/**
 * within（対象のチケットが入っている Iteration・Epic。詳細の中の行から頼むとき）を種類と ID にする。外すの候補を足すのに使う。
 * 種類は頭の文字で決め（s3 は Iteration、e2 は Epic）、対象がすべてチケットで、どれもそこに入っているときだけ返す
 */
function withinOf(s: Subjects, within: string | undefined) {
  if (!within) return undefined;
  const kind = idKindOf(within);
  const tickets = only(s, "ticket");
  if ((kind !== "iteration" && kind !== "epic") || !tickets) return undefined;
  const inside = tickets.every((t) => (kind === "iteration" ? t.iteration : t.epic) === within);
  return inside ? { kind, id: within } : undefined;
}
type Within = NonNullable<ReturnType<typeof withinOf>>;

/** チケットを to へ動かす動きを Workflow が人に限る（権限の値が human_only）なら、その動き（`t12: todo → abandoned`） */
function deniedMove(s: AskSubject, to: readonly string[]): string | undefined {
  if (s.kind !== "ticket") return undefined;
  const denied = s.agent_denied ?? [];
  // 戻す先が選べる遷移は、どれも人に限られるときだけ人に回す。行える先があればエージェントに頼む
  if (to.length === 0 || !to.every((st) => denied.includes(st))) return undefined;
  return `${s.id}: ${s.status} → ${to.join("・")}`;
}

/** 人が打つ 1 手。check のどれかを Workflow の governance がエージェントに拒むか、denied があれば、頼むことを人に回す */
interface HumanStep {
  check: readonly string[];
  /** dg の出力なので、仮の値（`<title>` など）も英語で書き、依頼文の言語（lang）に合わせない。名前は dg の引数とオプションの名前にそろえる */
  command: string;
  /** Workflow が人に限る動き（`t12: todo → abandoned`）。agent も行えるなら省く */
  denied?: string;
}

interface ActionDef {
  /** Skill の名前（dg skill install で配る dg<トピック>）。null なら Skill の形でも文章だけの形で返す（AG-8） */
  skill: string | null;
  /** 1 行目に対象の ID を並べない（起票・作成） */
  bare?: boolean;
  /** 対象がなくても依頼文がそのまま進む（聞く対象がない）。文章だけの形で ASK_FIRST を前置しない */
  noTargetOk?: boolean;
  /** w は対象のチケットが入っている場所（withinOf が認めたもの）。外すだけが使う */
  label(s: Subjects, w?: Within): string;
  /** 文章だけの形の頼む 1 文。対象の ID を含める。lang は定型の文の言語 */
  text(s: Subjects, w: Within | undefined, lang: AskLanguage): string;
  /** Skill の呼び出しだけでは頼むことが決まらないとき（起票・作成・外す・分ける・組み直す・持ち越し・dgchange の書き換え）、指示の行と同じ位置に置く短い頼みごとの 1 行 */
  intent?(s: Subjects, w: Within | undefined, lang: AskLanguage): string;
  /** 1 行目に並べる対象。省けばすべて */
  args?(s: Subjects): Subjects;
  /** 操作が 1 つに決まる頼むことだけ持つ。Skill の手順に任せるものは、拒否されたらエージェントが人に頼む */
  human?(s: Subjects, w?: Within): HumanStep[];
}

const withDenied = (denied: string | undefined) => (denied ? { denied } : {});
/**
 * 頼む 1 文に入れる対象の ID を並べる。対象なしの文は ID を入れず「指示の…」で書く（baseActions の対象なしの候補は、どれもこの関数を通らない）
 */
const idList = (s: Subjects, lang: AskLanguage) => ids(s).join(say(lang, "・", ", "));

/** 起票の行き先。頼む 1 文と、Skill の呼び出しの次の行の頼みごとの両方に使う */
function createTarget(s: Subjects, lang: AskLanguage): { text: string; intent?: string } {
  const it = single(s, "iteration");
  const ep = single(s, "epic");
  const tickets = only(s, "ticket");
  const L = idList(s, lang);
  if (it)
    return {
      text: say(
        lang,
        `指示の内容をチケットにして ${it.id} に入れてください`,
        `Turn the instructions into tickets and add them to ${it.id}`,
      ),
      intent: say(lang, `起票して ${it.id} に入れて`, `Create tickets and add them to ${it.id}`),
    };
  if (ep?.status === "closed")
    return {
      text: say(
        lang,
        `${ep.id} の続きの作業をチケットにし、新しい Epic にまとめるかは案を示してください`,
        `Turn the follow-up work of ${ep.id} into tickets, and propose whether to group them into a new Epic`,
      ),
      intent: say(
        lang,
        `${ep.id} の続きを起票して`,
        `Create tickets for the follow-up of ${ep.id}`,
      ),
    };
  if (ep)
    return {
      text: say(
        lang,
        `指示の内容をチケットにして ${ep.id} に足してください`,
        `Turn the instructions into tickets and add them to ${ep.id}`,
      ),
      intent: say(lang, `起票して ${ep.id} に足して`, `Create tickets and add them to ${ep.id}`),
    };
  if (tickets?.every((t) => t.status === "done"))
    return {
      text: say(
        lang,
        `${L} の後に見つかった不具合や続きの作業をチケットにしてください`,
        `Turn the bugs and follow-up work found after ${L} into tickets`,
      ),
      intent: say(
        lang,
        `${L} の不具合・続きを起票して`,
        `Create tickets for the bugs and follow-ups of ${L}`,
      ),
    };
  if (tickets?.every((t) => t.status === "abandoned"))
    return {
      text: say(lang, `${L} の代わりを起票し直してください`, `Create a replacement for ${L}`),
      intent: say(lang, `${L} を起票し直して`, `Create a replacement for ${L}`),
    };
  if (s.length > 0)
    return {
      text: say(
        lang,
        `${L} に関わる内容をチケットにしてください`,
        `Turn the work related to ${L} into tickets`,
      ),
      intent: say(
        lang,
        `${L} に関わる内容を起票して`,
        `Create tickets for the work related to ${L}`,
      ),
    };
  return {
    text: say(lang, "指示の内容をチケットにしてください", "Turn the instructions into tickets"),
  };
}

const ACTIONS: Record<AskAction, ActionDef> = {
  create: {
    skill: "dgimport",
    bare: true,
    noTargetOk: true,
    label(s) {
      const it = single(s, "iteration");
      if (it) return `Create tickets in ${it.id}`;
      const ep = single(s, "epic");
      if (ep)
        return ep.status === "closed" ? "Create follow-up tickets" : `Create tickets for ${ep.id}`;
      if (only(s, "ticket")?.every((t) => t.status === "done"))
        return "Create bug or follow-up tickets";
      if (only(s, "ticket")?.every((t) => t.status === "abandoned")) return "Recreate tickets";
      return "Create tickets";
    },
    text: (s, _w, lang) => `${createTarget(s, lang).text}${createdByHuman(lang)}${end(lang)}`,
    intent: (s, _w, lang) => createTarget(s, lang).intent ?? "",
    human(s) {
      const steps: HumanStep[] = [
        { check: ["ticket.create", "ticket.import"], command: 'dg ticket create "<title>"' },
      ];
      const it = single(s, "iteration");
      if (it) steps.push({ check: ["iteration.add"], command: `dg iteration add ${it.id} "<ID>"` });
      const ep = single(s, "epic");
      if (ep?.status === "open")
        steps.push({ check: ["epic.add"], command: `dg epic add ${ep.id} "<ID>"` });
      return steps;
    },
  },
  create_iteration: {
    skill: "dgassign",
    bare: true,
    noTargetOk: true,
    label: () => "Create Iteration",
    text: (s, _w, lang) =>
      say(
        lang,
        `${s.length > 0 ? `${idList(s, lang)} を入れる ` : ""}Iteration を、名前と目標は指示のとおり（なければ案を示して）作ってください`,
        `Create an Iteration${s.length > 0 ? ` to hold ${idList(s, lang)}` : ""}, with the name and goal as instructed (propose them if not given)`,
      ) +
      createdByHumanLater(lang) +
      end(lang),
    intent: (s, _w, lang) =>
      say(
        lang,
        `${s.length > 0 ? `${idList(s, lang)} を入れる ` : ""}Iteration を作って`,
        `Create an Iteration${s.length > 0 ? ` to hold ${idList(s, lang)}` : ""}`,
      ),
    human: () => [{ check: ["iteration.create"], command: 'dg iteration create "<name>"' }],
  },
  create_epic: {
    skill: "dgassign",
    bare: true,
    noTargetOk: true,
    label: () => "Create Epic",
    text: (s, _w, lang) =>
      say(
        lang,
        `${s.length > 0 ? `${idList(s, lang)} を束ねる ` : ""}Epic を、題と概要は指示のとおり（なければ案を示して）作ってください`,
        `Create an Epic${s.length > 0 ? ` to group ${idList(s, lang)}` : ""}, with the title and summary as instructed (propose them if not given)`,
      ) +
      createdByHumanLater(lang) +
      end(lang),
    intent: (s, _w, lang) =>
      say(
        lang,
        `${s.length > 0 ? `${idList(s, lang)} を束ねる ` : ""}Epic を作って`,
        `Create an Epic${s.length > 0 ? ` to group ${idList(s, lang)}` : ""}`,
      ),
    human: () => [{ check: ["epic.create"], command: 'dg epic create "<title>"' }],
  },
  split: {
    skill: "dgimport",
    label: () => "Split",
    text: (s, _w, lang) =>
      say(
        lang,
        `${idList(s, lang)} を分け、元のチケットの扱い（残す・abandoned にする）は案を示してください`,
        `Split ${idList(s, lang)}, and propose what to do with the original tickets (keep them or make them abandoned)`,
      ) +
      createdByHumanLater(lang) +
      end(lang),
    // チケットの ID だけの /dgimport は会話からチケットを直すことになるので、分けることを添える
    intent: (s, _w, lang) => say(lang, `${idList(s, lang)} を分けて`, `Split ${idList(s, lang)}`),
  },
  remove: {
    skill: "dgassign",
    label: (_s, w) => `Remove from ${w?.id ?? "Iteration/Epic"}`,
    text: (s, w, lang) =>
      say(
        lang,
        `${idList(s, lang)} を ${w?.id ?? "入っている Iteration・Epic"} から外してください。`,
        `Remove ${idList(s, lang)} from ${w?.id ?? "the Iteration or Epic they belong to"}.`,
      ),
    intent: (_s, w, lang) =>
      say(
        lang,
        `${w?.id ?? "入っている Iteration・Epic"} から外して`,
        `Remove them from ${w?.id ?? "the Iteration or Epic they belong to"}`,
      ),
    human: (s, w) =>
      w
        ? [
            {
              check: [`${w.kind}.remove`],
              command: `dg ${w.kind} remove ${w.id} ${ids(s).join(" ")}`,
            },
          ]
        : [],
  },
  // 人の指示による書き換え（直す・閉じる・再開・やめる・done の取り消し）は /dgchange。呼び出しだけでは何を書き換えるかが決まらないので、頼みごとの 1 行を添える。鍵と表示名は Skill の名前 dgchange に揃えて change・Change
  change: {
    skill: "dgchange",
    label: (s) =>
      single(s, "iteration")
        ? "Change name and goal"
        : single(s, "epic")
          ? "Change title and summary"
          : "Change",
    text: (s, _w, lang) =>
      s.length === 0
        ? say(
            lang,
            "指示の対象を、指示のとおりに直してください（題・概要・受け入れ条件・優先度・ラベル・依存）。",
            "Edit the targets as instructed (title, summary, acceptance criteria, priority, labels, dependencies).",
          )
        : single(s, "iteration")
          ? say(
              lang,
              `${idList(s, lang)} の名前と目標を、指示のとおりに直してください。`,
              `Update the name and goal of ${idList(s, lang)} as instructed.`,
            )
          : single(s, "epic")
            ? say(
                lang,
                `${idList(s, lang)} の題と概要を、指示のとおりに直してください。`,
                `Update the title and summary of ${idList(s, lang)} as instructed.`,
              )
            : say(
                lang,
                `${idList(s, lang)} を指示のとおりに直してください（題・概要・受け入れ条件・優先度・ラベル・依存）。`,
                `Edit ${idList(s, lang)} as instructed (title, summary, acceptance criteria, priority, labels, dependencies).`,
              ),
    intent: (s, _w, lang) =>
      s.length === 0
        ? say(lang, "直す対象を聞いてから直して", "Ask which targets to edit, then edit them")
        : single(s, "iteration")
          ? say(
              lang,
              `${idList(s, lang)} の名前・目標を直して`,
              `Edit the name and goal of ${idList(s, lang)}`,
            )
          : single(s, "epic")
            ? say(
                lang,
                `${idList(s, lang)} の題・概要を直して`,
                `Edit the title and summary of ${idList(s, lang)}`,
              )
            : say(lang, `${idList(s, lang)} を直して`, `Edit ${idList(s, lang)}`),
    human: (s) =>
      s.map((t) =>
        t.kind === "iteration"
          ? {
              check: ["iteration.update"],
              command: `dg iteration update ${t.id} --name "<name>" --goal "<goal>"`,
            }
          : t.kind === "epic"
            ? {
                check: ["epic.update"],
                command: `dg epic update ${t.id} --title "<title>" --body "<body>"`,
              }
            : {
                check: ["ticket.update"],
                command: `dg ticket update ${t.id} --title "<title>" --acceptance "<acceptance>" --priority <priority>`,
              },
      ),
  },
  // 答えの決まった直すと違い、何を直すかを人と決めてから反映する。/dgdiscuss <ID> の呼び出しで頼むことが決まるので、頼みごとの 1 行は付けない
  discuss: {
    skill: "dgdiscuss",
    label: () => "Discuss",
    text: (s, _w, lang) =>
      s.length === 0
        ? say(
            lang,
            "指示の対象の論点を選択肢で相談して決め、前後の差を示して承認を得てから反映してください（議論の間はファイルとデータを変えない）。",
            "Discuss the open points of the targets with me through choices, and reflect the result after showing before → after and getting approval (change no files or data while discussing).",
          )
        : say(
            lang,
            `${idList(s, lang)} の論点を選択肢で相談して決め、前後の差を示して承認を得てから反映してください（議論の間はファイルとデータを変えない）。`,
            `Discuss the open points of ${idList(s, lang)} with me through choices, and reflect the result after showing before → after and getting approval (change no files or data while discussing).`,
          ),
  },
  assign: {
    skill: "dgassign",
    label: (s) =>
      single(s, "iteration")?.status === "closed"
        ? "Assign carried-over tickets"
        : single(s, "epic") || single(s, "iteration")
          ? "Add or remove tickets"
          : "Assign",
    text(s, _w, lang) {
      const it = single(s, "iteration");
      if (s.length === 0)
        return say(
          lang,
          "指示のチケットを、合う Iteration・Epic に割り当ててください（移す先が指示にあればそのとおりに）。",
          "Assign the tickets to a fitting Iteration or Epic (if the instructions name where to move them, follow them).",
        );
      if (it?.status === "closed")
        return say(
          lang,
          `${it.id} の持ち越しのチケットを、今の Iteration か新しい Iteration に割り当ててください。`,
          `Assign the carried-over tickets of ${it.id} to the current Iteration or a new Iteration.`,
        );
      if (it)
        return say(
          lang,
          `未割り当ての todo から ${it.id} に入れるものを選んでください（足す・外すチケットが指示にあればそのとおりに）。`,
          `Choose which unassigned todo tickets to add to ${it.id} (if the instructions name tickets to add or remove, follow them).`,
        );
      const ep = single(s, "epic");
      if (ep)
        return say(
          lang,
          `${ep.id} に入れるチケットを選んでください（足す・外すチケットが指示にあればそのとおりに）。`,
          `Choose the tickets to add to ${ep.id} (if the instructions name tickets to add or remove, follow them).`,
        );
      return say(
        lang,
        `${idList(s, lang)} を合う Iteration・Epic に割り当ててください（移す先が指示にあればそのとおりに）。`,
        `Assign ${idList(s, lang)} to a fitting Iteration or Epic (if the instructions name where to move them, follow them).`,
      );
    },
    // 閉じた Iteration はふつうの割り当てと同じ呼び出しになるので、持ち越しであることを添える
    intent(s, _w, lang) {
      const it = single(s, "iteration");
      if (s.length === 0)
        return say(
          lang,
          "割り当てるチケットを聞いてから割り当てて",
          "Ask which tickets to assign, then assign them",
        );
      return it?.status === "closed"
        ? say(
            lang,
            `${it.id} の持ち越しを割り当てて`,
            `Assign the carried-over tickets of ${it.id}`,
          )
        : "";
    },
  },
  plan: {
    skill: "dgplan",
    label: (s) => (single(s, "plan") ? "Replan" : "Plan"),
    text: (s, _w, lang) =>
      s.length === 0
        ? say(
            lang,
            "指示の内容を進める Plan を立て、承認を待ってください。",
            "Make a Plan for the instructions, then wait for approval.",
          )
        : single(s, "plan")
          ? say(
              lang,
              `${idList(s, lang)} を組み直し、承認を待ってください。`,
              `Rework ${idList(s, lang)} and wait for approval.`,
            )
          : say(
              lang,
              `${idList(s, lang)} を進める Plan を立て、承認を待ってください。`,
              `Make a Plan to proceed with ${idList(s, lang)}, then wait for approval.`,
            ),
    // 承認待ちの Plan では承認すると同じ呼び出しになるので、組み直すことを添える
    intent: (s, _w, lang) =>
      single(s, "plan")
        ? say(lang, `${idList(s, lang)} を組み直して`, `Rework ${idList(s, lang)}`)
        : "",
  },
  approve: {
    skill: "dgplan",
    label: () => "Approve",
    text: (s, _w, lang) =>
      say(
        lang,
        `承認待ちの ${idList(s, lang)} の内容を示し、承認を求めてください。`,
        `Show the content of ${idList(s, lang)}, which is awaiting approval, and ask for approval.`,
      ),
    human: (s) => s.map((t) => ({ check: ["plan.approve"], command: `dg plan approve ${t.id}` })),
  },
  work: {
    skill: "dgwork",
    label: (s) => (single(s, "plan") ? "Run Plan" : "Work on"),
    text: (s, _w, lang) =>
      s.length === 0
        ? say(lang, "指示の内容を進めてください。", "Proceed with the instructions.")
        : single(s, "plan")
          ? say(
              lang,
              `${idList(s, lang)} を着手できるものから進めてください。`,
              `Proceed with ${idList(s, lang)}, starting with the tickets that can be started.`,
            )
          : say(lang, `${idList(s, lang)} を進めてください。`, `Proceed with ${idList(s, lang)}.`),
  },
  resume: {
    skill: "dgwork",
    label: () => "Resume",
    // 実行中の Run と同じ Skill を重ねて呼ばないよう、1 行目には止まったものだけを並べる
    args: (s) => (only(s, "ticket") ?? []).filter(isStalled),
    text(s, _w, lang) {
      const tickets = only(s, "ticket") ?? [];
      const stalled = idList(tickets.filter(isStalled), lang);
      const running = tickets.filter((t) => t.running);
      const others = idList(running, lang);
      return say(
        lang,
        `止まっている ${stalled} の作業を再開してください` +
          (running.length > 0 ? `（${others} は Run が実行中なので触らない）` : "") +
          "。",
        `Resume the stalled work on ${stalled}` +
          (running.length > 0 ? ` (leave ${others} alone, since a Run is running on them)` : "") +
          ".",
      );
    },
  },
  all: {
    skill: "dgall",
    label: () => "Run to completion",
    text: (s, _w, lang) =>
      s.length === 0
        ? say(
            lang,
            "指示の内容を最後まで進めてください（承認の場所は手順どおりに）。",
            "Take the instructions all the way through, pausing for approval where the steps say to.",
          )
        : say(
            lang,
            `${idList(s, lang)} を最後まで進めてください（承認の場所は手順どおりに）。`,
            `Take ${idList(s, lang)} all the way through, pausing for approval where the steps say to.`,
          ),
  },
  done: {
    skill: "dgdone",
    label: () => "Verify and wrap up",
    text: (s, _w, lang) =>
      s.length === 0
        ? say(
            lang,
            "指示のチケットのマージを照合し、残った受け入れ条件を確かめて片付けてください。",
            "Reconcile the PR merges of the instructed tickets, verify the remaining acceptance criteria, and clean up.",
          )
        : single(s, "plan")
          ? say(
              lang,
              `${idList(s, lang)} のマージ済みのチケットを照合して片付け、終わっていれば Plan を閉じてください。`,
              `Reconcile and clean up the merged tickets of ${idList(s, lang)}, and close the Plan if it is finished.`,
            )
          : say(
              lang,
              `${idList(s, lang)} の PR のマージを照合し、残った受け入れ条件を確かめて片付けてください。`,
              `Reconcile the PR merges of ${idList(s, lang)}, verify the remaining acceptance criteria, and clean up.`,
            ),
  },
  inspect: {
    skill: "dginspect",
    noTargetOk: true,
    label: (s) => (only(s, "ticket")?.every(isWaiting) ? "Check what it's waiting on" : "Inspect"),
    text: (s, _w, lang) =>
      s.length === 0
        ? say(
            lang,
            "全体を点検し、直す案を表で示してください。",
            "Inspect everything and show the proposed fixes in a table.",
          )
        : only(s, "ticket")?.every(isWaiting)
          ? say(
              lang,
              `${idList(s, lang)} の依存先の進みと進める順を確かめ、直す案があれば表で示してください。`,
              `Check the progress of the dependencies of ${idList(s, lang)} and the order to proceed, and show any proposed fixes in a table.`,
            )
          : say(
              lang,
              `${idList(s, lang)} を点検し、直す案を表で示してください。`,
              `Inspect ${idList(s, lang)} and show the proposed fixes in a table.`,
            ),
  },
  release: {
    skill: "dgrelease",
    label: () => "Release",
    text: (s, _w, lang) =>
      s.length === 0
        ? say(
            lang,
            "指示の Iteration をリリースし、リリースの PR のマージと公開の前に承認を求めてください。",
            "Release the instructed Iteration, and ask for approval before merging the release PR and publishing.",
          )
        : say(
            lang,
            `${idList(s, lang)} をリリースし、リリースの PR のマージと公開の前に承認を求めてください。`,
            `Release ${idList(s, lang)}, and ask for approval before merging the release PR and publishing.`,
          ),
  },
  close: {
    skill: "dgchange",
    label: () => "Close",
    intent: (s, _w, lang) =>
      s.length === 0
        ? say(
            lang,
            "閉じる Iteration・Epic を聞いてから閉じて",
            "Ask which Iteration or Epic to close, then close it",
          )
        : say(lang, `${idList(s, lang)} を閉じて`, `Close ${idList(s, lang)}`),
    text: (s, _w, lang) =>
      s.length === 0
        ? say(
            lang,
            "指示の Iteration・Epic を閉じてください（人の指示。終わっていないチケットがあれば閉じる前に知らせる）。",
            "Close the instructed Iteration or Epic (a human's instruction; if any tickets are unfinished, tell me before closing).",
          )
        : say(
            lang,
            `${idList(s, lang)} を閉じてください（人の指示。終わっていないチケットがあれば閉じる前に知らせる）。`,
            `Close ${idList(s, lang)} (a human's instruction; if any tickets are unfinished, tell me before closing).`,
          ),
    human: (s) =>
      s.map((t) => ({
        check: [`${t.kind}.close`],
        command: `dg ${t.kind} close ${t.id}`,
      })),
  },
  reopen: {
    skill: "dgchange",
    label: () => "Reopen",
    intent: (s, _w, lang) =>
      s.length === 0
        ? say(
            lang,
            "再開する Iteration・Epic を聞いてから再開して",
            "Ask which Iteration or Epic to reopen, then reopen it",
          )
        : say(lang, `${idList(s, lang)} を再開して`, `Reopen ${idList(s, lang)}`),
    text: (s, _w, lang) =>
      s.length === 0
        ? say(
            lang,
            "指示の Iteration・Epic を再開してください（人の指示。Iteration なら、ほかに active があれば再開の前に知らせる）。",
            "Reopen the instructed Iteration or Epic (a human's instruction; for an Iteration, if another one is active, tell me before reopening).",
          )
        : s[0]?.kind === "iteration"
          ? say(
              lang,
              `${idList(s, lang)} を再開してください（人の指示。ほかに active があれば再開の前に知らせる）。`,
              `Reopen ${idList(s, lang)} (a human's instruction; if another Iteration is active, tell me before reopening).`,
            )
          : say(
              lang,
              `${idList(s, lang)} を再開してください（人の指示）。`,
              `Reopen ${idList(s, lang)} (a human's instruction).`,
            ),
    human: (s) =>
      s.map((t) => ({
        check: [`${t.kind}.reopen`],
        command: `dg ${t.kind} reopen ${t.id}`,
      })),
  },
  abandon: {
    skill: "dgchange",
    label: () => "Abandon",
    intent: (s, _w, lang) =>
      s.length === 0
        ? say(
            lang,
            "やめるチケットを聞いてから abandoned にして",
            "Ask which tickets to abandon, then move them to abandoned",
          )
        : say(lang, `${idList(s, lang)} をやめて abandoned にして`, `Abandon ${idList(s, lang)}`),
    text: (s, _w, lang) =>
      s.length === 0
        ? say(
            lang,
            "指示のチケットをやめて abandoned にしてください（人の指示。理由は指示のとおりに本文へ書く）。",
            "Abandon the instructed tickets by moving them to abandoned (a human's instruction; write the reason in the body as instructed).",
          )
        : say(
            lang,
            `${idList(s, lang)} をやめて abandoned にしてください（人の指示。理由は指示のとおりに本文へ書く）。`,
            `Abandon ${idList(s, lang)} by moving ${s.length === 1 ? "it" : "them"} to abandoned (a human's instruction; write the reason in the body as instructed).`,
          ),
    human: (s) =>
      s.map((t) => ({
        check: ["ticket.move"],
        command: `dg ticket move ${t.id} abandoned`,
        ...withDenied(deniedMove(t, ["abandoned"])),
      })),
  },
  undo_done: {
    skill: "dgchange",
    label: () => "Undo done",
    intent: (s, _w, lang) =>
      say(lang, `${idList(s, lang)} の done を取り消して`, `Undo done for ${idList(s, lang)}`),
    text: (s, _w, lang) =>
      say(
        lang,
        `${idList(s, lang)} の done を取り消してください（人の指示。戻す Status と理由は指示のとおりに）。`,
        `Undo done for ${idList(s, lang)} (a human's instruction; the Status to return to and the reason are as instructed).`,
      ),
    human: (s) =>
      s.map((t) => ({
        check: ["ticket.move"],
        command: `dg ticket move ${t.id} "<status>"`,
        ...withDenied(deniedMove(t, UNDO_DONE_TO)),
      })),
  },
  status: {
    skill: "dgstatus",
    label: () => "Ask for status",
    text: (s, _w, lang) =>
      s.length === 0
        ? say(
            lang,
            "指示のチケットの作業の様子を教えてください（データは書き換えない）。",
            "Tell me how the work on the instructed tickets is going (do not change any data).",
          )
        : say(
            lang,
            `${idList(s, lang)} の作業の様子を教えてください（データは書き換えない）。`,
            `Tell me how the work on ${idList(s, lang)} is going (do not change any data).`,
          ),
  },
  // 読むだけで、中身を人に説明する。/dgexplain <ID> の呼び出しで頼むことが決まるので、頼みごとの 1 行は付けない
  explain: {
    skill: "dgexplain",
    label: () => "Explain",
    text: (s, _w, lang) =>
      s.length === 0
        ? say(
            lang,
            "指示の対象の中身を、文字の図を入れて平たく説明してください（データもファイルも書き換えない）。",
            "Explain the instructed targets to me in plain words with text diagrams (do not change any data or files).",
          )
        : say(
            lang,
            `${idList(s, lang)} の中身を、文字の図を入れて平たく説明してください（データもファイルも書き換えない）。`,
            `Explain ${idList(s, lang)} to me in plain words with text diagrams (do not change any data or files).`,
          ),
  },
  retro: {
    skill: "dgretro",
    label: () => "Retrospect",
    // 対象からの振り返るは閉じた Iteration 1 つの候補（askActions）だけなので、対象は必ず Iteration（設定画面の観点の行からの文は ITEM_ASK）。
    // 文章だけの形も guide-retro の流れ（数字の要約 → 定義のない観点の指標の提案 → 定義のある指標の計算と傾向 → 根拠つきの Keep / Problem / Try → 承認を得た改善の起票）に合わせる
    text: (s, _w, lang) =>
      say(
        lang,
        `${idList(s, lang)} を振り返ってください（数字の要約を見せ、定義のない観点には指標を提案して承認した定義だけを記録し、定義のある指標は直近の回と比べて傾向を出し、根拠つきの Keep / Problem / Try を示して、承認を得た改善だけを起票する）。`,
        `Look back on ${idList(s, lang)}: show a summary of its numbers, propose metrics for the perspectives that have no definition and record only the definitions I approve, compute the defined metrics with the trend against the recent Iterations, give Keep / Problem / Try with a basis, and file only the improvements I approve as tickets.`,
      ),
  },
  // deguboard の設定（config.yaml）の説明と変更。対象の ID を持たず、対象なしの候補（baseActions）と、設定の項目から頼むとき（ITEM_ASK）にだけ出る。
  // ここの文は項目を渡さないときのもの。どの項目をどうするかは指示か Skill が聞くので、頼みごとの 1 行も、対象を先に聞かせる行（ASK_FIRST）も付けない
  config: {
    skill: "dgconfig",
    noTargetOk: true,
    label: () => "Explain or change settings",
    text: (_s, _w, lang) =>
      say(
        lang,
        "deguboard の設定（config.yaml）の項目を説明してください。変更は、項目ごとの前と後の差とチームか個人（--local）かを見せて、承認を得てから dg config set で書いてください。",
        "Explain the deguboard settings (config.yaml). For a change, show before → after and team or personal (--local) for each item, and write it with dg config set only after I approve.",
      ),
  },
  free: {
    skill: null,
    label: () => "Free-form",
    text: (s, _w, lang) =>
      s.length > 0
        ? say(
            lang,
            `${idList(s, lang)} について、指示のとおりにしてください。`,
            `Regarding ${idList(s, lang)}, do as instructed.`,
          )
        : "",
  },
};

/**
 * 候補の下に出す 1 文（UI-15）。頼むことで何が起きるかを、対象の ID から始めて書く。Status を変える頼むことは行き先の Status を含める。
 * 依頼文（text）とは別に返し、依頼文には入れない。対象のない頼むこと（起票・Iteration・Epic・点検・自由に）は ID から始めず、ほかは NO_TARGET の文を使う
 */
const MEANING: Record<
  AskAction,
  (s: Subjects, w: Within | undefined, lang: AskLanguage) => string
> = {
  create: (s, _w, lang) => {
    const it = single(s, "iteration");
    if (it)
      return say(
        lang,
        `${it.id} に入れるチケットを起票します。`,
        `Create tickets to add to ${it.id}.`,
      );
    const ep = single(s, "epic");
    if (ep?.status === "open")
      return say(
        lang,
        `${ep.id} に足すチケットを起票します。`,
        `Create tickets to add to ${ep.id}.`,
      );
    if (ep)
      return say(
        lang,
        `${ep.id} の続きのチケットを起票します。`,
        `Create follow-up tickets for ${ep.id}.`,
      );
    if (s.length > 0)
      return say(
        lang,
        `${idList(s, lang)} の続きや不具合のチケットを起票します。`,
        `Create follow-up or bug tickets for ${idList(s, lang)}.`,
      );
    return say(
      lang,
      "指示の内容をチケットとして起票します。",
      "Turn the instructions into tickets.",
    );
  },
  create_iteration: (s, _w, lang) =>
    s.length > 0
      ? say(
          lang,
          `${idList(s, lang)} を入れる Iteration を作ります。`,
          `Create an Iteration to hold ${idList(s, lang)}.`,
        )
      : say(lang, "Iteration を作ります。", "Create an Iteration."),
  create_epic: (s, _w, lang) =>
    s.length > 0
      ? say(
          lang,
          `${idList(s, lang)} を束ねる Epic を作ります。`,
          `Create an Epic to group ${idList(s, lang)}.`,
        )
      : say(lang, "Epic を作ります。", "Create an Epic."),
  split: (s, _w, lang) =>
    say(
      lang,
      `${idList(s, lang)} を分けます。元のチケットを残すか abandoned にするかの案を示します。`,
      `Split ${idList(s, lang)}, and propose whether to keep the original tickets or make them abandoned.`,
    ),
  remove: (s, w, lang) =>
    say(
      lang,
      `${idList(s, lang)} を ${w?.id ?? "入っている Iteration・Epic"} から外します。`,
      `Remove ${idList(s, lang)} from ${w?.id ?? "the Iteration or Epic they belong to"}.`,
    ),
  change: (s, _w, lang) =>
    single(s, "iteration")
      ? say(
          lang,
          `${idList(s, lang)} の名前と目標を指示のとおりに直します。`,
          `Update the name and goal of ${idList(s, lang)} as instructed.`,
        )
      : single(s, "epic")
        ? say(
            lang,
            `${idList(s, lang)} の題と概要を指示のとおりに直します。`,
            `Update the title and summary of ${idList(s, lang)} as instructed.`,
          )
        : say(
            lang,
            `${idList(s, lang)} の題・概要・受け入れ条件・優先度・ラベル・依存を指示のとおりに直します。`,
            `Edit the title, summary, acceptance criteria, priority, labels, or dependencies of ${idList(s, lang)} as instructed.`,
          ),
  discuss: (s, _w, lang) =>
    say(
      lang,
      `${idList(s, lang)} の論点を人と選択肢で決め、前後の差の承認を得てから反映します（議論の間はデータを書き換えません）。`,
      `Settle the open points of ${idList(s, lang)} with a human through choices, and reflect them after approval of before → after (no data changes while discussing).`,
    ),
  assign: (s, _w, lang) => {
    const it = single(s, "iteration");
    if (it?.status === "closed")
      return say(
        lang,
        `${it.id} の持ち越しのチケットを、今の Iteration か新しい Iteration に割り当てます。`,
        `Assign the carried-over tickets of ${it.id} to the current Iteration or a new one.`,
      );
    if (it)
      return say(
        lang,
        `${it.id} に入れる未割り当ての todo を選びます。`,
        `Choose the unassigned todo tickets to add to ${it.id}.`,
      );
    const ep = single(s, "epic");
    if (ep)
      return say(
        lang,
        `${ep.id} に入れるチケットを選びます。`,
        `Choose the tickets to add to ${ep.id}.`,
      );
    return say(
      lang,
      `${idList(s, lang)} を合う Iteration・Epic に割り当てます。`,
      `Assign ${idList(s, lang)} to a fitting Iteration or Epic.`,
    );
  },
  plan: (s, _w, lang) =>
    single(s, "plan")
      ? say(
          lang,
          `${idList(s, lang)} を組み直し、承認を待ちます。`,
          `Rework ${idList(s, lang)} and wait for approval.`,
        )
      : say(
          lang,
          `${idList(s, lang)} を進める Plan を立て、承認を待ちます。`,
          `Make a Plan to proceed with ${idList(s, lang)}, and wait for approval.`,
        ),
  approve: (s, _w, lang) =>
    say(
      lang,
      `${idList(s, lang)} の内容を示し、承認を求めます。`,
      `Show the content of ${idList(s, lang)} and ask for approval.`,
    ),
  work: (s, _w, lang) =>
    single(s, "plan")
      ? say(
          lang,
          `${idList(s, lang)} を着手できるものから進めます。`,
          `Proceed with ${idList(s, lang)}, starting with the tickets that can be started.`,
        )
      : say(lang, `${idList(s, lang)} を進めます。`, `Proceed with ${idList(s, lang)}.`),
  resume: (s, _w, lang) => {
    const tickets = only(s, "ticket") ?? [];
    const running = tickets.filter((t) => t.running);
    return say(
      lang,
      `${idList(tickets, lang)} の止まっている作業を再開し、Status を in_progress にします` +
        (running.length > 0 ? `（${idList(running, lang)} は Run が実行中なので触りません）` : "") +
        "。",
      `Resume the stalled work on ${idList(tickets, lang)} and set their Status to in_progress` +
        (running.length > 0
          ? ` (leave ${idList(running, lang)} alone, since a Run is running on them)`
          : "") +
        ".",
    );
  },
  all: (s, _w, lang) =>
    say(
      lang,
      `${idList(s, lang)} を最後まで進めます（承認の場所は手順どおり）。`,
      `Take ${idList(s, lang)} all the way through, pausing for approval where the steps say to.`,
    ),
  done: (s, _w, lang) =>
    single(s, "plan")
      ? say(
          lang,
          `${idList(s, lang)} のマージ済みのチケットを照合して片付け、終わっていれば Plan を閉じます。`,
          `Reconcile and clean up the merged tickets of ${idList(s, lang)}, and close the Plan if it is finished.`,
        )
      : say(
          lang,
          `${idList(s, lang)} の PR のマージを照合し、残った受け入れ条件を確かめて、Status を done にします。`,
          `Reconcile the PR merges of ${idList(s, lang)}, verify the remaining acceptance criteria, and set the Status to done.`,
        ),
  inspect: (s, _w, lang) => {
    if (s.length === 0)
      return say(
        lang,
        "全体を点検し、直す案を表で示します。",
        "Inspect everything and show the proposed fixes in a table.",
      );
    if (only(s, "ticket")?.every(isWaiting))
      return say(
        lang,
        `${idList(s, lang)} の依存先の進みと進める順を確かめます。`,
        `Check the progress of the dependencies of ${idList(s, lang)} and the order to proceed.`,
      );
    return say(
      lang,
      `${idList(s, lang)} を点検し、直す案を表で示します。`,
      `Inspect ${idList(s, lang)} and show the proposed fixes in a table.`,
    );
  },
  release: (s, _w, lang) =>
    say(
      lang,
      `${idList(s, lang)} をリリースします。リリースの PR のマージと公開の前に承認を求めます。`,
      `Release ${idList(s, lang)}, and ask for approval before merging the release PR and publishing.`,
    ),
  close: (s, _w, lang) =>
    say(
      lang,
      `${idList(s, lang)} を閉じ、Status を closed にします（人の指示）。`,
      `Close ${idList(s, lang)} and set its Status to closed (a human's instruction).`,
    ),
  reopen: (s, _w, lang) => {
    const to = s[0]?.kind === "iteration" ? "active" : "open";
    return say(
      lang,
      `${idList(s, lang)} を再開し、Status を ${to} にします（人の指示）。`,
      `Reopen ${idList(s, lang)} and set its Status to ${to} (a human's instruction).`,
    );
  },
  abandon: (s, _w, lang) =>
    say(
      lang,
      `${idList(s, lang)} をやめ、Status を abandoned にします（人の指示）。`,
      `Abandon ${idList(s, lang)} and set its Status to abandoned (a human's instruction).`,
    ),
  undo_done: (s, _w, lang) =>
    say(
      lang,
      `${idList(s, lang)} の done を取り消し、Status を todo・in_progress・review のどれかに戻します（人の指示）。`,
      `Undo done for ${idList(s, lang)} and return the Status to todo, in_progress, or review (a human's instruction).`,
    ),
  status: (s, _w, lang) =>
    say(
      lang,
      `${idList(s, lang)} の作業の様子を教えます（データは書き換えません）。`,
      `Tell how the work on ${idList(s, lang)} is going (no data changes).`,
    ),
  explain: (s, _w, lang) =>
    say(
      lang,
      `${idList(s, lang)} の中身を、文字の図を入れて平たく説明します（データもファイルも書き換えません）。`,
      `Explain ${idList(s, lang)} in plain words with text diagrams (no data or file changes).`,
    ),
  retro: (s, _w, lang) =>
    say(
      lang,
      `${idList(s, lang)} を数字の要約とチームの観点の指標から振り返り、承認を得た改善を起票します。`,
      `Look back on ${idList(s, lang)} from a summary of its numbers and the metrics of the team's perspectives, and file the approved improvements as tickets.`,
    ),
  config: (_s, _w, lang) =>
    say(
      lang,
      "deguboard の設定の項目を説明し、変更は前と後の差の承認を得てから書きます。",
      "Explain the deguboard settings, and write a change only after approval of before → after.",
    ),
  free: (s, _w, lang) =>
    s.length > 0
      ? say(
          lang,
          `${idList(s, lang)} について、Skill は使わず指示のとおりに進めます。`,
          `Regarding ${idList(s, lang)}, proceed as instructed without using a Skill.`,
        )
      : say(
          lang,
          "Skill は使わず、指示のとおりに進めます。",
          "Proceed as instructed without using a Skill.",
        ),
};

/**
 * 設定の項目から頼むとき（設定画面の行。AskConfigItem）の頼むことと文。候補はこの 1 つだけで、名前と Skill は ACTIONS の同じ頼むことから取る。
 * 葉の項目と workflow.yaml の項目は /dgconfig にキーを渡す（説明するか変えるかは指示が決め、指示がなければ Skill が説明する）。
 * 観点は /dgretro に渡す。guide-retro は Iteration の後ろの ID を観点として読むので、Iteration のない呼び出しでは観点の ID を頼みごとの 1 行で渡し、
 * Iteration は Skill が直近に閉じたものを示して確かめる
 */
const ITEM_ASK: {
  [K in AskConfigItem["kind"]]: {
    action: AskAction;
    /** Skill の呼び出しの後ろに並べるもの */
    args(item: Extract<AskConfigItem, { kind: K }>): string[];
    /** Skill の呼び出しの次の行の頼みごと。要らなければ空 */
    intent(item: Extract<AskConfigItem, { kind: K }>, lang: AskLanguage): string;
    /** 文章だけの形の頼む 1 文 */
    text(item: Extract<AskConfigItem, { kind: K }>, lang: AskLanguage): string;
    /** 候補の下に出す 1 文（依頼文には入れない） */
    meaning(item: Extract<AskConfigItem, { kind: K }>, lang: AskLanguage): string;
  };
} = {
  field: {
    action: "config",
    args: (item) => [item.key],
    intent: () => "",
    text: (item, lang) =>
      say(
        lang,
        `deguboard の設定（config.yaml）の項目 ${item.key} を説明してください。変更は、前と後の差とチームか個人（--local）かを見せて、承認を得てから dg config set で書いてください。`,
        `Explain the deguboard setting ${item.key} (config.yaml). For a change, show before → after and team or personal (--local), and write it with dg config set only after I approve.`,
      ),
    meaning: (item, lang) =>
      say(
        lang,
        `${item.key} の意味・今の値・既定の値・範囲を説明し、変更は前と後の差の承認を得てから書きます。`,
        `Explain ${item.key} (meaning, current value, default, scope), and write a change only after approval of before → after.`,
      ),
  },
  perspective: {
    action: "retro",
    args: () => [],
    intent: (item, lang) =>
      say(lang, `観点 ${item.id} だけで振り返って`, `Look back by the perspective ${item.id} only`),
    text: (item, lang) =>
      say(
        lang,
        `直近に閉じた Iteration を示して確かめてから、観点 ${item.id}（retro.perspectives）だけで振り返ってください（定義のない観点には指標を提案して承認した定義だけを記録し、定義のある指標は直近の回と比べて傾向を出し、根拠つきの Keep / Problem / Try を示して、承認を得た改善だけを起票する）。`,
        `Suggest the Iteration closed last and confirm it with me, then look back on it by the perspective ${item.id} (retro.perspectives) only: propose metrics if the perspective has no definition and record only the definitions I approve, compute the defined metrics with the trend against the recent Iterations, give Keep / Problem / Try with a basis, and file only the improvements I approve as tickets.`,
      ),
    meaning: (item, lang) =>
      say(
        lang,
        `直近に閉じた Iteration を、観点 ${item.id} だけで振り返ります（Iteration は Skill が確かめます）。`,
        `Look back on the Iteration closed last by the perspective ${item.id} only (the Skill confirms the Iteration).`,
      ),
  },
  workflow: {
    action: "config",
    args: (item) => [item.key],
    intent: () => "",
    text: (item, lang) =>
      say(
        lang,
        `deguboard の Workflow（workflow.yaml）の ${item.key} を説明してください。変更は、前と後の差を見せて、承認を得てから dg workflow set で書いてください。`,
        `Explain ${item.key} of the deguboard Workflow (workflow.yaml). For a change, show before → after, and write it with dg workflow set only after I approve.`,
      ),
    meaning: (item, lang) =>
      say(
        lang,
        `${item.key}（workflow.yaml）の意味・今の値・既定の値を説明し、変更は前と後の差の承認を得てから書きます。`,
        `Explain ${item.key} of workflow.yaml (meaning, current value, default), and write a change only after approval of before → after.`,
      ),
  },
};

/** 設定の項目から頼むときの定義（ITEM_ASK）を、項目の種類に合わせて引く */
function itemAsk(item: AskConfigItem) {
  const def = ITEM_ASK[item.kind] as (typeof ITEM_ASK)[AskConfigItem["kind"]];
  return {
    action: def.action,
    args: () => (def.args as (i: AskConfigItem) => string[])(item),
    intent: (lang: AskLanguage) =>
      (def.intent as (i: AskConfigItem, l: AskLanguage) => string)(item, lang),
    text: (lang: AskLanguage) =>
      (def.text as (i: AskConfigItem, l: AskLanguage) => string)(item, lang),
    meaning: (lang: AskLanguage) =>
      (def.meaning as (i: AskConfigItem, l: AskLanguage) => string)(item, lang),
  };
}

/** 依頼文に使う Skill の名前（dg<トピック>）。dg skill install で配る名前と一致することを cli のテストで確かめる */
export const ASK_SKILLS: readonly string[] = [
  ...new Set(Object.values(ACTIONS).flatMap((a) => (a.skill ? [a.skill] : []))),
];

/**
 * dg の Skill（ASK_SKILLS のどれかの <名前>/SKILL.md）が、Skill のディレクトリ（Adapter の skillDirs）のどれかにあるか。
 * 中身の印は見ない（手を加えた Skill も呼べば動く）
 */
export async function askSkillInstalled(dirs: readonly string[]): Promise<boolean> {
  const paths = dirs.flatMap((dir) => ASK_SKILLS.map((name) => join(dir, name, "SKILL.md")));
  const found = await Promise.all(
    paths.map((path) =>
      access(path).then(
        () => true,
        () => false,
      ),
    ),
  );
  return found.includes(true);
}

/** 頼むことで人が打つ手。buildAsk が人に回すかを決めるのと askHumanChecks は、ここから同じ手を得る */
function humanSteps(action: AskAction, s: Subjects, w: Within | undefined): HumanStep[] {
  return ACTIONS[action].human?.(s, w) ?? [];
}

/** 頼むことを人に回すか決めるときに、エージェントに拒むコマンド（BuildAskInput の humanOnly）と照らす操作の名前。名前が commands にあることをテストで確かめる */
export function askHumanChecks(action: AskAction, s: Subjects, within?: string): string[] {
  return humanSteps(action, s, withinOf(s, within)).flatMap((h) => h.check);
}

/**
 * 対象の種類と状態から、頼むことの候補を決める。先頭がおすすめ。
 * within（対象のチケットが入っている Iteration・Epic）を渡し、チケットがどれもそこに入っていて終わっていなければ、外すを変える（change）の後（変えるがなければ自由にの前）に足す。
 * 検討する（discuss）は、終わっていないチケット（複数可）と開いている 1 つの Iteration・Epic に、変える（外すがあればその後）の次（変えるがなければ自由にの前）に足す。
 * 答えの決まった変えると、これから決める検討するを隣に並べるため。どの並びも変えるから始まらないので、おすすめ（先頭）にはならない
 * 説明する（explain）は読むだけなので、チケット（どの Status でも、複数可）と 1 つの Iteration・Epic（閉じたものも）に、自由にの直前に足す。
 * どの並びも自由にで終わり、自由にだけの並びはないので、おすすめ（先頭）にはならない。Plan と種類の混ざった対象には出さない
 * place は頼む場所（ASK_PLACES）。場所によって候補が変わるものだけに使う（振り返るは historyRow の閉じた Iteration だけ）
 */
function askActions(s: Subjects, within?: string, place?: AskPlace): AskAction[] {
  let actions = baseActions(s, place);
  const tickets = only(s, "ticket");
  const open = tickets && !tickets.some((t) => isTerminal(t.status as Status));
  if (withinOf(s, within) && open) actions = afterChange(actions, "remove");
  const container = single(s, "iteration") ?? single(s, "epic");
  if (open || (container && container.status !== "closed"))
    actions = afterChange(actions, "discuss");
  if (tickets || container) actions = [...actions.slice(0, -1), "explain", ...actions.slice(-1)];
  return actions;
}

/** 変える（とその後の外す）の次に action を挟む。変えるがなければ自由にの前 */
function afterChange(actions: readonly AskAction[], action: AskAction): AskAction[] {
  const last = Math.max(actions.indexOf("change"), actions.indexOf("remove"));
  const at = last >= 0 ? last + 1 : actions.indexOf("free");
  return [...actions.slice(0, at), action, ...actions.slice(at)];
}

function baseActions(s: Subjects, place?: AskPlace): AskAction[] {
  // 対象なしは、Skill を持つ頼むことを流れの順にすべて出し（Skill が対象を聞く）、その後に設定の説明と変更（config。対象の ID を持たないので、ここにだけ出す）、最後に自由に。対象がないと意味のないもの（外す・分ける・done の取り消し・止まった作業の再開（resume）・承認）と、閉じた Iteration の振り返るは出さない。閉じた Iteration・Epic の再開（reopen）は対象なしでも出す
  if (s.length === 0)
    return [
      "create",
      "create_iteration",
      "create_epic",
      "assign",
      "inspect",
      "plan",
      "work",
      "status",
      "explain",
      "all",
      "done",
      "release",
      "change",
      "discuss",
      "close",
      "reopen",
      "abandon",
      "config",
      "free",
    ];

  const tickets = only(s, "ticket");
  if (tickets) {
    const all = (status: string) => tickets.every((t) => t.status === status);
    if (all("review")) return ["done", "change", "inspect", "free"];
    if (all("done")) return ["create", "undo_done", "free"];
    if (all("abandoned")) return ["create", "free"];
    if (all("in_progress"))
      return tickets.some(isStalled)
        ? ["resume", "status", "change", "free"]
        : ["status", "change", "free"];
    if (all("todo")) {
      // Iteration に入れてから進める（todo・abandoned のほかは Iteration が要る）
      if (tickets.some((t) => t.iteration === null))
        return ["assign", "create_iteration", "change", "split", "inspect", "abandon", "free"];
      // closed の Iteration に残った持ち越しは、計画より先に別の Iteration へ割り当てる
      if (tickets.some((t) => t.iteration_status === "closed"))
        return [
          "assign",
          "create_iteration",
          "plan",
          "change",
          "split",
          "inspect",
          "abandon",
          "free",
        ];
      if (tickets.length > 1) return ["plan", "assign", "inspect", "abandon", "free"];
      // 着手可でも、planned の Iteration（バックログ）ではまず計画を立て、active の Iteration（カンバン）なら進める
      if (tickets[0]!.deps_done)
        return tickets[0]!.iteration_status === "active"
          ? ["work", "plan", "change", "split", "inspect", "abandon", "free"]
          : ["plan", "work", "change", "split", "inspect", "abandon", "free"];
      return ["inspect", "change", "split", "plan", "abandon", "free"];
    }
    return ["inspect", "assign", "free"];
  }

  const it = single(s, "iteration");
  if (it) {
    // 振り返るは履歴の見出しからだけ（閉じた Iteration の詳細には出さない）
    if (it.status === "closed")
      return [...(place === "historyRow" ? (["retro"] as const) : []), "assign", "reopen", "free"];
    const rest: AskAction[] = ["create", "assign", "change", "close", "inspect", "free"];
    if (it.status === "active" && it.complete) return ["release", "plan", "all", ...rest];
    return it.status === "active" ? ["plan", "all", "release", ...rest] : ["plan", "all", ...rest];
  }

  const ep = single(s, "epic");
  if (ep)
    return ep.status === "closed"
      ? ["create", "reopen", "free"]
      : ["create", "assign", "plan", "change", "close", "inspect", "free"];

  const plan = single(s, "plan");
  if (plan) {
    if (plan.status === "closed") return ["inspect", "free"];
    if (plan.status === "pending_approval") return ["approve", "plan", "free"];
    return plan.complete ? ["done", "free"] : ["work", "plan", "done", "free"];
  }

  // 種類の混ざった対象や、複数の Iteration・Epic・Plan
  return ["inspect", "plan", "free"];
}

/**
 * 対象のない候補の頼むことの 1 文（UI-15）。ID の代わりに対象を指す言葉で書き、空白で始めない。
 * 対象なしの候補（baseActions）に出ないものは置かない。ここにない候補（起票・Iteration・Epic・点検・設定・自由に）は、対象がなくても MEANING の文を使う
 */
const NO_TARGET: Partial<Record<AskAction, { ja: string; en: string }>> = {
  change: { ja: "指示のとおりに直します。", en: "Edit as instructed." },
  discuss: {
    ja: "論点を人と選択肢で決め、前後の差の承認を得てから反映します（議論の間はデータを書き換えません）。",
    en: "Settle the open points with a human through choices, and reflect them after approval of before → after (no data changes while discussing).",
  },
  assign: {
    ja: "指示のチケットを合う Iteration・Epic に割り当てます。",
    en: "Assign the tickets to a fitting Iteration or Epic.",
  },
  plan: {
    ja: "指示の内容を進める Plan を立て、承認を待ちます。",
    en: "Make a Plan for the instructions and wait for approval.",
  },
  work: { ja: "指示の内容を進めます。", en: "Proceed with the instructions." },
  all: {
    ja: "指示の内容を最後まで進めます（承認の場所は手順どおり）。",
    en: "Take the instructions all the way through, pausing for approval where the steps say to.",
  },
  done: {
    ja: "PR のマージを照合し、残った受け入れ条件を確かめて、Status を done にします。",
    en: "Reconcile the PR merges, verify the remaining acceptance criteria, and set the Status to done.",
  },
  release: {
    ja: "リリースします。リリースの PR のマージと公開の前に承認を求めます。",
    en: "Release, and ask for approval before merging the release PR and publishing.",
  },
  close: {
    ja: "Iteration・Epic を閉じ、Status を closed にします（人の指示）。",
    en: "Close the Iteration or Epic and set its Status to closed (a human's instruction).",
  },
  reopen: {
    ja: "閉じた Iteration・Epic を再開します（人の指示）。",
    en: "Reopen the closed Iteration or Epic (a human's instruction).",
  },
  abandon: {
    ja: "指示のチケットをやめ、Status を abandoned にします（人の指示）。",
    en: "Abandon the tickets and set their Status to abandoned (a human's instruction).",
  },
  status: {
    ja: "進んでいるチケットの作業の様子を教えます（データは書き換えません）。",
    en: "Tell how the work on an in-progress ticket is going (no data changes).",
  },
  explain: {
    ja: "チケット・Epic・Iteration の中身を、文字の図を入れて平たく説明します（データもファイルも書き換えません）。",
    en: "Explain what a ticket, Epic, or Iteration is about in plain words with text diagrams (no data or file changes).",
  },
};

/** 頼むことの説明の 1 文（UI-15） */
export function askMeaning(
  action: AskAction,
  s: Subjects,
  within?: string,
  lang: AskLanguage = "ja",
): string {
  const none = s.length === 0 ? NO_TARGET[action] : undefined;
  if (none) return say(lang, none.ja, none.en);
  return MEANING[action](s, withinOf(s, within), lang);
}

/** item（設定の項目）を渡すと、対象は見ずにその項目の候補 1 つだけを返す（対象と一緒には頼めない。buildAsk が確かめる） */
export function askCandidates(
  s: Subjects,
  within?: string,
  lang: AskLanguage = "ja",
  place?: AskPlace,
  item?: AskConfigItem,
): AskCandidate[] {
  if (item) {
    const def = itemAsk(item);
    const skill = ACTIONS[def.action].skill;
    return [
      {
        action: def.action,
        label: ACTIONS[def.action].label([]),
        skill: skill && `/${skill}`,
        skill_summary: skill ? skillSummary(skill, lang) : null,
        recommended: true,
        meaning: def.meaning(lang),
      },
    ];
  }
  const w = withinOf(s, within);
  return askActions(s, within, place).map((action, n) => {
    const skill = ACTIONS[action].skill;
    return {
      action,
      label: ACTIONS[action].label(s, w),
      skill: skill && `/${skill}`,
      skill_summary: skill ? skillSummary(skill, lang) : null,
      recommended: n === 0,
      meaning: askMeaning(action, s, within, lang),
    };
  });
}

/** Plan の承認の状態の日本語の表示名（line の日本語の形に使う） */
const PLAN_STATE_LABEL: Record<PlanState, string> = {
  pending_approval: "承認待ち",
  approved: "承認済み",
  closed: "閉じた",
};

/** Plan の承認の状態の英語の表示名（sub と、line の英語の形に使う） */
const PLAN_STATE_LABEL_EN: Record<PlanState, string> = {
  pending_approval: "Awaiting approval",
  approved: "Approved",
  closed: "Closed",
};

/** 画面の札の添え字（AskTarget の sub）。Plan の状態は候補の名前と同じく英語で返し、画面が表示言語に訳す（trCore） */
function targetSub(t: AskSubject): string {
  return t.kind === "plan" ? PLAN_STATE_LABEL_EN[t.status] : t.status;
}

/** Skill を持つ頼むことの文章だけの形に添える、その段階の手順を読む 1 文。トピックは Skill の呼び出し（`/dgplan`）から `/dg` を除いたもの */
export const askGuideLine = (skill: string, lang: AskLanguage = "ja") => {
  const command = `\`dg guide ${skill.replace(/^\/dg/, "")}\``;
  return say(
    lang,
    `手順は ${command} を読み、そのとおりに進めてください。`,
    `Read ${command} for the steps and follow them.`,
  );
};

/**
 * AskTarget の line。ID とタイトル（と Status・Iteration）だけで、本文は入れない。
 * 区切りと「Iteration なし」・Plan の状態は定型の文の言語（lang）で組み、タイトルは訳さない
 */
function targetLine(t: AskSubject, lang: AskLanguage): string {
  const quote = (title: string) => say(lang, `「${title}」`, ` "${title}"`);
  const paren = (parts: readonly string[]) =>
    say(lang, `（${parts.join(", ")}）`, ` (${parts.join(", ")})`);
  switch (t.kind) {
    case "ticket":
      return `${t.id}${quote(t.title)}${paren([t.status, t.iteration ?? say(lang, "Iteration なし", "No Iteration")])}`;
    case "iteration":
      return `Iteration ${t.id}${quote(t.title)}${paren([t.status])}`;
    case "epic":
      return `Epic ${t.id}${quote(t.title)}${paren([t.status])}`;
    case "plan": {
      const state = say(lang, PLAN_STATE_LABEL[t.status], PLAN_STATE_LABEL_EN[t.status]);
      const parts = [state, t.tickets.join(" ")].filter(Boolean);
      return `Plan ${t.id}${say(lang, `（${parts.join("、")}）`, ` (${parts.join(", ")})`)}`;
    }
  }
}

export interface BuildAskInput {
  subjects: Subjects;
  /** 省けばおすすめ */
  action?: AskAction | undefined;
  note?: string | undefined;
  /** 省けば skill。ask コマンドは省かれたら Skill の有無（askSkillInstalled）から決めて渡す */
  format?: AskFormat | undefined;
  /** エージェントに拒むコマンドの名前（Workflow の governance が human_only の操作。workflow/resolve.ts の commandsRejectedForAgent） */
  humanOnly?: readonly string[] | undefined;
  /** 対象のチケットが入っている Iteration・Epic（詳細の中の行から頼むとき）。外すの候補が出る */
  within?: string | undefined;
  /** 頼む場所（履歴の見出しなど）。場所によって候補が変わる */
  place?: AskPlace | undefined;
  /** 定型の文の言語。省けば日本語。指示とチケットの中身は変えない */
  language?: AskLanguage | undefined;
  /** 設定の項目から頼む（設定画面の行）。対象と一緒には渡せない。候補はその項目の 1 つだけになる */
  item?: AskConfigItem | undefined;
}

/** 依頼文を作る。頼むことが候補になければ UsageError */
export function buildAsk(input: BuildAskInput): AskView {
  const s = input.subjects;
  const format = input.format ?? "skill";
  const lang = input.language ?? "ja";
  const item = input.item;
  if (item && s.length > 0)
    throw new UsageError(
      `A settings item (${item.key}) cannot be asked together with targets (${ids(s).join(", ")})`,
    );
  const candidates = askCandidates(s, input.within, lang, input.place, item);
  const w = withinOf(s, input.within);
  const chosen = input.action ?? candidates[0]!.action;
  const candidate = candidates.find((c) => c.action === chosen);
  if (!candidate)
    throw new UsageError(
      `${chosen} is not a candidate ask for this target`,
      `Candidates: ${candidates.map((c) => `${c.action} (${c.label})`).join(", ")}`,
    );
  const def = ACTIONS[chosen];
  const targets = s.map((t) => ({ ...t, line: targetLine(t, lang), sub: targetSub(t) }));
  const view = {
    targets,
    key: item?.key ?? null,
    candidates,
    action: chosen,
    label: candidate.label,
    skill: candidate.skill,
    format,
  };

  // 人に限った操作と遷移は、依頼しても TRANSITION_REJECTED になるので、人が打つコマンドを返す
  const humanOnly = new Set(input.humanOnly ?? []);
  const steps = humanSteps(chosen, s, w);
  const hit = [...new Set(steps.flatMap((h) => h.check.filter((c) => humanOnly.has(c))))];
  const workflowDenied = steps.flatMap((h) => (h.denied ? [h.denied] : []));
  if (hit.length > 0 || workflowDenied.length > 0)
    return {
      ...view,
      kind: "command",
      human_only: hit,
      workflow_denied: workflowDenied,
      text: steps.map((h) => h.command).join("\n"),
    };

  const note = input.note?.trim();
  if (chosen === "free" && s.length === 0 && !note)
    throw new UsageError("A free-form ask needs a target or an instruction (note)");
  // 題・本文・Status はエージェントが dg で読むので、依頼文には ID だけを入れる（読んだ時点の写しが古くならないため）
  const lines: string[] = [];
  if (item) {
    // 設定の項目から頼む文は ITEM_ASK が組む。形は下の対象からの依頼文と同じ（Skill の形は呼び出しと頼みごと、文章だけの形は頼む 1 文と dg の呼び方と guide の一文）
    const idef = itemAsk(item);
    if (format === "skill" && candidate.skill) {
      lines.push([candidate.skill, ...idef.args()].join(" "));
      const intent = idef.intent(lang);
      if (intent) lines.push(intent);
    } else {
      lines.push(idef.text(lang), say(lang, ASK_DG_USAGE, ASK_DG_USAGE_EN));
      if (candidate.skill) lines.push(askGuideLine(candidate.skill, lang));
    }
  } else if (format === "skill" && candidate.skill) {
    // Skill の形は呼び出しと指示だけ。呼び出しで頼むことが決まらないものは、ActionDef.intent の短い頼みごとを挟む
    lines.push(
      def.bare ? candidate.skill : [candidate.skill, ...ids(def.args?.(s) ?? s)].join(" "),
    );
    const intent = def.intent?.(s, w, lang);
    if (intent) lines.push(intent);
  } else {
    // 文章だけの形と Skill を使わない頼むことは、頼む 1 文と dg の呼び方を添える。Skill を持つ頼むことには、その段階の guide を読む 1 文も添える
    const text = def.text(s, w, lang);
    // 対象なしの依頼文には、先に何の対象かを聞かせる行を置く（noTargetOk と free は聞く対象がないので置かない）
    if (text && s.length === 0 && !def.noTargetOk) lines.push(say(lang, ASK_FIRST, ASK_FIRST_EN));
    if (text) lines.push(text);
    lines.push(say(lang, ASK_DG_USAGE, ASK_DG_USAGE_EN));
    // Skill を持つ頼むことは、Skill と同じ手順（承認や品質ゲート）で進むよう、その段階の guide を読ませる
    if (candidate.skill) lines.push(askGuideLine(candidate.skill, lang));
  }
  if (note) lines.push(note);
  return { ...view, kind: "prompt", human_only: [], workflow_denied: [], text: lines.join("\n") };
}

/**
 * 今の Status からの動きのうち、Workflow がエージェントに拒む行き先（権限の値が human_only）。人の承認で進める行き先は入れない
 * （エージェントが --approved-by を付けて進める）。Workflow が読めなければ空（move のときに拒否される）
 */
function agentDenied(store: Store, t: { status: Status }): string[] {
  const wf = store.workflow;
  if (!wf) return [];
  return STATUSES.filter((to) => {
    if (to === t.status) return false;
    const policy = operationPolicy(wf.resolved, {
      command: "ticket.move",
      move: { from: t.status, to },
    });
    return judgeDecisions(policy.decisions, "agent") === "reject";
  });
}

/** ID から対象を引く。種類は頭の文字で決めるので、番号だけは受けない */
function askSubjectOf(store: Store, ref: string, running: ReadonlySet<string>): AskSubject {
  const kind = idKindOf(ref);
  if (!kind || !parseId(ref, kind))
    throw new UsageError(`${ref} is not a target ID (write it like t12, s3, e2, or p7)`);
  switch (kind) {
    case "ticket": {
      const t = store.require("ticket", ref).data;
      return {
        kind,
        id: t.id,
        title: t.title,
        status: t.status,
        iteration: t.iteration ?? null,
        iteration_status: t.iteration
          ? (store.iterations.get(t.iteration)?.data.status ?? null)
          : null,
        epic: t.epic ?? null,
        deps_done: store.depsDone(t),
        running: running.has(t.id),
        agent_denied: agentDenied(store, t),
      };
    }
    case "iteration": {
      const it = store.require("iteration", ref).data;
      return {
        kind,
        id: it.id,
        title: it.name,
        status: it.status,
        complete: isFinishedSet(ticketsInIteration(store, it.id).map((t) => t.data.status)),
      };
    }
    case "epic": {
      const ep = store.require("epic", ref).data;
      return { kind, id: ep.id, title: ep.title, status: ep.status };
    }
    case "plan": {
      const p = store.require("plan", ref).data;
      return {
        kind,
        id: p.id,
        status:
          p.closed_at !== undefined
            ? "closed"
            : p.pending_approval
              ? "pending_approval"
              : "approved",
        tickets: p.tickets,
        complete: isFinishedSet(p.tickets.map((id) => store.tickets.get(id)?.data.status)),
      };
    }
  }
}

export const ask = defineCommand({
  name: "ask",
  group: "ask",
  summary:
    "Create request text to paste to an agent (read-only). From the kind and state of the targets, returns the candidate actions and the suggested one (first), and composes the text from the action, the instruction, the format (Skill or text only), and the language (fixed text in Japanese or English). For an action that comes down to one operation, if the Workflow limits that operation (governance: creating a ticket, closing or reopening an Epic) or the move of the Status to people (a value of human_only), it returns the dg command for a person to run",
  input: z.object({
    targets: z
      .array(z.string().min(1))
      .default([])
      .describe(
        "Target IDs (t12, s3, e2, p7; more than one allowed). Omit for no target: the candidates are the actions that start without a target (creating a ticket, Iteration, or Epic, assigning, inspecting, planning, working, reading the status of work, explaining a target, running everything, marking done, releasing, changing, discussing, closing, reopening, abandoning, explaining or changing the settings, or a free instruction), and the Skill or the agent asks for the target",
      ),
    action: z
      .enum(ASK_ACTIONS)
      .optional()
      .describe(
        "Action. When omitted, the suggested one (first in candidates). An action that is not in the candidates is a usage error",
      ),
    note: z.string().optional().describe("Instruction added to the request text"),
    format: z
      .enum(ASK_FORMATS)
      .optional()
      .describe(
        "skill gives only the Skill call and the instruction; text gives one line asking for the action, the dg command, and (for actions that have a Skill) one line to read guide, plus the instruction. The action with no Skill (free) uses the text form even when skill is given. When omitted, uses skill if dg's Skill is in the place dg skill install writes to (under the repository or the home directory), otherwise text",
      ),
    within: z
      .string()
      .optional()
      .describe(
        "The Iteration or Epic that the target tickets are in (s3, e2). Passed when asking from a row in the details; if every ticket is in it, 'remove from it' is added as a candidate",
      ),
    place: z
      .enum(ASK_PLACES)
      .optional()
      .describe(
        "Where the ask is made from, the screen's kind of row or heading (boardTicket, boardHeading, backlogHeading, historyRow, detailTitle, detailTicket, configRow). Only historyRow changes the candidates: from a History row or heading on a closed Iteration, retro (retrospective) is added. The other places give the same candidates as omitting it (a row of the settings screen passes its item with key)",
      ),
    key: z
      .string()
      .min(1)
      .optional()
      .describe(
        "A settings item to ask about, as the rows of the settings screen do, with no targets. A key of dg config show --fields (commit.mode) gives the single candidate config, which calls /dgconfig with the key. A perspective of the retrospective (retro.perspectives.<id>) gives the single candidate retro, which asks /dgretro to look back by that perspective only (the Skill confirms the Iteration closed last). An item of workflow.yaml (workflow.<key>, with the key of a section or a row of sections in dg workflow show: workflow.flow, workflow.flow.assign) gives the single candidate config, which calls /dgconfig with the key (the Skill explains it, and writes a change with dg workflow set only after approval). A key that is none of these, or a key together with targets, is a usage error",
      ),
    language: z
      .enum(ASK_LANGUAGES)
      .optional()
      .describe(
        "Language of the fixed text in the request (the one-line ask, the dg command, the one line to read guide, and the request line after the Skill). Defaults to ja when omitted. Instructions and ticket content stay in the words they were written in",
      ),
  }),
  write: false,
  needs: "store",
  positionals: ["targets"],
  async run(ctx, input) {
    const refs = input.targets.map((r) => r.trim());
    const running = await runningTickets(ctx.repo, refs);
    // 形式を省けば、Skill を入れていない人には貼っても動く文章の形にする（人が選んだ形式はそのまま）
    const dirs = agentSkillDirs({ env: ctx.env ?? process.env, topLevel: ctx.repo.topLevel });
    const format = input.format ?? ((await askSkillInstalled(dirs)) ? "skill" : "text");
    return ok(
      buildAsk({
        subjects: subjectsOf(ctx.store, refs, running),
        action: input.action,
        note: input.note,
        format,
        // Workflow が読めなければ空（依頼文を返し、操作のときに拒否される）
        humanOnly: ctx.store.workflow ? commandsRejectedForAgent(ctx.store.workflow.resolved) : [],
        within: withinRef(ctx.store, input.within),
        place: input.place,
        language: input.language,
        item: itemRef(ctx, input.key),
      }),
    );
  },
});

/** 画面の 1 か所（行・見出し）の候補。key は askMenuKey の形（対象の ID を空白でつなぎ、場所（within）があれば @、頼む場所（place）があれば #、設定の項目があれば = を付けて後ろに置く。空なら対象なし） */
export interface AskMenu {
  key: string;
  /** 対象の種類と状態から決めた候補（ask の candidates と同じ）。先頭がおすすめ。引けなければ空 */
  candidates: AskCandidate[];
  /** 対象を引けなかった理由（消えたチケットなど）。引けたら null */
  error: string | null;
}

export const askMenu = defineCommand({
  name: "ask-menu",
  group: "ask",
  summary:
    "Return the candidate actions for each screen row or heading together (suggested one first) (read-only). Each set gets the same result as ask's candidates; a set that cannot be looked up puts the reason in error. Used by the callouts on screen (the details of the VS Code left panel and editor panel)",
  input: z.object({
    sets: z
      .array(z.string())
      .default([])
      .describe(
        'Sets of targets (IDs separated by spaces: t12, "t1 t2", s3). An empty string means no target. An Iteration or Epic with @ ("t12 @s3") means where the tickets are (ask\'s within). A place with # ("s3 #historyRow") means the screen row or heading it is asked from (ask\'s place). A settings item with = ("=commit.mode", "=workflow.flow.assign", with no targets) means a row of the settings screen (ask\'s key)',
      ),
    language: z
      .enum(ASK_LANGUAGES)
      .optional()
      .describe(
        "Language of the candidate's one-line meaning. Defaults to ja when omitted. Pass the display language of the screen",
      ),
  }),
  write: false,
  needs: "store",
  positionals: ["sets"],
  async run(ctx, input) {
    const keys = [...new Set(input.sets.map(normalizeKey))];
    const running = await runningTickets(
      ctx.repo,
      keys.flatMap((k) => parseAskMenuKey(k).refs),
    );
    return ok(
      keys.map((key): AskMenu => {
        try {
          const { refs, within, place, item } = parseAskMenuKey(key);
          const found = itemRef(ctx, item);
          if (found && refs.length > 0)
            throw new UsageError(
              `A settings item (${found.key}) cannot be asked together with targets (${refs.join(", ")})`,
            );
          const candidates = askCandidates(
            subjectsOf(ctx.store, refs, running),
            withinRef(ctx.store, within),
            input.language,
            placeRef(place),
            found,
          );
          return { key, candidates, error: null };
        } catch (e) {
          return { key, candidates: [], error: e instanceof Error ? e.message : String(e) };
        }
      }),
    );
  },
});

/**
 * ask-menu の組の鍵。対象の ID を空白でつなぎ、場所（within）があれば @ を、頼む場所（place）があれば # を、設定の項目（item。ask の key）があれば = を付けて、後ろに置く（返す key はこの形）。
 * web は core を実行時に取り込めないので同じ書式を写し（ask-key.ts）、一致を web のテストで確かめる
 */
export function askMenuKey(
  refs: readonly string[],
  within?: string,
  place?: string,
  item?: string,
): string {
  return [
    ...refs,
    ...(within ? [`@${within}`] : []),
    ...(place ? [`#${place}`] : []),
    ...(item ? [`=${item}`] : []),
  ].join(" ");
}

/** 組の文字列を対象と場所（@ を付けた 1 つ）と頼む場所（# を付けた 1 つ）と設定の項目（= を付けた 1 つ）に分ける。重ねたら後のもの */
export function parseAskMenuKey(key: string): {
  refs: string[];
  within: string | undefined;
  place: string | undefined;
  item: string | undefined;
} {
  const tokens = key.split(/\s+/).filter(Boolean);
  const last = (mark: string) =>
    tokens
      .filter((t) => t.startsWith(mark))
      .at(-1)
      ?.slice(1);
  return {
    refs: tokens.filter((t) => !/^[@#=]/.test(t)),
    within: last("@"),
    place: last("#"),
    item: last("="),
  };
}

/** 組の文字列を、対象の ID の後に場所・頼む場所・設定の項目を置いた形にそろえる（返す key はこの形） */
function normalizeKey(key: string): string {
  const { refs, within, place, item } = parseAskMenuKey(key);
  return askMenuKey(refs, within, place, item);
}

/**
 * key（設定の項目）を確かめる。観点の ID は今の config の retro.perspectives から、Workflow の節と行は今の workflow.yaml から引く
 * （Workflow が読めなければ既定の節と行。dg workflow show が読めないときは画面も行を出せない）
 */
function itemRef(
  ctx: { config: { retro: { perspectives: Record<string, unknown> } }; store: Store },
  key: string | undefined,
): AskConfigItem | undefined {
  if (key === undefined || key.trim() === "") return undefined;
  return askConfigItem(
    key,
    Object.keys(ctx.config.retro.perspectives),
    askWorkflowKeys(ctx.store.workflow?.resolved ?? DEFAULT_WORKFLOW),
  );
}

/** within を確かめる。Iteration・Epic の ID でなければ使い方の誤り、なければ NOT_FOUND */
function withinRef(store: Store, within: string | undefined): string | undefined {
  const ref = within?.trim();
  if (!ref) return undefined;
  const kind = idKindOf(ref);
  if ((kind !== "iteration" && kind !== "epic") || !parseId(ref, kind))
    throw new UsageError(`${ref} is not an Iteration or Epic ID (write it like s3 or e2)`);
  return store.require(kind, ref).id;
}

/** place を確かめる。画面の場所の名前（ASK_PLACES）でなければ使い方の誤り */
function placeRef(place: string | undefined): AskPlace | undefined {
  if (place === undefined || place === "") return undefined;
  if (!(ASK_PLACES as readonly string[]).includes(place))
    throw new UsageError(
      `${place} is not a place (one of ${ASK_PLACES.join(", ")}, written like #historyRow)`,
    );
  return place as AskPlace;
}

/** チケットを含むときだけ、このマシンで実行中の Run があるチケットを読む */
async function runningTickets(
  repo: Parameters<typeof peekRunningRuns>[0],
  refs: readonly string[],
): Promise<ReadonlySet<string>> {
  if (!refs.some((r) => idKindOf(r) === "ticket")) return new Set();
  return new Set((await peekRunningRuns(repo)).map((r) => r.ticket));
}

/** ID から対象を引く。同じ対象を番号の書き方を変えて重ねたもの（t1 と t01 など）は 1 つにする */
function subjectsOf(
  store: Store,
  refs: readonly string[],
  running: ReadonlySet<string>,
): AskSubject[] {
  const subjects = [...new Set(refs)].map((r) => askSubjectOf(store, r, running));
  return subjects.filter((t, n) => subjects.findIndex((u) => u.id === t.id) === n);
}

export const askCommands = [ask, askMenu];
