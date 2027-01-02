import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  initializedFixture,
  reopenInitialized,
  runCleanups,
} from "../../test/helpers/commands-context.js";
import { overTestWorkflow } from "../../test/helpers/workflow.js";
import {
  ASK_ACTIONS,
  type AskAction,
  type AskPlace,
  ASK_DG_USAGE,
  ASK_DG_USAGE_EN,
  ASK_FIRST,
  ASK_FIRST_EN,
  DG_PATH_NOTE,
  DG_PATH_NOTE_EN,
  askGuideLine,
  ask,
  askCandidates,
  askConfigItem,
  ASK_PERSPECTIVE_KEY,
  ASK_WORKFLOW_KEY,
  askWorkflowKeys,
  askHumanChecks,
  askMeaning,
  askMenu,
  askMenuKey,
  parseAskMenuKey,
  buildAsk,
  skillSummary,
  SKILL_SUMMARY,
  type AskSubject,
  type AskView,
  type PlanState,
} from "./ask.js";
import { openContext } from "./context.js";
import { runCommand, type CommandContext } from "./define.js";
import { epicCreate } from "./epic.js";
import { iterationAdd, iterationClose, iterationCreate, iterationStart } from "./iteration.js";
import { planCreate } from "./plan.js";
import { commands } from "./registry.js";
import { runStart } from "./run.js";
import { ticketCreate, ticketMove, ticketUpdate } from "./ticket.js";
import { workflowSet } from "./workflow.js";
import { DEFAULT_WORKFLOW, resolveWorkflow } from "../workflow/resolve.js";

/** 既定の Workflow の節と行（ask の key の workflow. の後ろに受ける） */
const WORKFLOW_KEYS = askWorkflowKeys(DEFAULT_WORKFLOW);

/** 候補の頼むことだけを順に並べる（place は頼む場所。省けば場所なし） */
const askActions = (s: AskSubject[], within?: string, place?: AskPlace) =>
  askCandidates(s, within, "ja", place).map((c) => c.action);

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((c) => c()));
  await runCleanups();
});

const ticket = (over: Partial<Extract<AskSubject, { kind: "ticket" }>> = {}): AskSubject => ({
  kind: "ticket",
  id: "t265",
  title: "右の列を細くする",
  status: "todo",
  iteration: "s10",
  iteration_status: "active",
  epic: null,
  deps_done: true,
  running: false,
  ...over,
});
const iteration = (status: string, complete = false): AskSubject => ({
  kind: "iteration",
  id: "s10",
  title: "チケット詳細の改善",
  status,
  complete,
});
const epic = (status: string): AskSubject => ({
  kind: "epic",
  id: "e9",
  title: "溜まりを閉じる",
  status,
});

const planOf = (status: PlanState, complete = false): AskSubject => ({
  kind: "plan",
  id: "p33",
  status,
  tickets: ["t307"],
  complete,
});
/** 頼むことがどれも候補に出るよう、対象の種類と状態（と外すのための within）を並べる */
const SAMPLES: Array<[AskSubject[], string?]> = [
  [[]],
  [[ticket({ status: "review" })]],
  [[ticket({ status: "done" })]],
  [[ticket({ status: "abandoned" })]],
  [[ticket({ status: "in_progress" })]],
  [[ticket({ iteration: null, iteration_status: null })]],
  [[ticket({ iteration_status: "closed" })]],
  [[ticket(), ticket({ id: "t266" })]],
  [[ticket({ iteration_status: "active" })]],
  [[ticket({ deps_done: false })]],
  [[iteration("closed")]],
  [[iteration("active", true)]],
  [[iteration("active")]],
  [[iteration("planned")]],
  [[epic("closed")]],
  [[epic("open")]],
  [[planOf("closed")]],
  [[planOf("pending_approval")]],
  [[planOf("approved", true)]],
  [[planOf("approved")]],
  [[ticket(), epic("open")]],
  [[ticket()], "s10"],
  [[ticket({ epic: "e9" })], "e9"],
];

