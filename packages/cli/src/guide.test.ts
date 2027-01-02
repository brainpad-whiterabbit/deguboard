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

// 本文の文言は上の snapshot が全文を固定する。下に置くのは snapshot では守れない検査だけにし、文言を確かめるだけの検査は足さない
// （文言を直すたびに snapshot と検査の両方を直すことになる）。snapshot で守れないのは次の 3 つ：
// - 禁止：snapshot は本文を意図して直したときに丸ごと書き直すので、その書き直しと一緒に入った禁止の語を止められない。
//   新しいトピックの snapshot は初めて書くときに何も確かめない
// - config・コードとの整合：snapshot は既定の config の 1 通りしか見ず、config やコードの値が変わると一緒に書き直される
// - 人の承認の約束：消えると agent が人に聞かずに進む。snapshot の書き直しの差分に紛れて消えないように、文を名指しで残す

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

/** 同梱の guide の本文（guide-*.md）をファイルのまま読む。トピックの一覧に載せ忘れたファイルも見る */
async function guideFiles(): Promise<Array<{ file: string; text: string }>> {
  const dir = new URL("../../core/src/guide/", import.meta.url);
  const files = (await readdir(dir)).filter((file) => /^guide-.+\.md$/.test(file));
  expect(files.length).toBeGreaterThan(0);
  return Promise.all(
    files.map(async (file) => ({ file, text: await readFile(new URL(file, dir), "utf8") })),
  );
}

