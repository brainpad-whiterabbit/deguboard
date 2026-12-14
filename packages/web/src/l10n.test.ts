import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  askCandidates,
  buildAsk,
  configFields,
  dataRemoteMissingWarning,
  dataTargetOf,
  decideWorkAssignment,
  decideWorkIteration,
  DEFAULT_WORKFLOW,
  defaultConfig,
  describeAutoResolved,
  flattenConfig,
  LABEL_AXIS_CANDIDATES,
  leftClosedIterationWarning,
  NO_LOCAL_COMMIT_ERROR,
  NO_PR_ERROR,
  NO_PUSHED_COMMIT_ERROR,
  OPEN_AT_SESSION_END_ERROR,
  outsideWarning,
  rebaseWarning,
  RECONCILE_TAKEN_ERROR,
  RECONCILE_TODO_ERROR,
  REVIEW_UNRECORDED,
  RUN_STEPS,
  STALE_SESSION_ERROR,
  stopIfDataRemoteChanged,
  UNCLAIMED_ERROR,
  validateWorkflow,
  type AskSubject,
} from "@deguboard/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  configDescription,
  format,
  languageOf,
  msg,
  setLanguage,
  isDefaultPerspective,
  shownDefault,
  shownDefaultText,
  shownWorkflow,
  storedDefault,
  tr,
  trCore,
  trCoreMessage,
  type Language,
} from "./l10n.js";
import {
  CONFIG_DESCRIPTIONS,
  CORE_LABELS,
  CORE_MESSAGE_LISTS,
  CORE_MESSAGES,
  DEFAULT_VALUES,
  type CoreTextTable,
} from "./l10n-core.js";
import { EN, EN_ONE } from "./l10n-en.js";
import type { Status, WorkflowView } from "./types.js";

const srcDir = dirname(fileURLToPath(import.meta.url));

/** 日本語の文字（かな・漢字・全角の記号。「・」「（」「、」なども含む） */
const JAPANESE = /[　-ヿ一-鿿＀-￯]/;

/** 訳さずに残してよい語：状態と結果の値・Iteration などの呼び名・CLI と Workflow の語・テストの文に入れた人の値（名前・ラベル・リモート） */
const KEPT_WORDS = new Set([
  "agent",
  "requires",
  "after",
  "alice",
  "UI",
  "ui",
  "origin",
  "claim",
  "config",
  "planned",
  "closed",
  "active",
  "todo",
  "review",
  "in_progress",
  "done",
  "abandoned",
  "success",
  "failure",
  "remote",
  "local",
  "Iteration",
  "Epic",
  "Plan",
  "Run",
  "Workflow",
  "CLI",
  "push",
  "fetch",
  "git",
  "dg",
]);

/**
 * 日本語の画面に出した core の文に残る英語の語（UI-11）。ID（t1・s2・r3 など）・識別子（_ か . を含む語：flow.decide・human_only・
 * data.resolved・workflow.yaml）・オプション（--override）・時刻・括弧の中のコマンド（dg …）・dg と git のコマンド・「」の中の節の名前・
 * ## の見出し・<…> の置き場所・パス（/ を含む語：.git/deguboard/・origin/deguboard・ロックのファイル）は訳さないので外す。
 * alsoKept は、その検査の文だけで残してよい語（広い語を KEPT_WORDS に足すと、ほかの検査が残った英語を見逃す）
 */
function leftoverEnglish(shown: string, alsoKept: ReadonlySet<string> = new Set()): string[] {
  const stripped = shown
    .replace(/[\w.-]*(?:\/[\w.-]*)+/g, "")
    .replace(/[（(]dg [^（）()]*[）)]/g, "")
    .replace(/\b(?:dg|git)(?: (?:[a-z][a-z-]*|--?[a-z-]+|<[^>]*>))+/g, "")
    .replace(/「[^」]*」/g, "")
    .replace(/## [A-Za-z ]+/g, "")
    .replace(/<[^>]*>/g, "")
    .replace(/\d{4}-\d\d-\d\dT[\d:]+Z/g, "");
  return [...stripped.matchAll(/[A-Za-z0-9_.-]+/g)]
    .map((m) => m[0].replace(/^\.+|\.+$/g, ""))
    .filter(
      (w) =>
        w !== "" &&
        !KEPT_WORDS.has(w) &&
        !alsoKept.has(w) &&
        !/^[tseprl]\d+$/.test(w) &&
        !/^\d+$/.test(w) &&
        !/[_.]/.test(w) &&
        !w.startsWith("-"),
    );
}

/** 文言でない日本語（チケットの本文の書式を読むための語）。画面に出さないので訳さない */
const NOT_MESSAGES = [
  // 受け入れ条件の節の日本語の名前（core の本文の書式と同じ語で探す）
  'markdown.tsx: ja: "受け入れ条件",',
  // 設定画面の振り返りの節で、指標の数え方の最初の文を要約として切り出す区切り（画面に出す文言ではない）
  'pages/config.tsx: const ends = [definition.indexOf("。"), definition.indexOf(". ")].filter((i) => i >= 0);',
];

/** 鍵を書く関数の呼び出しの、最初の引数の文字列リテラル */
const KEY_CALL = /\b(tr|trNode|msg)\(\s*("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')/g;

/** 画面のソース（テスト・テストの道具・訳の表を除く）を、コメントを落として読む */
function sourceCode(): { file: string; code: string }[] {
  const walk = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      const path = resolve(dir, name);
      if (statSync(path).isDirectory()) return name === "__snapshots__" ? [] : walk(path);
      return [path];
    });
  return walk(srcDir)
    .filter((p) => /\.tsx?$/.test(p) && !/\.test\.tsx?$/.test(p) && !p.endsWith(".d.ts"))
    .filter((p) => !/[/\\](l10n\.ts|l10n-en\.ts|l10n-core\.ts|test-helpers\.ts)$/.test(p))
    .map((path) => {
      const code = readFileSync(path, "utf8")
        // ブロックのコメント（JSX の {/* */} を含む）と、行のコメント（前が空白か行頭の //）を落とす
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/(^|\s)\/\/.*$/gm, "$1");
      return { file: relative(srcDir, path), code };
    });
}