describe("依頼文の組み立て", () => {
  it("Skill 形式は Skill の呼び出しと指示だけで、題・説明の文・対象の一覧を入れない", () => {
    const view = buildAsk({
      subjects: [ticket({ status: "review" })],
      note: "  スクリーンショットも見て  ",
    });
    expect(view).toMatchObject({ action: "done", skill: "/dgdone", kind: "prompt" });
    expect(view.text).toBe("/dgdone t265\nスクリーンショットも見て");
    // 指示がなければ呼び出しの 1 行だけ。複数の対象は 1 行目に並べる
    expect(buildAsk({ subjects: [ticket(), ticket({ id: "t266" })], action: "plan" }).text).toBe(
      "/dgplan t265 t266",
    );
    // 題と Status・Iteration は画面の札のツールチップ（line）にだけ出す
    expect(view.text).not.toContain("右の列を細くする");
    expect(view.targets[0]!.line).toBe("t265「右の列を細くする」（review, s10）");
    expect(buildAsk({ subjects: [ticket({ iteration: null })] }).targets[0]!.line).toBe(
      "t265「右の列を細くする」（todo, Iteration なし）",
    );
  });

  it("札のツールチップ（line）は定型の文の言語の区切りで組み、タイトルは訳さない", () => {
    const lineOf = (subject: AskSubject, language: "ja" | "en") =>
      buildAsk({ subjects: [subject], language }).targets[0]!.line;
    const lines = (language: "ja" | "en") =>
      [ticket({ iteration: null }), iteration("active"), epic("open")].map((s) =>
        lineOf(s, language),
      );
    const planLine = (language: "ja" | "en") => lineOf(planOf("pending_approval"), language);
    expect(lines("ja")).toEqual([
      "t265「右の列を細くする」（todo, Iteration なし）",
      "Iteration s10「チケット詳細の改善」（active）",
      "Epic e9「溜まりを閉じる」（open）",
    ]);
    expect(planLine("ja")).toBe("Plan p33（承認待ち、t307）");
    expect(lines("en")).toEqual([
      't265 "右の列を細くする" (todo, No Iteration)',
      'Iteration s10 "チケット詳細の改善" (active)',
      'Epic e9 "溜まりを閉じる" (open)',
    ]);
    expect(planLine("en")).toBe("Plan p33 (Awaiting approval, t307)");
  });

  it("文章だけの形式は、対象の ID を含む頼む 1 文・dg の呼び方（--json --actor agent）・指示の 3 行になる", () => {
    const view = buildAsk({
      subjects: [ticket({ status: "review" })],
      format: "text",
      note: "急がない",
    });
    expect(view.text).toBe(
      [
        "t265 の PR のマージを照合し、残った受け入れ条件を確かめて片付けてください。",
        ASK_DG_USAGE,
        askGuideLine("/dgdone"),
        "急がない",
      ].join("\n"),
    );
    expect(ASK_DG_USAGE).toContain("--json --actor agent");
    // PATH に dg がないときの置き換えの案内も、文章の形式に入る
    expect(ASK_DG_USAGE).toContain(DG_PATH_NOTE);
    expect(view.text).toContain("mise run dg --");
    // CLI は npm に出さない（@deguboard/cli）ので、動かない npx deguboard を例に挙げない（t868）
    expect(view.text).not.toContain("npx");
    expect(view.text).not.toContain("/dgdone");
    expect(view.text).not.toContain("右の列を細くする");
    // 複数の対象は頼む 1 文に並べる
    expect(
      buildAsk({
        subjects: [ticket(), ticket({ id: "t266" })],
        action: "plan",
        format: "text",
      }).text.split("\n")[0],
    ).toBe("t265・t266 を進める Plan を立て、承認を待ってください。");
  });

  it("文章だけの形式は、Skill を持つ頼むことごとにその段階の guide を読む一文を最後の指示の前に添え、Skill を持たないものには添えない", () => {
    const topics: [AskAction, string][] = [
      ["create", "import"],
      ["create_iteration", "assign"],
      ["plan", "plan"],
      ["work", "work"],
      ["done", "done"],
      ["all", "all"],
      ["release", "release"],
      ["inspect", "inspect"],
      ["change", "change"],
      ["close", "change"],
      ["abandon", "change"],
    ];
    for (const [action, topic] of topics) {
      const subjects = action.startsWith("create")
        ? []
        : action === "release" || action === "all" || action === "close"
          ? [iteration("active")]
          : [ticket({ status: action === "done" ? "review" : "todo" })];
      const view = buildAsk({ subjects, action, format: "text", note: "指示" });
      const lines = view.text.split("\n");
      expect(view.skill).not.toBeNull();
      expect(lines.at(-2)).toBe(
        `手順は \`dg guide ${topic}\` を読み、そのとおりに進めてください。`,
      );
      expect(lines.at(-1)).toBe("指示");
    }
    // Skill を持たない頼むことは変わらない（guide の一文なし）
    const none = buildAsk({
      subjects: [ticket({ status: "in_progress" })],
      action: "free",
      format: "text",
    });
    expect(none.skill).toBeNull();
    expect(none.text).not.toContain("dg guide");
  });

  it("起票・作成は 1 行目に ID を並べず、行き先は次の行の短い頼みごとに書き、文章だけの形には --created-by human を添える", () => {
    for (const action of ["create", "create_iteration", "create_epic"] as const) {
      const view = buildAsk({ subjects: [], action });
      expect(view.text.split("\n")[0]).toBe(action === "create" ? "/dgimport" : "/dgassign");
      expect(buildAsk({ subjects: [], action, format: "text" }).text).toContain(
        "--created-by human",
      );
    }
    // 対象のない起票は呼び出しだけ。Iteration・Epic を作るは呼び出しだけでは決まらないので頼みごとを添える
    expect(buildAsk({ subjects: [], action: "create" }).text).toBe("/dgimport");
    expect(buildAsk({ subjects: [], action: "create_iteration" }).text).toBe(
      "/dgassign\nIteration を作って",
    );
    const into = buildAsk({ subjects: [iteration("active")], action: "create", note: "見出し" });
    expect(into.label).toBe("Create tickets in s10");
    expect(into.text).toBe("/dgimport\n起票して s10 に入れて\n見出し");
    expect(
      buildAsk({ subjects: [iteration("active")], action: "create", format: "text" }).text.split(
        "\n",
      )[0],
    ).toBe(
      "指示の内容をチケットにして s10 に入れてください（人の指示なので --created-by human を付ける）。",
    );
    // 分けるは ID だけの /dgimport（会話から直す）と同じ呼び出しになるので、分けることを添える
    const split = buildAsk({ subjects: [ticket()], action: "split", note: "画面と CLI で" });
    expect(split.text).toBe("/dgimport t265\nt265 を分けて\n画面と CLI で");
    expect(buildAsk({ subjects: [ticket()], action: "split", format: "text" }).text).toContain(
      "--created-by human",
    );
  });

  it("同じ呼び出しになる頼むことは、頼みごとの 1 行で区別する（組み直すと承認する・持ち越しとふつうの割り当て）", () => {
    const pending: AskSubject = {
      kind: "plan",
      id: "p3",
      status: "pending_approval",
      tickets: ["t1"],
      complete: false,
    };
    expect(buildAsk({ subjects: [pending], action: "approve" }).text).toBe("/dgplan p3");
    expect(buildAsk({ subjects: [pending], action: "plan" }).text).toBe(
      "/dgplan p3\np3 を組み直して",
    );
    // Plan でない対象の計画は呼び出しだけ
    expect(buildAsk({ subjects: [ticket()], action: "plan" }).text).toBe("/dgplan t265");
    expect(buildAsk({ subjects: [iteration("closed")], action: "assign" }).text).toBe(
      "/dgassign s10\ns10 の持ち越しを割り当てて",
    );
    expect(buildAsk({ subjects: [iteration("active")], action: "assign" }).text).toBe(
      "/dgassign s10",
    );
  });

  it("閉じる・再開・done の取り消し・やめるの文章だけの依頼文には「人の指示」と書き添える", () => {
    const cases: Array<[AskSubject, AskView["action"]]> = [
      [iteration("active"), "close"],
      [epic("open"), "close"],
      [iteration("closed"), "reopen"],
      [epic("closed"), "reopen"],
      [ticket({ status: "done" }), "undo_done"],
      [ticket(), "abandon"],
    ];
    for (const [subject, action] of cases) {
      const view = buildAsk({ subjects: [subject], action, format: "text" });
      expect(view.kind).toBe("prompt");
      expect(view.text).toContain("（人の指示");
    }
  });

  it("人の指示による書き換え（直す・閉じる・再開・やめる・done の取り消し）の Skill の形は、/dgchange <ID> と頼みごとの 1 行になる", () => {
    const cases: Array<[AskSubject[], AskAction, string]> = [
      [[ticket()], "change", "/dgchange t265\nt265 を直して"],
      [[ticket({ status: "review" })], "change", "/dgchange t265\nt265 を直して"],
      [[iteration("active")], "change", "/dgchange s10\ns10 の名前・目標を直して"],
      [[epic("open")], "change", "/dgchange e9\ne9 の題・概要を直して"],
      [[iteration("active")], "close", "/dgchange s10\ns10 を閉じて"],
      [[epic("open")], "close", "/dgchange e9\ne9 を閉じて"],
      [[iteration("closed")], "reopen", "/dgchange s10\ns10 を再開して"],
      [[epic("closed")], "reopen", "/dgchange e9\ne9 を再開して"],
      [
        [ticket(), ticket({ id: "t266" })],
        "abandon",
        "/dgchange t265 t266\nt265・t266 をやめて abandoned にして",
      ],
      [[ticket({ status: "done" })], "undo_done", "/dgchange t265\nt265 の done を取り消して"],
    ];
    for (const [subjects, action, text] of cases) {
      const view = buildAsk({ subjects, action, format: "skill" });
      expect(view, action).toMatchObject({ kind: "prompt", skill: "/dgchange", text });
      // 指示は頼みごとの次の行に置く
      expect(buildAsk({ subjects, action, format: "skill", note: "理由は重複" }).text).toBe(
        `${text}\n理由は重複`,
      );
    }
    // 英語の頼みごと
    expect(
      buildAsk({ subjects: [ticket({ status: "done" })], action: "undo_done", language: "en" })
        .text,
    ).toBe("/dgchange t265\nUndo done for t265");
    // チケットの書き換えは fix（/dgimport）ではなく change（/dgchange）。会話から直す /dgimport は候補に出さない
    expect([...ASK_ACTIONS] as string[]).not.toContain("fix");
    expect([...ASK_ACTIONS] as string[]).not.toContain("edit");
    expect(
      SAMPLES.flatMap(([s, within]) => askCandidates(s, within).map((c) => c.action as string)),
    ).not.toContain("edit");
    expect(askCandidates([ticket()]).find((c) => c.action === "change")).toMatchObject({
      label: "Change",
      skill: "/dgchange",
    });
  });

  it("Skill を持たない頼むことは free だけ（振り返るも履歴の見出しの場所で数え、/dgretro を持つ）", () => {
    const none = new Set<string>();
    for (const [s, within] of SAMPLES)
      for (const c of askCandidates(s, within, "ja", "historyRow"))
        if (c.skill === null) none.add(c.action);
    expect([...none].sort()).toEqual(["free"]);
  });

  it("エージェントに拒むコマンド（humanOnly）に当たる書き換えは、/dgchange の代わりに人が打つコマンドを返す", () => {
    const cases: Array<[AskSubject[], AskAction, string, string]> = [
      [
        [ticket()],
        "change",
        "ticket.update",
        'dg ticket update t265 --title "<title>" --acceptance "<acceptance>" --priority <priority>',
      ],
      [
        [epic("open")],
        "change",
        "epic.update",
        'dg epic update e9 --title "<title>" --body "<body>"',
      ],
      [[iteration("active")], "close", "iteration.close", "dg iteration close s10"],
      [[epic("closed")], "reopen", "epic.reopen", "dg epic reopen e9"],
      [[ticket()], "abandon", "ticket.move", "dg ticket move t265 abandoned"],
      [[ticket({ status: "done" })], "undo_done", "ticket.move", 'dg ticket move t265 "<status>"'],
    ];
    for (const [subjects, action, op, text] of cases) {
      const view = buildAsk({ subjects, action, format: "skill", humanOnly: [op] });
      expect(view, action).toMatchObject({ kind: "command", human_only: [op], text });
      expect(view.text).not.toContain("/dgchange");
    }
  });

  it("人が打つコマンドは dg の出力なので、依頼文の言語が ja でも仮の値まで英語で返す", () => {
    for (const lang of ["ja", "en"] as const) {
      const create = buildAsk({
        subjects: [],
        action: "create",
        language: lang,
        humanOnly: ["ticket.create"],
      });
      expect(create, lang).toMatchObject({ kind: "command", text: 'dg ticket create "<title>"' });
    }
  });

  it("持ち越しの相談（carry）はなく、active の Iteration は未完了が残っても計画がおすすめ（予定の期間を持たない）", () => {
    expect(ASK_ACTIONS).not.toContain("carry");
    expect(askActions([iteration("active")])[0]).toBe("plan");
  });

  it("頼むことの操作がエージェントに拒むコマンド（humanOnly）に入っていれば、依頼文の代わりに人が打つ dg のコマンドを返す", () => {
    const humanOnly = ["iteration.close", "iteration.create", "ticket.move"];
    const close = buildAsk({ subjects: [iteration("active")], action: "close", humanOnly });
    expect(close).toMatchObject({
      kind: "command",
      human_only: ["iteration.close"],
      text: "dg iteration close s10",
    });
    const create = buildAsk({ subjects: [], action: "create_iteration", humanOnly });
    expect(create.text).toBe('dg iteration create "<name>"');
    const abandon = buildAsk({
      subjects: [ticket(), ticket({ id: "t266" })],
      action: "abandon",
      humanOnly,
    });
    expect(abandon.text).toBe("dg ticket move t265 abandoned\ndg ticket move t266 abandoned");
    const approve = buildAsk({
      subjects: [
        { kind: "plan", id: "p21", status: "pending_approval", tickets: ["t1"], complete: false },
      ],
      action: "approve",
      humanOnly: ["plan.approve"],
    });
    expect(approve).toMatchObject({
      kind: "command",
      human_only: ["plan.approve"],
      text: "dg plan approve p21",
    });
    // Epic の変えるは題・概要を変えるので、人に回すコマンドも題と本文を直す
    const edit = buildAsk({
      subjects: [epic("open")],
      action: "change",
      humanOnly: ["epic.update"],
    });
    expect(edit).toMatchObject({ kind: "command", label: "Change title and summary" });
    expect(edit.text).toBe(`dg epic update ${epic("open").id} --title "<title>" --body "<body>"`);
    // Iteration の変えるは名前・目標を変えるので、人に回すコマンドも名前・目標を直す（予定の期間は持たない）
    const editIt = buildAsk({
      subjects: [iteration("active")],
      action: "change",
      humanOnly: ["iteration.update"],
    });
    expect(editIt).toMatchObject({ kind: "command", label: "Change name and goal" });
    expect(editIt.text).toBe('dg iteration update s10 --name "<name>" --goal "<goal>"');
    // 入っていない操作は依頼文のまま
    expect(buildAsk({ subjects: [epic("open")], action: "close", humanOnly }).kind).toBe("prompt");
    // Skill の手順に任せる頼むことは、拒否されたらエージェントが人に頼むので依頼文のまま
    expect(buildAsk({ subjects: [ticket()], action: "work", humanOnly }).kind).toBe("prompt");
  });

  it("やめる・done の取り消しは、Workflow がエージェントに拒む動きなら人が打つコマンドを返し、行えれば依頼文のまま", () => {
    // todo → abandoned が人に限られる
    const abandon = buildAsk({
      subjects: [ticket({ agent_denied: ["abandoned"] }), ticket({ id: "t266" })],
      action: "abandon",
    });
    expect(abandon).toMatchObject({
      kind: "command",
      human_only: [],
      workflow_denied: ["t265: todo → abandoned"],
      text: "dg ticket move t265 abandoned\ndg ticket move t266 abandoned",
    });
    // 戻す先がすべて人に限られる done は、取り消しを人に回す
    const done = (agent_denied: string[]) =>
      buildAsk({ subjects: [ticket({ status: "done", agent_denied })], action: "undo_done" });
    expect(done(["todo", "in_progress", "review"])).toMatchObject({
      kind: "command",
      workflow_denied: ["t265: done → todo・in_progress・review"],
      text: 'dg ticket move t265 "<status>"',
    });
    // agent も行える遷移は依頼文のまま（戻す先が 1 つでも行えればエージェントに頼む）
    expect(done(["todo", "in_progress"])).toMatchObject({ kind: "prompt", workflow_denied: [] });
    expect(done([]).kind).toBe("prompt");
    expect(
      buildAsk({ subjects: [ticket({ agent_denied: ["done"] })], action: "abandon" }).kind,
    ).toBe("prompt");
  });

  it("様子を聞くは Skill の形で /dgstatus <ID> になり、文章だけの形は頼む 1 文と dg の呼び方と guide の一文になる", () => {
    const running = ticket({ status: "in_progress", running: true });
    const view = buildAsk({ subjects: [running], action: "status", format: "skill" });
    expect(view).toMatchObject({ kind: "prompt", skill: "/dgstatus", action: "status" });
    // 頼みごとの 1 行は添えない（呼び出しだけで様子を聞く）。指示は次の行
    expect(view.text).toBe("/dgstatus t265");
    expect(
      buildAsk({
        subjects: [ticket({ status: "in_progress" })],
        action: "status",
        note: "いつ止まった？",
      }).text,
    ).toBe("/dgstatus t265\nいつ止まった？");
    // 対象なしは ID のない呼び出し（Skill が対象を聞く）
    expect(buildAsk({ subjects: [], action: "status", format: "skill" }).text).toBe("/dgstatus");
    expect(buildAsk({ subjects: [running], action: "status", format: "text" }).text).toBe(
      [
        "t265 の作業の様子を教えてください（データは書き換えない）。",
        ASK_DG_USAGE,
        askGuideLine("/dgstatus"),
      ].join("\n"),
    );
  });

  it("対象も指示もない自由な依頼は使い方の誤り", () => {
    expect(() => buildAsk({ subjects: [], action: "free" })).toThrow(
      expect.objectContaining({ code: "INVALID_INPUT" }),
    );
    // 対象のない自由な依頼は、頼む 1 文がなく dg の呼び方と指示だけ
    expect(buildAsk({ subjects: [], action: "free", note: "様子を見て" }).text).toBe(
      `${ASK_DG_USAGE}\n様子を見て`,
    );
  });

  it("候補にない頼むことは使い方の誤りで、候補を添える", () => {
    expect(() => buildAsk({ subjects: [ticket({ status: "review" })], action: "all" })).toThrow(
      expect.objectContaining({ code: "INVALID_INPUT", detail: expect.stringContaining("done (") }),
    );
  });
});

