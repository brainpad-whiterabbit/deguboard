import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { buildSkills, defaultConfig, recommendedRetroMetricsTable } from "@deguboard/core";
import { cliEnv } from "../../core/test/helpers/env.js";
import { createLocalOnlyRepo } from "../../core/test/helpers/git-fixture.js";
import { GUIDE_TOPICS, fillPlaceholders, readGuide, readGuideMeta, renderGuide } from "./guide.js";
import { buildProgram, run } from "./program.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((c) => c()));
});

// 本文の組み立て（読み込み・choices・config の埋め込み・節の切り出し）を変えたときに出力が変わっていないかを確かめる。
// 初期化していない一時ディレクトリで既定の config を使う。意図して本文を変えたときだけ snapshot を更新する。
// 話題と節ごとに別のテストにし、1 つがずれても残りの話題を確かめる
describe("dg guide の出力（本文の組み立て）", () => {
  let dir = "";
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "dg-guide-golden-"));
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it.each(GUIDE_TOPICS)("話題 %s の本文が変わらない", async (topic) => {
    const guide = await renderGuide(topic, dir);
    expect(guide.warnings).toEqual([]);
    expect(guide.text).toMatchSnapshot();
  });

  it.each([
    { topic: "work", section: "Implement (up to a draft PR)" },
    { topic: "import", section: "Choosing the next step" },
    { topic: "plan", section: "Creating a Plan" },
  ] as const)("話題 $topic の節「$section」の本文が変わらない", async ({ topic, section }) => {
    expect((await renderGuide(topic, dir, section)).text).toMatchSnapshot();
  });
});