/** ソースの鍵。鍵は文字列リテラルで書く約束（l10n.ts） */
function sourceKeys(): Set<string> {
  const keys = new Set<string>();
  for (const { code } of sourceCode()) {
    for (const m of code.matchAll(KEY_CALL)) {
      const literal = m[2]!;
      keys.add(
        literal.startsWith("'")
          ? literal.slice(1, -1).replace(/\\'/g, "'")
          : (JSON.parse(literal) as string),
      );
    }
  }
  return keys;
}

/** 文の中の {0}・{1} の並び */
const placeholders = (text: string): string[] =>
  [...text.matchAll(/\{\d+\}/g)].map((m) => m[0]).sort();

afterEach(() => setLanguage("ja"));

describe("表示言語の決め方と訳し方", () => {
  it("data-language がなければ（dg serve）日本語、ja で始まれば日本語、ほかは英語", () => {
    expect(languageOf(undefined)).toBe("ja");
    expect(languageOf("")).toBe("ja");
    expect(languageOf("ja")).toBe("ja");
    expect(languageOf("en")).toBe("en");
    expect(languageOf("en-us")).toBe("en");
    expect(languageOf("zh-cn")).toBe("en");
  });
  it("日本語では鍵の {0} を埋めただけのもの（テンプレートリテラルと同じ文字）を出し、日本語の core の文は訳さずそのまま出す", () => {
    expect(tr("{0} 件", 3)).toBe("3 件");
    expect(tr("ほか {0} 件", 0)).toBe(`ほか ${0} 件`);
    expect(tr("{0}（{1}）", null, undefined)).toBe(`${null}（${undefined}）`);
    expect(format("{0} と {1}", ["a"])).toBe("a と {1}");
    expect(msg("カンバン")).toBe("カンバン");
    expect(trCoreMessage("commit.mode の値が正しくない")).toBe("commit.mode の値が正しくない");
  });
  it("英語では訳の表で出し、表にない鍵は鍵のまま出す", () => {
    setLanguage("en");
    expect(tr("{0} 件", 3)).toBe("3 items");
    expect(tr("カンバン")).toBe("Board");
    expect(tr("表にない {0}", 1)).toBe("表にない 1");
  });
  it("英語では数の引数が 1 なら単数の形で出し、日本語は数で形を変えない", () => {
    expect(tr("{0} 件", 1)).toBe("1 件");
    setLanguage("en");
    expect(tr("{0} 件", 1)).toBe("1 item");
    expect(tr("{0} 件", 2)).toBe("2 items");
    expect(tr("{0} / {1} 件", 1, 1)).toBe("1 / 1 item");
  });
  it("core の候補の名前（英語）は、日本語では ID を埋めた訳で、英語ではそのまま出す", () => {
    expect(trCore("Create tickets in s3")).toBe("起票して s3 に入れる");
    expect(trCore("Remove from Iteration/Epic")).toBe("Iteration・Epic から外す");
    expect(trCore("Reopen")).toBe("再開する");
    expect(trCore("todo")).toBe("todo");
    setLanguage("en");
    expect(trCore("Create tickets in s3")).toBe("Create tickets in s3");
    expect(trCore("Remove from Iteration/Epic")).toBe("Remove from Iteration/Epic");
  });
});

describe("画面の文言の置き場所", () => {
  it("ソースの鍵と EN の鍵が過不足なく揃う", () => {
    const keys = [...sourceKeys()].sort();
    expect(keys.length).toBeGreaterThan(0);
    expect(Object.keys(EN).sort()).toEqual(keys);
  });
  it("英語の訳は日本語を含まず、{0} の並びを保つ", () => {
    for (const [key, value] of Object.entries(EN)) {
      expect(value, key).not.toMatch(JAPANESE);
      expect(placeholders(value), key).toEqual(placeholders(key));
    }
  });
  it("core の文の訳の表（CORE_LABELS・CORE_MESSAGES）は、鍵が core の英語の文で、どの文も表示言語（ja・en）の訳だけを持ち、日本語の訳（ja）が揃う", () => {
    const tables: Record<string, CoreTextTable> = {
      CORE_LABELS,
      CORE_MESSAGES,
    };
    for (const [name, table] of Object.entries(tables)) {
      expect(Object.keys(table).length, name).toBeGreaterThan(0);
      for (const [key, entry] of Object.entries(table)) {
        const where = `${name}: ${key}`;
        expect(
          Object.keys(entry).every((l) => l === "ja" || l === "en"),
          where,
        ).toBe(true);
        expect(key, where).not.toMatch(JAPANESE);
        expect(entry.ja, where).toBeDefined();
        for (const text of Object.values(entry)) {
          expect(placeholders(text), where).toEqual(placeholders(key));
        }
      }
    }
  });
  it("設定の項目の文（説明・要約・空のときの動き・選択肢ごとの説明）の表は、鍵が英語の文で、どの鍵も日本語の訳（ja）を持つ", () => {
    expect(Object.keys(CONFIG_DESCRIPTIONS).length).toBeGreaterThan(0);
    for (const [key, entry] of Object.entries(CONFIG_DESCRIPTIONS)) {
      expect(key, key).not.toMatch(JAPANESE);
      expect(Object.keys(entry), key).toEqual(["ja"]);
      expect(entry.ja, key).toMatch(JAPANESE);
    }
  });
  it("単数の形（EN_ONE）は EN にある鍵だけに置き、日本語を含まず {0} の並びと数の引数の番号が合う", () => {
    for (const [key, { arg, text }] of Object.entries(EN_ONE)) {
      expect(EN[key], key).toBeDefined();
      expect(text, key).not.toMatch(JAPANESE);
      expect(placeholders(text), key).toEqual(placeholders(key));
      expect(placeholders(key), key).toContain(`{${arg}}`);
    }
  });
  it("コメントを除いたソースに、鍵の外で日本語の文言を直書きしない", () => {
    const found = sourceCode().flatMap(({ file, code }) =>
      code
        .replace(KEY_CALL, "$1(")
        .split("\n")
        .filter((line) => JAPANESE.test(line))
        .map((line) => `${file}: ${line.trim()}`)
        .filter((line) => !NOT_MESSAGES.includes(line)),
    );
    expect(found).toEqual([]);
  });
});

/** core の候補の名前を出し尽くすための対象。Status・状態・組み合わせを変える */
function subjectSets(): { subjects: AskSubject[]; within?: string }[] {
  const ticket = (id: string, over: Partial<AskSubject & { kind: "ticket" }> = {}): AskSubject => ({
    kind: "ticket",
    id,
    title: "x",
    status: "todo",
    iteration: "s1",
    iteration_status: "active",
    epic: "e1",
    deps_done: true,
    running: false,
    ...over,
  });
  const tickets: AskSubject[] = [];
  for (const status of ["todo", "in_progress", "review", "done", "abandoned"]) {
    for (const running of [false, true]) {
      for (const deps_done of [true, false]) {
        for (const iteration of ["s1", null]) {
          tickets.push(
            ticket(`t${tickets.length + 1}`, {
              status,
              running,
              deps_done,
              iteration,
              iteration_status: iteration ? "active" : null,
            }),
          );
        }
      }
    }
  }
  const iterations: AskSubject[] = ["planned", "active", "closed"].flatMap((status) =>
    [false, true].map((complete): AskSubject => ({
      kind: "iteration",
      id: "s1",
      title: "x",
      status,
      complete,
    })),
  );
  const epics: AskSubject[] = ["open", "closed"].map((status) => ({
    kind: "epic",
    id: "e1",
    title: "x",
    status,
  }));
  const plans: AskSubject[] = (["pending_approval", "approved", "closed"] as const).flatMap(
    (status) =>
      [false, true].map((complete): AskSubject => ({
        kind: "plan",
        id: "p1",
        status,
        tickets: ["t1"],
        complete,
      })),
  );
  const singles = [...tickets, ...iterations, ...epics, ...plans];
  return [
    { subjects: [] },
    ...singles.map((s) => ({ subjects: [s] })),
    ...tickets.map((s) => ({ subjects: [s, tickets[0]!] })),
    ...tickets.map((s) => ({ subjects: [s], within: "s1" })),
    ...tickets.map((s) => ({ subjects: [s], within: "e1" })),
    { subjects: [tickets[0]!, iterations[0]!] },
  ];
}

describe("core が返す決まった文の訳", () => {
  it("エージェントに頼むの候補の名前は、core が英語で返し、どの対象でも日本語に訳せる。CORE_LABELS の鍵は候補の名前と Plan の承認の状態に過不足なく揃う", () => {
    const untranslated = new Set<string>();
    // 出し尽くした候補の名前と Plan の承認の状態の、ID を {0} にした鍵
    const reached = new Set<string>();
    const keyOf = (text: string) => {
      let n = 0;
      return text.replace(/\b[tsep]\d+\b/g, () => `{${n++}}`);
    };
    const candidates = [
      ...subjectSets().flatMap(({ subjects, within }) => askCandidates(subjects, within)),
      // 振り返るは履歴の行（historyRow）の閉じた Iteration にだけ出るので、その場所の候補も足す
      ...askCandidates(
        [{ kind: "iteration", id: "s1", title: "x", status: "closed", complete: true }],
        undefined,
        "ja",
        "historyRow",
      ),
    ];
    for (const c of candidates) {
      expect(c.label, c.action).not.toMatch(JAPANESE);
      reached.add(keyOf(c.label));
      if (!JAPANESE.test(trCore(c.label))) untranslated.add(`${c.action}: ${c.label}`);
    }
    for (const status of ["pending_approval", "approved", "closed"] as const)
      reached.add(
        buildAsk({
          subjects: [{ kind: "plan", id: "p1", status, tickets: ["t1"], complete: false }],
        }).targets[0]!.sub,
      );
    // 「Iteration/Epic」は外す場所がないときの既定の文で、外すの候補の名前の {0} に入る（鍵の文ではない）
    expect(Object.keys(CORE_LABELS).sort()).toEqual([...reached, "Iteration/Epic"].sort());
    expect([...untranslated]).toEqual([]);
  });
  it("札の下の 1 文と Skill の 1 文は、英語の画面では core が英語で組む", () => {
    const untranslated = new Set<string>();
    for (const { subjects, within } of subjectSets()) {
      // 札の下の 1 文（meaning）は core が言語ごとに組むので、英語の画面では英語の文になる
      for (const c of askCandidates(subjects, within, "en")) {
        if (JAPANESE.test(c.meaning)) untranslated.add(`${c.action}: ${c.meaning}`);
        // Skill の 1 文（skill_summary）も英語の画面では英語（札とボタンのツールチップに出る）
        if (c.skill_summary && JAPANESE.test(c.skill_summary))
          untranslated.add(`${c.action}: ${c.skill_summary}`);
      }
    }
    expect([...untranslated]).toEqual([]);
  });
  it("札の添え字の Plan の承認の状態は、core の ask が英語で返し、日本語の画面ではどれも日本語に訳す", () => {
    // 添え字は core の ask の出力（targets[].sub）から取る。core の文言が変われば訳せなくなって気づく
    const subs = (["pending_approval", "approved", "closed"] as const).map(
      (status) =>
        buildAsk({
          subjects: [{ kind: "plan", id: "p1", status, tickets: ["t1"], complete: false }],
        }).targets[0]!.sub,
    );
    for (const sub of subs) {
      expect(sub).not.toMatch(JAPANESE);
      expect(trCore(sub), sub).toMatch(JAPANESE);
    }
    setLanguage("en");
    for (const sub of subs) expect(trCore(sub)).toBe(sub);
  });
});

/** packages/<name>/src のソース（テストを除く）。CORE_MESSAGES の鍵が core と server の文に合うかを確かめる */
function packageSource(name: "core" | "server"): string {
  const walk = (dir: string): string[] =>
    readdirSync(dir).flatMap((entry) => {
      const path = resolve(dir, entry);
      return statSync(path).isDirectory() ? walk(path) : [path];
    });
  return walk(resolve(srcDir, `../../${name}/src`))
    .filter((p) => p.endsWith(".ts") && !p.endsWith(".test.ts"))
    .map((p) => readFileSync(p, "utf8"))
    .join("\n");
}

function coreSource(): string {
  return packageSource("core");
}

describe("core が返すエラー・警告の文の訳（UI-11）", () => {
  it("鍵の {0} 以外の部分はどれも core か server のソースにあり、{0}・{1} は現れる順に書く", () => {
    // core と server の文言を書き換えたら、ここで訳の鍵が合わなくなって気づく
    const source = `${coreSource()}\n${packageSource("server")}`;
    for (const key of Object.keys(CORE_MESSAGES)) {
      const numbers = [...key.matchAll(/\{(\d+)\}/g)].map((m) => Number(m[1]));
      expect(numbers, key).toEqual(numbers.map((_, i) => i));
      // ' で囲んだ文字列の中の ' はソースでは \' と書かれる（core の CONFLICT_REMEDY など）ので、その形でも探す
      for (const part of key.split(/\{\d+\}/).filter((p) => p.trim() !== ""))
        expect(
          source.includes(part) || source.includes(part.replaceAll("'", "\\'")),
          `${key}: ${part}`,
        ).toBe(true);
    }
  });
  it("日本語の表示では可変の部分を埋めた訳を出し、入れ子の文も訳す。英語の表示では core の英語の文のまま出す", () => {
    setLanguage("ja");
    expect(trCoreMessage("priority.high cannot be set in personal settings")).toBe(
      "priority.high は個人の設定に書けない",
    );
    expect(trCoreMessage("t3 not found (deleted)")).toBe("t3 が見つからない（削除された）");
    expect(trCoreMessage("deguboard-local/runs/r1.json: Cannot parse JSON")).toBe(
      "deguboard-local/runs/r1.json: JSON を読めない",
    );
    setLanguage("en");
    expect(trCoreMessage("t3 not found (deleted)")).toBe("t3 not found (deleted)");
    expect(trCoreMessage("deguboard-local/runs/r1.json: Cannot parse JSON")).toBe(
      "deguboard-local/runs/r1.json: Cannot parse JSON",
    );
  });
  it("英語の表示でも、表にない文は core の文のまま出す", () => {
    setLanguage("en");
    expect(trCoreMessage("訳のない文")).toBe("訳のない文");
    expect(trCoreMessage("")).toBe("");
  });
  it("config.set の接頭辞の拒否と base の記録の警告は、日本語の表示で日本語に訳す（t1384）", () => {
    // core の文（setup.ts の prefixBranchExistsError と pinBaseBeforeChange）をそのまま渡し、可変の部分を埋めた訳を見る
    setLanguage("ja");
    expect(
      trCoreMessage(
        "git.label_prefixes cannot use the prefix hotfix: a branch with the same name exists, and git cannot hold both hotfix and hotfix/<id>-<value>",
      ),
    ).toBe(
      "git.label_prefixes は接頭辞 hotfix に使えない：同じ名前のブランチがあり、git は hotfix と hotfix/<id>-<value> を両方持てない",
    );
    expect(
      trCoreMessage(
        "Recorded the previous git.base_branch (main) as the base of the tickets in progress or in review that had none: t12, t13. To move one to another base, use dg ticket update <ticket> --base",
      ),
    ).toBe(
      "前の git.base_branch（main）を、作業中・レビュー中で base がなかったチケットの base として記録した：t12, t13。別の base に移すには dg ticket update <ticket> --base を使う",
    );
    setLanguage("en");
  });
  it("core が Run の error に書く定数は、どれも CORE_MESSAGES の鍵にあって日本語の訳を持つ（t950）", () => {
    // 上の検査は表の鍵が core にあるかの向きだけなので、定数を足したり文を書き換えたりして表を直し忘れると、
    // 日本語の画面に英語の error が出る。core のソースで error に渡す定数の名前を拾い、ここの一覧と突き合わせて足し忘れにも気づく
    const constants: Record<string, string> = {
      NO_LOCAL_COMMIT_ERROR,
      NO_PR_ERROR,
      NO_PUSHED_COMMIT_ERROR,
      OPEN_AT_SESSION_END_ERROR,
      RECONCILE_TAKEN_ERROR,
      RECONCILE_TODO_ERROR,
      REVIEW_UNRECORDED,
      STALE_SESSION_ERROR,
      UNCLAIMED_ERROR,
    };
    const source = coreSource();
    const used = new Set([...source.matchAll(/\berror: ([A-Z][A-Z0-9_]+)\b/g)].map((m) => m[1]));
    expect([...used].sort()).toEqual(Object.keys(constants).sort());
    // 定数の名前しか拾わないので、error に文を直書きすると上の突き合わせをすり抜ける（t974）。直書きを残さない
    expect([...source.matchAll(/\berror: ["'`][^"'`]*["'`]/g)].map((m) => m[0])).toEqual([]);
    for (const [name, text] of Object.entries(constants)) {
      expect(CORE_MESSAGES[text]?.ja, `${name}: ${text}`).toMatch(JAPANESE);
    }
  });
  it("作業中のチケットの Iteration の拒否と警告（カードの移動と属性の編集で Iteration を変えたときに返す）は、どの経路の文も日本語の画面で英語を残さずに訳す（t1232）", () => {
    // 拒否の文は入れ子に引くので、鍵が 1 つでも欠けるか順が崩れる（短い出口の鍵が長い出口の文に先に合う）と英語の語が残る。
    // core の関数で経路ごとの文を作るので、core の文言が変われば鍵が合わなくなって気づく
    const work = (
      route: "claim" | "move" | "return",
      status: "planned" | "closed",
      otherActive?: string,
    ) => {
      const d = decideWorkIteration({
        route,
        ticket: "t1",
        iteration: { id: "s2", status },
        otherActive,
      });
      if (d.kind !== "reject") throw new Error(`拒否にならない: ${route} ${status} ${otherActive}`);
      return d.message;
    };
    const assign = (status: "in_progress" | "review", otherActive?: string) =>
      decideWorkAssignment({
        ticket: "t1",
        status,
        target: { id: "s2", status: "planned" },
        otherActive,
      })!;
    const texts = [
      work("claim", "planned", "s1"),
      work("move", "planned", "s1"),
      work("return", "planned", "s1"),
      work("return", "planned"),
      work("claim", "closed", "s1"),
      work("move", "closed"),
      work("return", "closed"),
      assign("in_progress", "s1"),
      assign("review"),
      leftClosedIterationWarning("t1", "s2"),
      // 開始の警告は work-iteration.ts が warnings に書く文（鍵の文が core のソースにあることは上の検査が見る）
      "Started s2 (active)",
    ];
    setLanguage("ja");
    for (const text of texts) {
      const shown = trCoreMessage(text);
      expect(leftoverEnglish(shown), `${text} → ${shown}`).toEqual([]);
      expect(shown, text).toMatch(JAPANESE);
    }
    expect(trCoreMessage(work("return", "planned", "s1"))).toBe(
      "t1 は s2（planned で、s1 が active）にあるので、作業に戻せない（作業中か review のチケットは active の Iteration に入っていなければならない。--override でも越えられない）。どれにするかを人に聞いてから、やり直す：t1 を s1 に移す（dg iteration add s1 t1）か、s1 を閉じて（dg iteration close s1）s2 を開始する（dg iteration start s2）",
    );
    setLanguage("en");
    for (const text of texts) expect(trCoreMessage(text)).toBe(text);
  });
  it("画面の Status の選択・属性の編集・受け入れ条件の印・設定の保存が受けるほかの拒否と警告（Workflow の拒否・参照・Run を閉じた知らせ・取り込みと push）も、日本語の画面で英語を残さずに訳す（t1232）", () => {
    // 文は core が組み立てる形のまま書く（鍵の {0} 以外の部分が core のソースにあることは上の検査が見る）。
    // 入れ子の鍵が 1 つでも欠けると英語の語が残るので、主語・操作の句・戻し方まで訳されることを見る
    const remedy = Object.keys(CORE_MESSAGES).find((k) => k.startsWith("Do not choose yourself"))!;
    const fixed = ". workflow.yaml cannot change this value";
    const texts = [
      // Status の選択（ticket.move）の Workflow の拒否。人の画面が受けるのは agent_only と、越える条件（requires）の不足
      "The Workflow leaves moving t1 from in_progress to review to an agent (flow.review: agent_only)",
      'A person can force it with --override "reason"',
      "The conditions for moving t1 from in_progress to review are not met: pr_open, deps_done (requires of flow.review)",
      'To go ahead anyway, run the command from the dg CLI with --override "reason" (the board cannot pass it)',
      'Only a person can go ahead without them, with --override "reason"',
      "dg limits moving t1 from done to todo to a person (exceptions.reopen: human_only)",
      "Ask a person to run the command (without --actor agent)",
      `Ask a person to run the command (without --actor agent)${fixed}`,
      "workflow.yaml has errors and cannot be read. See dg workflow validate",
      "t1 is already done",
      // 属性の編集（ticket.update）と設定の保存（config.set・config.unset）の Workflow の拒否
      "The Workflow leaves moving t1 into or out of an Epic to an agent (flow.assign: agent_only)",
      "The Workflow leaves moving t1 into or out of an Iteration to an agent (flow.assign: agent_only)",
      "The Workflow leaves changing the assignee of t1 from alice to an agent (governance.reassign: agent_only)",
      "The Workflow leaves changing the team's setting commit.mode to an agent (governance.config: agent_only)",
      // 参照と属性の編集の拒否と警告
      "ticket t9 not found",
      "epic e9 not found",
      "iteration s9 not found",
      "plan p9 not found",
      "Epic e2 is closed, so tickets cannot be added",
      "Iteration s2 is closed",
      "This would create a dependency cycle",
      "depends_on would form a cycle with after in an open Plan: t1 →(depends_on) t2 →(after) t1. Remove that depends_on or change the after",
      "The label UI was merged into ui, so ui is written instead. Use ui from now on",
      // 受け入れ条件の印（ticket.check）
      "The body of t1 changed after it was read. Read it again, then check the items again",
      "The body of t1 has no ## Acceptance criteria (or ## 受け入れ条件) section",
      "t1 has no items in its acceptance criteria",
      "t1 has no acceptance criteria items numbered 4 (1 to 3)",
      // Status の移動に付随して Run を閉じた知らせ
      "Closed the implementation Run r3 of t1 with success (finished_at 2026-01-01T00:00:00Z)",
      "Closed the fix Run r4 of t1 with failure (finished_at 2026-01-01T00:00:00Z)",
      "t1: the implementation Run r3 was already closed (another operation or another machine closed it first), so it is not closed in this operation",
      "t1: the fix Run r4 was already closed (another operation or another machine closed it first), so it is not closed in reconcile",
      // 書き込みの取り込みと push（画面の書き込みはどれもここを通る。git の出力の部分は訳さないので語のない形にする）
      "Committed the pending changes first",
      `Conflicts with remote changes, so the change cannot be applied. ${remedy}`,
      `Conflicts with remote changes. The local commit is kept (Conflicts: t1.md). ${remedy}`,
      `Conflicts with remote changes, so it cannot push (t1.md). ${remedy}`,
      "Conflicts with remote changes, so it cannot push (t1.md)",
      "Cannot reach the remote, so your change was not applied and its commit was discarded. Retry the same operation when the remote is reachable",
      "Cannot reach the remote, so your change was not applied and its commit was discarded. The pending changes committed before it stay locally, and the next dg sync sends them. Retry the same operation when the remote is reachable",
      "The push was rejected 3 times, so the change could not be applied",
      "The push was rejected 3 times. The commit is kept locally and the next dg sync sends it again",
      "Set user.name and user.email in git (used as the author of claims and records)",
      "The data remote origin (config's git.data_remote) is not in this clone, so the data cannot be fetched or pushed. Add it with git remote add origin <URL of the data repository>, then run the command again",
    ];
    setLanguage("ja");
    for (const text of texts) {
      const shown = trCoreMessage(text);
      expect(leftoverEnglish(shown), `${text} → ${shown}`).toEqual([]);
      expect(shown, text).toMatch(JAPANESE);
    }
    expect(
      trCoreMessage(
        "The conditions for moving t1 from in_progress to review are not met: pr_open (requires of flow.review)",
      ),
    ).toBe(
      "t1 を in_progress から review に移すことの条件を満たさない：pr_open（flow.review の requires）",
    );
    expect(trCoreMessage(`Ask a person to run the command (without --actor agent)${fixed}`)).toBe(
      "人にコマンドを実行してもらう（--actor agent を付けずに）。この値は workflow.yaml では変えられない",
    );
    // 戻し方の付かない競合の文の鍵（) で終わる）が、戻し方の付いた文を先に拾わない
    expect(
      trCoreMessage(`Conflicts with remote changes, so it cannot push (t1.md). ${remedy}`),
    ).toBe(`リモートの変更と競合するので、push できない（t1.md）。${CORE_MESSAGES[remedy]!.ja}`);
    setLanguage("en");
    for (const text of texts) expect(trCoreMessage(text)).toBe(text);
  });
  it("dg の外の変更・途中の rebase・データのリモートがないときの警告・書き込みのロック・自動で解いた競合・Run を閉じるときの使用量の警告・git.data_remote を none にしたときの知らせと拒否も、日本語の画面で英語を残さずに訳す（t1248）", () => {
    // dg の外の変更・途中の rebase・データのリモートがないときの警告と自動で解いた競合の知らせは core の関数で作る
    // （core の文言が変われば鍵が合わなくなって気づく）。
    // ほかは core が組み立てる形のまま書く（鍵の {0} 以外の部分が core のソースにひと続きであることは上の検査が見る）。
    // ハッシュは数字だけにする（英字が混じると、残った英語の語と見分けられない）
    // この検査の文だけで残してよい語：git の語・製品とエージェントの名前・値・OS のエラーのコード
    // （どの検査も引く KEPT_WORDS に足すと、ほかの訳に残った英語を見逃す）
    const kept = new Set([
      "deguboard",
      "worktree",
      "rebase",
      "HEAD",
      "PR",
      "VS",
      "Code",
      "Claude",
      "Codex",
      "Copilot",
      "claude-code",
      "codex",
      "copilot",
      "Adapter",
      "null",
      "false",
      "none",
      "URL",
      "EACCES",
    ]);
    // 人が始めた rebase の扱い方（core の REBASE_REMEDY）。書く操作のエラー（core の settleRebase）も同じ文を後ろに付ける
    const rebaseLead =
      "A rebase started outside dg is in progress in the deguboard worktree, so what was read may be halfway, and dg commands that write stop. ";
    const rebaseRemedy = rebaseWarning(false).slice(rebaseLead.length);
    const outside = (changes: Partial<Parameters<typeof outsideWarning>[0]>) =>
      outsideWarning({
        baseline: "1234567890123456",
        commits: [],
        files: [],
        rewritten: false,
        ...changes,
      });
    const everything = outside({
      files: [
        { path: "tickets/t1.md", change: "changed" },
        { path: "tickets/t2.md", change: "reverted" },
        { path: "tickets/t3.md", change: "changed" },
      ],
      commits: [
        { sha: "2345678901234567", subject: "手で直した", files: [] },
        {
          sha: "3456789012345678",
          subject: "手で足した",
          files: ["tickets/t4.md", "tickets/t5.md"],
        },
      ],
      rewritten: true,
    });
    // 書く操作のエラーは、警告と同じ一覧（detail）と戻し方（message の後ろ）を持つ（core の outsideError）
    const lead = "The data repository has changes made outside dg (";
    const rule = "Write the data (.git/deguboard/) only with dg commands. ";
    const detail = everything.slice(lead.length, everything.indexOf(`). ${rule}`));
    const remedy = everything.slice(everything.indexOf(rule));
    const lock = "/repo/.git/deguboard-local/locks/write";
    const resolved = [
      { file: "iterations/s1.md", field: "closed_at", auto: true as const },
      { file: "plans/p1.md", field: "approved_at", auto: true as const },
    ].map((f) => ({ ...f, taken: "2026-01-01T00:00:00Z", discarded: "2026-01-02T00:00:00Z" }));
    const shareTeam = `dg config set git.data_remote "" (the code's remote; or a remote's name or the data repository's URL)`;
    const shareLocal = "dg config unset git.data_remote --local";
    const localOnly = (share: string) =>
      `The board's data stays on this machine: dg does not fetch or push it (git.data_remote is none), and work branches and pull requests still use the code's remote. git push --all and git push --mirror still send the local deguboard branch to a remote, so do not use them in this repository. To share the board later, run ${share}, then dg sync: the whole history of the data, including the Run records, is pushed`;
    const texts = [
      // dg の外の変更：読む操作の警告（一覧の形ごと）と、書く操作のエラーの message と detail
      everything,
      outside({ files: [{ path: "tickets/t1.md", change: "reverted" }] }),
      outside({ files: [{ path: "tickets/t1.md", change: "changed" }], rewritten: true }),
      outside({
        commits: [{ sha: "2345678901234567", subject: "手で直した", files: ["config.yaml"] }],
      }),
      outside({ rewritten: true }),
      `The data repository has changes made outside dg, so ticket.move does not write. ${remedy}`,
      detail,
      // 途中の rebase：読む操作の警告（dg の残したもの・人が始めたもの）と、書く操作のエラー
      rebaseWarning(true),
      rebaseWarning(false),
      `A rebase that an earlier dg left halfway (it was stopped or timed out) could not be aborted, so dg does not write. ${rebaseRemedy}`,
      `A rebase started outside dg is in progress in the deguboard worktree, so dg does not write. ${rebaseRemedy}`,
      // 名指ししたデータのリモートがないまま済んだ操作の警告
      dataRemoteMissingWarning("origin"),
      // 書き込みのロック
      `Another dg is writing (${lock}). If it is left over, delete it (also ${lock}.break)`,
      `Another dg is writing (${lock}). If it is left over, delete it (also ${lock}.break). EACCES`,
      // 自動で解いた競合（書き込みの結果の形と dg sync の形）
      describeAutoResolved(resolved, false),
      describeAutoResolved(resolved.slice(0, 1), false),
      describeAutoResolved(resolved, true),
      // Run を閉じるときの使用量と待ちの警告（core の run.ts が Run <ID>: を付ける）
      "Run r1: There is no Adapter for agent alice (only claude-code, codex, copilot can be imported). Usage is left as null",
      "Run r1: metrics.read_transcripts is false, so the conversation record is not read. Usage is left as null",
      "Run r1: DEGUBOARD_NO_TRANSCRIPTS is set, so the conversation record is not read. Usage is left as null",
      "Run r1: Cannot read the claude-code conversation record (EACCES). Usage is left as null",
      "Run r1: Cannot read the waits from the claude-code conversation record (EACCES). waited_seconds is left as null",
      "Run r1: The Claude Code conversation record has no session 123 for Run r1 (the record is on another machine, or it was deleted). Usage is left as null",
      "Run r1: Run r1 not found in the Claude Code conversation record. Usage is left as null",
      "Run r1: The Claude Code conversation record has an input of an unknown form, so the waits are not counted. waited_seconds of Run r1 is left as null",
      "Run r1: The Claude Code conversation record has no responses in the period of Run r1. Usage is left as null",
      "Run r1: Cannot read the file in the conversation record location of Run r1 (deguboard-local/transcripts/) (the record is on another machine, or it was deleted). Usage is left as null",
      "Run r1: Cannot read the file in the conversation record location of Run r1 (deguboard-local/transcripts/). Usage is left as null",
      "Run r1: Run r1 not found in the Codex conversation record. Usage is left as null",
      "Run r1: The Codex conversation record has no usage (token_count) in the period of Run r1. Usage is left as null",
      "Run r1: Cannot get cache_read, cache_write from the Codex conversation record. Left as null",
      "Run r1: Run r1 not found in the Copilot session record. Usage is left as null",
      "Run r1: The Copilot session record has no usage (session.usage_record) in the period of Run r1. Usage is left as null",
      "Run r1: Cannot get cache_read, cache_write from the Copilot session record. Left as null",
      // git.data_remote を none にしたときの知らせ（チームの値・個人の設定）と、共有しているボードでの警告と拒否
      localOnly(shareTeam),
      localOnly(shareLocal),
      `This clone no longer fetches or pushes the board's data, but the team's board is still on origin/deguboard (the data branch there is not deleted): a claim made here does not keep the others from claiming the same ticket, and what is written here does not reach them. To share again, run ${shareLocal}, then dg sync: it takes in the team's changes and pushes what was committed here meanwhile`,
      "The team's git.data_remote cannot be none: the board's data branch is on origin/deguboard, and the clones that sync with it would stop syncing without a word",
      "To keep the data on this machine only from now on, set it for this clone alone: dg config set git.data_remote none --local. The data branch already on the remote stays there; deleting it is a person's decision (git push <remote> --delete <branch>)",
    ];
    setLanguage("ja");
    for (const text of texts) {
      const shown = trCoreMessage(text);
      expect(leftoverEnglish(shown, kept), `${text} → ${shown}`).toEqual([]);
      expect(shown, text).toMatch(JAPANESE);
    }
    // 人が始めた rebase の文は、警告もエラーも扱い方（REBASE_REMEDY）を入れ子に訳す
    expect(rebaseWarning(false).startsWith(rebaseLead)).toBe(true);
    expect(trCoreMessage(rebaseWarning(false))).toBe(
      `dg の外で始めた rebase が deguboard の worktree で途中なので、読んだものは途中の状態かもしれず、書き込む dg のコマンドは止まる。${trCoreMessage(rebaseRemedy)}`,
    );
    expect(trCoreMessage(dataRemoteMissingWarning("origin"))).toBe(
      "データのリモート origin（config の git.data_remote）がこのクローンにないので、ここのデータは同期していない（fetch も push もせず、push するコマンドは止まる）。git remote add origin <データのリポジトリの URL> で足す",
    );
    // 一覧は、変えたファイル・戻されたファイル・コミットごと・履歴の書き換えを項目ごとに訳し、「). 」を含んでも戻し方の前で切る
    expect(trCoreMessage(detail)).toBe(
      "未コミットの変更：tickets/t1.md, tickets/t2.md（dg の変更が戻された）, tickets/t3.md。コミット 2345678「手で直した」：（ファイルの変更なし）。コミット 3456789「手で足した」：tickets/t4.md, tickets/t5.md。基準のコミット 1234567 が今の HEAD の祖先でない（dg の外で履歴が捨てられたか書き換えられた）",
    );
    expect(trCoreMessage(everything)).toBe(
      `データのリポジトリに dg の外で行った変更がある（${trCoreMessage(detail)}）。${trCoreMessage(remedy)}`,
    );
    expect(trCoreMessage(describeAutoResolved(resolved, false))).toBe(
      '競合ではなく、自動で解いた（両側が同じ状態に着き、それに付く時刻だけが違うので、早いほうの時刻を採った）：iterations/s1.md の closed_at（採った値 "2026-01-01T00:00:00Z"、捨てた値 "2026-01-02T00:00:00Z"）; plans/p1.md の approved_at（採った値 "2026-01-01T00:00:00Z"、捨てた値 "2026-01-02T00:00:00Z"）。',
    );
    // 「Run r1: 」の付いた文を、中の文の鍵（Run {0} not found in …）が全体で拾わない
    expect(
      trCoreMessage(
        "Run r1: Run r1 not found in the Claude Code conversation record. Usage is left as null",
      ),
    ).toBe("Run r1: Claude Code の会話記録に Run r1 が見つからない。使用量は null のまま");
    setLanguage("en");
    for (const text of texts) expect(trCoreMessage(text)).toBe(text);
  });
  it("書き込みの取り込みと push が止まるほかのエラー（データの置き場所が変わった・履歴を共有しない・git の時間切れと失敗）と入口の拒否も、日本語の画面で英語を残さずに訳す（t1248）", () => {
    // データの置き場所が変わったときの文は core の関数で作る（core の文言が変われば鍵が合わなくなって気づく）。
    // 取り込む前はコードのリモート origin の deguboard ブランチで、取り込んだ config が git の値を now に変えた
    const base = defaultConfig();
    const changed = (now: Partial<{ data_remote: string; data_branch: string }>): string => {
      const ctx = {
        repo: { dataRemote: "origin", dataBranch: base.git.data_branch },
        store: { config: { ...base, git: { ...base.git, ...now } } },
      } as unknown as Parameters<typeof stopIfDataRemoteChanged>[0];
      try {
        stopIfDataRemoteChanged(ctx, dataTargetOf(base));
      } catch (e) {
        return (e as Error).message;
      }
      throw new Error(`止まらない: ${JSON.stringify(now)}`);
    };
    const target = `origin/${base.git.data_branch}`;
    // この検査の文だけで残してよい語：git の語・値・製品の名前（deguboard- は deguboard-<repository> の <…> を外した残り）
    const kept = new Set(["deguboard", "deguboard-", "Git", "HEAD", "none"]);
    const texts = [
      // 取り込んだ config がデータのリモートをなしにした・リモートを変えた・ブランチを変えた・両方を変えた
      changed({ data_remote: "none" }),
      changed({ data_remote: "upstream" }),
      changed({ data_branch: "deguboard-app" }),
      changed({ data_remote: "upstream", data_branch: "deguboard-app" }),
      // 手元とデータのリモートのブランチが履歴を共有しない（core の git/sync.ts が組み立てる形のまま書く。
      // 鍵の {0} 以外の部分が core のソースにひと続きであることは上の検査が見る）
      `The local kanban and ${target} share no history, and both hold data: ${target} holds another kanban (for example, another repository's kanban in a shared data repository). Nothing was taken in or pushed, and the local commits are kept. Do not merge the two yourself; tell the human. To give this kanban its own branch on origin, the human runs dg init --data-branch <branch> (for example deguboard-<repository>; it points this clone at that branch), then dg sync, then dg config set git.data_branch <branch> to record it for the team (see "Data in another repository" in dg guide overview)`,
      // git の時間切れ（fetch の警告と push の警告の可変の部分に入る）と、git の失敗の枠（出力が空の形）
      "Cannot fetch from the remote: git fetch did not finish in 60 seconds",
      "Cannot push, so the commit is kept locally. The next dg sync sends it again (git push did not finish in 60 seconds)",
      "git rebase did not finish in time",
      "git rev-parse HEAD failed (exit 128): ",
      // 入口の拒否と、書き込みの検査の拒否
      "Invalid input for ticket.update",
      "There is no command ticket.nope",
      "deguboard is not initialized. Run dg init",
      "git not found. Install git 2.30 or later",
      "/home/alice/work is not inside a Git repository. dg keeps the board in a Git repository: create one with git init (or move into an existing one), then run dg again",
      "The update to tickets/t1.md does not match the schema",
      "The location of personal settings is unknown",
      "Cannot read the record of running Run r1 (Does not match the schema)",
      "Running Run r1 not found",
    ];
    setLanguage("ja");
    for (const text of texts) {
      const shown = trCoreMessage(text);
      expect(leftoverEnglish(shown, kept), `${text} → ${shown}`).toEqual([]);
      expect(shown, text).toMatch(JAPANESE);
    }
    // 変わったもの（データのリモート・データのブランチ・両方）の句は入れ子に訳す
    expect(trCoreMessage(changed({ data_remote: "upstream" }))).toBe(
      `${target} から今取り込んだ config がデータのリモートを upstream/${base.git.data_branch} に変えた（データを移している）ので、${target} には何も push しなかった。コマンドをもう一度実行する：upstream/${base.git.data_branch} から fetch し、そこへ push する。手元のコミットは残り、そのとき送る`,
    );
    expect(trCoreMessage(changed({ data_branch: "deguboard-app" }))).toContain(
      "config がデータのブランチを origin/deguboard-app に変えた",
    );
    expect(
      trCoreMessage(changed({ data_remote: "upstream", data_branch: "deguboard-app" })),
    ).toContain("config がデータのリモートとデータのブランチを upstream/deguboard-app に変えた");
    // git の失敗の枠は訳し、後ろの git の出力は訳さずにそのまま出す
    expect(trCoreMessage("git rev-parse HEAD failed (exit 128): fatal: not a git repository")).toBe(
      "git rev-parse HEAD が失敗した（終了コード 128）：fatal: not a git repository",
    );
    setLanguage("en");
    for (const text of texts) expect(trCoreMessage(text)).toBe(text);
  });
  it("項目ごとに訳すのは一覧を持つ鍵の一覧の部分だけで、表にない文と人の値は「, 」「; 」の切れ端が鍵に合っても切らずにそのまま出す（t1248）", () => {
    // 印（CORE_MESSAGE_LISTS）は CORE_MESSAGES の鍵の、鍵にある番号の部分に付ける
    for (const [key, { arg }] of Object.entries(CORE_MESSAGE_LISTS)) {
      expect(Object.hasOwn(CORE_MESSAGES, key), key).toBe(true);
      expect(key, key).toContain(`{${arg}}`);
    }
    setLanguage("ja");
    // 表にない文（git の出力など）：切れ端が広い鍵（{0} (a dg change was reverted)・{0} not found (deleted)）に合っても訳さない
    for (const text of [
      "fatal: unable to access, try again; exit 128",
      "a.md, b.md (a dg change was reverted), c.md",
      "fatal: gone, t3 not found (deleted), giving up",
      "t3 not found (deleted); b.md (a dg change was reverted); giving up",
    ])
      expect(trCoreMessage(text), text).toBe(text);
    // 人の値（コミットの題）：一覧の部分（ファイルの並び）だけを項目ごとに訳し、題は「, 」と鍵に合う切れ端を含んでもそのまま出す
    const subject = "t3 not found (deleted), b.md (a dg change was reverted), then tidy";
    expect(trCoreMessage(`Commit 2345678 "${subject}": tickets/t4.md, tickets/t5.md`)).toBe(
      `コミット 2345678「${subject}」：tickets/t4.md, tickets/t5.md`,
    );
    expect(
      trCoreMessage(
        `Uncommitted changes: a.md, b.md (a dg change was reverted). Commit 2345678 "${subject}": (no file changes)`,
      ),
    ).toBe(
      `未コミットの変更：a.md, b.md（dg の変更が戻された）。コミット 2345678「${subject}」：（ファイルの変更なし）`,
    );
  });
  it("dg serve が JSON で返すエラーの文は英語で、どれも CORE_MESSAGES の鍵にあって日本語の画面では訳す（t948）", () => {
    // server のソースの message: の文字列と new Error・エラーの型の super の文を拾う（可変の部分 ${…} は {0}・{1} にする）。
    // 文を足したり書き換えたりして表を直し忘れると、日本語の画面に英語のエラーが出るので気づく
    const source = packageSource("server");
    const texts = [
      ...source.matchAll(/\bmessage: (?:"([^"]*)"|`([^`]*)`)/g),
      ...source.matchAll(/(?:new Error|super)\("([^"]*)"\)/g),
    ].map((m) => {
      let n = 0;
      return (m[1] ?? m[2]!).replace(/\$\{[^}]*\}/g, () => `{${n++}}`);
    });
    // 拾い方が壊れて 0 件で通らないように、Host を断る文と大きすぎる本文の文が入っていることを確かめる
    expect(texts).toContain("The request body is too large");
    expect(texts.some((t) => t.startsWith("Refused a request for the host name"))).toBe(true);
    for (const text of texts) {
      expect(text).not.toMatch(JAPANESE);
      expect(CORE_MESSAGES[text]?.ja, text).toMatch(JAPANESE);
    }
    setLanguage("ja");
    expect(trCoreMessage("No API at /api/nope")).toBe("/api/nope という API はない");
    expect(trCoreMessage('Refused a request whose URL cannot be read: "/a:b"')).toBe(
      'URL を読めない要求を断った: "/a:b"',
    );
    setLanguage("en");
    expect(trCoreMessage("No API at /api/nope")).toBe("No API at /api/nope");
  });
});

describe("設定の項目の説明の訳", () => {
  it("core の項目の文（説明・要約・空のときの動き・選択肢ごとの説明）と CONFIG_DESCRIPTIONS の鍵が過不足なく揃う（core の文を書き換えたら訳の鍵と訳も直す）", () => {
    // 例（example）は値なので訳さない
    const texts = configFields().flatMap((f) => [
      f.description,
      f.summary,
      ...(f.empty === undefined ? [] : [f.empty]),
      ...Object.values(f.option_descriptions ?? {}),
    ]);
    expect(Object.keys(CONFIG_DESCRIPTIONS).sort()).toEqual([...new Set(texts)].sort());
  });
  it("要約・空のときの動き・選択肢ごとの説明も、日本語では表の ja の訳を出す（t812）", () => {
    const byKey = new Map(configFields().map((f) => [f.key, f]));
    const commit = byKey.get("commit.mode");
    expect(configDescription(commit?.summary ?? "")).toBe("チケットの書き込みをいつコミットするか");
    expect(configDescription(commit?.option_descriptions?.each ?? "")).toBe(
      "書き込みのたびにコミットする",
    );
    expect(configDescription(byKey.get("models.light")?.empty ?? "")).toBe("親のモデル");
    expect(configDescription(byKey.get("guide.notes.work")?.summary ?? "")).toBe(
      "guide の題名の直後に差し込む文書。リポジトリの最上位からの相対パス",
    );
  });
  it("日本語では表の ja の訳を出し、英語では core の説明（英語の文）のまま出し、表にない説明は core の説明のまま出す", () => {
    const description =
      "Git remote of the code (work branches and pull requests). The kanban data also syncs with it unless git.data_remote is set";
    expect(configDescription(description)).toBe(
      "コードのリモート（作業ブランチと PR）。git.data_remote を設定しなければ、カンバンのデータもここと同期する",
    );
    setLanguage("en");
    expect(configDescription(description)).toBe(description);
    expect(configDescription("New item")).toBe("New item");
    setLanguage("ja");
    expect(configDescription("新しい項目")).toBe("新しい項目");
  });
});

describe("core の文の訳の表の引き方（t649）", () => {
  it("日本語の表示では、設定の説明は表の訳を、表にない文は core の文と同じ字で出す。英語の表示では、候補の名前は core の文と同じ字で出す", () => {
    for (const { description } of configFields())
      expect(configDescription(description)).toBe(
        CONFIG_DESCRIPTIONS[description]?.ja ?? description,
      );
    for (const text of [
      "priority.high は個人の設定に書けない",
      "deguboard-local/runs/r1.json: JSON を読めない",
      "Iteration・Epic から外す",
    ]) {
      expect(trCoreMessage(text)).toBe(text);
      expect(trCore(text)).toBe(text);
    }
    setLanguage("en");
    for (const { subjects, within } of subjectSets()) {
      for (const c of askCandidates(subjects, within)) expect(trCore(c.label)).toBe(c.label);
    }
  });
  it("日本語の表示でも表を引き、ja の訳があれば出し、訳のない言語は core の文のまま出す", async () => {
    // 訳のない鍵（Fix）を含む、鍵が英語の文で ja の訳を持つ形の表に差し替えて引く
    vi.resetModules();
    vi.doMock("./l10n-core.js", () => ({
      CORE_LABELS: {
        "Remove from {0}": { ja: "{0} から外す" },
        Fix: {},
      },
      CORE_MESSAGES: {
        "{0} not found (deleted)": { ja: "{0} が見つからない（削除された）" },
        "deguboard-local/{0}: {1}": {},
        "Cannot parse JSON": { ja: "JSON を読めない" },
      },
      CORE_MESSAGE_LISTS: {},
      CONFIG_DESCRIPTIONS: { "Git remote to sync with": { ja: "同期先のリモート" } },
      DEFAULT_VALUES: { "Default text": { ja: "既定の文" } },
    }));
    try {
      const l = await import("./l10n.js");
      expect(l.language()).toBe("ja");
      expect(l.trCore("Remove from s3")).toBe("s3 から外す");
      expect(l.trCore("Fix")).toBe("Fix");
      expect(l.trCoreMessage("t3 not found (deleted)")).toBe("t3 が見つからない（削除された）");
      expect(l.trCoreMessage("deguboard-local/runs/r1.json: Cannot parse JSON")).toBe(
        "deguboard-local/runs/r1.json: JSON を読めない",
      );
      expect(l.configDescription("Git remote to sync with")).toBe("同期先のリモート");
      // 既定の値も同じ引き方：英語で持つ既定は、既定のままのときだけ日本語の訳で出し、訳の文は既定に戻して保存する
      expect(l.shownDefault("Default text", "Default text")).toBe("既定の文");
      expect(l.shownDefault("Rewritten", "Default text")).toBe("Rewritten");
      expect(l.shownDefault("既定の文", "Default text")).toBe("既定の文");
      expect(l.storedDefault("既定の文", "Default text")).toBe("Default text");
      l.setLanguage("en");
      expect(l.shownDefault("Default text", "Default text")).toBe("Default text");
      expect(l.storedDefault("既定の文", "Default text")).toBe("既定の文");
      expect(l.trCore("Remove from s3")).toBe("Remove from s3");
      expect(l.trCoreMessage("t3 not found (deleted)")).toBe("t3 not found (deleted)");
      expect(l.configDescription("Git remote to sync with")).toBe("Git remote to sync with");
    } finally {
      vi.doUnmock("./l10n-core.js");
      vi.resetModules();
    }
  });
});

describe("既定の値の訳（UI-11）", () => {
  /** 優先度の判断基準の既定（core が英語で持つ）。DEFAULT_VALUES に日本語の訳がある */
  const HIGH = configFields().find((f) => f.key === "priority.high")!.default as string;
  const HIGH_JA = DEFAULT_VALUES[HIGH]!.ja!;
  /** 表示言語を順に切り替えて確かめる */
  const inEach = (check: (language: Language) => void) => {
    for (const language of ["ja", "en"] as const) {
      setLanguage(language);
      check(language);
    }
  };

  it("DEFAULT_VALUES の鍵はどれも core の既定の文で、表示言語（ja・en）の訳だけを持つ（既定を書き換えたら鍵と訳も直す）", () => {
    // core の既定の文：config の既定（葉の項目と、振り返りの観点の名前と問い）と、ラベルの軸の候補の説明と、Run の step の表示名と、Status の既定の表示名
    const coreDefaults = new Set<unknown>([
      ...Object.values(flattenConfig(defaultConfig())).filter((v) => typeof v === "string"),
      ...LABEL_AXIS_CANDIDATES.map((c) => c.description),
      ...RUN_STEPS.map((s) => s.label),
      ...Object.values(DEFAULT_WORKFLOW.labels),
    ]);
    expect(Object.keys(DEFAULT_VALUES).length).toBeGreaterThan(0);
    for (const [key, entry] of Object.entries(DEFAULT_VALUES)) {
      expect(coreDefaults.has(key), key).toBe(true);
      expect(Object.keys(entry).length, key).toBeGreaterThan(0);
      for (const [language, text] of Object.entries(entry)) {
        expect(["ja", "en"], key).toContain(language);
        // 訳は鍵（core の文）と違う言語で書く。同じ言語の訳は要らない（訳がなければ既定の文のまま出す）
        expect(JAPANESE.test(text), key).toBe(language === "ja");
        expect(JAPANESE.test(key), key).toBe(language !== "ja");
      }
    }
  });
  it("優先度の判断基準の既定は 3 つとも英語で、日本語の訳を持つ", () => {
    for (const level of ["high", "medium", "low"]) {
      const value = configFields().find((f) => f.key === `priority.${level}`)!.default as string;
      expect(JAPANESE.test(value), level).toBe(false);
      expect(DEFAULT_VALUES[value]?.ja, level).toBeDefined();
    }
  });
  it("既定のままの値は、今の言語の訳があれば訳で、なければ既定の文のまま出す", () => {
    expect(shownDefault(HIGH, HIGH)).toBe(HIGH_JA);
    // 既定が英語なので、英語の表示では訳さない
    setLanguage("en");
    expect(shownDefault(HIGH, HIGH)).toBe(HIGH);
    // 訳のない既定は、既定と同じでも値のまま
    inEach(() => expect(shownDefault("origin", "origin")).toBe("origin"));
  });
  it("既定を書き換えた値は、どちらの表示言語でも書いたまま出す。ほかの既定と同じ文・訳と同じ文・古い既定の写しも人の値として扱う", () => {
    const medium = configFields().find((f) => f.key === "priority.medium")!.default as string;
    inEach((language) => {
      for (const written of ["独自の基準", "Our own criteria", ""]) {
        expect(shownDefault(written, HIGH), `${language}: ${written}`).toBe(written);
      }
      // 訳の表にある文でも、この項目の既定と違えば訳さない（ほかの項目の既定と、訳の文そのもの）
      expect(shownDefault(medium, HIGH), language).toBe(medium);
      // 日本語の既定を config.yaml に書いたリポジトリ（前の既定の写し）も、書いたまま出す
      expect(shownDefault(HIGH_JA, HIGH), language).toBe(HIGH_JA);
      // 既定が変わった後に残る、前の既定の写し（表に訳が残っていても、今の既定と違うので書いたまま）
      expect(shownDefault(HIGH, "New default"), language).toBe(HIGH);
    });
  });
  it("文字列でない値（リスト・真偽・数）と、既定のない値は値のまま出す", () => {
    const list = ["a"];
    inEach(() => {
      expect(shownDefault(list, list)).toBe(list);
      expect(shownDefault(true, true)).toBe(true);
      expect(shownDefault(3, 3)).toBe(3);
      expect(shownDefault(undefined, undefined)).toBeUndefined();
      expect(shownDefault(HIGH, undefined)).toBe(HIGH);
    });
  });
  it("既定そのものの文は比べずに、今の言語の訳があれば訳で、なければ既定の値のまま出す", () => {
    expect(shownDefaultText(HIGH)).toBe(HIGH_JA);
    setLanguage("en");
    expect(shownDefaultText(HIGH)).toBe(HIGH);
    inEach(() => {
      expect(shownDefaultText("origin")).toBe("origin");
      expect(shownDefaultText(undefined)).toBeUndefined();
    });
  });
  it("観点は名前と問いの両方が既定と同じときだけ既定のままとみなす", () => {
    const d = { name: "Spec", question: "Is it clear?" };
    expect(isDefaultPerspective({ ...d }, d)).toBe(true);
    expect(isDefaultPerspective({ ...d, name: "Ours" }, d)).toBe(false);
    expect(isDefaultPerspective({ ...d, question: "Ours?" }, d)).toBe(false);
  });
  it("入力欄の訳の文は保存するとき既定の値に戻し、ほかの文はそのまま保存する", () => {
    expect(storedDefault(HIGH_JA, HIGH)).toBe(HIGH);
    expect(storedDefault("独自の基準", HIGH)).toBe("独自の基準");
    // 訳のない既定は、何を打ってもそのまま
    expect(storedDefault("upstream", "origin")).toBe("upstream");
    expect(storedDefault("", undefined)).toBe("");
    // 訳を出していない言語では、訳と同じ文も人の値
    setLanguage("en");
    expect(storedDefault(HIGH_JA, HIGH)).toBe(HIGH_JA);
  });
  it("出した文をそのまま保存に戻すと、どちらの表示言語でも元の値になる（欄を書き換えずに離れても値が変わらない）", () => {
    inEach((language) => {
      for (const value of [HIGH, HIGH_JA, "独自の基準", "origin"]) {
        for (const defaultValue of [HIGH, "origin"]) {
          const shown = shownDefault(value, defaultValue);
          // 訳と同じ文を人が書いていた値は、欄を離れても書き換えない（画面は出した文のままなら値を渡す）ので、ここでは除く
          if (value !== defaultValue && shown === shownDefaultText(defaultValue)) continue;
          expect(storedDefault(shown, defaultValue), `${language}: ${value}`).toBe(value);
        }
      }
    });
  });
});

describe("Workflow の表示名の表示（UI-11）", () => {
  /** Status の日本語の訳（core の既定の表示名を既定のまま置いたとき） */
  const LABELS_JA = {
    todo: "未着手",
    in_progress: "作業中",
    review: "見直し",
    done: "完了",
    abandoned: "中止",
  };
  /**
   * workflow.show の出力の形（core が 1 つの workflow.yaml から組むもの）。labels は states の label に core の既定を補ったもの、
   * default_labels は core の既定、steps は core が固定で持つ Run の step
   */
  const viewOf = (states: Partial<Record<Status, { label: string }>> = {}): WorkflowView => {
    const { workflow } = validateWorkflow({ states }, "workflow.yaml");
    return {
      labels: workflow!.labels,
      moves: [],
      default_labels: DEFAULT_WORKFLOW.labels,
      steps: RUN_STEPS,
    };
  };

  it("日本語の表示では、states を書いていない Workflow の Status の表示名と、Run の step の表示名を日本語で出す", () => {
    const shown = shownWorkflow(viewOf());
    expect(shown.labels).toEqual(LABELS_JA);
    expect(shown.steps?.map((s) => [s.id, s.label])).toEqual([
      ["investigate", "調査"],
      ["implement", "実装"],
      ["review", "見直し"],
      ["fix", "手直し"],
      ["merge", "マージ"],
    ]);
  });
  it("Review の Status の表示名は、Review の step の表示名と同じ訳で出す", () => {
    const shown = shownWorkflow(viewOf());
    expect(shown.labels.review).toBe(shown.steps?.find((s) => s.id === "review")?.label);
  });
  it("英語の表示では、core の文のまま出す", () => {
    setLanguage("en");
    const view = viewOf();
    expect(shownWorkflow(view)).toEqual(view);
  });
  it("states の label で書き換えた表示名は書いたまま出し、書いていない Status と既定と同じ文の Status だけを訳す", () => {
    const shown = shownWorkflow(
      viewOf({
        // 既定と同じ文を書いた Status（todo）は既定のままとみなす。ほかの Status の既定と同じ文（review に Done）は書いたまま
        todo: { label: "Todo" },
        in_progress: { label: "Doing" },
        review: { label: "Done" },
        done: { label: "完了済み" },
      }),
    );
    expect(shown.labels).toEqual({
      todo: "未着手",
      in_progress: "Doing",
      review: "Done",
      done: "完了済み",
      abandoned: "中止",
    });
  });
  it("default_labels と steps のない Workflow（前の版の画面が残した cache）は、Status の表示名を訳さず、steps のないまま返す", () => {
    const { default_labels: _labels, steps: _steps, ...view } = viewOf();
    const shown = shownWorkflow(view);
    expect(shown.labels).toEqual(view.labels);
    expect(shown).not.toHaveProperty("steps");
  });
});