describe("依頼文の定型の文の言語（UI-11）", () => {
  /** 日本語の文字（ひらがな・カタカナ・漢字・全角の記号） */
  const JAPANESE = /[\u3000-\u30ff\u4e00-\u9fff\uff00-\uffef]/;
  const NOTE = "指示は書いた言葉のまま";

  it("英語では、Skill の形・文章だけの形のどちらでも、どの頼むことでも定型の文がすべて英語になり、指示は書いた言葉のまま入る", () => {
    const japanese: string[] = [];
    for (const [s, within] of SAMPLES)
      for (const action of askActions(s, within))
        for (const format of ["skill", "text"] as const) {
          const view = buildAsk({
            subjects: s,
            action,
            within,
            format,
            note: NOTE,
            language: "en",
          });
          expect(view.kind).toBe("prompt");
          const lines = view.text.split("\n");
          expect(lines.at(-1)).toBe(NOTE);
          for (const line of lines.slice(0, -1))
            if (JAPANESE.test(line)) japanese.push(`${action}（${format}）: ${line}`);
        }
    expect(japanese).toEqual([]);
  });

  it("英語の文章だけの形は、英語の頼む 1 文・dg の呼び方・guide を読む 1 文・指示の順になる", () => {
    const view = buildAsk({
      subjects: [ticket({ status: "review" })],
      format: "text",
      note: "急がない",
      language: "en",
    });
    expect(view.text).toBe(
      [
        "Reconcile the PR merges of t265, verify the remaining acceptance criteria, and clean up.",
        ASK_DG_USAGE_EN,
        askGuideLine("/dgdone", "en"),
        "急がない",
      ].join("\n"),
    );
    expect(ASK_DG_USAGE_EN).toContain("--json --actor agent");
    expect(ASK_DG_USAGE_EN).toContain(DG_PATH_NOTE_EN);
    expect(ASK_DG_USAGE_EN).toContain("mise run dg --");
    expect(ASK_DG_USAGE_EN).not.toContain("npx");
    expect(askGuideLine("/dgdone", "en")).toBe(
      "Read `dg guide done` for the steps and follow them.",
    );
    // 複数の対象は英語の区切りで並べ、Skill の次の行の頼みごとも英語にする
    expect(
      buildAsk({
        subjects: [ticket(), ticket({ id: "t266" })],
        action: "plan",
        format: "text",
        language: "en",
      }).text.split("\n")[0],
    ).toBe("Make a Plan to proceed with t265, t266, then wait for approval.");
    const firstEn = (subjects: AskSubject[], action: AskAction) =>
      buildAsk({ subjects, action, format: "text", language: "en" }).text.split("\n")[0];
    // 添え書きは括弧を重ねず別の文にし、複数の対象にも合う形にする
    // 対象なしでも聞く対象がない依頼文は、1 行目がそのまま依頼文になる（ASK_FIRST を前置しない）
    expect(
      buildAsk({
        subjects: [],
        action: "create_iteration",
        format: "text",
        language: "en",
      }).text.split("\n")[0],
    ).toBe(
      "Create an Iteration, with the name and goal as instructed (propose them if not given). If you create tickets, pass --created-by human, since this is a human's instruction.",
    );
    expect(firstEn([ticket(), ticket({ id: "t266" })], "abandon")).toBe(
      "Abandon t265, t266 by moving them to abandoned (a human's instruction; write the reason in the body as instructed).",
    );
    expect(firstEn([ticket()], "abandon")).toMatch(/^Abandon t265 by moving it to abandoned/);
    expect(
      buildAsk({ subjects: [iteration("active")], action: "create", language: "en" }).text,
    ).toBe("/dgimport\nCreate tickets and add them to s10");
  });

  it("言語を省けば、日本語を渡したときと同じ依頼文になる", () => {
    for (const [s, within] of SAMPLES)
      for (const action of askActions(s, within))
        for (const format of ["skill", "text"] as const) {
          const input = { subjects: s, action, within, format, note: NOTE };
          expect(buildAsk(input).text).toBe(buildAsk({ ...input, language: "ja" }).text);
        }
    expect(buildAsk({ subjects: [ticket({ status: "review" })], format: "text" }).text).toContain(
      ASK_DG_USAGE,
    );
  });
});

describe("人に回すかを決める操作の名前", () => {
  it("すべての頼むことを候補に出して human の check を残らず集め、どれも registry にあるコマンドの名前か確かめる（打ち間違えると人に回らないまま依頼文を返す）", () => {
    const names = new Set(commands.map((c) => c.name));
    const seen = new Set<string>();
    const checked = new Set<string>();
    const unknown: string[] = [];
    // 場所によって出る頼むこと（振り返る）も数えるため、履歴の見出しの場所で引く
    for (const [s, within] of SAMPLES)
      for (const action of askActions(s, within, "historyRow")) {
        seen.add(action);
        for (const name of askHumanChecks(action, s, within)) {
          checked.add(name);
          if (!names.has(name)) unknown.push(`${action}: ${name}`);
        }
      }
    expect([...ASK_ACTIONS].filter((a) => !seen.has(a))).toEqual([]);
    expect(unknown).toEqual([]);
    // 人に回しうる操作をすべて集めたか（対象の状態の並べ方の誤りで、照らさない名前が出ないように）
    expect([...checked].sort()).toEqual([
      "epic.add",
      "epic.close",
      "epic.create",
      "epic.remove",
      "epic.reopen",
      "epic.update",
      "iteration.add",
      "iteration.close",
      "iteration.create",
      "iteration.remove",
      "iteration.reopen",
      "iteration.update",
      "plan.approve",
      "ticket.create",
      "ticket.import",
      "ticket.move",
      "ticket.update",
    ]);
  });
});