describe("dg guide の禁止（snapshot の書き直しでは止められない語）", () => {
  it("すべてのトピックが読め、見出しで始まり、未知の項目を残さない", async () => {
    // 新しいトピックと、書き直した本文の差し込みの印の誤り（{{…}}）を止める
    for (const topic of GUIDE_TOPICS) {
      const raw = await readGuide(topic);
      expect(raw, topic).not.toContain("{{choices}}");
      expect(raw, topic).not.toContain("{{recommended_metrics}}");
      const text = fillPlaceholders(raw, defaultConfig());
      expect(text.startsWith("# "), topic).toBe(true);
      expect(text, topic).not.toMatch(/\{\{/);
    }
  });

  it("同梱の guide（guide-*.md の全部）は、このリポジトリの ADR 番号とパスを書かない（基準は中身を 1 文で書く）", async () => {
    // guide はほかのリポジトリにも配るので、このリポジトリの ADR・ファイルを指しても読み手は辿れない
    for (const { file, text } of await guideFiles()) {
      expect(text, file).not.toMatch(/ADR-\d{3}/);
      expect(text, file).not.toMatch(/packages\/|docs\//);
    }
  });

  it("guide は Workflow の値で決まる内容（操作ごとの既定値と、値ごとの場合分け）を書かず、承認の規則は overview の 1 か所だけに置く（t1145）", async () => {
    // 値の名前を挙げてよいのは、値の意味を 1 回だけ書く overview と、Workflow を人に説明する config だけ。
    // ask_unless_auto は --auto の意味そのものなので、--auto を説明する all にも出る
    const values = ["always_ask", "human_only", "anyone", "agent_only"];
    let rules = 0;
    for (const topic of GUIDE_TOPICS) {
      const guide = await readGuide(topic);
      const meta = JSON.stringify(await readGuideMeta(topic));
      rules += guide.split("**The approval rule**").length - 1;
      if (topic === "overview" || topic === "config") continue;
      for (const value of values) {
        expect(guide, `${topic}: ${value}`).not.toContain(`\`${value}\``);
        expect(meta, `${topic}: ${value}`).not.toContain(value);
      }
      if (topic !== "all") expect(guide + meta, topic).not.toContain("ask_unless_auto");
      // Workflow の項目（boundary・flow・governance・exceptions）の既定を書いた行を残さない
      for (const line of (guide + "\n" + meta).split("\n"))
        if (/Workflow|boundary|`flow\.|`governance|`exceptions/.test(line))
          expect(line, topic).not.toMatch(/by default|the defaults?\b|default values/);
      // 値によらず人の指示を求めていた前の決まり（Iteration を閉じる・再開する）は flow.release の値と食い違う
      for (const gone of [
        "closing is done only on a human's instruction",
        "Close only on a human's instruction",
        "Do this only on a human's instruction",
      ])
        expect(guide, `${topic}: ${gone}`).not.toContain(gone);
    }
    expect(await readGuide("overview")).not.toContain("With the default values");
    // ほかの guide は規則を書き写さず、overview を指す
    expect(rules).toBe(1);
  });

  it("どの guide も、なくした config の項目・モードを指さない（Skill の雛形は guide から作るので、Skill も指さない）", async () => {
    // auto.merge・auto.decisions・flow.skip は Workflow に移した。agent ごとのモデルの上書き（models.<agent>）は t1465 で、
    // ブランチ戦略のモードの long-lived・git-flow・env は t1427 で外した
    for (const topic of GUIDE_TOPICS) {
      const guide = await readGuide(topic);
      for (const gone of [
        "auto.merge",
        "auto.decisions",
        "flow.skip",
        "{{models.",
        "models.<agent>",
        "`long-lived`",
        "`git-flow`",
        "`env`",
        "config set retro",
      ])
        expect(guide, `${topic}: ${gone}`).not.toContain(gone);
    }
  });

  it("Run の開閉と見直しの回数は dg が持ち、review・run・plan などの guide は書かない（EX-3・RN-5）", async () => {
    // フックが Run を開き、回数は dg next が判定する。guide に書くと dg の振る舞いと食い違う
    const review = await readGuide("review");
    for (const word of ["--agent", "run start", "--no-run"])
      expect(review, word).not.toContain(word);
    expect(await readGuide("run")).not.toContain("--no-run");
    expect(await readGuide("plan")).not.toContain("run start <id> plan");
    for (const topic of ["plan", "work", "parallel", "all", "run", "review"])
      expect(await readGuide(topic), topic).not.toMatch(/step.*`plan`|\| `plan`/);
  });

  it("work・parallel は Iteration への追加と開始・worktree の作成を claim に任せ、親に打たせない", async () => {
    // claim が入れ先を選んで worktree を作る。親が打つと、claim の選び方と食い違う入れ先や worktree ができる
    for (const topic of ["work", "parallel"])
      for (const word of ["git worktree add", "iteration add <S>", "iteration start <S>"])
        expect(await readGuide(topic), `${topic}: ${word}`).not.toContain(word);
  });

  it("見るだけの手順（status・explain・plan・done）は書き込みと予約を持たない", async () => {
    // 見るだけの手順に書く呼び方や予約（--reserve）があると、別のセッションが進めている作業を奪う
    for (const topic of ["status", "plan", "done"])
      expect(await readGuide(topic), topic).not.toContain("--reserve");
    const status = await readGuide("status");
    for (const word of ["ticket update", "ticket move", "ticket check", "run start", "run finish"])
      expect(status, word).not.toContain(word);
    const explain = await readGuide("explain");
    for (const word of ["ticket update", "ticket move", "ticket check", "ticket create"])
      expect(explain, word).not.toContain(word);
  });

  it("手順の写しを持たない：discuss は反映のコマンドを、release は版上げの条件を、work・done は本文全体の書き戻しを書かない", async () => {
    // 反映は import・change に、版上げの条件は review に、受け入れ条件の更新は ticket check に任せる。写すと正本とずれる
    const discuss = await readGuide("discuss");
    for (const word of ["ticket import", "ticket create", "epic update", "iteration update"])
      expect(discuss, word).not.toContain(word);
    const release = await readGuide("release");
    expect(release).not.toContain("version numbers");
    expect(release).not.toContain("CHANGELOG and lock file");
    for (const topic of ["work", "done"])
      expect(await readGuide(topic), topic).not.toContain("--body");
  });

  it("parallel の上限は数字を書かない（config の work.parallel の今の値を埋める）", async () => {
    expect(await readGuide("parallel")).not.toMatch(/up to \d/);
  });
});

describe("dg guide と config・コードの整合", () => {
  it("Skill を持つトピックは対象の決め方・選択肢で聞く節・次の手順を持ち、本文に frontmatter を残さない", async () => {
    // Skill の雛形（frontmatter の description・argument-hint）と共通の節は、どのトピックにも要る。新しいトピックの snapshot は
    // 初めて書くときに何も確かめないので、ここで確かめる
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
      for (const heading of [
        "## Deciding the target",
        "## Asking with choices",
        "## Choosing the next step",
      ])
        expect(text, `${topic} ${heading}`).toContain(heading);
    }
  });

  it("次の手順の Skill は、Skill がなければ dg guide を読んで続けると案内する", async () => {
    // Skill を入れていない agent も次の手順に進めるように。新しいトピックの次の手順にも効かせる
    for (const topic of GUIDE_TOPICS) {
      const next = section(await readGuide(topic), "## Choosing the next step");
      for (const line of next.split("\n").filter((l) => l.includes("`/dg"))) {
        expect(line, topic).toContain("if a Skill is available");
        expect(line, topic).toContain("dg guide");
      }
    }
  });

  it("discuss・audit・all の frontmatter は、引数（--deep・--auto）と Skill の雛形に写る（t1474）", async () => {
    // frontmatter は snapshot に入らない（snapshot は本文だけ）。Skill の説明と引数の案内はここから作る
    const skills = await buildSkills();
    for (const { topic, sentence } of [
      { topic: "discuss", sentence: "With --deep, checks every viewpoint" },
      {
        topic: "audit",
        sentence: "With --deep (only when a human asks), reviews the whole repository",
      },
    ]) {
      const meta = await readGuideMeta(topic);
      expect(meta.description, topic).toContain(sentence);
      expect(meta["argument-hint"], topic).toContain("--deep");
      const frontmatter = skills.find((s) => s.name === `dg${topic}`)?.content.split("\n---\n")[0];
      expect(frontmatter, topic).toContain(sentence);
      expect(frontmatter, topic).toMatch(/argument-hint: .*--deep/);
    }
    expect(await readGuideMeta("all")).toMatchObject({
      "argument-hint": expect.stringContaining("--auto"),
      description: expect.stringContaining(
        "--auto goes ahead without asking where the board's Workflow value is ask_unless_auto",
      ),
    });
  });

  it("retro の観点の既定は config の既定（retro.perspectives）と揃い、候補の表は core の推薦の指標から作る（t939・t1286）", async () => {
    // 観点や推薦を config・core で変えても、guide の写しが古いまま残らないように
    const retro = await readGuide("retro");
    const perspectives = section(retro, "## Perspectives");
    const defaults = perspectives.split("\n").find((l) => l.includes("The defaults are eight"));
    expect(defaults).toBeDefined();
    for (const id of Object.keys(defaultConfig().retro.perspectives))
      expect(defaults, id).toContain(`\`${id}\``);
    expect(Object.keys(defaultConfig().retro.perspectives)).toHaveLength(8);
    // 後から足した既定の規模は、既定と同じ名前と問いで足す
    const scale = defaultConfig().retro.perspectives.scale;
    expect(perspectives).toContain(
      `retro perspective scale --name "${scale?.name}" --question "${scale?.question}"`,
    );
    // 表は推薦の指標の表そのもの（guide に写しを持たない）
    expect(section(retro, "## Proposing metrics")).toContain(recommendedRetroMetricsTable());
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

  it("work と inspect は lint.require_iteration の今の値を埋める（既定以外の値も）", async () => {
    // snapshot は既定の false しか見ない
    const work = await readGuide("work");
    const inspect = await readGuide("inspect");
    const required = { ...defaultConfig(), lint: { require_iteration: true } };
    const before = (text: string) => section(text, "## Before and after claim");
    expect(before(fillPlaceholders(work, defaultConfig()))).toContain("current setting: `false`");
    expect(before(fillPlaceholders(work, required))).toContain("current setting: `true`");
    expect(fillPlaceholders(inspect, defaultConfig())).toContain("Current setting: `false`");
    expect(fillPlaceholders(inspect, required)).toContain("Current setting: `true`");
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
});

describe("dg guide の人の承認の約束", () => {
  it("overview の承認の規則は、dg が返した形のまま走らせ、--approved-by human は人の承認か指示のときだけ渡し、拒否の応答に従うと書き、ほかの guide は the approval rule of で overview を指す（t1474）", async () => {
    // 規則の見出しが 1 か所だけにあることは上の検査が見る。ここは規則の中身と、ほかの guide からの参照を見る
    const rule = section(
      await readGuide("overview"),
      "## Operations that may be limited to humans",
    );
    for (const word of [
      "**A command that dg gave is run as given.**",
      "An entry that carries `--approved-by human` is run only after a human approved or instructed it",
      "**A human's instruction or approval is passed with `--approved-by human`**",
      "Never pass `--approved-by` when no human approved or instructed it",
      "read what applies before you run it**: `dg --json --actor agent workflow show`",
      "**A refusal says what to do.**",
      "`TRANSITION_REJECTED`",
    ])
      expect(rule, word).toContain(word);
    // 参照はどれも overview（か、その規則の節）を指す。参照先を変えたり別の guide を指したりすると、規則が読まれない
    for (const topic of GUIDE_TOPICS.filter((t) => t !== "overview")) {
      const guide = await readGuide(topic);
      for (const [ref] of guide.matchAll(/the approval rule of [^:.;)]*/g))
        expect(ref, topic).toMatch(
          /^the approval rule of (the "Operations that may be limited to humans" section of )?`dg guide overview`/,
        );
    }
    for (const topic of [
      "work",
      "plan",
      "assign",
      "import",
      "change",
      "release",
      "inspect",
      "audit",
      "retro",
    ])
      expect(await readGuide(topic), topic).toContain("the approval rule of");
  });

  it("release は、リリースの PR のマージと公開のそれぞれの前に承認を得ると書く（t1474）", async () => {
    const steps = section(await readGuide("release"), "## Release steps");
    expect(step(steps, 3)).toContain(
      "**Get approval before doing**: merging the release PR, and publishing operations (pushing a tag, publishing to a destination). Ask before each one.",
    );
    expect((await readGuideMeta("release")).description).toContain(
      "Asks for approval before merging the release PR and publishing",
    );
  });

  it("release は、wait_merge が承認の引数のない形を返しても、リリースの PR のマージ（review.mode: local も）は先に人に聞くと書き、overview の承認の規則 1 と work はそこを指す（t1488）", async () => {
    // dg next はリリースのチケットを区別しないので、規則 1 のとおりに commands を実行すると、聞かずにマージしてしまう
    const approval = step(section(await readGuide("release"), "## Release steps"), 3)
      .split("\n")
      .find((line) => line.includes("**Get approval before doing**"));
    for (const word of [
      "ask first also when `wait_merge` of `dg next` gives a command with no approval flag",
      "gives a command with no approval flag (`dg merge <id>`) and says not to ask",
      "this bullet comes before rule 1 of the approval rule of `dg guide overview`",
    ])
      expect(approval, word).toContain(word);
    const pointer = '"Get approval before doing" in `dg guide release`';
    const rule = (await readGuide("overview"))
      .split("\n")
      .find((line) => line.includes("**A command that dg gave is run as given.**"));
    expect(rule).toContain(
      `The one exception is the merge of a release PR, which follows ${pointer}`,
    );
    expect(section(await readGuide("work"), "## Merging after approval")).toContain(
      `follows ${pointer} instead, whatever form \`commands\` give`,
    );
  });

  it("work・all・done は、人がマージを承認したときだけ承認者を渡してマージし、断られたらマージせずに待つと書く。--auto で聞かずにマージするときは承認者を渡さず --auto を渡し、approval.auto_ok のときだけにする（t883）", async () => {
    const merging = section(await readGuide("work"), "## Merging after approval");
    for (const word of [
      "only after a human approves",
      "merge <id> --auto",
      "merge <id> --approved-by human",
      "When the human declines, or does not answer, do not merge",
      "Never pass `--approved-by` for a merge that no human approved",
    ])
      expect(merging, word).toContain(word);
    const all = await readGuide("all");
    expect(all).toContain("merge it only when approved");
    expect(all).toContain("When declined, do not merge");
    const auto = section(all, "## Going ahead without asking with `--auto`");
    for (const word of ["Do not pass `--approved-by`", "approval.auto_ok", "merge <id> --auto"])
      expect(auto, word).toContain(word);
    const done = await readGuide("done");
    expect(done).toContain(
      "only when approved, run `dg --json --actor agent merge <id> --approved-by human`",
    );
    expect(done).toContain("When declined, do not merge");
  });

  it("work・parallel・all は、マージの承認を知らせる時期・承認の要らないマージの時期を、食い違わずに書く（t1482）", async () => {
    // どちらかが消えるか食い違うと、マージできる PR がほかのチケットの終わりまで待つ
    const work = section(await readGuide("work"), "## Merging after approval");
    const parallel = section(await readGuide("parallel"), "## Advancing in parallel");
    const all = await readGuide("all");
    const between = section(all, "## Between stages");
    const auto = section(all, "## Going ahead without asking with `--auto`");
    const expectAll = (text: string, where: string, words: string[]) => {
      for (const word of words) expect(text, `${where}: ${word}`).toContain(word);
    };
    // 知らせる時期：wait_merge ですぐ文章で知らせ、答えを待たない。選択肢で聞くのは残りがなくなったときだけ
    expectAll(work, "work", [
      "As soon as `next` returns `wait_merge`, tell the human in plain text",
      "without waiting for the answer. When the human approves, merge it at once",
      "Ask with choices only when nothing is left to start or wait for",
    ]);
    expectAll(parallel, "parallel", [
      "tell the human in plain text right away",
      "without waiting for the answer. When the human approves, merge it at once",
      '**When nothing is left to start or wait for** (defined in the "Merging after approval" section of `dg guide work`): only now ask with choices',
    ]);
    expectAll(between, "all", [
      "tell a human in plain text as soon as `next` returns `wait_merge`",
      "without waiting for the answer, and merge it only when approved, at once",
      "Ask with choices only when nothing is left to start or wait for",
    ]);
    // 承認の要らないマージの時期：ほかのチケットの終わりを待たない
    expectAll(work, "work", [
      "merge the PR as soon as `next` returns `wait_merge`, with `dg --json --actor agent merge <id>`. Do not wait for other tickets to finish",
    ]);
    expectAll(parallel, "parallel", [
      "merge a PR that meets the quality gate as soon as `next` returns `wait_merge`. Do not wait for other tickets to finish",
    ]);
    expectAll(auto, "all", [
      "Merge it as soon as `next` returns `wait_merge`, and do not wait for other tickets to finish",
    ]);
    // 「承認が必要なとき」にマージが入るかを迷わせる前の文を戻さない
    for (const topic of ["work", "parallel", "all"])
      expect(await readGuide(topic), topic).not.toContain("only when approval is needed");
  });

  it("work は、Plan のないチケットの wait_merge も、承認の要るマージだけを選択肢で聞き、要らないマージはすぐすると書く（t1487）", async () => {
    const work = await readGuide("work");
    expect(section(work, "## Flow")).toContain(
      "A `wait_merge` whose merge needs no approval is still merged at once, without asking. For a `wait_merge` whose merge needs approval, and for `wait_human`, `wait_deps`, and `wait_session`, go to",
    );
    const next = section(work, "## Choosing the next step");
    expect(next).toContain(
      "Merge at once a PR whose merge needs no approval, with or without a Plan",
    );
    expect(next).toContain("wait for a merge that needs approval, and meet the quality gate");
    // Plan がなければ何でも選択肢で聞く、と読める前の文を戻さない
    expect(work).not.toContain("goes straight to the choices");
  });

  it("「始めるものも待つものもない」の定義は work の 1 か所だけにあり、親が進められる手の残るチケットがないことを含み、ほかはそこを指す（t1487）", async () => {
    const work = await readGuide("work");
    const definition = section(work, "## Merging after approval")
      .split("\n")
      .find((line) => line.startsWith("- **When nothing is left to start or wait for**"));
    for (const word of [
      "`ready` of `plan show` is empty",
      "no subagent is running",
      "no ticket has a step left that the parent can advance without a human's answer",
      "a `merge_base` or `ready` step of `next`",
      "a `dg ready` that is still running",
      "a merge that needs no approval or is already approved",
    ])
      expect(definition, word).toContain(word);
    // 定義の条件を書き写すと、片方だけが古くなる
    const all = await readGuide("all");
    const parallel = await readGuide("parallel");
    const texts = [work, parallel, all].join("\n");
    expect(texts.match(/no subagent is running/g)).toHaveLength(1);
    expect(section(work, "## Choosing the next step")).toContain(
      'only when nothing is left to start or wait for, as "Merging after approval" defines it',
    );
    expect(parallel).toContain(
      '(defined in the "Merging after approval" section of `dg guide work`)',
    );
    expect(section(all, "## Between stages")).toContain(
      "defines when nothing is left to start or wait for",
    );
  });

  it("work・parallel・all は、マージを承認が要らないものと要るものに approval の項目で分け、--auto は approval.auto_ok が true のときだけ付け、Workflow の値を書き写さない（t1487）", async () => {
    const work = section(await readGuide("work"), "## Merging after approval");
    const parallel = section(await readGuide("parallel"), "## Advancing in parallel");
    const all = await readGuide("all");
    const between = section(all, "## Between stages");
    for (const [name, text] of Object.entries({ work, parallel, between })) {
      expect(text, name).toMatch(/needs no approval/);
      expect(text, name).toMatch(/`approval\.required`[^.]* is false/);
      expect(text, name).toMatch(/`approval\.required` is true/);
      expect(text, name).toMatch(/only when `approval\.auto_ok` is true/);
      // 値ごとの場合分けは dg workflow show と dg flow next に任せる
      for (const value of ["ask_unless_auto", "always_ask", "human_only", "anyone", "agent_only"])
        expect(text, `${name}: ${value}`).not.toContain(value);
    }
    // 承認の要らないマージは --auto で始めた流れに限らない
    expect(between).toContain("whether or not the flow was started with `--auto`");
    expect(section(all, "## Going ahead without asking with `--auto`")).toContain(
      "When `approval.required` and `approval.auto_ok` are both false, the merge needs no approval and `--auto` would be refused: merge in the same way without `--auto`",
    );
  });

  it("work は、wait_merge の commands が値に合う形（承認の引数なし・--approved-by human・人に頼む文）を返すと書き、人だけがマージできるボードではエージェントに打たせない（t1488）", async () => {
    const work = section(await readGuide("work"), "## Merging after approval");
    expect(work).toContain(
      "`commands` of `wait_merge` give the merge in the form that fits: with no approval flag, with `--approved-by human`, or, where only a human can merge, as a sentence asking a human to run it",
    );
    expect(work).toContain("Where only a human can merge, do not run it, even after an approval");
    // dg next がいつも承認の要る形を返していたときの、引数を外させる文を戻さない
    expect(work).not.toContain("Leave out the `--approved-by human`");
  });

  it("done・review は、マージを聞くのは承認の要るときだけと書き、要否と手順は work の節を指す（review.mode: local も同じ。t1487）", async () => {
    // wait_merge にはほかの段階からも届く。ここだけ「いつも聞く」「--auto のときだけ聞かない」に戻ると、指す先の work と逆になる
    const pointer = '"Merging after approval" section of `dg guide work`';
    const waiting = step(section(await readGuide("done"), "## Steps"), 2)
      .split("\n")
      .find((line) => line.includes("`wait_merge`"));
    for (const word of [
      pointer,
      "When it needs no approval, merge it at once without asking",
      "When it needs approval, ask a human whether to merge it, and only when approved",
      "the work branch waits for its merge instead, and the same applies to it",
    ])
      expect(waiting, word).toContain(word);
    expect(waiting).not.toContain("do not merge it on your own");

    const review = await readGuide("review");
    const intro = review.split("\n## ")[0];
    expect(intro).toContain("after a human's approval when the merge needs one");
    expect(intro).toContain(pointer);
    expect(intro).not.toContain("without asking under `--auto`");
    const local = section(review, "## Quality gate")
      .split("\n")
      .find((line) => line.includes("When `review.mode` is `local`"));
    expect(local).toContain(
      `in the form that fits whether the merge needs approval on this board (the ${pointer})`,
    );
  });

  it("エージェントの claim は dg next の commands が返す形のまま行い、承認がなければ人に聞き、--approved-by human は人の指示か承認があるときだけ渡す（ST-2・t1051）", async () => {
    const work = await readGuide("work");
    const before = section(work, "## Before and after claim");
    for (const word of [
      "run the claim as `commands` of `next` gives it",
      "ask a human before you claim",
    ])
      expect(before, word).toContain(word);
    expect(section(work, "## Work that needs no PR")).toContain(
      "pass `--approved-by human` when a human instructed or approved",
    );
  });

  it("plan は人の承認で --approved-by human、--auto の流れでだけ --auto で approve する", async () => {
    const plan = await readGuide("plan");
    expect(plan).toContain("plan approve <p> --approved-by human");
    expect(plan).toContain("plan approve <p> --auto");
  });

  it("品質ゲートの段を low に下げるのは人だけ（Core の固定）と review が書く", async () => {
    const gate = section(await readGuide("review"), "## Quality gate");
    expect(gate).toContain("Only a human can lower it");
    expect(gate).toContain("is set to `low` only by a human");
  });

  it("config・retro・discuss は、人の承認を得るまで書かない", async () => {
    const config = await readGuide("config");
    expect(config.split("\n## ")[0]).toContain("only after a human approves its before → after");
    const changing = section(config, "## Changing");
    expect(step(changing, 3)).toContain("Write nothing until approval is obtained");
    expect(changing.indexOf("**Approval**")).toBeLessThan(changing.indexOf("**Write**"));
    const steps = section(await readGuide("retro"), "## Retrospective steps");
    for (const n of [3, 7])
      expect(step(steps, n), `${n}`).toContain("Write nothing until approval is obtained");
    expect(step(section(await readGuide("discuss"), "## Steps"), 4)).toContain(
      "Do not reflect without approval",
    );
  });
});

describe("dg guide コマンド", () => {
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

  it("ないフォルダを -C に渡すと、既定値の手順とともにフォルダがないという警告を返す。リポジトリの外と init の前は警告しない（t1599）", async () => {
    const outside = await mkdtemp(join(tmpdir(), "dg-guide-outside-"));
    cleanups.push(() => rm(outside, { recursive: true, force: true }));
    const local = await createLocalOnlyRepo();
    cleanups.push(local.cleanup);
    const inside = await dg(outside, ["--json", "guide", "audit"]);
    const missing = await dg(outside, ["-C", "missing", "--json", "guide", "audit"]);
    expect(missing.code).toBe(0);
    expect(JSON.parse(missing.out)).toMatchObject({
      data: JSON.parse(inside.out).data,
      warnings: [
        expect.stringContaining(`The directory ${join(outside, "missing")} does not exist. `),
      ],
    });
    expect(JSON.parse(inside.out).warnings).toEqual([]);
    const before = await dg(local.dir, ["--json", "guide", "audit"]);
    expect(JSON.parse(before.out).warnings).toEqual([]);
    // --json なしでは、手順を標準出力に、警告を標準エラーに出す
    const human = await dg(outside, ["-C", "missing", "guide", "audit"]);
    expect(human.out).toBe(JSON.parse(inside.out).data.text);
    expect(human.err).toContain("does not exist");
  });

  it("parallel の上限は config の work.parallel の今の値（個人の上書きを含む）を埋める", async () => {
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