async function dg(cwd: string, argv: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await run(argv, {
    cwd,
    env: cliEnv(),
    streams: { out: (t) => out.push(t), err: (t) => err.push(t) },
  });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

// 文言の検査は節（見出し・手順・行）を切り出してから要点語の含有で行い、強調記号や括弧・接続の語には頼らない。
// 順序を確かめるときだけ正規表現を使い、行をまたぐところは [\s\S]*? でつなぐ

/** 見出しの節を、同じか浅い階層の次の見出しの手前まで切り出す。見出しがなければ空 */
function section(text: string, heading: string): string {
  const level = /^#+/.exec(heading)?.[0].length ?? 2;
  const body = text.split(`${heading}\n`)[1] ?? "";
  return body.split(new RegExp(`\\n#{1,${level}} `))[0] ?? "";
}

/** 番号付きの手順 n を、下位の箇条書きを含めて次の手順の手前まで切り出す。なければ空 */
function step(text: string, n: number): string {
  return text.split(new RegExp(`\\n${n}\\. `))[1]?.split(/\n\d+\. /)[0] ?? "";
}

/** 要点語を含む最初の行。なければ空 */
function lineWith(text: string, word: string): string {
  return text.split("\n").find((line) => line.includes(word)) ?? "";
}

/** 「- **名前**：…」の箇条書きの行を、強調記号によらず名前で引く。なければ空 */
function bullet(text: string, name: string): string {
  return (
    text
      .split("\n")
      .find((line) => line.replace(/\*\*/g, "").match(new RegExp(`^- ${name}(：|: )`))) ?? ""
  );
}

/** 英語に直したトピック（guide-*.md の本文が英語。選択肢の節は共通で英語） */
const ENGLISH_TOPICS = new Set([
  "overview",
  "choices",
  "import",
  "assign",
  "check",
  "plan",
  "work",
  "run",
  "parallel",
  "review",
  "audit",
  "release",
  "done",
  "change",
  "discuss",
  "status",
  "explain",
  "retro",
  "config",
  "all",
]);

describe("dg guide", () => {
  it("すべてのトピックが読め、見出しで始まり、未知の項目を残さない", async () => {
    for (const topic of GUIDE_TOPICS) {
      const text = fillPlaceholders(await readGuide(topic), defaultConfig());
      expect(text.startsWith("# "), topic).toBe(true);
      expect(text, topic).not.toMatch(/\{\{/);
    }
  });

  it("Skill を持つトピックは対象の決め方・選択肢で聞く節・次の手順を持ち、本文に frontmatter を残さない", async () => {
    for (const topic of GUIDE_TOPICS) {
      const meta = await readGuideMeta(topic);
      const text = await readGuide(topic);
      expect(text.startsWith("---"), topic).toBe(false);
      if (topic === "overview" || topic === "run" || topic === "parallel" || topic === "review") {
        expect(meta.description, topic).toBeUndefined();
        continue;
      }
      expect(meta.description, topic).toBeTruthy();
      expect(meta["argument-hint"], topic).toBeTruthy();
      // 英語に直した手順（overview・choices・import・assign・check・plan）は英語の見出し。選択肢の節は共通で英語
      const english = ENGLISH_TOPICS.has(topic);
      const target = english ? "## Deciding the target" : "## 対象を決める";
      const next = english ? "## Choosing the next step" : "## 次の手順を選ぶ";
      for (const heading of [target, "## Asking with choices", next])
        expect(text, `${topic} ${heading}`).toContain(heading);
      expect(text, topic).not.toContain("{{choices}}");
    }
  });

  it("次の手順は Skill がなければ dg guide を読んで続けると案内する", async () => {
    const choices = lineWith(await readGuide("import"), "When the next step is chosen");
    for (const word of ["Skill", "If not", "`dg guide <topic>`", "continue with that step"])
      expect(choices).toContain(word);
    expect(lineWith(await readGuide("overview"), "A Skill is optional")).toContain(
      "`dg guide <topic>`",
    );
    for (const topic of GUIDE_TOPICS) {
      const english = ENGLISH_TOPICS.has(topic);
      const next = section(
        await readGuide(topic),
        english ? "## Choosing the next step" : "## 次の手順を選ぶ",
      );
      for (const line of next.split("\n").filter((l) => l.includes("`/dg"))) {
        expect(line, topic).toContain(english ? "if a Skill is available" : "Skill があれば");
        expect(line, topic).toContain("dg guide");
      }
    }
  });

  it("import の次の手順は選択肢を 4 つ以内に収め、勧める割り当ては先頭のままで、検討は決めたい点が残るときに起票した ID で dg guide discuss へ進むと案内する", async () => {
    const next = section(await readGuide("import"), "## Choosing the next step");
    const items = next.split("\n").filter((line) => line.startsWith("- **"));
    expect(items.length).toBeLessThanOrEqual(4);
    expect(items[0]).toContain("**Assign** (recommended)");
    const discuss = lineWith(next, "**Discuss**");
    for (const word of ["open points", "`dg guide discuss`", "with the filed IDs", "/dgdiscuss"])
      expect(discuss, word).toContain(word);
  });

  it("import は受け入れ条件が 7 項目以上のチケットを分けることを、根拠とともに勧める", async () => {
    const tips = section(await readGuide("import"), "## How to write a good ticket");
    expect(tips).toMatch(/7 or more acceptance criteria[\s\S]*?recommend splitting[\s\S]*?9 of 10/);
  });

  it("import は References のパスを lint が確かめ、これから作るファイルにはパスの直後に (new) を書くと案内する", async () => {
    const tips = section(await readGuide("import"), "## How to write a good ticket");
    const rule = lineWith(tips, "optional `## References` section");
    for (const word of [
      "`dg lint` flags a path that is not in the repository",
      "write `(new)` right after the path of a file the ticket will create",
    ])
      expect(rule, word).toContain(word);
  });

  it("import は値の形・文言・比べ方を変えるチケットで、読むところと同じ文言や比べ方のところを探して範囲か References に挙げると案内し、固有のパスは書かない", async () => {
    const tips = section(await readGuide("import"), "## How to write a good ticket");
    const rule = lineWith(tips, "When a ticket changes the shape of a value");
    for (const word of [
      "its keys, its type, or its allowed values",
      "a wording",
      "a way of comparing",
      "search the repository",
      "every place that reads that value",
      "the same wording or the same comparison",
      "the commands, the screens, comments, test names, the callers, and the documents that state it",
      "in the scope or in `## References`",
    ])
      expect(rule, word).toContain(word);
    // 一般の手順なので、このリポジトリのパスや名前（packages/・docs/・uninstall・init）を書かない
    expect(rule).not.toMatch(/packages\/|docs\/|uninstall|\binit\b/);
  });

  it("work と done は ticket check を案内し、本文全体を書き戻す手順を残さない", async () => {
    const work = await readGuide("work");
    const done = await readGuide("done");
    expect(work).toContain("ticket check");
    expect(done).toContain("ticket check");
    expect(done).not.toContain("--body");
    expect(work).not.toContain("--body");
  });

  it("work の実装の手順は draft の PR まで、正本を読み直して直し、PR の本文に読み直したことと付けられなかった項目を書く", async () => {
    const impl = section(await readGuide("work"), "## Implement (up to a draft PR)");
    for (const word of ["requirements", "README"]) expect(impl).toContain(word);
    // 判断を変えたら ADR の本文を同じ PR で直し、この PR が誤りにした ADR の細部は消す（報告に回さない）
    for (const word of [
      "rewrite the body of that decision's ADR (if there is one) directly in the same PR",
      "Delete the details of an ADR that this PR made wrong",
      "Report stale documents from before that this PR did not change, without fixing them",
    ])
      expect(impl, word).toContain(word);
    // 読み直し → PR を作る → 本文に読み直した正本と直した箇所を書く、の順
    expect(impl).toMatch(
      /Read again[\s\S]*?gh pr create --draft[\s\S]*?read again and the places you fixed/,
    );
    expect(impl).toContain("the acceptance criteria that could not be met");
  });

  it("work の claim は実装の Run を開き、委譲は --no-run で claim すると案内し、run は親が自分で進めるときの claim と PR の記録だけを書く（RN-5）", async () => {
    const work = await readGuide("work");
    expect(lineWith(work, "`implement`")).toContain("--no-run");
    const run = await readGuide("run");
    const self = section(run, "## When the parent opens the Run itself");
    // 環境から判定できるのは Claude Code だけなので、ほかの agent は claim に --agent を付けると書く（t1466）
    for (const word of [
      "`ticket claim`",
      "data.run",
      "ticket update --pr",
      "`success`",
      "`--agent <its name>`",
    ])
      expect(self, word).toContain(word);
    // サブエージェントの Run の開閉・開いたままの警告は書かない
    for (const word of ["フック", "--no-run", "開いたまま"]) expect(run, word).not.toContain(word);
    expect(await readGuide("overview")).toContain("`ticket claim` opens");
  });

  it("フックが届くセッションでは implement と fix を小さな手直しを含めていつもサブエージェントに頼み、親が自分で進めるのはフックが届かないときだけと案内する（t713）", async () => {
    const work = await readGuide("work");
    const who = section(work, "## Who implements and fixes");
    expect(lineWith(who, "**When dg hooks reach the session**")).toMatch(
      /always ask a subagent for `implement` and `fix`[\s\S]*even for a small fix[\s\S]*does not implement or fix it itself/,
    );
    // フックが届くセッションで Run を持つのは印で頼んだサブエージェントだけ：claim は開かず、run start は拒まれる（t1303）
    expect(lineWith(who, "**When dg hooks reach the session**")).toMatch(
      /only a subagent asked with the mark has a Run: an agent's claim opens no Run[\s\S]*an agent's `run start` is refused/,
    );
    expect(lineWith(who, "Work that needs no PR")).toContain(
      "When dg hooks reach the session, it keeps no Run",
    );
    // 親が自分で進める手順（--no-run を外す）は、フックが届かないときの項にだけある
    expect(lineWith(who, "**When no dg hook reaches the session**")).toContain("Remove `--no-run`");
    // 届いていないと警告するのは claim（--no-run）と brief。dg next は警告しない
    expect(lineWith(who, "**When no dg hook reaches the session**")).toContain(
      "`ticket claim --no-run` and `brief` warn",
    );
    expect(work.split("Remove `--no-run`").length).toBe(2);
    expect(lineWith(work, "`implement`")).not.toContain("implements it itself");
    const fixLoop = bullet(
      section(await readGuide("review"), "## Fix loop (parent)"),
      "Findings to fix",
    );
    expect(fixLoop).toContain(
      "When dg hooks reach the session, always ask a subagent, even for a small fix",
    );
    expect(fixLoop).toContain(
      "Only when no dg hook reaches the session may the parent fix it itself",
    );
    const run = await readGuide("run");
    expect(run).toContain(
      "When dg hooks reach the session, implementation and fixes are always asked of a subagent",
    );
    const overview = await readGuide("overview");
    expect(overview).toContain(
      "When dg hooks reach the session, implementation and fixes are always asked of a subagent",
    );
    expect(overview).toContain("Only when no dg hook reaches the session");
  });

  it("review は文書との食い違いを、この PR が変えた約束・手順・規約で文書を直していないものに限って重い指摘にし、前からのずれは audit に送る。参考節との食い違いは軽い指摘として返し、参考節がなければ見比べないと案内し、直さなかった軽い指摘は dg pr ready が PR の本文に書き足すと決める", async () => {
    const review = await readGuide("review");
    const look = bullet(section(review, "## Review"), "Look at");
    for (const word of [
      "findings outside the scope",
      "Mismatches with the documents",
      "## References",
      "mismatch with the references section",
      // 前の回の食い違いは記録に残り PR の本文に入るので、後の回で重ねて出さない（t1364）
      "do not report it again",
      "If there is no section, do not compare",
    ])
      expect(look, word).toContain(word);
    // 重い・軽いの分けは「Return」だけに書く（Look at と Return で二度並べない）
    const back = bullet(section(review, "## Review"), "Return");
    for (const word of [
      "this PR changed",
      "sent to the Iteration review",
      "mismatches with the references section",
    ])
      expect(back, word).toContain(word);
    // 受け入れ条件の指摘は category に acceptance criteria を含め、手直しに渡す軽い指摘を dg が category で選ぶ（t600）
    for (const word of [
      "missing acceptance criteria",
      'include "acceptance criteria" in its category',
    ])
      expect(back, word).toContain(word);
    const fix = section(review, "## Fix loop (parent)");
    for (const word of [
      "mismatches with the references section",
      "`dg pr ready` adds them to the PR body",
      "Unfixed light findings",
      // 手直しが直さずに返した理由は dg が書けないので、親が報告に書く（t600）
      "dg cannot write the findings that the fixer returned without fixing",
      "the parent writes them in the report",
      // 親が手直しに渡す軽い指摘は run handoff で dg に伝え、直したかによらず本文に載らない（t639）
      "`dg --json --actor agent run handoff <id> --findings-file <file>`",
      'they are left out of the "Unfixed light findings" section (## Unfixed light findings) of the PR body whether they were fixed or not',
      "Findings passed to the fix (`run handoff`) are left out whether they were fixed or not",
    ])
      expect(fix, word).toContain(word);
    expect(fix).not.toContain("gh pr edit");
    // 手直しに渡す軽い指摘は受け入れ条件の文と人が頼んだものだけ。ほかは渡さず PR の本文（local は親の報告）に残す（t1302）
    const toFix = bullet(fix, "Findings to fix");
    for (const word of [
      "Do not pass the other light findings",
      "do not start a fix for them alone",
      "with `review.mode: local`, in the parent's report to a human",
      "Pass such a light finding to the fix only when a human asks for it",
    ])
      expect(toFix, word).toContain(word);
    expect(toFix).not.toContain("the parent decides to pass to the fix");
    expect(back).toContain("Other light findings go to the fix only when a human asks for them");
    expect(lineWith(await readGuide("work"), "- `fix`:")).toContain(
      "the light findings handed over with `run handoff` because a human asked for them",
    );
    expect(await readGuide("parallel")).toContain(
      "light findings you did not fix are added to the PR body by `dg pr ready`",
    );
  });

  it("review は ADR や要件に足した細部を重い指摘にし、文書を直していない重い指摘は約束・手順・規約の変更に限る", async () => {
    const review = await readGuide("review");
    const back = bullet(section(review, "## Review"), "Return");
    for (const word of [
      "details added to an ADR or the requirements",
      "move the detail to code, tests, or help",
      "heavy",
      "a promise, procedure, or convention",
      "without fixing the documents",
    ])
      expect(back, word).toContain(word);
  });

  it("review は約束・振る舞い・手順を変えた PR で、名前を出す節だけでなく同じ種類の一覧・拒否されたときの例・ほかの段の手順まで文書を見て、直し漏れを重い指摘にする", async () => {
    // 名前を出す節だけを見て、同じ種類の一覧やほかの段の guide の直し漏れが見直しを抜けた（s45 の t1229・t1230）
    const review = await readGuide("review");
    const look = bullet(section(review, "## Review"), "Look at");
    for (const word of [
      "When the PR changes a promise, a behavior, or a procedure",
      "the documents and guides that states it, not only the sections that name it",
      "the lists of the same kind it reaches (such as the refusal codes)",
      "the examples of what to do when that operation is refused",
      "the steps of the other stages that reach the changed behavior",
    ])
      expect(look, word).toContain(word);
    const back = bullet(section(review, "## Review"), "Return");
    expect(back).toContain(
      'without fixing the documents (including a part of the wider scope in "Look at" that was left unchanged',
    );
  });

  it("import は受け入れ条件に ADR や要件の書き足しを入れるのを判断の種類に当たるときだけにし、それ以外はテストとコメントで約束を示すと案内する", async () => {
    const criteria = lineWith(await readGuide("import"), "Add a requirement document or ADR");
    for (const word of ["migration to reverse", "tests and comments"])
      expect(criteria, word).toContain(word);
  });

  it("同梱の guide（guide-*.md の全部）は、このリポジトリの ADR 番号を書かない（基準は中身を 1 文で書く）", async () => {
    const dir = new URL("../../core/src/guide/", import.meta.url);
    const files = (await readdir(dir)).filter((file) => /^guide-.+\.md$/.test(file));
    expect(files.length).toBeGreaterThan(0);
    for (const file of files)
      expect(await readFile(new URL(file, dir), "utf8"), file).not.toMatch(/ADR-\d{3}/);
  });

  it("import は本文の項目の引用しない値の行末コメントが拒まれると書き、直し方はエラーの文に任せる", async () => {
    const comment = lineWith(await readGuide("import"), "trailing comment on an unquoted value");
    for (const word of [
      "title, summary, acceptance, body",
      "the error message says how to fix it",
      "comment-only lines are allowed",
    ])
      expect(comment, word).toContain(word);
  });

  it("audit は ADR の細部と実装のずれを「ADR の細部を消す」として起票し、意図した設計はテストかコメントで押さえる起票を勧める", async () => {
    const audit = await readGuide("audit");
    expect(audit).toContain('"Remove ADR details"');
    expect(section(audit, "## Not repeating the same findings")).toContain("tests or comments");
    // --acceptance と --body は丸ごと置き換える。先に ticket show で読み、前からある中身も渡すと書かないと、
    // 手順のとおりに足したエージェントが、終わっていないチケットの受け入れ条件や本文を消す（t831）
    const update = lineWith(
      section(audit, "## Filing tickets"),
      "`ticket update <ID> --acceptance`",
    );
    for (const word of [
      "`ticket show <ID>` first",
      "`--acceptance` replaces the whole acceptance criteria section, so give the existing items and the new one",
      "`--body` replaces the whole body, so give the existing text and the addition",
    ])
      expect(update, word).toContain(word);
  });

  it("retro はまず数字の要約を出し、観点はチームの config（retro.perspectives）から読み、指示で観点を絞れる", async () => {
    const retro = await readGuide("retro");
    const steps = section(retro, "## Retrospective steps");
    // 要約は metrics show --by step と ticket list から。聞くより前に出す。観点は config show で読む
    for (const word of [
      "metrics show --iteration <S> --by step",
      "ticket list --iteration <S>",
      "`config show` (`retro.perspectives`)",
    ])
      expect(step(steps, 1), word).toContain(word);
    const summary = step(steps, 2);
    expect(summary).toContain("before asking anything");
    for (const word of [
      "`total.runs`",
      "Share of time per step",
      "Share of tokens per step",
      "`total.results.failure`",
      "`total.retries`",
      "`total.reviews.heavy`",
      "Carry-overs",
    ])
      expect(summary, word).toContain(word);
    // step ごとの時間の割合は待ちを除いた作業時間で出し、待ちを数えられない Run の数を添える（t959）
    const timeShare = lineWith(summary, "Share of time per step");
    for (const word of [
      "each group's `active_seconds`",
      "over `total.active_seconds`",
      "`missing.active_seconds`",
    ])
      expect(timeShare, word).toContain(word);
    expect(lineWith(section(retro, "## Gaps in the measurement"), "- `missing`:")).toContain(
      "`active_seconds`, `waited_seconds`",
    );
    expect(lineWith(section(retro, "## Deciding the target"), "- Perspectives")).toContain(
      "propose and compute only for those",
    );
    // 観点は dg が決め打ちせず、既定の 8 つ（規模と、Agentic-Agile の 7 つ）はどれも定義を持たない。観点そのものを変えるのは人の指示があるときだけで、dg のコマンドで書く
    const perspectives = section(retro, "## Perspectives");
    for (const word of [
      "`retro.perspectives` of `config.yaml`",
      "none has a definition",
      "dg adopts no metric by itself",
      "It holds recommended metrics for the default perspectives",
      "not a formula that dg runs",
      "only when a human asks",
      "`dg retro perspective <id> --name <name> --question <question>`",
      "`dg retro remove <perspective> [metric]`",
      "Do not edit `config.yaml` directly",
    ])
      expect(perspectives, word).toContain(word);
    const defaults = lineWith(perspectives, "The defaults are eight");
    for (const id of Object.keys(defaultConfig().retro.perspectives))
      expect(defaults, id).toContain(`\`${id}\``);
    expect(Object.keys(defaultConfig().retro.perspectives)).toHaveLength(8);
    // 規模は良い向きのない数字で、評価しない（t1286）
    expect(defaults).toContain(
      "`scale` (how large the Iteration was: numbers with no better direction",
    );
    // チームの一覧は既定を置き換えるので、すでに一覧を持つボードには後から足した既定の規模が入らない。
    // 足すことを提案し、承認の後に既定と同じ名前と問いで足す（t1286）
    const scale = defaultConfig().retro.perspectives.scale;
    const later = lineWith(perspectives, "- A team's list replaces the defaults");
    for (const word of [
      "When the list has no `scale`, propose adding it, in the question of step 3",
      "after a human approves",
      `retro perspective scale --name "${scale?.name}" --question "${scale?.question}"`,
      "then propose its recommended metrics",
    ])
      expect(later, word).toContain(word);
    expect(step(section(retro, "## Retrospective steps"), 3)).toContain(
      'see the "Perspectives" section below',
    );
  });

  it("retro は定義のない観点に、手元のデータで満たせる指標を数え方・出どころ・測れない部分つきで提案して承認を 1 回求め、承認された定義だけを dg retro metric で記録する（t847）", async () => {
    const retro = await readGuide("retro");
    const propose = step(section(retro, "## Retrospective steps"), 3);
    for (const word of [
      "whose `metrics` is empty",
      "Ask once, with multiple selection",
      '"Approve none"',
      "Record only the approved ones, each with `dg retro metric`",
      "Write nothing until approval is obtained",
      "even when every target perspective has a definition",
      "When every target perspective has a definition and the list has `scale`, do not ask",
    ])
      expect(propose, word).toContain(word);
    const proposing = section(retro, "## Proposing metrics");
    expect(proposing).toContain(
      "| #   | Perspective | Metric ID | How to count | Sources | Unmeasured part | Grade |",
    );
    // 評価の基準は任意で、3 つのフラグを揃えて記録する。基準のない指標は「—」（t1280）
    const grade = lineWith(proposing, '- "Grade" is the grade criterion');
    for (const word of [
      "it is optional",
      "`better`: `higher` or `lower`",
      "A metric with no criterion (a number with no better direction, such as a size)",
      'is written "—" and is not graded',
    ])
      expect(grade, word).toContain(word);
    expect(proposing).toContain(
      "[--better <higher|lower> --grade-a <boundary of A> --grade-b <boundary of B>]",
    );
    for (const word of [
      "Propose only what can be computed now",
      "Run the sources for `<S>` before proposing",
      "propose nothing for that perspective",
      'retro metric <perspective> <metric ID> --definition "<how to count>" --source "<command (fields)>"',
      "record it only after approval",
    ])
      expect(proposing, word).toContain(word);
    expect(section(retro, "## Tokens per changed line")).toContain(
      "do not add them into one number",
    );
  });

  it("retro の候補の表は core の推薦の指標から作り、採用した指標が 1 つもない観点にだけ推薦を提示する（t939）", async () => {
    const retro = await readGuide("retro");
    const proposing = section(retro, "## Proposing metrics");
    // 差し込みの印は残らず、表は推薦の指標の表そのもの（guide に写しを持たない）
    expect(proposing).not.toContain("{{recommended_metrics}}");
    expect(proposing).toContain(recommendedRetroMetricsTable());
    const rows = proposing.split("\n").filter((line) => /^\| `[a-z-]+` \| `[a-z-]+` \|/.test(line));
    expect(rows.map((row) => row.split(" | ").slice(0, 2).join(" "))).toEqual([
      "| `scale` `tokens-total`",
      "| `scale` `tickets-and-lines`",
      "| `scale` `lead-time`",
      "| `scale` `label-breakdown`",
      "| `outcome` `added-after-start-rate`",
      "| `review` `heavy-per-reviewed`",
      "| `review` `escaped-defect-rate`",
      "| `spec` `escaped-spec-cause-rate`",
      "| `slicing` `oversized-ticket-rate`",
      "| `slicing` `concurrent-overlap-rate`",
      "| `stability` `retries-per-ticket`",
      "| `stability` `tool-errors-per-ticket`",
      "| `cost` `tokens-per-line`",
      "| `improvement` `prev-try-moved-rate`",
    ]);
    // 規模の推薦は良い向きがないので評価の列が「—」（t1286）。ほかの推薦はどれも評価の基準の出発点の値を持つ（t1281）
    for (const row of rows) {
      if (row.startsWith("| `scale` ")) expect(row, row).toMatch(/ \| — \|$/);
      else expect(row, row).toMatch(/ is better: A [≥≤] [\d.]+, B [≥≤] [\d.]+, /);
    }
    const ungraded = lineWith(proposing, "- The recommended metrics of `scale`");
    for (const word of [
      'have no grade criterion ("—")',
      "with no better direction",
      "record them with none of the three flags of the grade criterion",
    ])
      expect(ungraded, word).toContain(word);
    // 規模の出どころ：ラベルの軸は label list から、PR を使わない形のマージの時刻はチケットの merged.at から読む
    const computable = lineWith(proposing, "- Propose only what can be computed now");
    for (const word of ["`label list`", "`merged.at` of the ticket", "no ticket has `lines`"])
      expect(computable, word).toContain(word);
    expect(lineWith(proposing, "| `scale` | `lead-time` ")).toContain(
      "`gh pr view <PR> --json mergedAt`",
    );
    expect(lineWith(proposing, "- The boundaries of the recommended grade criteria")).toContain(
      "are starting values, not a standard",
    );
    // 1 行あたりのトークン（t846）は output と input_cache を足さない
    expect(lineWith(proposing, "| `cost` ")).toContain("do not add them together");
    // 前の表にあって推薦にない候補（spec のやり直しのない割合・cost の段階ごとの割合）は残さない
    for (const gone of ["no retry and no heavy finding", "--by step"])
      expect(proposing, gone).not.toContain(gone);
    // 推薦を出すのは、採用した指標が 1 つもない観点だけ
    for (const word of [
      "Propose only for a perspective that has no adopted metric",
      "do not show the recommended metrics for it",
      "propose its recommended metrics",
      "none is adopted until a human approves it",
    ])
      expect(proposing, word).toContain(word);
    expect(step(section(retro, "## Retrospective steps"), 3)).toContain(
      "A perspective that has one or more adopted metrics gets no proposal",
    );
  });

  it("retro は定義のある観点を、その定義で対象の回と直近の回を計算して傾向を出し、出せない値は理由つきの「未計測」にして、結果を保存しない（t847）", async () => {
    const retro = await readGuide("retro");
    const compute = step(section(retro, "## Retrospective steps"), 4);
    for (const word of [
      "compute every metric by its definition",
      "for `<S>` and for the recent Iterations",
      '"unmeasured (no approved definition)"',
    ])
      expect(compute, word).toContain(word);
    const computing = section(retro, "## Computing the metrics and the trend");
    expect(computing).toContain(
      "| Perspective | Metric | (earlier Iterations) | `<S>` | Grade | Trend |",
    );
    // 評価の列は定義の grade で A / B / C にし、基準のない指標は「—」にして値だけを出す（t1280）
    const grade = lineWith(computing, '- "Grade" is the value of `<S>` graded');
    for (const word of [
      "With `better: higher`, a value of `a` or more is A, of `b` or more is B, and anything below is C",
      "With `better: lower`, a value of `a` or less is A, of `b` or less is B, and anything above is C",
      'A metric with no `grade` is "—": show its value only',
    ])
      expect(grade, word).toContain(word);
    for (const word of [
      "Do not change the way of counting to fit the data",
      "closed just before `<S>`",
      "up to three",
      "the trend against the earlier Iterations",
      "Do not fill it in by guessing, and do not make it 0",
      "Do not store the results",
    ])
      expect(computing, word).toContain(word);
    const unmeasured = lineWith(computing, "A value that cannot be computed");
    expect(unmeasured).toContain('"unmeasured", with the reason');
    // 承認を求めるのは、指標の定義と Try の 2 回まで
    expect(retro).toContain("Approval is asked at most twice");
  });

  it("retro は観点ごとの評価と 3 行までの要約を指標の表より前に出し、件数の少ない値と後から増える値を観点の評価に入れない（t1284）", async () => {
    const retro = await readGuide("retro");
    // 結論は表より前に出す（人が数字の表から結論を組み立てなくて済むように）
    const compute = step(section(retro, "## Retrospective steps"), 4);
    expect(compute).toContain(
      'Show the conclusion of the "Conclusion first" section below first, and then the table',
    );
    const conclusion = section(retro, "## Conclusion first");
    expect(conclusion).toContain("| Perspective | Grade | Worst metric |");
    const grade = lineWith(conclusion, "- A perspective's grade is");
    for (const word of [
      "the worst grade of its metrics for `<S>`",
      "a provisional value and a value that cannot be judged",
      "are left out of the perspective's grade",
      '"C (reference)"',
    ])
      expect(grade, word).toContain(word);
    // 要約の順は Keep / Problem / Try の行の順と揃える（A から C に落ちた指標が先）
    const summary = lineWith(conclusion, "- Under the table");
    expect(summary).toContain("a summary of up to three lines");
    expect(summary).toContain(
      "a metric that fell from A to C since the previous Iteration first, then the other perspectives graded C",
    );

    const small = section(retro, "## Small numbers and provisional values");
    // 分母が小さいと 1 件で値が大きく動くので、1 件の違い以内は横ばいとし、5 件未満は判断しない
    const flat = bullet(small, "Flat within one ticket");
    expect(flat).toContain("within the difference of one (1 ÷ the denominator of `<S>`)");
    expect(flat).toContain('is "flat"');
    expect(bullet(small, "Cannot judge")).toContain(
      'a value whose denominator is less than 5 is "cannot judge"',
    );
    // 後の回に見つかる不具合で増える値は、直近の回ほど低く出るので暫定にする
    const provisional = bullet(small, "Provisional");
    for (const word of [
      "a metric whose value grows in later Iterations",
      "its `unmeasured` part says so",
      "`escaped-defect-rate`",
      'mark the value of `<S>` "provisional"',
    ])
      expect(provisional, word).toContain(word);
    // 暫定を言う推薦の指標の測れない部分が、この案内の拠り所
    expect(
      lineWith(section(retro, "## Proposing metrics"), "| `review` | `escaped-defect-rate` "),
    ).toContain("the count can grow in later Iterations");
    expect(
      lineWith(section(retro, "## Computing the metrics and the trend"), "the trend against"),
    ).toContain("cannot judge");
  });

  it("retro の Keep / Problem / Try は評価の悪い指標から扱い、A から C に落ちた指標を先にし、C の指標に Problem か直さない理由の行を必ず置く（t1284）", async () => {
    const table = section(await readGuide("retro"), "## Keep / Problem / Try");
    const order = lineWith(table, "- Order the rows from the worst graded metrics");
    expect(order).toContain("first the metrics that fell from A to C");
    expect(order).toContain("then the other metrics graded C, then B");
    // 評価の付いた指標に結び付かない行の置き場も決め、順をエージェント任せにしない
    expect(order).toContain("Then the other rows (Keep rows, rows for metrics graded A");
    const c = lineWith(table, "- Every metric graded C");
    for (const word of ["a Problem", '"Do not fix (reason)"', "Do not leave a C without a row"])
      expect(c, word).toContain(word);
  });

  it("retro は採用した指標を直近の 4 回で 4 つの確かめにかけ、当たった指標を外すか定義つきで差し替える案を根拠の値と guide.notes の決まりと一緒に出し、承認したものだけを反映する（t1285）", async () => {
    const retro = await readGuide("retro");
    // 指標は足す流れしかなく、値の動かない指標や同じ動きをする指標が残り続けた（s40〜s47 の done-rate と first-pass-rate）
    const steps = section(retro, "## Retrospective steps");
    expect(step(steps, 5)).toContain('"Reviewing the adopted metrics"');
    expect(step(steps, 7)).toContain("which Try rows and which proposals of step 5 to reflect");
    const reflect = step(steps, 8);
    for (const word of ["`dg retro remove`", "`dg retro metric`"])
      expect(reflect, word).toContain(word);
    expect(retro).toContain(
      "Approval is asked at most twice: for the metric definitions (step 3) and for the Try rows and the proposals of the review (step 7)",
    );
    const review = section(retro, "## Reviewing the adopted metrics");
    expect(review).toContain(
      "| #   | Perspective | Metric ID | Check hit | Basis (the values) | Proposal | Rule of guide.notes |",
    );
    for (const word of [
      "over the last four Iterations (`<S>` and the three before it",
      "**Does not move**",
      "**Moves with another metric**",
      "**Stays unmeasured**: half or more of the four values",
      "**Not used for decisions**",
      '"Remove": with `dg --json --actor agent retro remove <perspective> <metric ID> --approved-by human`',
      '"Replace": with the new definition written in full',
      "Give in the Basis the values of the four Iterations",
      "whose drop condition reads the metric to remove or replace",
    ])
      expect(review, word).toContain(word);
    // 評価の基準のない指標（規模など）はねらう指標にしないので、「判断に使われない」だけを確かめない
    const unused = lineWith(review, "**Not used for decisions**");
    for (const word of [
      "`Target metric:` line",
      "A metric with no `grade` (the metrics of `scale`, for example) is not checked for this",
      // step 5 の確かめはまだない step 6 の Try を読めないので、Try ができた後に案を取り下げる
      "When a Try row of step 6 aims at a metric proposed by this check, withdraw that proposal before asking in step 7",
    ])
      expect(unused, word).toContain(word);
    // 測れない部分を埋められる指標は、確かめに当たらなくても差し替えの案にする
    expect(lineWith(review, "whose `unmeasured` part another metric can now fill")).toContain(
      'propose "Replace"',
    );
    // 4 回とも A の指標は、動かないことと Try がねらわないことを理由に外さない（t1304）
    expect(lineWith(review, "**Does not move**")).toContain("graded A in all four");
    expect(unused).toContain(
      "A metric graded A in all four Iterations is not checked for this either",
    );
    // 数え方から一緒に動く組は案を出さず、理由を 1 行で示す（t1304）
    const moves = lineWith(review, "**Moves with another metric**");
    expect(moves).toContain("follows from how both are counted");
    expect(moves).toContain("gets no proposal");
    expect(moves).toContain("give the pair and its reason in one line under the table");
    // 一方の値がもう一方を生む組（重い指摘と修正の再実行など）も、数え方から動く組として外す（t1304）
    expect(moves).toContain("heavy findings and the fix retries they cause");
    // 承認したものだけを反映し、指標のなくなった観点は推薦の流れに戻る
    const approved = lineWith(review, "- Reflect only the proposals that the human approved");
    expect(approved).toContain(
      "A perspective left with no adopted metric goes back to the proposals of recommended metrics in step 3",
    );
  });

  it("retro の手戻りの原因は metrics show の原因ごとの数を読み、原因の数のない Run は未計測として数える", async () => {
    const causes = section(await readGuide("retro"), "## Causes of rework");
    for (const word of [
      "Do not infer a cause",
      "`metrics show --iteration <S> --by ticket`",
      "`reviews.causes.heavy`",
      "`total.reviews.causes`",
      "over the sum of `reviews.causes.heavy`",
      "not over `reviews.heavy`",
      "`missing.review_causes`",
      "Do not make them 0",
      "`reviews.causes` is null",
    ])
      expect(causes, word).toContain(word);
    expect(lineWith(causes, "**Unmeasured**")).toContain('"unmeasured"');
    // 原因を文や PR のコメントから読み直す旧い手順は残さない
    expect(causes).not.toContain("gh pr view");
  });

  it("review の Return は 7 種類の原因の見分け方を並べ、受け入れ条件の漏れの category と ticket の原因を別にする", async () => {
    const review = await readGuide("review");
    const kinds = section(review, "## Review");
    for (const kind of [
      "`ticket`:",
      "`plan`:",
      "`implementation`:",
      "`tests`:",
      "`documents`:",
      "`environment`:",
      "`unknown`:",
    ])
      expect(kinds, kind).toContain(kind);
    const separate = lineWith(kinds, "**Ticket cause and the acceptance-criteria category**");
    for (const word of [
      '"missing acceptance criteria"',
      '"missed acceptance criteria"',
      "never `ticket`",
    ])
      expect(separate, word).toContain(word);
    // 「テストがなければ implementation」の言い回しは、テストの有る無しで種類が決まるように読めるので残さない
    const tests = lineWith(kinds, "`tests`:");
    expect(tests).toContain("the tests that were there were adequate");
    expect(kinds).not.toContain("If no test was there to miss");
  });

  it("retro の改善の追跡の推薦は、retro-<前の S> のラベルのチケットがねらった指標が、ねらった向きに動いたかを数える（終わったかの割合は動かなかったので数えない。t1281）", async () => {
    const proposing = section(await readGuide("retro"), "## Proposing metrics");
    const tries = lineWith(proposing, "| `improvement` ");
    for (const word of [
      "ticket list --label retro-<previous S> --include-abandoned (id, status)",
      "ticket show <ID> (body: the Target metric line)",
      "the share whose target metric moved in the direction aimed at from <previous S> to <S>",
      "the number of those tickets that are not done",
    ])
      expect(tries, word).toContain(word);
    // ラベルのチケットがなければ、前の振り返りは Try を起票していない（割合にしない）
    expect(lineWith(proposing, "`<previous S>` is")).toContain("filed no Try");
  });

  it("retro は計測の抜け（missing・estimated_runs・no_runs）を注意書きに添え、抜けのある値は推し量らず「未計測」と書く", async () => {
    const retro = await readGuide("retro");
    const gaps = section(retro, "## Gaps in the measurement");
    for (const word of ["as notes", "`missing`", "`estimated_runs`", "`no_runs`"])
      expect(gaps, word).toContain(word);
    const guess = lineWith(gaps, "by guessing");
    expect(guess).toContain("Do not fill in a value that has a gap");
    expect(guess).toContain('"unmeasured"');
    expect(step(section(retro, "## Retrospective steps"), 2)).toContain("Gaps in the measurement");
  });

  it("retro は PR どうしのファイルの重なりとチケットどうしの参照を metrics sources から読み、取れないファイル（null）を「ファイルなし」と読まない（t848）", async () => {
    const retro = await readGuide("retro");
    const sources = section(retro, "## Files and references of the tickets");
    for (const word of [
      "`metrics sources --iteration <S>`",
      "`files`",
      "`refs`",
      "Do not count them by hand",
      "`files_unknown`",
      'Null is not "no files"',
      "tells only that the ID is written, not why",
    ])
      expect(sources, word).toContain(word);
    // 提案の出どころと、計測の抜けにも挙げる
    expect(lineWith(section(retro, "## Proposing metrics"), "Propose only what")).toContain(
      "`metrics sources`",
    );
    expect(section(retro, "## Gaps in the measurement")).toContain("`files_unknown`");
  });

  it("retro はすり抜けた不具合を記録した origin で数え、refs で数える案内を残さず、記録のない古い Iteration を 0 にしない（t946）", async () => {
    const retro = await readGuide("retro");
    const sources = section(retro, "## Files and references of the tickets");
    for (const word of ["`origin`", "`origin_cause`", "in the `origin` of a later ticket"])
      expect(sources, word).toContain(word);
    const count = lineWith(sources, "Count the defects that passed the review");
    expect(count).toContain("only from `origin`, not from `refs`");
    expect(count).toContain('"unmeasured", not 0');
    // 前の案内（refs に前の Iteration のチケットがあるものを、すり抜けた不具合として数える）は残さない
    expect(retro).not.toContain("a ticket whose `refs` has a ticket of an earlier Iteration");
  });

  it("retro は根拠つきの Keep / Problem / Try の表と Try の扱いを示し、承認まで書き換えず、起票は guide import に従って retro-<S> を付け、Iteration は付けない", async () => {
    const retro = await readGuide("retro");
    const table = section(retro, "## Keep / Problem / Try");
    expect(table).toContain("| #   | Kind | Finding | Basis | Handling |");
    for (const word of [
      "a number (with the command and the field it came from) or ticket IDs",
      "Drop a finding that has neither",
      '"File"',
      '"`ticket update <ID>`"',
      '"File an improvement to the rules or guide"',
      '"Do not fix (reason)"',
    ])
      expect(table, word).toContain(word);
    const approval = step(section(retro, "## Retrospective steps"), 7);
    for (const word of [
      "once, with multiple selection",
      "Write nothing until approval is obtained",
    ])
      expect(approval, word).toContain(word);
    const filing = section(retro, "## Filing tickets");
    for (const word of [
      "`dg guide import`",
      "the label `retro-<S>`",
      "Do not write `iteration`",
      "`dg guide assign`",
    ])
      expect(filing, word).toContain(word);
    // ticket update の --acceptance・--body・--label はどれも丸ごと置き換える。前からある中身も渡すと書かないと、
    // 手順のとおりに足したエージェントが、終わっていないチケットの受け入れ条件や本文を消す
    const update = lineWith(filing, "`ticket update <ID> --acceptance`");
    for (const word of [
      "`ticket show <ID>` first",
      "`--acceptance` replaces the whole acceptance criteria section, so give the existing items and the new one",
      "`--body` replaces the whole body, so give the existing text and the addition",
      "`--label` replaces the whole list, so give the existing labels too",
    ])
      expect(update, word).toContain(word);
    // 対象は閉じた Iteration だけ。振り返りはチャットで返し、データに残さない（振り返りの数字を AI に書かせて残すと正確でないため）
    expect(section(retro, "## Deciding the target")).toContain("It should be closed");
    expect(retro).toContain("is not stored in the data");
  });

  it("retro の Try はねらう指標の ID と向きを行に書き、起票するチケットの本文に決まった形の 1 行で残す（次の振り返りがねらった向きに動いたかを読む。t1281）", async () => {
    const retro = await readGuide("retro");
    const aim = lineWith(
      section(retro, "## Keep / Problem / Try"),
      "- Name in each Try row the metric it aims at",
    );
    for (const word of [
      "the perspective and the ID of a defined metric",
      "the direction the value should move (`higher` or `lower`)",
      "The next retrospective reads it",
      "When no defined metric fits, say so in the row",
    ])
      expect(aim, word).toContain(word);
    const line = lineWith(section(retro, "## Filing tickets"), "- For a Try that names a metric");
    for (const word of [
      "`Target metric: <perspective> <metric ID>, <direction>`",
      "`higher` or `lower`",
      "whatever language the body is in",
      "the label `retro-<S>`",
    ])
      expect(line, word).toContain(word);
    // 推薦の improvement の指標が読むのは、この行（形が合わないと数えられない）
    const proposing = section(retro, "## Proposing metrics");
    expect(lineWith(proposing, "| `improvement` | `prev-try-moved-rate` ")).toContain(
      "`Target metric: <perspective> <metric ID>, <direction>`",
    );
    expect(lineWith(proposing, "- `<previous S>` is the Iteration")).toContain(
      "If none of those tickets names a target metric",
    );
  });

  it("retro は guide.notes の各ファイルの決まりの外す条件を対象の回と前の回で測り、満たした決まりを消す Try を出し、測れない条件は未計測と理由にする。決まりを足す Try は決まりと根拠の 1 行で書く（t1287）", async () => {
    const retro = await readGuide("retro");
    // 外す手順がないと、guide.notes の決まりは振り返りのたびに足されるだけで外されない（t1036）
    const rules = section(retro, "## Rules of guide.notes");
    for (const word of [
      "the files that `guide.notes` of `config show` points to",
      "`Drop this rule when ...`",
      "the values of `<S>` and the Iteration before it",
      'the handling "File an improvement to the rules or guide" that deletes the rule and its Basis line',
      'is not met: list it under the table as "unmeasured" with the reason',
      "Do not change or delete a rule in the retrospective itself",
    ])
      expect(rules, word).toContain(word);
    expect(step(section(retro, "## Retrospective steps"), 6)).toContain("Rules of guide.notes");
    const add = lineWith(
      section(retro, "## Keep / Problem / Try"),
      "- A Try that adds a rule to a file of `guide.notes`",
    );
    for (const word of [
      "the rule (1 or 2 sentences)",
      "one Basis line (the Iteration, the value of the metric, and at most one representative ticket ID)",
      "ends with its drop condition in one sentence",
    ])
      expect(add, word).toContain(word);
  });

  it("guide は Workflow の値で決まる内容（操作ごとの既定値と、値ごとの場合分け）を書かず、承認の要否は overview の共通の規則 1 か所に任せる（t1145）", async () => {
    // 値の名前を挙げてよいのは、値の意味を 1 回だけ書く overview と、Workflow を人に説明する config だけ。
    // ask_unless_auto は --auto の意味そのものなので、--auto を説明する all にも出る
    const values = ["always_ask", "human_only", "anyone", "agent_only"];
    for (const topic of GUIDE_TOPICS) {
      const guide = await readGuide(topic);
      const meta = JSON.stringify(await readGuideMeta(topic));
      if (topic !== "overview" && topic !== "config") {
        for (const value of values) {
          expect(guide, `${topic}: ${value}`).not.toContain(`\`${value}\``);
          expect(meta, `${topic}: ${value}`).not.toContain(value);
        }
        if (topic !== "all") expect(guide + meta, topic).not.toContain("ask_unless_auto");
        // Workflow の項目（boundary・flow・governance・exceptions）の既定を書いた行を残さない
        for (const line of (guide + "\n" + meta).split("\n"))
          if (/Workflow|boundary|`flow\.|`governance|`exceptions/.test(line))
            expect(line, topic).not.toMatch(/by default|the defaults?\b|default values/);
      }
    }
    const overview = await readGuide("overview");
    expect(overview).not.toContain("With the default values");
    // 共通の規則は overview の 1 か所：dg が返したコマンドはそのまま、人の指示は --approved-by human、
    // 返されていない操作は workflow show で先に読み、拒否の応答に従う
    const rule = section(overview, "## Operations that may be limited to humans");
    for (const word of [
      "**The approval rule**",
      "A command that dg gave is run as given",
      "`commands` and `checkpoint` of `dg next` and `dg flow next`",
      "passed with `--approved-by human`",
      "`dg --json --actor agent workflow show`",
      "`moves` gives `agent`",
      "A refusal says what to do",
      "`TRANSITION_REJECTED`",
    ])
      expect(rule, word).toContain(word);
    expect(overview.split("**The approval rule**").length).toBe(2);
    // ほかの guide は規則を書き写さず、overview を指す
    for (const topic of ["work", "plan", "assign", "import", "change", "release", "check", "audit"])
      expect(await readGuide(topic), topic).toContain("the approval rule of");
    expect(await readGuide("retro")).toContain("the approval rule of `dg guide overview`");
  });

  it("エージェントの claim は、dg next の commands が返す形（--approved-by human・--auto・どちらもなし）のまま行うと work・run・parallel・plan・all が案内する（ST-2・t1051・t1146）", async () => {
    const work = await readGuide("work");
    const before = section(work, "## Before and after claim");
    for (const word of [
      "**Approval to start**",
      "run the claim as `commands` of `next` gives it",
      "a human's approval of the Plan that includes it",
      "ask a human before you claim",
    ])
      expect(before, word).toContain(word);
    const noBranch = section(work, "## Work that needs no PR");
    expect(noBranch).toContain("pass `--approved-by human` when a human instructed or approved");
    for (const topic of ["run", "parallel"])
      expect(await readGuide(topic), topic).toContain("`--approved-by human` or `--auto`");
    expect(section(await readGuide("plan"), "## Principles of progress")).toContain(
      "claim them with `--approved-by human`",
    );
    const all = await readGuide("all");
    expect(section(all, "## Between stages")).toContain("claim with `--approved-by human`");
    expect(all).toContain("`ticket claim <id> … --auto`");
  });

  it("work は PR の要らない作業を --without-branch で claim し、確かめたら done、残れば review と案内する。claim の warnings は「claim の前後」に任せ、Iteration の選び方は書き写さず、今の設定を埋める", async () => {
    const work = await readGuide("work");
    const noBranch = section(work, "## Work that needs no PR");
    expect(noBranch).toContain("ticket claim <id> --without-branch");
    expect(noBranch).toContain("ticket move <id> done");
    expect(noBranch).toContain("ticket move <id> review");
    expect(noBranch).toContain('"Before and after claim"');
    expect(noBranch).not.toContain("iteration add <S> <id>");
    const before = (text: string) => section(text, "## Before and after claim");
    // 入れ先の選び方は claim のコード（ticket claim --help）が正本で、guide に書き写さない（ST-3）
    expect(before(work)).toContain("ticket claim --help");
    expect(before(work)).not.toContain("start` が最も早い");
    expect(before(fillPlaceholders(work, defaultConfig()))).toContain("current setting: `false`");
    expect(
      before(fillPlaceholders(work, { ...defaultConfig(), lint: { require_iteration: true } })),
    ).toContain("current setting: `true`");
  });

  it("import の優先度の判断基準は、既定のままなら英語の既定で、config.yaml に書いた値（日本語の古い既定の写しも）は書いたまま出す（t941）", async () => {
    const importGuide = await readGuide("import");
    const config = defaultConfig();
    const criteria = (c: typeof config) =>
      (["high", "medium", "low"] as const).map(
        (level) =>
          fillPlaceholders(importGuide, c)
            .split("\n")
            .find((line) => new RegExp(`^- ${level}( \\(default\\))?: `).test(line)) ?? "",
      );
    const shown = criteria(config);
    expect(shown).toEqual([
      `- high: ${config.priority.high}`,
      `- medium (default): ${config.priority.medium}`,
      `- low: ${config.priority.low}`,
    ]);
    for (const line of shown) expect(line).toMatch(/^[\x20-\x7e]+$/);
    const written = {
      ...config,
      priority: { ...config.priority, high: "利用者に見える不具合・ほかのチケットを止めている" },
    };
    expect(criteria(written)[0]).toBe("- high: 利用者に見える不具合・ほかのチケットを止めている");
  });

  it("plan・work・done は Plan を作り、人の承認で approve し、順と範囲を読んで進め、終わったら閉じると案内する", async () => {
    const plan = await readGuide("plan");
    const work = await readGuide("work");
    const done = await readGuide("done");
    expect(plan).not.toContain("まだない");
    for (const command of ["plan create", "plan approve", "plan show", "--after", "--scope"])
      expect(plan).toContain(command);
    // 承認は Workflow の flow.plan が判定する：人の承認で --approved-by human、--auto の流れでは --auto
    expect(plan).toContain("plan approve <p> --approved-by human");
    expect(plan).toContain("plan approve <p> --auto");
    expect(plan).toContain("`flow.plan`");
    for (const word of ["plan show", "`next`", "`ready`", "waiting", "scope", "approach"])
      expect(work).toContain(word);
    expect(done).toContain("plan close");
  });

  it("all は --auto を「Workflow の値が ask_unless_auto の場面を聞かずに進める」意味で案内し、なくした config（auto.merge・auto.decisions）を指さない。聞かずにマージするのは approval.auto_ok のときだけ", async () => {
    const all = await readGuide("all");
    const auto = section(all, "## Going ahead without asking with `--auto`");
    for (const word of [
      "where the Workflow's value is `ask_unless_auto`, go ahead without asking",
      "approval.auto",
      "approval.what",
      "approval.auto_ok",
      "pr merge <id> --auto",
      "plan approve <p> --auto",
      "dg guide review",
      "fixed in Core",
    ])
      expect(auto).toContain(word);
    // どの guide も、なくした config の項目を指さない（Skill の雛形は guide から作るので、Skill も指さない）
    for (const topic of GUIDE_TOPICS) {
      const guide = await readGuide(topic);
      for (const gone of ["auto.merge", "auto.decisions", "flow.skip"])
        expect(guide, `${topic}: ${gone}`).not.toContain(gone);
    }
    expect(await readGuideMeta("all")).toMatchObject({
      "argument-hint": expect.stringContaining("--auto"),
      description: expect.stringContaining(
        "--auto goes ahead without asking where the board's Workflow value is ask_unless_auto",
      ),
    });
  });

  it("work・all・done は、人がマージを承認したときだけ承認者を渡してマージし、断られたらマージせずに待つと書く。--auto で聞かずにマージするときは承認者を渡さず --auto を渡す（t883）", async () => {
    const merging = section(await readGuide("work"), "## Merging after approval");
    for (const word of [
      "only after a human approves",
      "pr merge <id> --auto",
      "pr merge <id> --approved-by human",
      "When the human declines, or does not answer, do not merge",
      "Never pass `--approved-by` for a merge that no human approved",
    ])
      expect(merging).toContain(word);
    const all = await readGuide("all");
    expect(all).toContain("merge it only when approved");
    expect(all).toContain("When declined, do not merge");
    expect(section(all, "## Going ahead without asking with `--auto`")).toContain(
      "Do not pass `--approved-by`",
    );
    const done = await readGuide("done");
    expect(done).toContain(
      "only when approved, run `dg --json --actor agent pr merge <id> --approved-by human`",
    );
    expect(done).toContain("When declined, do not merge");
  });

  it("work は Iteration への追加と開始、worktree の作成を claim に任せ、warnings が出たら人に頼むと案内し、親に git worktree と iteration add・start を打たせない。check は lint_iteration_missing の直す案を claim と同じ規則で示す。今の設定は両方で埋める", async () => {
    const work = await readGuide("work");
    const before = section(work, "## Before and after claim");
    for (const word of [
      "`warnings`",
      "lint_iteration_missing",
      "ask a human for the Iteration",
      "Keep going with the work",
    ])
      expect(before, word).toContain(word);
    for (const text of [work, await readGuide("parallel")])
      for (const word of ["git worktree add", "iteration add <S>", "iteration start <S>"])
        expect(text, word).not.toContain(word);
    const check = await readGuide("check");
    for (const word of [
      "lint_iteration_missing",
      "iteration add <S> <id>",
      "ask a human whether",
      "ticket claim --help",
    ])
      expect(check, word).toContain(word);
    expect(fillPlaceholders(work, defaultConfig())).toContain("current setting: `false`");
    expect(fillPlaceholders(check, defaultConfig())).toContain("Current setting: `false`");
    expect(
      fillPlaceholders(check, { ...defaultConfig(), lint: { require_iteration: true } }),
    ).toContain("Current setting: `true`");
  });

  it("work は段階のモデルを dg next の model に任せ、調べものは models.light。{{models.*}} は埋めない。見直し役は親のモデル", async () => {
    const work = await readGuide("work");
    expect(work).not.toContain("{{models.");
    expect(work).not.toContain("implement` のモデル");
    expect(work).toContain("If `model` is not empty");
    expect(work).toContain(
      "A research subagent with no mark uses `models.light` (the parent's model if it is empty)",
    );
    // agent ごとの対応（models.<agent>.<tier>）は持たない（t1465）
    expect(work).not.toContain("models.<agent>");
    expect(await readGuide("review")).toContain("regardless of the stage");
    expect(await readGuide("plan")).toContain("--tier");
  });

  it("check は lint_iteration_multiple_active でどれを閉じるかを人に聞き、閉じるのは Workflow の flow.release が判定すると案内する", async () => {
    const multiple = lineWith(await readGuide("check"), "lint_iteration_multiple_active");
    expect(multiple).toContain("ask a human which one to close");
    expect(multiple).toContain("`flow.release` judges closing");
  });

  it("check は lint_reference_missing で、リポジトリを開いて正しいパスを探し、パスを直すか (new) を付ける案を本文全体の --body で書き戻すと案内する", async () => {
    const reference = lineWith(await readGuide("check"), "lint_reference_missing");
    for (const word of [
      "open the repository to find the right path",
      "Propose fixing the path in `## References`",
      "writing `(new)` right after the path",
      "passing the whole body with that change to `ticket update --body`",
    ])
      expect(reference, word).toContain(word);
  });

  it("check は lint_iteration_not_active で、指摘の文の出口から人に選んでもらうと案内する（IT-4）。work は着手できない todo の wait_human も同じく人の選ぶ出口を打つと案内する", async () => {
    const inactive = lineWith(await readGuide("check"), "lint_iteration_not_active");
    expect(inactive).toContain("ask a human to choose one of the ways out that the message gives");
    const waiting = lineWith(await readGuide("work"), "`wait_human`:");
    expect(waiting).toContain("for a todo ticket whose Iteration claim would refuse");
  });

  it("assign・release・change・done は、Iteration を閉じる・再開するのを Workflow の flow.release の値で案内し、「人の指示があるときだけ」の決まりを書かない", async () => {
    for (const topic of ["assign", "release", "change", "done"])
      expect(await readGuide(topic), topic).toContain("`flow.release`");
    const assign = await readGuide("assign");
    expect(assign).toContain("`flow.assign`");
    expect(assign).toContain("iteration add <s3> <t12> <t13> --approved-by human");
    // 値によらず人の指示を求めていた前の決まりの文は残さない
    for (const topic of GUIDE_TOPICS) {
      const guide = await readGuide(topic);
      for (const gone of [
        "closing is done only on a human's instruction",
        "Close only on a human's instruction",
        "Do this only on a human's instruction",
      ])
        expect(guide, `${topic}: ${gone}`).not.toContain(gone);
    }
  });

  it("parallel は next の手が複数あるとき上限付きでサブエージェントに並べ、1 件でほかを止めないと案内し、work・all はそこへ案内する", async () => {
    const parallel = await readGuide("parallel");
    expect(parallel).toContain("# Advancing ready tickets in parallel");
    for (const word of [
      "`next`",
      "up to {{work.parallel}} at the same time",
      "One ticket does not stop the others",
      "CLAIM_LOST",
      "waiting for a merge",
      "Before and after claim",
    ])
      expect(parallel, word).toContain(word);
    for (const topic of ["work", "all"] as const) {
      const text = await readGuide(topic);
      expect(text, topic).toContain("`dg guide parallel`");
      expect(text, topic).not.toContain("着手できるチケットを並べて進める");
    }
  });

  it("review は品質ゲートと修正ループの回数を dg の判定に任せ、Run の説明と回数を書かず、止まった見直し役を終わり方で扱う", async () => {
    const review = await readGuide("review");
    for (const heading of [
      "## Quality gate",
      "## Starting the review (parent)",
      "## Review",
      "## Fix findings",
      "## Fix loop (parent)",
      "## How to finish",
    ])
      expect(review).toContain(heading);
    // 回数と Run の説明は dg が持つ。guide には書かない（EX-3）
    for (const word of ["2 回まで", "3 回まで", "Run の分け方", "--agent", "run start", "--no-run"])
      expect(review, word).not.toContain(word);
    const fix = section(review, "## Fix loop (parent)");
    expect(bullet(fix, "Limit")).toContain("fix_rounds");
    expect(bullet(fix, "Limit")).toContain("wait_human");
    expect(bullet(fix, "Findings to fix")).toContain("--role fix");
    expect(fix).toContain("Do not ask for it in the continuation of the same conversation");
    expect(fix).toContain("Do not call `dg next` until the fixing subagent returns");
    // 見直しは dg next の brief を渡す。ゲートの条件は dg gate の判定に任せる
    expect(section(review, "## Starting the review (parent)")).toContain(
      "that `dg next` returns as the `review` step",
    );
    // brief に入るのは役の節だけなので、親は work の review・fix の手から親の節へ辿る（t593）
    const work = await readGuide("work");
    expect(lineWith(work, "- `review`:")).toContain('"Starting the review (parent)"');
    expect(lineWith(work, "- `fix`:")).toContain('"Fix loop (parent)"');
    expect(bullet(fix, "Findings outside the scope")).toContain("dg guide import");
    expect(section(review, "## Quality gate")).toContain("MERGEABLE");
    expect(section(review, "## Quality gate")).toContain("fix_rounds");
    // PR を出すのは dg pr ready（ゲートを満たすときだけ gh を呼ぶ）。満たさないまま出すときだけ人が gh を打つ
    const ending = section(review, "## How to finish");
    for (const word of [
      "`dg --json --actor agent pr ready <id>`",
      "GATE_FAILED",
      "the ticket in_progress",
      "to a human",
      "wait_human",
    ])
      expect(ending, word).toContain(word);
    expect(lineWith(ending, "Cannot start a reviewer")).toContain("not reviewed");
    expect(lineWith(ending, "Reviewer does not return")).toContain("`dg guide run`");
    // 作業の guide は review を参照し、条件の中身は review に書く
    for (const topic of ["work", "all"] as const)
      expect(await readGuide(topic), topic).toContain("`dg guide review`");
    expect(lineWith(await readGuide("all"), "not put back to todo")).toContain("did not return");
  });

  it("work と all は、進めるときの plan show と next に予約の指定（--reserve）を付け、別のセッションが進めているときの扱いを案内する（t1149）", async () => {
    const work = await readGuide("work");
    expect(section(work, "## Flow")).toContain("`dg --json --actor agent next <id> --reserve`");
    expect(lineWith(work, "- `wait_session`:")).toContain("Leave the ticket to that session");
    const following = section(work, "## Following the Plan");
    expect(following).toContain("`dg --json --actor agent plan show <p> --reserve`");
    expect(following).toContain("`--take-over` only when");
    const all = await readGuide("all");
    expect(lineWith(all, "- `work` follows")).toContain("`--reserve` on `plan show` and `next`");
    // 見るだけの手順（status・plan・done）は予約の指定を付けない
    for (const topic of ["status", "plan", "done"] as const)
      expect(await readGuide(topic), topic).not.toContain("--reserve");
  });

  it("plan・work・parallel・all・run・review は plan の Run を案内しない", async () => {
    expect(await readGuide("plan")).not.toContain("run start <id> plan");
    for (const topic of ["plan", "work", "parallel", "all", "run", "review"])
      expect(await readGuide(topic)).not.toMatch(/`plan` の Run|step.*`plan`|\| `plan`/);
  });

  it("plan の手順 4 は参考節のファイルが重なるチケットを並行させず after でつなぎ、参考節のないチケットは依存と優先度で順を決めると案内する", async () => {
    const order = step(await readGuide("plan"), 4);
    for (const word of [
      "## 参考",
      "overlap",
      "do not run them in parallel",
      "`after`",
      "Tickets without a references section",
      "dependencies and priority",
    ])
      expect(order, word).toContain(word);
    // つなぐ判断 → 参考節のないチケットは対象外 → 従来どおり依存と優先度、の順
    expect(order).toMatch(
      /do not run them in parallel[\s\S]*?`after`[\s\S]*?Tickets without a references section[\s\S]*?dependencies and priority/,
    );
    expect(await readGuide("import")).toContain("with `after` instead of running them in parallel");
  });

  it("plan の手順 4 は、直近の閉じた回で同時に進んだチケットどうしがよく重なったファイルを数え、それを変えそうなチケットを参考節になくても after でつなぎ、理由を提案に示すと案内する（t1291）", async () => {
    const order = step(await readGuide("plan"), 4);
    const often = order.slice(order.indexOf("**Files that often overlapped**"));
    expect(often).not.toBe("");
    // 数え方：直近 2 回の閉じた回の metrics sources の files と、作業の期間（branch_at から mergedAt）が重なった組。
    // 組は指標 concurrent-overlap-rate と同じく abandoned も含めて数え、review.mode が local の回は merged.at で期間を閉じる
    for (const word of [
      "last 2 closed Iterations",
      "iteration list --status closed",
      "metrics sources --iteration <S>",
      "`tickets[].files`",
      "`files` is null",
      "`branch_at`",
      "ticket list --iteration <S> --include-abandoned",
      "`mergedAt`",
      "`merged.at` of the ticket",
      "`review.mode` is `local`",
      "work periods overlapped",
      "a file counts once per pair",
      "2 or more pairs",
    ])
      expect(often, word).toContain(word);
    // 変えそうかの見方：チケットが変える約束・コマンド・画面をそのファイルで探す。References になくてもつなぐ
    for (const word of [
      "search the file for the promises, commands, data, and screens the ticket changes",
      "even when their References do not name the file",
      "`after`",
      "state each file treated as an overlap and why",
    ])
      expect(often, word).toContain(word);
    // 参考節のないチケットも、よく重なったファイルの判断からは外さない
    expect(order).toContain("the files that often overlapped below still apply");
  });

  it("review は版上げの PR を人が low の段にする道を品質ゲートに書き、release はそこへ案内する", async () => {
    const gate = section(await readGuide("review"), "## Quality gate");
    for (const word of [
      "A version-bump PR runs at the low level",
      // 段を下げるのは人だけ（Core の固定）。エージェントは人にコマンドを渡す
      "Only a human can lower it",
      "is set to `low` only by a human",
      "takes the place of the review",
      "keep the high level and have it reviewed",
    ])
      expect(gate).toContain(word);
    const release = await readGuide("release");
    const steps = section(release, "## Release steps");
    for (const word of [
      "`dg guide review`",
      "Quality gate",
      "only when a human sets the ticket's level to `low`",
    ])
      expect(steps).toContain(word);
    // 版上げの条件（変更の範囲）は review にだけ書く
    expect(release).not.toContain("version numbers");
    expect(release).not.toContain("CHANGELOG and lock file");
  });

  it("release と all は閉じた Iteration の振り返り（dgretro）を次の手順の選択肢に出し、閉じていない回では出さない（t833）", async () => {
    // 振り返りは閉じた回を読むので、閉じた直後の選択肢にする。閉じていなければ案内しない
    const release = section(await readGuide("release"), "## Choosing the next step");
    const retro = lineWith(release, "/dgretro <S>");
    expect(retro).toContain("`dg guide retro`");
    expect(retro).toContain("only when the Iteration was closed");
    const all = section(await readGuide("all"), "## Choosing the next step");
    const allRetro = lineWith(all, "/dgretro <S>");
    expect(allRetro).toContain("`dg guide retro`");
    expect(allRetro).toContain("only when the Iteration `<S>` was closed");
  });

  it("discuss は議論の間は書き換えず、論点を選択肢で決め、前後の差の承認を得てから import・change の手順で反映する", async () => {
    const guide = await readGuide("discuss");
    const discussing = section(guide, "## While discussing");
    for (const word of ["Change no files and no data", "with choices", '"Asking with choices"'])
      expect(discussing).toContain(word);
    // 選択肢の聞き方は共通の節（guide-choices）を差し込む
    expect(guide).toContain("## Asking with choices");
    const steps = section(guide, "## Steps");
    for (const word of ["in_progress", "run list --running", "tell the human before reflecting"])
      expect(step(steps, 3)).toContain(word);
    for (const word of ["before → after", "Do not reflect without approval"])
      expect(step(steps, 4)).toContain(word);
    // 反映の手順は書き写さず、チケットは import、Epic・Iteration は change に任せる
    expect(lineWith(step(steps, 5), "tickets")).toContain("`dg guide import`");
    expect(lineWith(step(steps, 5), "Epic or Iteration")).toContain("`dg guide change`");
    for (const word of ["ticket import", "ticket create", "epic update", "iteration update"])
      expect(guide).not.toContain(word);
    // 反映するのは題・本文・受け入れ条件・優先度・依存・段だけで、Status・所属・閉じる・やめるは合う頼むことを示して止まる
    const reflected = section(guide, "## What is reflected");
    for (const word of [
      "title",
      "body",
      "acceptance criteria",
      "priority",
      "dependencies",
      "gate level",
    ])
      expect(reflected.split("\n")[1]).toContain(word);
    for (const word of [
      "Status",
      "membership",
      "closing",
      "abandoning",
      "Show the ask that fits and stop",
    ])
      expect(reflected).toContain(word);
    for (const word of ["`dg guide assign`", "`dg guide change`"])
      expect(reflected).toContain(word);
    // status・retro の節は持たない（様子は guide status、振り返りは別の頼むこと）
    expect(guide).not.toMatch(/^## .*(status|retro)/im);
  });

  it("discuss の --deep は frontmatter と Skill の雛形に写り、観点をすべて持ち、論点のある観点だけを掘って外した観点は理由を 1 行で示し、方式は案を 2 つ以上比べ、受け入れ条件の文言は最後に回す", async () => {
    const guide = await readGuide("discuss");
    const meta = await readGuideMeta("discuss");
    expect(meta.description).toContain("--deep");
    expect(meta["argument-hint"]).toContain("--deep");
    const dgdiscuss = (await buildSkills()).find((s) => s.name === "dgdiscuss");
    expect(dgdiscuss?.content.split("\n---\n")[0]).toContain("--deep");
    expect(dgdiscuss?.content).toContain("With --deep, checks every viewpoint");

    // 観点は 1 つの節にまとめ、ほかの節は「--deep のときはその節に従う」の案内だけを足す
    expect(guide.split("## Deep discussion (`--deep`)").length - 1).toBe(1);
    const deep = section(guide, "## Deep discussion (`--deep`)");
    for (const viewpoint of [
      "**Need**",
      "**Purpose and outcome**",
      "**Approach**",
      "**Scope**",
      "**Order, dependencies, and priority**",
      "**Premises and risks**",
      "**Reversibility**",
      "**Visibility**",
    ])
      expect(deep, viewpoint).toContain(viewpoint);
    for (const word of ["now, drop it, or defer", "who gains what", "promise to users"])
      expect(deep, word).toContain(word);
    // 範囲の重なりは開いたチケットを ticket list --status で絞って --query で探し、References のファイルと突き合わせる
    const scope = lineWith(deep, "**Scope**");
    for (const word of [
      "ticket list --status todo,in_progress,review --query",
      "References",
      "files",
    ])
      expect(scope, word).toContain(word);
    // 方式の論点は案を 2 つ以上、利点と欠点の表で比べ、聞くのは選択肢で
    const approach = lineWith(deep, "**Approach**");
    for (const word of ["2 or more", "table of advantages and disadvantages", "recommended"])
      expect(approach, word).toContain(word);
    // 論点のある観点だけを掘り、外した観点は理由を 1 行で示す
    for (const word of ["only the ones with open points", "one-line reason"])
      expect(deep, word).toContain(word);
    // 受け入れ条件の文言は観点の論点が決まった後に回す
    expect(deep).toContain("comes last");
    expect(deep).toContain("after the points of the viewpoints above are settled");
    // やめる・分ける・移すの結論は今の反映の範囲に従い、--deep で変えない
    expect(deep).toContain("does not change what is reflected");
    // 対象の決め方・議論の間・手順 2 は、--deep のときこの節に従うと案内する
    for (const heading of ["## Deciding the target", "## While discussing", "## Steps"])
      expect(section(guide, heading), heading).toContain('"Deep discussion (`--deep`)" section');
  });

  it("status は進んでいる作業の様子を読むだけで書き換えず、Run が実行中なら手を出さず、止まっていれば再開を勧めるだけにする", async () => {
    const guide = await readGuide("status");
    // 読むものは ticket show・next・run list・worktree のコミット・PR の状態。書く dg の呼び方は持たない
    const reading = section(guide, "## Reading");
    for (const word of ["ticket show", "`next", "run list", "git -C", "gh pr view"])
      expect(reading).toContain(word);
    for (const word of ["ticket update", "ticket move", "ticket check", "run start", "run finish"])
      expect(guide).not.toContain(word);
    // 答えは 3 から 5 行で、今の段階・止まった理由・次の一手
    const answering = section(guide, "## Answering");
    expect(answering).toContain("3 to 5 lines");
    expect(answering).toContain("Do not act on the ticket or the Run");
    // 止まっていれば再開を勧めるだけで、ここでは再開せず、選択肢で聞かない
    expect(section(guide, "## Choosing the next step")).toContain("does not resume");
    expect(guide).toContain("## Asking with choices");
  });

  it("status は対象を選択肢で聞き、次の一手は選択肢で聞かない（別々に確かめる）", async () => {
    const guide = await readGuide("status");
    // 対象の決め方：対象がなければ、選択肢の節（差し込み）で ticket を聞く。その節は対象の節と次の手順の間にある
    const target = section(guide, "## Deciding the target");
    expect(target).toContain("No target given: ask which ticket, with the choices below");
    const choices = guide.indexOf("## Asking with choices");
    expect(choices).toBeGreaterThan(guide.indexOf("## Deciding the target"));
    expect(choices).toBeLessThan(guide.indexOf("## Reading"));
    // 次の一手：選択肢を出さず、再開を勧めるだけ。選択肢の節の語を持たない
    const next = section(guide, "## Choosing the next step");
    expect(next).toContain("asks no choices of its own");
    for (const word of ["Asking with choices", "AskUserQuestion", "ask which"])
      expect(next).not.toContain(word);
  });

  it("explain は読むだけで書き換えず、答えを要約・文字の図・具体例・用語の言い換え・受け入れ条件のチェックリストの順に示し、Status と対象の数と種類に合わせて添える", async () => {
    const guide = await readGuide("explain");
    // dg の書き込み・ファイル・ブランチ・コミットをしない。書く dg の呼び方は持たない
    const intro = guide.split("\n## ")[0]!;
    for (const word of ["no `dg` write", "no file", "no branch", "no commit"])
      expect(intro, word).toContain(word);
    for (const word of ["ticket update", "ticket move", "ticket check", "ticket create"])
      expect(guide, word).not.toContain(word);
    // 読む範囲はチケットと、関わるコードと ADR
    const reading = section(guide, "## Reading");
    for (const word of [
      "ticket show",
      "epic show",
      "iteration show",
      "code and ADRs",
      "gh pr view",
    ])
      expect(reading, word).toContain(word);
    // 答え方の順と、図の種類（位置・前後・通り道）
    const answering = section(guide, "## Answering");
    const parts = [
      "1. **A one-sentence summary**",
      "2. **One or two text diagrams**",
      "3. **A concrete example**",
      "4. **The terms reworded**",
      "5. **The acceptance criteria as a plain checklist**",
    ];
    for (const part of parts) expect(answering, part).toContain(part);
    expect(parts.map((p) => answering.indexOf(p))).toEqual(
      parts.map((p) => answering.indexOf(p)).sort((a, b) => a - b),
    );
    for (const kind of ["**Position**", "**Before → after**", "**Path**"])
      expect(step(answering, 2), kind).toContain(kind);
    // Status ごとに添えるもの
    expect(bullet(answering, "done")).toContain("what the PR changed");
    expect(bullet(answering, "abandoned")).toContain("why it was abandoned");
    expect(bullet(answering, "review")).toContain("how the PR meets each acceptance criterion");
    // 複数のチケットは 1 件ずつ説明して関係を 1 枚の位置の図に、Epic・Iteration は中のチケットと進みを位置の図に
    const several = bullet(answering, "Several tickets");
    for (const word of ["one at a time", "dependencies, the same Epic", "one position diagram"])
      expect(several, word).toContain(word);
    const container = bullet(answering, "An Epic or an Iteration");
    for (const word of ["position diagram", "the tickets in it", "how far each has got"])
      expect(container, word).toContain(word);
    // 対象は選択肢で聞き、Plan は対象にしない。次の手順は選択肢で聞かない
    const target = section(guide, "## Deciding the target");
    expect(target).toContain("No target given: ask which ticket, Epic, or Iteration");
    expect(target).toContain("A Plan (`p3`) is not a target");
    expect(section(guide, "## Choosing the next step")).toContain("asks no choices of its own");
  });

  it("config は、ブランチ戦略を値から自分で読み解かず、config branching の結果（モードとグラフ）から説明する（t1369）", async () => {
    const guide = await readGuide("config");
    expect(section(guide, "## Reading")).toContain(
      '`config branching` (see "The branching strategy"',
    );
    const branching = section(guide, "## The branching strategy");
    for (const word of [
      "`git.base_branch`, `git.branching.mode`, and `git.branching.unit`",
      "do not work out from their values",
      "`dg --json --actor agent config branching` (it does not write)",
      "`mode.mode`",
      "`graph.forks`",
      "`graph.merges`",
      "`graph.lanes`",
      "`dg config branching --help`",
      // モードと単位は config set で 1 つずつ書かず、まとめて書く。始めた作業がどうなるかを承認の前に伝える
      "use `config branching set <mode>` instead of `config set`",
      "what happens to work already started",
    ])
      expect(branching, word).toContain(word);
    // モードの一覧は書き写さず、ヘルプに任せる（外したモードを残さない。t1427）
    expect(branching).toContain(
      "`dg config branching set --help` lists the modes and their values",
    );
    for (const mode of ["`long-lived`", "`git-flow`", "`env`"])
      expect(branching).not.toContain(mode);
  });

  it("config は項目の意味・今の値・既定の値・範囲を config show --fields から説明し、おすすめの値はリポジトリに根拠があるときだけ根拠と一緒に出す", async () => {
    const guide = await readGuide("config");
    // 項目と値は config show --fields から読み、項目の文・効く値・チームの値・個人の上書き・既定を引く
    const reading = section(guide, "## Reading");
    for (const word of [
      "`dg --json --actor agent config show --fields`",
      "`fields`",
      "`config`",
      "`team`",
      "`local`",
      "`defaults`",
    ])
      expect(reading, word).toContain(word);
    const explaining = section(guide, "## Explaining");
    expect(bullet(explaining, "Meaning")).toContain("`description`");
    for (const word of ["value in effect", "personal override", "the team's value"])
      expect(bullet(explaining, "Current value"), word).toContain(word);
    expect(bullet(explaining, "Default")).toContain("`default`");
    for (const word of ["`team`", "`local`", "`--local`", "not in Git"])
      expect(bullet(explaining, "Scope"), word).toContain(word);
    // おすすめは根拠があるときだけ。根拠がなければ勧めず、既定を勧めとして出さない
    const recommended = bullet(explaining, "Recommended value");
    for (const word of [
      "only when the repository gives a basis",
      "together with that basis",
      "say that there is no recommendation",
      "Do not recommend from general preference",
      "do not present the default as a recommendation",
    ])
      expect(recommended, word).toContain(word);
    expect(explaining).toContain("Explaining writes nothing");
    // 聞かれただけなら説明で止め、書く提案に進まない。対象は項目の名前で、ないときは選択肢で聞く
    const target = section(guide, "## Deciding the target");
    expect(target).toContain("`/dgconfig commit.mode work.parallel`");
    expect(target).toContain("explain and stop, without proposing to write");
    expect(target).toContain("No target given");
    expect(target).toContain("Do not guess");
  });

  it("config の変更は、項目ごとの前と後の差とチームか個人（--local）かを見せて人の承認を得てから dg config set で書き、retro.perspectives は dg retro に回す", async () => {
    const guide = await readGuide("config");
    const intro = guide.split("\n## ")[0]!;
    for (const word of [
      "only after a human approves its before → after",
      "`dg config set`",
      "Do not edit `config.yaml`",
      "`retro.perspectives`",
      "`dg retro`",
    ])
      expect(intro, word).toContain(word);
    const changing = section(guide, "## Changing");
    // 書く先（チームか個人か）を項目ごとに決める。scope が team の項目は個人に書けない
    for (const word of [
      "per item",
      "`--local`",
      "An item whose `scope` is `team` can only be written to the team's file",
    ])
      expect(step(changing, 2), word).toContain(word);
    // 承認：指示で値が決まっていても、どの変更でも聞く。承認まで書かない
    for (const word of [
      "one row per item",
      "before, after",
      "team or personal (`--local`)",
      "ask with choices",
      "Ask for every change, even when the instruction settles the value",
      "Write nothing until approval is obtained",
    ])
      expect(step(changing, 3), word).toContain(word);
    // 書くのは承認の後で、承認された行だけを 1 項目 1 回
    for (const word of [
      "only the approved rows",
      "`dg --json --actor agent config set <key> <value>`",
      "`--local`",
      "`config unset <key>`",
      "`dg config set --help`",
    ])
      expect(step(changing, 4), word).toContain(word);
    expect(changing.indexOf("**Approval**")).toBeLessThan(changing.indexOf("**Write**"));
    for (const word of ["TRANSITION_REJECTED", "exact command", "VALIDATION_FAILED"])
      expect(step(changing, 5), word).toContain(word);
    for (const word of ["before → after", "where it was written", "`warnings`"])
      expect(step(changing, 6), word).toContain(word);
    // 振り返りの観点は config set で書かず、dg retro のコマンドに回す
    const retro = section(guide, "## The perspectives of the retrospective");
    for (const word of [
      "`config set` refuses it",
      "Send every change to `dg retro`",
      "`dg retro perspective`",
      "`dg retro remove`",
      "`dg retro metric`",
      "`dg guide retro`",
      "approval of before → after",
      "`governance.config`",
      "`--approved-by human`",
    ])
      expect(retro, word).toContain(word);
    expect(guide).not.toContain("config set retro");
    expect(section(guide, "## Choosing the next step")).toContain("asks no choices of its own");
  });

  it("dg guide config は、config の説明と変更の手順を出す", async () => {
    const dir = await mkdtemp(join(tmpdir(), "dg-guide-config-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const result = await dg(dir, ["guide", "config"]);
    expect(result.code).toBe(0);
    for (const word of ["# Settings (config)", "## Explaining", "## Changing"])
      expect(result.out, word).toContain(word);
    expect(lineWith(await readGuide("overview"), "| config ")).toContain("dgconfig");
  });

  it("change は操作ごとの前提を確かめ、当たるときだけ前後を示して承認を得て、dg を 1 回呼び、拒否されたら人にコマンドを渡す", async () => {
    const steps = section(await readGuide("change"), "## Steps");
    // 前提の確認：close は未完了、Iteration の reopen はほかの active、abandon は理由、undo done は戻す Status と理由、edit は前後
    const pre = step(steps, 2);
    expect(lineWith(pre, "**close**")).toContain("not done or abandoned");
    expect(lineWith(pre, "**close**")).toContain("Close without releasing");
    expect(lineWith(pre, "**reopen**")).toContain("another Iteration is active");
    expect(lineWith(pre, "**abandon**")).toContain("reason");
    for (const word of ["Status to return to", "reason"])
      expect(lineWith(pre, "**undo done**")).toContain(word);
    expect(lineWith(pre, "**edit**")).toContain("before → after");
    // 前後を示した承認は前提に当たるときだけ（頼んだ時点で人の指示があるので二重に聞かない）
    for (const word of ["before → after", "ask with choices", "do not ask again"])
      expect(step(steps, 3)).toContain(word);
    expect(step(steps, 4)).toContain("call `dg` once per target");
    for (const word of ["TRANSITION_REJECTED", "exact command", "do not retry"])
      expect(step(steps, 5)).toContain(word);
    // 1 回の呼び出しは表の dg のコマンドで、ticket の直すの範囲は題・概要・受け入れ条件・優先度・ラベル・依存
    const ops = section(await readGuide("change"), "## Operations");
    for (const word of ["--acceptance", "--priority", "--label", "--depends-on", "iteration close"])
      expect(ops).toContain(word);
  });

  it("config の値を埋める（既定なら main と origin、空の配列と空の文字列は none）", () => {
    expect(
      fillPlaceholders(
        "{{git.remote}}/{{git.base_branch}} {{commit.mode}} {{review.heavy_categories}} {{nope}}",
        defaultConfig(),
      ),
    ).toBe("origin/main batch none {{nope}}");
    expect(
      fillPlaceholders("{{review.heavy_categories}}", {
        ...defaultConfig(),
        review: { ...defaultConfig().review, heavy_categories: ["security", "data"] },
      }),
    ).toBe("security, data");
    // 既定が空でも、空の文字列を明示して none になることを確かめる
    expect(
      fillPlaceholders("{{models.light}}", {
        ...defaultConfig(),
        models: { ...defaultConfig().models, light: "" },
      }),
    ).toBe("none");
  });

  it("overview にはすべてのトピックが載り、未知のトピックは終了コード 2", async () => {
    const local = await createLocalOnlyRepo();
    cleanups.push(local.cleanup);
    const overview = await dg(local.dir, ["guide"]);
    expect(overview.code).toBe(0);
    for (const topic of GUIDE_TOPICS)
      if (topic !== "overview") expect(overview.out).toContain(`| ${topic}`);
    const unknown = await dg(local.dir, ["guide", "nope"]);
    expect(unknown.code).toBe(2);
    expect(unknown.err).toContain("nope");
  });

  it("初期化前は既定値で埋め、初期化後は config.yaml の値で埋める", async () => {
    const local = await createLocalOnlyRepo();
    cleanups.push(local.cleanup);
    const before = await dg(local.dir, ["--json", "guide", "audit"]);
    expect(JSON.parse(before.out).data).toMatchObject({ topic: "audit", initialized: false });
    expect(before.out).toContain("`git.base_branch` (`main`)");
    expect(before.out).toContain("git fetch origin <base>");
    await dg(local.dir, ["init", "--base-branch", "develop"]);
    const after = await dg(local.dir, ["guide", "audit"]);
    expect(after.out).toContain("`git.base_branch` (`develop`)");
    expect(after.out).not.toContain("(`main`)");
  });

  it("parallel の上限は数字を書かず、config の work.parallel の今の値（個人の上書きを含む）を埋める", async () => {
    expect(await readGuide("parallel")).not.toMatch(/up to \d/);
    const local = await createLocalOnlyRepo();
    cleanups.push(local.cleanup);
    const before = await dg(local.dir, ["guide", "parallel"]);
    expect(before.out).toContain(`up to ${defaultConfig().work.parallel} at the same time`);
    await dg(local.dir, ["init"]);
    await dg(local.dir, ["config", "set", "work.parallel", "5"]);
    expect((await dg(local.dir, ["guide", "parallel"])).out).toContain("up to 5 at the same time");
    await dg(local.dir, ["config", "set", "work.parallel", "2", "--local"]);
    expect((await dg(local.dir, ["guide", "parallel"])).out).toContain("up to 2 at the same time");
  });

  it("--section は見出しの文言でも、補足を除いた名前でも、その節の本文だけを出す", async () => {
    const local = await createLocalOnlyRepo();
    cleanups.push(local.cleanup);
    const full = await dg(local.dir, ["guide", "work"]);
    const byHeading = await dg(local.dir, [
      "guide",
      "work",
      "--section",
      "Implement (up to a draft PR)",
    ]);
    const byName = await dg(local.dir, ["guide", "work", "--section", "Implement"]);
    expect(byHeading.code).toBe(0);
    expect(byName.out).toBe(byHeading.out);
    expect(byName.out.startsWith("## Implement (up to a draft PR)")).toBe(true);
    expect(byName.out).toContain("gh pr create --draft");
    // PR の向き先はチケットの base（TK-15）。guide はどのチケットにも同じ文なので、base の読み方と、記録のないチケットが使う
    // config の git.base_branch の値を書く（チケットの base そのものは dg brief の文が名指しする）
    expect(byName.out).toContain("gh pr create --draft --base <base>");
    expect(byName.out).toContain("config's `git.base_branch` (current setting: `main`)");
    expect(byName.out).not.toContain("Receive the implementation result");
    expect(full.out).toContain(byName.out);
  });

  it("--section の本文でも {{choices}} の差し替えと config の値の埋め込みが効く", async () => {
    const local = await createLocalOnlyRepo();
    cleanups.push(local.cleanup);
    const choices = await dg(local.dir, ["guide", "plan", "--section", "Asking with choices"]);
    expect(choices.out.startsWith("## Asking with choices")).toBe(true);
    expect(choices.out).not.toContain("{{");
    expect(choices.out).toContain("AskUserQuestion");
    const claim = await dg(local.dir, ["guide", "work", "--section", "Before and after claim"]);
    expect(claim.out).not.toContain("{{");
    // 初期化していない repo は既定値で埋める（config の既定値に合わせる）
    expect(claim.out).toContain(`current setting: \`${defaultConfig().lint.require_iteration}\``);
  });

  it("ない節は使い方の誤りとして終了コード 2 で、そのトピックの節の一覧を返す", async () => {
    const local = await createLocalOnlyRepo();
    cleanups.push(local.cleanup);
    const result = await dg(local.dir, ["guide", "work", "--section", "ない節"]);
    expect(result.code).toBe(2);
    expect(result.err).toContain("ない節");
    expect(result.err).toContain("Implement");
    expect(result.err).toContain("Before and after claim");
  });

  it("--json の data には topic・section（見出しの文言）・text が入り、節を指定しないと section は null", async () => {
    const local = await createLocalOnlyRepo();
    cleanups.push(local.cleanup);
    const withSection = await dg(local.dir, ["--json", "guide", "work", "--section", "Implement"]);
    expect(JSON.parse(withSection.out).data).toMatchObject({
      topic: "work",
      section: "Implement (up to a draft PR)",
      initialized: false,
    });
    expect(JSON.parse(withSection.out).data.text).toContain("gh pr create --draft");
    const whole = await dg(local.dir, ["--json", "guide", "work"]);
    expect(JSON.parse(whole.out).data).toMatchObject({ topic: "work", section: null });
  });

  it("--section を重ねると指定した順につなぎ、dg flow next の guide.command で guide.text と同じ本文を読み直せる", async () => {
    const local = await createLocalOnlyRepo();
    cleanups.push(local.cleanup);
    const both = await dg(local.dir, [
      "--json",
      "guide",
      "work",
      "--section",
      "Before and after claim",
      "--section",
      "Implement",
    ]);
    expect(JSON.parse(both.out).data).toMatchObject({
      section: "Before and after claim",
      sections: ["Before and after claim", "Implement (up to a draft PR)"],
    });
    const text: string = JSON.parse(both.out).data.text;
    expect(text.startsWith("## Before and after claim")).toBe(true);
    expect(text).toContain("\n\n## Implement (up to a draft PR)\n");

    expect((await dg(local.dir, ["init"])).code).toBe(0);
    await dg(local.dir, ["iteration", "create", "S1"]);
    await dg(local.dir, ["ticket", "create", "A"]);
    const flow = JSON.parse((await dg(local.dir, ["--json", "flow", "next", "s1"])).out).data;
    // 引用した節の名前（空白を含む）を 1 つの引数に戻す
    const args = [...(flow.guide.command as string).matchAll(/"([^"]*)"|(\S+)/g)].map(
      (m) => m[1] ?? m[2]!,
    );
    expect(args.slice(0, 2)).toEqual(["dg", "guide"]);
    expect((await dg(local.dir, args.slice(1))).out).toBe(flow.guide.text);
  });

  it("buildProgram 経由の dg guide は guide.notes の文書を題名の直後に差し込み、読めないものは warnings に載せて guide は出す", async () => {
    const local = await createLocalOnlyRepo();
    cleanups.push(local.cleanup);
    expect((await dg(local.dir, ["init"])).code).toBe(0);
    await writeFile(join(local.dir, "work-notes.md"), "CLI の判断の基準\n");
    expect((await dg(local.dir, ["config", "set", "guide.notes.work", "work-notes.md"])).code).toBe(
      0,
    );
    await dg(local.dir, ["config", "set", "guide.notes.plan", "missing.md"]);

    const out: string[] = [];
    const err: string[] = [];
    const program = buildProgram({
      cwd: local.dir,
      env: cliEnv(),
      streams: { out: (t) => out.push(t), err: (t) => err.push(t) },
    });
    await program.parseAsync(["--json", "guide", "work"], { from: "user" });
    const parsed = JSON.parse(out.join("\n"));
    expect(parsed.warnings).toEqual([]);
    expect(parsed.data.text.split("\n")[2]).toBe("CLI の判断の基準");

    const planOut: string[] = [];
    const planProgram = buildProgram({
      cwd: local.dir,
      env: cliEnv(),
      streams: { out: (t) => planOut.push(t), err: () => undefined },
    });
    await planProgram.parseAsync(["--json", "guide", "plan"], { from: "user" });
    const planParsed = JSON.parse(planOut.join("\n"));
    expect(planParsed.warnings[0]).toContain("guide.notes.plan");
    expect(planParsed.data.text.startsWith("# ")).toBe(true);
  });
});