describe("頼むことの候補", () => {
  it("チケットの状態からおすすめを先頭にする（review は片付ける、止まった in_progress は再開する、着手可の todo は進める、closed の Iteration に残った todo は割り当てる）", () => {
    const first = (s: AskSubject[]) => askActions(s)[0];
    expect(first([ticket({ status: "review" })])).toBe("done");
    expect(first([ticket({ status: "in_progress" })])).toBe("resume");
    expect(first([ticket({ status: "in_progress", running: true })])).toBe("status");
    // active の Iteration（カンバン）の着手可の todo は進める
    expect(first([ticket()])).toBe("work");
    // planned の Iteration（バックログ）の着手可の todo は、まず計画を立てる
    expect(first([ticket({ iteration_status: "planned" })])).toBe("plan");
    expect(askActions([ticket({ iteration_status: "planned" })])).toContain("work");
    // closed の Iteration に残った todo は、着手可でも依存が残っていても、複数でもまず割り当てる
    expect(first([ticket({ iteration_status: "closed" })])).toBe("assign");
    expect(first([ticket({ iteration_status: "closed", deps_done: false })])).toBe("assign");
    expect(first([ticket(), ticket({ id: "t266", iteration_status: "closed" })])).toBe("assign");
    expect(askActions([ticket({ iteration_status: "closed" })])).toContain("plan");
    expect(first([ticket({ deps_done: false })])).toBe("inspect");
    expect(first([ticket({ iteration: null })])).toBe("assign");
    expect(first([ticket({ status: "done" })])).toBe("create");
    expect(first([ticket({ status: "abandoned" })])).toBe("create");
    // 実行中の Run があるものには、同じ Skill を重ねて呼ばない
    expect(askActions([ticket({ status: "in_progress", running: true })])).not.toContain("resume");
    // 複数の todo は計画から
    expect(first([ticket(), ticket({ id: "t266" })])).toBe("plan");
  });

  it("Iteration・Epic・Plan と対象なしの候補。おすすめは recommended で示す", () => {
    const first = (s: AskSubject[]) => askActions(s)[0];
    expect(first([iteration("planned")])).toBe("plan");
    expect(first([iteration("active")])).toBe("plan");
    expect(first([iteration("active", true)])).toBe("release");
    // 閉じた Iteration の詳細（場所なし）には振り返るを出さず、履歴の見出しからだけ先頭に出す
    expect(first([iteration("closed")])).toBe("assign");
    expect(askActions([iteration("closed")], undefined, "historyRow")[0]).toBe("retro");
    expect(first([epic("open")])).toBe("create");
    expect(first([epic("closed")])).toBe("create");
    const plan = (status: "pending_approval" | "approved" | "closed", complete = false) =>
      [{ kind: "plan", id: "p21", status, tickets: ["t263"], complete }] as AskSubject[];
    expect(first(plan("pending_approval"))).toBe("approve");
    expect(first(plan("approved"))).toBe("work");
    expect(first(plan("approved", true))).toBe("done");
    const view = buildAsk({ subjects: [iteration("active")] });
    expect(view.candidates.map((c) => c.recommended)).toEqual(
      view.candidates.map((_, n) => n === 0),
    );
    expect(view.candidates.at(-1)).toMatchObject({ action: "free", skill: null });
  });

  it("振り返るは履歴の見出し（historyRow）から閉じた Iteration に出すだけ。閉じた Iteration の詳細と閉じた Epic には場所によらず出さない", () => {
    expect(askActions([iteration("closed")])).not.toContain("retro");
    expect(askActions([iteration("closed")], undefined, "detailTitle")).not.toContain("retro");
    expect(askActions([iteration("closed")], undefined, "boardHeading")).not.toContain("retro");
    expect(askActions([iteration("closed")], undefined, "historyRow")).toContain("retro");
    // 開いた Iteration には historyRow でも出さない
    expect(askActions([iteration("active")], undefined, "historyRow")).not.toContain("retro");
    // 閉じた Epic には historyRow でも出さない
    expect(askActions([epic("closed")])).not.toContain("retro");
    expect(askActions([epic("closed")], undefined, "historyRow")).not.toContain("retro");
    // 履歴の行のチケットは Iteration の見出しではないので、振り返るは出さない
    expect(
      askActions([ticket({ status: "done", iteration_status: "closed" })], undefined, "historyRow"),
    ).not.toContain("retro");
  });

  it("振り返るの依頼文は履歴の見出しの場所で作れ、場所を省くと候補にないので UsageError", () => {
    const view = buildAsk({
      subjects: [iteration("closed")],
      action: "retro",
      place: "historyRow",
    });
    expect(view).toMatchObject({ action: "retro", kind: "prompt", skill: "/dgretro" });
    expect(() => buildAsk({ subjects: [iteration("closed")], action: "retro" })).toThrow(
      /retro is not a candidate/,
    );
  });

  it("振り返るは Skill の形で /dgretro <S> になり、文章だけの形は指標の提案と計算をして承認を得た改善を起票する流れを頼む", () => {
    const at = { subjects: [iteration("closed")], action: "retro", place: "historyRow" } as const;
    // 頼みごとの 1 行は添えない（呼び出しだけで振り返る）。指示は次の行
    expect(buildAsk({ ...at, format: "skill" }).text).toBe("/dgretro s10");
    expect(buildAsk({ ...at, format: "skill", note: "flow だけ" }).text).toBe(
      "/dgretro s10\nflow だけ",
    );
    expect(buildAsk({ ...at, format: "text" }).text).toBe(
      [
        "s10 を振り返ってください（数字の要約を見せ、定義のない観点には指標を提案して承認した定義だけを記録し、定義のある指標は直近の回と比べて傾向を出し、根拠つきの Keep / Problem / Try を示して、承認を得た改善だけを起票する）。",
        ASK_DG_USAGE,
        askGuideLine("/dgretro"),
      ].join("\n"),
    );
    const en = buildAsk({ ...at, format: "text", language: "en" }).text;
    expect(en).toContain("record only the definitions I approve");
    expect(en).toContain("file only the improvements I approve as tickets");
  });

  it("対象なしの候補は、Skill を持つ頼むことを流れの順にすべて出し、先頭は起票（discuss は change の直後、status は work の直後、explain は status の直後、config は自由にの直前）", () => {
    expect(askActions([])).toEqual([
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
    ]);
    // 対象がないと意味のないもの（外す・分ける・done の取り消し・再開・承認）と、履歴の見出しからだけ頼むもの（振り返り）は出さない
    for (const action of ["remove", "split", "undo_done", "resume", "approve", "retro"] as const)
      expect(askActions([])).not.toContain(action);
    expect(buildAsk({ subjects: [] }).action).toBe("create");
  });

  it("対象なしの Skill の形は ID のない呼び出しで、呼び出しで頼むことが決まらないものだけ頼みごとの 1 行を添える", () => {
    const withIntent = new Set([
      "change",
      "close",
      "reopen",
      "abandon",
      "assign",
      "create_iteration",
      "create_epic",
    ]);
    for (const language of ["ja", "en"] as const)
      for (const c of askCandidates([], undefined, language).filter((c) => c.skill)) {
        const lines = buildAsk({
          subjects: [],
          action: c.action,
          format: "skill",
          language,
        }).text.split("\n");
        expect(lines[0], `${language} ${c.action}`).toBe(c.skill);
        expect(lines.length > 1, `${language} ${c.action}`).toBe(withIntent.has(c.action));
        if (lines.length > 1) expect(lines[1], `${language} ${c.action}`).toMatch(/\S/);
        // 英語の頼みごとは英語で書く（対象なしの文は ID を入れず、日本語の定型の文も混ざらない）
        if (language === "en") expect(lines.join("\n"), c.action).not.toMatch(/[぀-ヿ一-鿿]/);
      }
    expect(buildAsk({ subjects: [], action: "change", format: "skill" }).text).toBe(
      "/dgchange\n直す対象を聞いてから直して",
    );
    expect(buildAsk({ subjects: [], action: "close", format: "skill" }).text).toBe(
      "/dgchange\n閉じる Iteration・Epic を聞いてから閉じて",
    );
    expect(buildAsk({ subjects: [], action: "assign", format: "skill" }).text).toBe(
      "/dgassign\n割り当てるチケットを聞いてから割り当てて",
    );
    expect(buildAsk({ subjects: [], action: "discuss", format: "skill" }).text).toBe("/dgdiscuss");
  });

  it("対象なしの文章だけの形は、聞く対象があるものは 1 行目で対象を先に聞かせる。聞く対象がない依頼文は 1 行目がそのまま依頼文", () => {
    // 聞く対象がない依頼文（create 系・点検・設定）は ASK_FIRST を前置しない
    const direct = new Set(["create", "create_iteration", "create_epic", "inspect", "config"]);
    for (const language of ["ja", "en"] as const)
      for (const action of askActions([])) {
        if (action === "free") continue;
        const lines = buildAsk({ subjects: [], action, format: "text", language }).text.split("\n");
        if (direct.has(action)) {
          expect(lines[0], `${language} ${action}`).not.toBe(
            language === "en" ? ASK_FIRST_EN : ASK_FIRST,
          );
        } else {
          expect(lines[0], `${language} ${action}`).toBe(
            language === "en" ? ASK_FIRST_EN : ASK_FIRST,
          );
          // 依頼文は空白や助詞で始まらず、二重の空白も入らない（「 を閉じて」のような空の場所を作らない）
          expect(lines[1], `${language} ${action}`).not.toMatch(/^[\s を・の]|\s\s/);
          // 対象なしの文は「指示の…」で書き、「その対象」のような ID の代わりの語を入れない（ID の並びのときだけ空白が要る）
          expect(lines.join("\n"), `${language} ${action}`).not.toContain(
            language === "en" ? "those targets" : "その対象",
          );
        }
        if (language === "en") expect(lines.join("\n"), action).not.toMatch(/[぀-ヿ一-鿿]/);
      }
    expect(buildAsk({ subjects: [], action: "create", format: "text" }).text).toBe(
      [
        "指示の内容をチケットにしてください（人の指示なので --created-by human を付ける）。",
        ASK_DG_USAGE,
        askGuideLine("/dgimport"),
      ].join("\n"),
    );
    expect(buildAsk({ subjects: [], action: "inspect", format: "text" }).text.split("\n")[0]).toBe(
      "全体を点検し、直す案を表で示してください。",
    );
    expect(buildAsk({ subjects: [], action: "close", format: "text" }).text.split("\n")[1]).toBe(
      "指示の Iteration・Epic を閉じてください（人の指示。終わっていないチケットがあれば閉じる前に知らせる）。",
    );
    expect(
      buildAsk({ subjects: [], action: "discuss", format: "text", language: "en" }).text.split(
        "\n",
      )[1],
    ).toBe(
      "Discuss the open points of the targets with me through choices, and reflect the result after showing before → after and getting approval (change no files or data while discussing).",
    );
  });

  it("対象なしの release の文章だけの依頼文は、Iteration を聞く文を持たず、聞くのは ASK_FIRST の 1 行だけ（英語も同じ）", () => {
    const cases: Array<[string, string]> = [
      [
        "ja",
        "指示の Iteration をリリースし、リリースの PR のマージと公開の前に承認を求めてください。",
      ],
      [
        "en",
        "Release the instructed Iteration, and ask for approval before merging the release PR and publishing.",
      ],
    ];
    for (const [language, sentence] of cases) {
      const lines = buildAsk({
        subjects: [],
        action: "release",
        format: "text",
        language: language as "ja" | "en",
      }).text.split("\n");
      expect(lines[0]).toBe(language === "en" ? ASK_FIRST_EN : ASK_FIRST);
      expect(lines[1]).toBe(sentence);
      // 依頼文の 1 文より後に、対象を聞く言葉が残らない（聞く役は ASK_FIRST だけ）
      expect(lines.slice(2).filter((l) => /聞|\bask/i.test(l))).toEqual([]);
    }
  });

  it("詳細の中の行（within）なら、入っている Iteration・Epic から外すを変えるの後に足す。入っていない・終わったチケットには足さない", () => {
    expect(askActions([ticket()], "s10")).toEqual([
      "work",
      "plan",
      "change",
      "remove",
      "discuss",
      "split",
      "inspect",
      "abandon",
      "explain",
      "free",
    ]);
    // in_progress で実行中でも、変えるの後（検討するは外すの後）
    expect(askActions([ticket({ status: "in_progress", running: true })], "s10")).toEqual([
      "status",
      "change",
      "remove",
      "discuss",
      "explain",
      "free",
    ]);
    expect(askActions([ticket({ epic: "e9" })], "e9")).toContain("remove");
    expect(askActions([ticket()], "s11")).not.toContain("remove");
    expect(askActions([ticket()], "e9")).not.toContain("remove");
    expect(askActions([ticket({ status: "done" })], "s10")).not.toContain("remove");
    expect(askActions([iteration("active")], "s10")).not.toContain("remove");

    const view = buildAsk({ subjects: [ticket()], action: "remove", within: "s10" });
    expect(view.label).toBe("Remove from s10");
    expect(view.text).toBe("/dgassign t265\ns10 から外して");
    const human = buildAsk({
      subjects: [ticket({ epic: "e9" })],
      action: "remove",
      within: "e9",
      humanOnly: ["epic.remove"],
    });
    expect(human).toMatchObject({ kind: "command", text: "dg epic remove e9 t265" });
    // within がなければ外すは候補にない
    expect(() => buildAsk({ subjects: [ticket()], action: "remove" })).toThrow(
      expect.objectContaining({ code: "INVALID_INPUT" }),
    );
  });

  it("検討するは終わっていないチケット（複数可）と開いている Iteration・Epic に、変えるの次に出て、おすすめにならない。終わったもの・閉じたもの・Plan には出ない", () => {
    const next = (s: AskSubject[], before: AskAction) => {
      const actions = askActions(s);
      expect(actions, `${before}`).toContain("discuss");
      expect(actions.indexOf("discuss"), JSON.stringify(actions)).toBe(actions.indexOf(before) + 1);
      expect(askCandidates(s).find((c) => c.action === "discuss")).toMatchObject({
        label: "Discuss",
        skill: "/dgdiscuss",
        recommended: false,
      });
    };
    next([ticket()], "change");
    next([ticket({ iteration: null, iteration_status: null })], "change");
    next([ticket({ deps_done: false })], "change");
    next([ticket({ status: "in_progress" })], "change");
    next([ticket({ status: "in_progress", running: true })], "change");
    next([ticket({ status: "review" })], "change");
    next([iteration("active")], "change");
    next([iteration("planned")], "change");
    next([epic("open")], "change");
    // 変えるのない並び（複数の todo・Status の混ざったチケット）でも出て、説明すると自由にの前に置く
    for (const s of [
      [ticket(), ticket({ id: "t266" })],
      [ticket(), ticket({ id: "t266", status: "review" })],
    ]) {
      const actions = askActions(s);
      expect(actions.slice(-3)).toEqual(["discuss", "explain", "free"]);
      expect(actions[0]).not.toBe("discuss");
    }
    // どの対象でも先頭（おすすめ）にならない
    for (const [s, within] of SAMPLES) expect(askActions(s, within)[0]).not.toBe("discuss");
    for (const s of [
      [ticket({ status: "done" })],
      [ticket({ status: "abandoned" })],
      [ticket(), ticket({ id: "t266", status: "done" })],
      [iteration("closed")],
      [epic("closed")],
      [planOf("pending_approval")],
      [planOf("approved")],
      [planOf("closed")],
      [ticket(), epic("open")],
    ])
      expect(askActions(s), JSON.stringify(s)).not.toContain("discuss");
  });

  it("検討するの Skill の形は /dgdiscuss <ID> だけで頼みごとの 1 行を持たず、文章だけの形は dg guide discuss を読ませる", () => {
    expect(buildAsk({ subjects: [ticket()], action: "discuss", format: "skill" }).text).toBe(
      "/dgdiscuss t265",
    );
    expect(
      buildAsk({
        subjects: [ticket(), ticket({ id: "t266" })],
        action: "discuss",
        format: "skill",
        note: "受け入れ条件を詰めたい",
        language: "en",
      }).text,
    ).toBe("/dgdiscuss t265 t266\n受け入れ条件を詰めたい");
    expect(buildAsk({ subjects: [epic("open")], action: "discuss" }).text).toBe("/dgdiscuss e9");
    expect(buildAsk({ subjects: [iteration("active")], action: "discuss" }).text).toBe(
      "/dgdiscuss s10",
    );
    const text = buildAsk({ subjects: [ticket()], action: "discuss", format: "text" }).text;
    expect(text.split("\n")[0]).toContain("t265");
    expect(text).toContain("議論の間はファイルとデータを変えない");
    expect(text).toContain(askGuideLine("/dgdiscuss"));
  });

  it("説明するは、どの Status のチケット（複数可）と開いた・閉じた Iteration・Epic に、自由にの直前に出て、おすすめにならない。Plan と種類の混ざった対象には出ない", () => {
    const shown: AskSubject[][] = [
      [ticket()],
      [ticket({ iteration: null, iteration_status: null })],
      [ticket({ deps_done: false })],
      [ticket({ status: "in_progress" })],
      [ticket({ status: "in_progress", running: true })],
      [ticket({ status: "review" })],
      [ticket({ status: "done" })],
      [ticket({ status: "abandoned" })],
      [ticket(), ticket({ id: "t266" })],
      [ticket(), ticket({ id: "t266", status: "done" })],
      [iteration("planned")],
      [iteration("active")],
      [iteration("active", true)],
      [iteration("closed")],
      [epic("open")],
      [epic("closed")],
    ];
    for (const s of shown) {
      const actions = askActions(s);
      expect(actions.slice(-2), JSON.stringify(s)).toEqual(["explain", "free"]);
      expect(actions.filter((a) => a === "explain")).toHaveLength(1);
      expect(askCandidates(s).find((c) => c.action === "explain")).toMatchObject({
        label: "Explain",
        skill: "/dgexplain",
        recommended: false,
      });
    }
    // 履歴の見出しの閉じた Iteration でも、振り返るの後ろの、自由にの直前
    expect(askActions([iteration("closed")], undefined, "historyRow")).toEqual([
      "retro",
      "assign",
      "reopen",
      "explain",
      "free",
    ]);
    // どの対象でも先頭（おすすめ）にならない
    for (const [s, within] of SAMPLES) expect(askActions(s, within)[0]).not.toBe("explain");
    for (const s of [
      [planOf("pending_approval")],
      [planOf("approved")],
      [planOf("closed")],
      [ticket(), epic("open")],
      [iteration("active"), { ...iteration("planned"), id: "s11" }],
    ])
      expect(askActions(s), JSON.stringify(s)).not.toContain("explain");
  });

  it("説明するは Skill の形で /dgexplain <ID> になり、文章だけの形は頼む 1 文と dg の呼び方と guide の一文になる", () => {
    // 頼みごとの 1 行は添えない（呼び出しだけで説明を頼む）。指示は次の行
    expect(
      buildAsk({ subjects: [ticket({ status: "done" })], action: "explain", format: "skill" }),
    ).toMatchObject({ kind: "prompt", skill: "/dgexplain", text: "/dgexplain t265" });
    expect(
      buildAsk({
        subjects: [ticket(), ticket({ id: "t266" })],
        action: "explain",
        note: "画面の変更を中心に",
      }).text,
    ).toBe("/dgexplain t265 t266\n画面の変更を中心に");
    expect(buildAsk({ subjects: [epic("closed")], action: "explain" }).text).toBe("/dgexplain e9");
    expect(buildAsk({ subjects: [iteration("closed")], action: "explain" }).text).toBe(
      "/dgexplain s10",
    );
    // 対象なしは ID のない呼び出し（Skill が対象を聞く）
    expect(buildAsk({ subjects: [], action: "explain", format: "skill" }).text).toBe("/dgexplain");
    expect(buildAsk({ subjects: [ticket()], action: "explain", format: "text" }).text).toBe(
      [
        "t265 の中身を、文字の図を入れて平たく説明してください（データもファイルも書き換えない）。",
        ASK_DG_USAGE,
        askGuideLine("/dgexplain"),
      ].join("\n"),
    );
    expect(askGuideLine("/dgexplain")).toContain("`dg guide explain`");
    expect(
      buildAsk({ subjects: [epic("open")], action: "explain", format: "text", language: "en" })
        .text,
    ).toBe(
      [
        "Explain e9 to me in plain words with text diagrams (do not change any data or files).",
        ASK_DG_USAGE_EN,
        askGuideLine("/dgexplain", "en"),
      ].join("\n"),
    );
    expect(
      buildAsk({ subjects: [], action: "explain", format: "text" }).text.split("\n").slice(0, 2),
    ).toEqual([
      ASK_FIRST,
      "指示の対象の中身を、文字の図を入れて平たく説明してください（データもファイルも書き換えない）。",
    ]);
    // 読むだけなので、人に限った操作に当たらない
    expect(askHumanChecks("explain", [ticket()])).toEqual([]);
  });

  it("設定の説明と変更は対象なしの候補にだけ、自由にの直前に出て、おすすめにならない。対象があると候補になく UsageError", () => {
    expect(askActions([]).slice(-2)).toEqual(["config", "free"]);
    for (const language of ["ja", "en"] as const)
      expect(
        askCandidates([], undefined, language).find((c) => c.action === "config"),
      ).toMatchObject({
        label: "Explain or change settings",
        skill: "/dgconfig",
        skill_summary: SKILL_SUMMARY["dgconfig"]![language],
        recommended: false,
      });
    expect(askMeaning("config", [])).toBe(
      "deguboard の設定の項目を説明し、変更は前と後の差の承認を得てから書きます。",
    );
    expect(askMeaning("config", [], undefined, "en")).toBe(
      "Explain the deguboard settings, and write a change only after approval of before → after.",
    );
    // 対象（チケット・Iteration・Epic・Plan・場所つき）のある候補には出ない
    for (const [s, within] of SAMPLES)
      if (s.length > 0) expect(askActions(s, within), JSON.stringify(s)).not.toContain("config");
    expect(askActions([iteration("closed")], undefined, "historyRow")).not.toContain("config");
    expect(() => buildAsk({ subjects: [ticket()], action: "config" })).toThrow(
      /config is not a candidate/,
    );
  });

  it("設定の説明と変更は Skill の形で /dgconfig だけになり、文章だけの形は承認を得てから dg config set で書く 1 文と dg の呼び方と guide の一文になる", () => {
    // 頼みごとの 1 行は添えない（どの項目をどうするかは指示か Skill が聞く）。指示は次の行
    expect(buildAsk({ subjects: [], action: "config", format: "skill" })).toMatchObject({
      kind: "prompt",
      skill: "/dgconfig",
      text: "/dgconfig",
    });
    expect(
      buildAsk({ subjects: [], action: "config", format: "skill", note: "commit.mode を each に" })
        .text,
    ).toBe("/dgconfig\ncommit.mode を each に");
    // 聞く対象の ID がないので、対象を先に聞かせる行（ASK_FIRST）を置かない
    expect(buildAsk({ subjects: [], action: "config", format: "text" }).text).toBe(
      [
        "deguboard の設定（config.yaml）の項目を説明してください。変更は、項目ごとの前と後の差とチームか個人（--local）かを見せて、承認を得てから dg config set で書いてください。",
        ASK_DG_USAGE,
        askGuideLine("/dgconfig"),
      ].join("\n"),
    );
    expect(askGuideLine("/dgconfig")).toContain("`dg guide config`");
    expect(buildAsk({ subjects: [], action: "config", format: "text", language: "en" }).text).toBe(
      [
        "Explain the deguboard settings (config.yaml). For a change, show before → after and team or personal (--local) for each item, and write it with dg config set only after I approve.",
        ASK_DG_USAGE_EN,
        askGuideLine("/dgconfig", "en"),
      ].join("\n"),
    );
    // 書くのは Skill の手順が承認を得てからなので、頼むことを人のコマンドに回さない（config.set をエージェントに拒むカンバンでも依頼文のまま）
    expect(askHumanChecks("config", [])).toEqual([]);
    expect(buildAsk({ subjects: [], action: "config", humanOnly: ["config.set"] })).toMatchObject({
      kind: "prompt",
      text: "/dgconfig",
    });
  });

  it("設定の項目（key）は、スキーマの葉の項目と今ある振り返りの観点だけを受け、ほかは使い方の誤りになる", () => {
    expect(askConfigItem("commit.mode", [], [])).toEqual({ kind: "field", key: "commit.mode" });
    expect(askConfigItem(" guide.notes.work ", [], [])).toEqual({
      kind: "field",
      key: "guide.notes.work",
    });
    expect(askConfigItem(`${ASK_PERSPECTIVE_KEY}spec`, ["spec", "cost"], [])).toEqual({
      kind: "perspective",
      key: "retro.perspectives.spec",
      id: "spec",
    });
    // スキーマにない項目・まとまり・観点の入れ子そのもの・今ない観点・頭のない Workflow の項目は受けない
    for (const key of ["commit.nothing", "commit", "models", "retro.perspectives", "t12", "flow"])
      expect(() => askConfigItem(key, ["spec"], WORKFLOW_KEYS), key).toThrow(
        /is not a settings item/,
      );
    expect(() => askConfigItem("retro.perspectives.nothing", ["spec"], [])).toThrow(
      /is not a perspective of the retrospective/,
    );
  });

  it("workflow.yaml の項目（workflow.<key>）は、今の Workflow の節と行だけを受ける。独自の段階は定義にあるときだけ", () => {
    // 既定の Workflow の節と行。割り当てのない検証の場面からも頼める
    expect(WORKFLOW_KEYS).toEqual(
      expect.arrayContaining([
        "states",
        "boundaries",
        "exceptions",
        "wip",
        "flow",
        "governance",
        "verify",
        "verify.push",
        "states.todo.label",
        "boundaries.review.done.decide",
        "wip.review",
        "flow.assign",
        "flow.skip",
        "governance.config",
      ]),
    );
    expect(askConfigItem(`${ASK_WORKFLOW_KEY}flow`, [], WORKFLOW_KEYS)).toEqual({
      kind: "workflow",
      key: "workflow.flow",
    });
    expect(askConfigItem(" workflow.flow.assign ", [], WORKFLOW_KEYS)).toEqual({
      kind: "workflow",
      key: "workflow.flow.assign",
    });
    expect(() => askConfigItem("workflow", [], WORKFLOW_KEYS)).toThrow(/is not a settings item/);
    for (const key of ["workflow.", "workflow.steps", "workflow.flow.deploy-staging"])
      expect(() => askConfigItem(key, [], WORKFLOW_KEYS), key).toThrow(
        /is not an item of workflow.yaml/,
      );
    const custom = askWorkflowKeys(
      resolveWorkflow({
        flow: { "deploy-staging": { decide: "always_ask", after: "audit", guide: "docs/d.md" } },
      }),
    );
    expect(askConfigItem("workflow.flow.deploy-staging", [], custom).kind).toBe("workflow");
  });

  it("workflow.yaml の項目から頼むと、候補は説明と変更の 1 つだけで、キーを入れた /dgconfig の依頼文になる（書くのは dg workflow set）", () => {
    const item = askConfigItem("workflow.flow.release", [], WORKFLOW_KEYS);
    expect(askCandidates([], undefined, "ja", "configRow", item)).toEqual([
      {
        action: "config",
        label: "Explain or change settings",
        skill: "/dgconfig",
        skill_summary: SKILL_SUMMARY["dgconfig"]!.ja,
        recommended: true,
        meaning:
          "workflow.flow.release（workflow.yaml）の意味・今の値・既定の値を説明し、変更は前と後の差の承認を得てから書きます。",
      },
    ]);
    expect(askCandidates([], undefined, "en", "configRow", item)[0]!.meaning).toBe(
      "Explain workflow.flow.release of workflow.yaml (meaning, current value, default), and write a change only after approval of before → after.",
    );
    expect(buildAsk({ subjects: [], item, format: "skill" })).toMatchObject({
      action: "config",
      kind: "prompt",
      key: "workflow.flow.release",
      targets: [],
      text: "/dgconfig workflow.flow.release",
    });
    expect(buildAsk({ subjects: [], item, format: "text" }).text).toBe(
      [
        "deguboard の Workflow（workflow.yaml）の workflow.flow.release を説明してください。変更は、前と後の差を見せて、承認を得てから dg workflow set で書いてください。",
        ASK_DG_USAGE,
        askGuideLine("/dgconfig"),
      ].join("\n"),
    );
    expect(buildAsk({ subjects: [], item, format: "text", language: "en" }).text).toBe(
      [
        "Explain workflow.flow.release of the deguboard Workflow (workflow.yaml). For a change, show before → after, and write it with dg workflow set only after I approve.",
        ASK_DG_USAGE_EN,
        askGuideLine("/dgconfig", "en"),
      ].join("\n"),
    );
    expect(() => buildAsk({ subjects: [], item, action: "retro" })).toThrow(
      /retro is not a candidate/,
    );
  });

  it("設定の項目から頼むと、候補はその項目の説明と変更の 1 つだけで、キーを入れた /dgconfig の依頼文になる", () => {
    const item = askConfigItem("commit.mode", [], []);
    for (const language of ["ja", "en"] as const)
      expect(askCandidates([], undefined, language, "configRow", item)).toEqual([
        {
          action: "config",
          label: "Explain or change settings",
          skill: "/dgconfig",
          skill_summary: SKILL_SUMMARY["dgconfig"]![language],
          recommended: true,
          meaning:
            language === "ja"
              ? "commit.mode の意味・今の値・既定の値・範囲を説明し、変更は前と後の差の承認を得てから書きます。"
              : "Explain commit.mode (meaning, current value, default, scope), and write a change only after approval of before → after.",
        },
      ]);
    // 頼むことを省いても渡しても同じ依頼文。key は札に出すために返す
    const view = buildAsk({ subjects: [], item, format: "skill" });
    expect(view).toMatchObject({
      action: "config",
      kind: "prompt",
      key: "commit.mode",
      targets: [],
      text: "/dgconfig commit.mode",
    });
    expect(buildAsk({ subjects: [], item, action: "config", format: "skill" }).text).toBe(
      view.text,
    );
    expect(buildAsk({ subjects: [], item, format: "skill", note: "each にして" }).text).toBe(
      "/dgconfig commit.mode\neach にして",
    );
    expect(buildAsk({ subjects: [], item, format: "text" }).text).toBe(
      [
        "deguboard の設定（config.yaml）の項目 commit.mode を説明してください。変更は、前と後の差とチームか個人（--local）かを見せて、承認を得てから dg config set で書いてください。",
        ASK_DG_USAGE,
        askGuideLine("/dgconfig"),
      ].join("\n"),
    );
    expect(buildAsk({ subjects: [], item, format: "text", language: "en" }).text).toBe(
      [
        "Explain the deguboard setting commit.mode (config.yaml). For a change, show before → after and team or personal (--local), and write it with dg config set only after I approve.",
        ASK_DG_USAGE_EN,
        askGuideLine("/dgconfig", "en"),
      ].join("\n"),
    );
    // config.set が人に限られていても、書くのは Skill が承認を得てからなので依頼文のまま
    expect(buildAsk({ subjects: [], item, humanOnly: ["config.set"] }).kind).toBe("prompt");
    // 項目を渡さない依頼は key を持たない
    expect(buildAsk({ subjects: [], action: "config" }).key).toBeNull();
    // 項目の候補にない頼むことと、対象と一緒の項目は使い方の誤り
    expect(() => buildAsk({ subjects: [], item, action: "retro" })).toThrow(
      /retro is not a candidate/,
    );
    expect(() => buildAsk({ subjects: [], item, action: "free", note: "x" })).toThrow(
      /free is not a candidate/,
    );
    expect(() => buildAsk({ subjects: [ticket()], item })).toThrow(
      /cannot be asked together with targets/,
    );
  });

  it("振り返りの観点から頼むと、候補は振り返るの 1 つだけで、観点の ID を渡して /dgretro を頼む依頼文になる", () => {
    const item = askConfigItem("retro.perspectives.spec", ["spec"], []);
    expect(askCandidates([], undefined, "ja", undefined, item)).toEqual([
      {
        action: "retro",
        label: "Retrospect",
        skill: "/dgretro",
        skill_summary: SKILL_SUMMARY["dgretro"]!.ja,
        recommended: true,
        meaning:
          "直近に閉じた Iteration を、観点 spec だけで振り返ります（Iteration は Skill が確かめます）。",
      },
    ]);
    expect(askCandidates([], undefined, "en", undefined, item)[0]!.meaning).toBe(
      "Look back on the Iteration closed last by the perspective spec only (the Skill confirms the Iteration).",
    );
    // Iteration は Skill が直近に閉じたものを示して聞くので、呼び出しには並べず、観点の ID を頼みごとの 1 行で渡す
    expect(buildAsk({ subjects: [], item, format: "skill" })).toMatchObject({
      action: "retro",
      kind: "prompt",
      key: "retro.perspectives.spec",
      text: "/dgretro\n観点 spec だけで振り返って",
    });
    expect(buildAsk({ subjects: [], item, format: "skill", language: "en", note: "s3" }).text).toBe(
      "/dgretro\nLook back by the perspective spec only\ns3",
    );
    const text = buildAsk({ subjects: [], item, format: "text" }).text.split("\n");
    expect(text[0]).toContain("直近に閉じた Iteration を示して確かめてから、観点 spec");
    expect(text.slice(1)).toEqual([ASK_DG_USAGE, askGuideLine("/dgretro")]);
    const en = buildAsk({ subjects: [], item, format: "text", language: "en" }).text.split("\n");
    expect(en[0]).toContain("by the perspective spec (retro.perspectives) only");
    expect(en.slice(1)).toEqual([ASK_DG_USAGE_EN, askGuideLine("/dgretro", "en")]);
    // 観点は config set で書けないので、設定の説明と変更は候補にない
    expect(() => buildAsk({ subjects: [], item, action: "config" })).toThrow(
      /config is not a candidate/,
    );
  });

  it("止まったものの再開は、1 行目に実行中の Run のないチケットだけを並べる", () => {
    const view = buildAsk({
      subjects: [
        ticket({ id: "t263", status: "in_progress", running: true }),
        ticket({ id: "t264", status: "in_progress" }),
      ],
    });
    expect(view.action).toBe("resume");
    expect(view.text).toBe("/dgwork t264");
    // 文章だけの形では、実行中のものに触らないよう添える
    expect(buildAsk({ subjects: view.targets, format: "text" }).text.split("\n")[0]).toBe(
      "止まっている t264 の作業を再開してください（t263 は Run が実行中なので触らない）。",
    );
  });
});

/** init 済みの雛形から写したカンバンと、人（eiki）の文脈 */
async function initializedBoard(): Promise<{ cwd: string; ctx: CommandContext }> {
  const f = await initializedFixture();
  return { cwd: f.cloneA, ctx: await reopenInitialized(f) };
}

describe("ask", () => {
  it("store から対象の状態を引いて候補を決め、本文を依頼文に入れない", async () => {
    const { ctx } = await initializedBoard();
    await runCommand(ticketCreate, ctx, { title: "A", body: "## 概要\n\n本文の秘密\n" });
    await runCommand(ticketCreate, ctx, { title: "B" });
    await runCommand(ticketUpdate, ctx, { ticket: "t2", depends_on: ["t1"] });
    await runCommand(iterationCreate, ctx, { name: "Sprint 1" });
    await runCommand(iterationStart, ctx, { iteration: "s1" });
    await runCommand(iterationAdd, ctx, { iteration: "s1", tickets: ["t1", "t2"] });
    await runCommand(epicCreate, ctx, { title: "E" });

    const run = async (input: Record<string, unknown>) => (await runCommand(ask, ctx, input)).data;
    const t1 = await run({ targets: ["t1"], format: "skill" });
    expect(t1.action).toBe("work");
    expect(t1.text).toBe("/dgwork t1");
    expect(t1.text).not.toContain("本文の秘密");
    // 依存先が終わっていない todo は待ちを確かめる
    expect((await run({ targets: ["t2"] })).label).toBe("Check what it's waiting on");
    expect((await run({ targets: ["s1"] })).targets[0]).toMatchObject({
      kind: "iteration",
      line: "Iteration s1「Sprint 1」（active）",
      sub: "active",
    });
    expect((await run({ targets: ["e1"] })).label).toBe("Create tickets for e1");
    // planned の Iteration に入った着手可の todo は計画から
    await runCommand(ticketCreate, ctx, { title: "C" });
    await runCommand(iterationCreate, ctx, { name: "Sprint 2" });
    await runCommand(iterationAdd, ctx, { iteration: "s2", tickets: ["t3"] });
    const t3 = await run({ targets: ["t3"] });
    expect(t3.targets[0]).toMatchObject({ iteration_status: "planned" });
    expect(t3.action).toBe("plan");

    // 止まった in_progress は再開、実行中の Run があれば様子を聞く
    await runCommand(ticketMove, ctx, { ticket: "t1", status: "in_progress" });
    expect((await run({ targets: ["t1"] })).action).toBe("resume");
    await runCommand(runStart, ctx, { ticket: "t1", step: "implement", agent: "claude-code" });
    expect((await run({ targets: ["t1"] })).action).toBe("status");

    // Plan は承認待ちなら承認する
    await runCommand(planCreate, ctx, { tickets: ["t1", "t2"] });
    expect((await run({ targets: ["p1"] })).targets[0]).toMatchObject({
      line: "Plan p1（承認待ち、t1 t2）",
      sub: "Awaiting approval",
    });

    // 番号だけの ID は種類が決まらないので使い方の誤り、ないものは NOT_FOUND
    await expect(runCommand(ask, ctx, { targets: ["1"] })).rejects.toMatchObject({
      code: "INVALID_INPUT",
    });
    await expect(runCommand(ask, ctx, { targets: ["t9"] })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  });

  it("形式を省けば、dg の Skill がリポジトリか HOME の .claude/skills にあるときだけ Skill、なければ文章の形にし、渡した形式はそのまま使う", async () => {
    const { cwd } = await initializedBoard();
    const home = await mkdtemp(join(tmpdir(), "dg-home-"));
    cleanups.push(() => rm(home, { recursive: true, force: true }));
    const ctx = await openContext({
      cwd,
      actor: { kind: "human", user: "eiki" },
      env: { HOME: home },
    });
    await runCommand(ticketCreate, ctx, { title: "A" });
    const run = async (input: Record<string, unknown>) =>
      (await runCommand(ask, ctx, { targets: ["t1"], action: "inspect", ...input })).data;
    const skill = async (base: string, name: string) => {
      await mkdir(join(base, ".claude", "skills", name), { recursive: true });
      await writeFile(join(base, ".claude", "skills", name, "SKILL.md"), "---\nname: x\n---\n");
    };
    const textForm = (await run({ format: "text" })).text;

    // どちらにもなければ文章の形。dg の Skill でない名前の Skill は数えない
    await skill(home, "kfplan");
    expect(await run({})).toMatchObject({ format: "text", text: textForm });
    // 人が選んだ形式は、Skill がなくてもそのまま
    expect((await run({ format: "skill" })).text).toBe("/dginspect t1");

    // HOME（~/.claude/skills）にあれば Skill の形。頼むことの Skill と別の dg の Skill でもよい
    await skill(home, "dgplan");
    expect(await run({})).toMatchObject({ format: "skill", text: "/dginspect t1" });
    expect((await run({ format: "text" })).text).toBe(textForm);

    // リポジトリ（<リポジトリ>/.claude/skills）にあっても Skill の形
    await rm(join(home, ".claude"), { recursive: true });
    expect((await run({})).format).toBe("text");
    await skill(cwd, "dgwork");
    expect(await run({})).toMatchObject({ format: "skill", text: "/dginspect t1" });
  });

  it("within は Iteration・Epic を引いて確かめ、ask-menu の組は @ を付けた場所を受ける", async () => {
    const { ctx } = await initializedBoard();
    await runCommand(ticketCreate, ctx, { title: "A" });
    await runCommand(iterationCreate, ctx, { name: "Sprint 1" });
    await runCommand(iterationAdd, ctx, { iteration: "s1", tickets: ["t1"] });
    const view = (await runCommand(ask, ctx, { targets: ["t1"], within: "s1" })).data;
    expect(view.candidates.map((c) => c.label)).toContain("Remove from s1");
    await expect(runCommand(ask, ctx, { targets: ["t1"], within: "t1" })).rejects.toMatchObject({
      code: "INVALID_INPUT",
    });
    await expect(runCommand(ask, ctx, { targets: ["t1"], within: "s9" })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    const menus = (await runCommand(askMenu, ctx, { sets: ["@s1 t1", "t1"] })).data;
    expect(menus.map((m) => m.key)).toEqual(["t1 @s1", "t1"]);
    expect(menus[0]!.candidates.map((c) => c.action)).toContain("remove");
    expect(menus[1]!.candidates.map((c) => c.action)).not.toContain("remove");
  });

  it("ask-menu の組の鍵は ID を空白でつなぎ @ を付けた場所を後ろに置き、分けると元に戻る", () => {
    expect(askMenuKey([])).toBe("");
    expect(askMenuKey(["t1", "t2"], "s3")).toBe("t1 t2 @s3");
    expect(parseAskMenuKey("t1 t2 @s3")).toEqual({ refs: ["t1", "t2"], within: "s3" });
    // 場所を重ねたら後のもの、空白が重なっても分ける
    expect(parseAskMenuKey(" @e1  t1 @s3 ")).toEqual({ refs: ["t1"], within: "s3" });
    expect(parseAskMenuKey("")).toEqual({ refs: [], within: undefined, place: undefined });
    // 頼む場所は # を付けた 1 つ（場所の後ろに置く）。対象と場所と分けて読む
    expect(askMenuKey(["s3"], undefined, "historyRow")).toBe("s3 #historyRow");
    expect(askMenuKey(["t1"], "s3", "historyRow")).toBe("t1 @s3 #historyRow");
    expect(parseAskMenuKey("#historyRow s3 @e1")).toEqual({
      refs: ["s3"],
      within: "e1",
      place: "historyRow",
    });
  });

  it("ask-menu は # の頼む場所で候補を変え、閉じた Iteration の見出しからだけ振り返るを出す。知らない場所は組の error に出す", async () => {
    const { ctx } = await initializedBoard();
    await runCommand(iterationCreate, ctx, { name: "Sprint 1" });
    await runCommand(iterationClose, ctx, { iteration: "s1" });
    const menus = (
      await runCommand(askMenu, ctx, {
        sets: ["s1", "s1 #historyRow", "s1 #detailTitle", "s1 #nowhere"],
      })
    ).data;
    expect(menus.map((m) => m.key)).toEqual([
      "s1",
      "s1 #historyRow",
      "s1 #detailTitle",
      "s1 #nowhere",
    ]);
    expect(menus[0]!.candidates.map((c) => c.action)).not.toContain("retro");
    expect(menus[1]!.candidates.map((c) => c.action)[0]).toBe("retro");
    expect(menus[2]!.candidates.map((c) => c.action)).not.toContain("retro");
    expect(menus[3]).toMatchObject({ candidates: [], error: expect.stringContaining("nowhere") });
    // ask も同じ場所を受ける。場所を省いた詳細からは振り返るを頼めない
    const view = (
      await runCommand(ask, ctx, { targets: ["s1"], action: "retro", place: "historyRow" })
    ).data;
    expect(view).toMatchObject({ action: "retro", kind: "prompt" });
    await expect(runCommand(ask, ctx, { targets: ["s1"], action: "retro" })).rejects.toThrow(
      /retro is not a candidate/,
    );
  });

  it("ask は key の設定の項目をスキーマと今の観点で確かめ、ask-menu は = の項目で同じ候補を返す。知らない項目は使い方の誤りと組の error", async () => {
    const { ctx } = await initializedBoard();
    await runCommand(ticketCreate, ctx, { title: "A" });
    const run = async (input: Record<string, unknown>) => (await runCommand(ask, ctx, input)).data;
    expect(await run({ action: "config", key: "commit.mode", format: "skill" })).toMatchObject({
      action: "config",
      key: "commit.mode",
      text: "/dgconfig commit.mode",
    });
    // 頼むことを省けば、その項目の候補（1 つ）になる。既定の観点（spec）は新しいリポジトリにある
    expect(await run({ key: "retro.perspectives.spec", format: "skill" })).toMatchObject({
      action: "retro",
      key: "retro.perspectives.spec",
      text: "/dgretro\n観点 spec だけで振り返って",
    });
    await expect(run({ action: "config", key: "commit.nothing" })).rejects.toMatchObject({
      code: "INVALID_INPUT",
      message: expect.stringContaining("commit.nothing is not a settings item"),
    });
    await expect(run({ key: "retro.perspectives.nothing" })).rejects.toThrow(
      /is not a perspective of the retrospective/,
    );
    await expect(run({ targets: ["t1"], key: "commit.mode" })).rejects.toThrow(
      /cannot be asked together with targets/,
    );
    // workflow.yaml の節と行は、今の Workflow にあるものだけ
    expect(await run({ key: "workflow.governance.config", format: "skill" })).toMatchObject({
      action: "config",
      key: "workflow.governance.config",
      text: "/dgconfig workflow.governance.config",
    });
    expect(await run({ key: "workflow.wip", format: "skill" })).toMatchObject({
      text: "/dgconfig workflow.wip",
    });
    await expect(run({ key: "workflow.flow.deploy-staging" })).rejects.toMatchObject({
      code: "INVALID_INPUT",
      message: expect.stringContaining("is not an item of workflow.yaml"),
    });
    expect(
      (await runCommand(askMenu, ctx, { sets: ["=workflow.flow.assign", "=workflow.nothing"] }))
        .data,
    ).toMatchObject([
      { key: "=workflow.flow.assign", candidates: [{ action: "config" }], error: null },
      { key: "=workflow.nothing", candidates: [], error: expect.stringContaining("workflow.yaml") },
    ]);

    // 鍵は = を付けた項目を後ろに置き、分けると元に戻る
    expect(askMenuKey([], undefined, "configRow", "commit.mode")).toBe("#configRow =commit.mode");
    expect(parseAskMenuKey("=commit.mode")).toEqual({ refs: [], item: "commit.mode" });
    const menus = (
      await runCommand(askMenu, ctx, {
        sets: ["=commit.mode", "=retro.perspectives.spec", "=commit.nothing", "t1 =commit.mode"],
      })
    ).data;
    expect(menus.map((m) => m.key)).toEqual([
      "=commit.mode",
      "=retro.perspectives.spec",
      "=commit.nothing",
      "t1 =commit.mode",
    ]);
    expect(menus[0]!.candidates).toEqual((await run({ key: "commit.mode" })).candidates);
    expect(menus[0]!.candidates.map((c) => c.action)).toEqual(["config"]);
    expect(menus[1]!.candidates.map((c) => c.action)).toEqual(["retro"]);
    expect(menus[2]).toMatchObject({ candidates: [], error: expect.stringContaining("nothing") });
    expect(menus[3]).toMatchObject({ candidates: [], error: expect.stringContaining("together") });
  });

  it("ask-menu は language を渡すと候補の 1 文も英語にし、省けば日本語にする", async () => {
    const { ctx } = await initializedBoard();
    await runCommand(ticketCreate, ctx, { title: "A" });
    const menu = async (input: Record<string, unknown>) =>
      (await runCommand(askMenu, ctx, { sets: ["t1"], ...input })).data[0]!.candidates;
    const en = await menu({ language: "en" });
    expect(
      en.every((c: { meaning: string }) => !/[\u3040-\u30ff\u4e00-\u9fff]/.test(c.meaning)),
    ).toBe(true);
    const ja = await menu({});
    expect(
      ja.some((c: { meaning: string }) => /[\u3040-\u30ff\u4e00-\u9fff]/.test(c.meaning)),
    ).toBe(true);
  });

  it("language を渡せば定型の文をその言語で組み、省けば日本語にする", async () => {
    const { ctx } = await initializedBoard();
    await runCommand(ticketCreate, ctx, { title: "A" });
    const run = async (input: Record<string, unknown>) =>
      (await runCommand(ask, ctx, { targets: ["t1"], action: "change", format: "text", ...input }))
        .data.text;
    expect((await run({ language: "en" })).split("\n")[0]).toBe(
      "Edit t1 as instructed (title, summary, acceptance criteria, priority, labels, dependencies).",
    );
    expect((await run({})).split("\n")[0]).toBe(
      "t1 を指示のとおりに直してください（題・概要・受け入れ条件・優先度・ラベル・依存）。",
    );
    await expect(run({ language: "fr" })).rejects.toThrow();
  });

  it("Workflow の governance の値を見て、人に限る操作（human_only）は人が打つコマンドを、エージェントも行える操作は依頼文を返す", async () => {
    const { ctx } = await initializedBoard();
    await runCommand(epicCreate, ctx, { title: "E" });
    const close = async () =>
      (await runCommand(ask, ctx, { targets: ["e1"], action: "close" })).data;
    // 既定の Workflow：Epic を閉じるのは人の承認で進める値（governance.epic: always_ask）で、エージェントが行えるので依頼文を返す
    expect(await close()).toMatchObject({ kind: "prompt", human_only: [] });
    // 人に限る値にすると、人が打つコマンドを返す
    await runCommand(workflowSet, ctx, { definition: { governance: { epic: "human_only" } } });
    expect(await close()).toMatchObject({
      kind: "command",
      human_only: ["epic.close"],
      text: "dg epic close e1",
    });
  });

  it("Workflow の exceptions の値を見て、人に限る動き（human_only）は人が打つコマンドを、エージェントも行える動きは依頼文を返す", async () => {
    const { ctx } = await initializedBoard();
    await runCommand(ticketCreate, ctx, { title: "A" });
    await runCommand(ticketCreate, ctx, { title: "B" });
    await runCommand(ticketMove, ctx, { ticket: "t2", status: "done", override: "PR なし" });
    const run = async (input: Record<string, unknown>) => (await runCommand(ask, ctx, input)).data;

    // 土台の Workflow：abandon と reopen は人の承認で進める値（always_ask）で、エージェントが行えるので依頼文を返す
    const asked = await run({ targets: ["t1"], action: "abandon" });
    expect(asked).toMatchObject({ kind: "prompt", workflow_denied: [] });
    expect(asked.targets[0]).toMatchObject({ agent_denied: [] });
    expect((await run({ targets: ["t2"], action: "undo_done" })).kind).toBe("prompt");

    // 人に限る値（human_only）に変えると、人が打つコマンドを返す（ほかの値は土台のまま）
    await runCommand(workflowSet, ctx, {
      definition: overTestWorkflow({ exceptions: { abandon: "human_only", reopen: "human_only" } }),
    });
    const abandon = await run({ targets: ["t1"], action: "abandon" });
    expect(abandon.targets[0]).toMatchObject({ agent_denied: ["abandoned"] });
    expect(abandon).toMatchObject({
      kind: "command",
      human_only: [],
      workflow_denied: ["t1: todo → abandoned"],
      text: "dg ticket move t1 abandoned",
    });
    expect(await run({ targets: ["t2"], action: "undo_done" })).toMatchObject({
      kind: "command",
      workflow_denied: ["t2: done → todo・in_progress・review"],
      text: 'dg ticket move t2 "<status>"',
    });
  });
});

describe("Skill の 1 文（skill_summary・UI-15）", () => {
  it("Skill を使わない候補は null、Skill の候補は空でない文を持ち、言語に合う", () => {
    for (const language of ["ja", "en"] as const)
      for (const [s, within] of SAMPLES)
        for (const c of askCandidates(s, within, language)) {
          if (c.skill === null) {
            expect(c.skill_summary, c.action).toBeNull();
            continue;
          }
          expect(c.skill_summary, `${language} ${c.action}`).not.toBe("");
          if (language === "en")
            expect(c.skill_summary, c.action).not.toMatch(/[぀-ヿ一-鿿　-〿＀-￯]/);
          else expect(c.skill_summary, c.action).toMatch(/[぀-ヿ一-鿿]/);
        }
  });

  it("候補の skill_summary は、Skill の正本（skillSummary）から引いた文と同じ", () => {
    const c = askCandidates([ticket({ status: "review" })], undefined, "en").find(
      (x) => x.action === "done",
    )!;
    expect(c.skill).toBe("/dgdone");
    expect(c.skill_summary).toBe(skillSummary("dgdone", "en"));
  });

  it("Skill の名前に文がなければ例外", () => {
    expect(() => skillSummary("dgnone")).toThrow();
    expect(Object.keys(SKILL_SUMMARY)).toHaveLength(15);
    expect(skillSummary("dgretro", "ja")).toMatch(/[぀-ヿ一-鿿]/);
    expect(skillSummary("dgretro", "en")).not.toMatch(/[぀-ヿ一-鿿]/);
  });
});

describe("説明の 1 文（meaning・UI-15）", () => {
  const meaningOf = (s: AskSubject[], action: AskAction, within?: string, language?: "ja" | "en") =>
    askCandidates(s, within, language).find((c) => c.action === action)?.meaning;

  it("候補の各項目に meaning が入り、依頼文の text には入らない", () => {
    const s = [ticket({ status: "review" })];
    const view = buildAsk({ subjects: s, format: "text" });
    expect(view.candidates.length).toBeGreaterThan(0);
    for (const c of view.candidates) {
      expect(c.meaning).not.toBe("");
      expect(view.text).not.toContain(c.meaning);
    }
  });

  it("すべての頼むことで meaning が空でなく、対象があれば最初の ID から始まる", () => {
    for (const [s, within] of SAMPLES)
      for (const c of askCandidates(s, within)) {
        expect(c.meaning, c.action).not.toBe("");
        if (s.length > 0) expect(c.meaning.startsWith(s[0]!.id), c.action).toBe(true);
      }
  });

  it("対象なしの候補の頼むことの meaning は、空白で始まらず二重の空白もなく、en では日本語を含まない", () => {
    for (const language of ["ja", "en"] as const)
      for (const action of askActions([])) {
        const meaning = askMeaning(action, [], undefined, language);
        expect(meaning, `${language} ${action}`).not.toBe("");
        expect(meaning, `${language} ${action}`).not.toMatch(/^\s|\s\s/);
        // ひらがな・カタカナ・漢字に加え、全角の記号（、。「」（）など U+3000-303F と U+FF00-FFEF）も日本語とみなす
        if (language === "en") expect(meaning, action).not.toMatch(/[぀-ヿ一-鿿　-〿＀-￯]/);
      }
  });

  it("Status を変える頼むことは行き先の Status を含む", () => {
    expect(meaningOf([ticket({ status: "review" })], "done")).toContain("done");
    expect(meaningOf([ticket({ status: "todo" })], "abandon")).toContain("abandoned");
    expect(meaningOf([ticket({ status: "in_progress" })], "resume")).toContain("in_progress");
    expect(meaningOf([ticket({ status: "done" })], "undo_done")).toContain(
      "todo・in_progress・review",
    );
    expect(meaningOf([iteration("active")], "close")).toContain("closed");
    expect(meaningOf([iteration("closed")], "reopen")).toContain("active");
    const epic: AskSubject = { kind: "epic", id: "e2", title: "束", status: "closed" };
    expect(meaningOf([epic], "reopen")).toContain("open");
  });

  it("language が en のときは英語の 1 文になり、自由に頼むことは Skill を使わないと示す", () => {
    for (const [s, within] of SAMPLES)
      for (const c of askCandidates(s, within, "en"))
        expect(c.meaning, c.action).not.toMatch(/[぀-ヿ一-鿿]/);
    expect(meaningOf([ticket()], "free", undefined, "en")).toContain("without using a Skill");
    expect(meaningOf([ticket()], "free")).toContain("Skill は使わず");
  });
});
