import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  createFixtureFrom,
  git,
  type Fixture,
  type Layout,
} from "../../test/helpers/git-fixture.js";
import { checkpoint } from "../commands/checkpoint.js";
import { openContext } from "../commands/context.js";
import { runCommand, type CommandContext } from "../commands/define.js";
import { iterationCreate } from "../commands/iteration.js";
import { planApprove, planClose, planCreate } from "../commands/plan.js";
import { configSet } from "../commands/config.js";
import { init } from "../commands/setup.js";
import { sync } from "../commands/sync.js";
import { ticketCreate, ticketUpdate } from "../commands/ticket.js";
import { attributesFile, mergeBase, mergeDocuments, mergeDriverCommandLine } from "./merge.js";
import { checkOutside, recordBaseline } from "./outside.js";
import { CONFLICT_REMEDY, unresolvableRemedy, withWrite } from "./write.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((c) => c()));
});

/** twoClones の準備（init・t1 の作成と sync・clone B の init）を済ませた雛形から写す */
async function fixture(): Promise<Fixture> {
  const f = await createFixtureFrom("two-clones", prepareTwoClones);
  cleanups.push(f.cleanup);
  return f;
}

/** ビルドせずに src の runMergeDriver を呼ぶドライバ（test/helpers/merge-driver.mjs） */
const DRIVER = [
  process.execPath,
  "--no-warnings",
  "--experimental-transform-types",
  fileURLToPath(new URL("../../test/helpers/merge-driver.mjs", import.meta.url)),
];

function doc(fields: Record<string, string>, body = "## 概要\n\n本文\n"): string {
  const yaml = Object.entries(fields)
    .map(([k, v]) => `${k}: ${v}`)
    .join("\n");
  return `---\n${yaml}\n---\n${body}`;
}

const BASE = {
  id: "t1",
  title: "ログイン",
  priority: "medium",
  updated_at: "2026-11-01T00:00:00Z",
};

describe("frontmatter の 3-way マージ", () => {
  it("片側だけ変えたフィールドはその値を採り、updated_at は両側が変えても新しい方を採る", async () => {
    const r = await mergeDocuments(
      doc(BASE),
      doc({ ...BASE, priority: "high", updated_at: "2026-11-01T00:00:05Z" }),
      doc({ ...BASE, title: "ログイン画面", updated_at: "2026-11-01T00:00:09Z" }),
    );
    expect(r).toEqual({
      ok: true,
      text: doc({
        ...BASE,
        title: "ログイン画面",
        priority: "high",
        updated_at: "2026-11-01T00:00:09Z",
      }),
      resolved: [],
    });
  });

  it("片側が足したフィールドと消したフィールドを反映し、frontmatter が ours のままならそのバイト列を保つ", async () => {
    const base = doc({ ...BASE, labels: "[web]" });
    const added = await mergeDocuments(base, base, doc({ ...BASE, labels: "[web]", epic: "e1" }));
    expect(added).toEqual({
      ok: true,
      text: doc({ ...BASE, labels: "[web]", epic: "e1" }),
      resolved: [],
    });
    const removed = await mergeDocuments(base, base, doc(BASE));
    expect(removed).toEqual({ ok: true, text: doc(BASE), resolved: [] });
    const ours = "---\nid: t1 # コメント\n---\n本文\n";
    expect(
      await mergeDocuments("---\nid: t1\n---\n本文\n", ours, "---\nid: t1\n---\n本文\n"),
    ).toEqual({ ok: true, text: ours, resolved: [] });
  });

  it("両側が同じフィールドを違う値に変えたら、そのフィールドを競合として返す", async () => {
    const r = await mergeDocuments(
      doc(BASE),
      doc({ ...BASE, priority: "high" }),
      doc({ ...BASE, priority: "low" }),
    );
    expect(r).toEqual({
      ok: false,
      conflicts: ["priority"],
      details: [{ field: "priority", base: "medium", ours: "high", theirs: "low" }],
    });
  });

  it("本文は別々の行の変更なら両方を残し、同じ行の変更なら競合にする", async () => {
    const body = "## 概要\n\n一\n二\n三\n四\n五\n";
    const merged = await mergeDocuments(
      doc(BASE, body),
      doc(BASE, body.replace("一", "いち")),
      doc(BASE, body.replace("五", "ご")),
    );
    expect(merged).toEqual({
      ok: true,
      text: doc(BASE, body.replace("一", "いち").replace("五", "ご")),
      resolved: [],
    });
    const clash = await mergeDocuments(
      doc(BASE, body),
      doc(BASE, body.replace("三", "さん")),
      doc(BASE, body.replace("三", "サン")),
    );
    // ぶつかった行の塊だけを返し、ぶつからなかった行（一・二・四・五）は返さない
    expect(clash).toEqual({
      ok: false,
      conflicts: ["body"],
      details: [{ field: "body", base: "三", ours: "さん", theirs: "サン" }],
    });
  });

  it("frontmatter がない・base が空（add/add）なら undefined を返して行単位のマージに任せる", async () => {
    expect(await mergeDocuments("", doc(BASE), doc({ ...BASE, title: "別" }))).toBeUndefined();
    expect(await mergeDocuments("a\n", "b\n", "c\n")).toBeUndefined();
  });

  it("frontmatter のない YAML は、両側が別のフィールドを変えたらフィールド単位で解き、書式とコメントを保つ", async () => {
    const base = [
      "# Plan のコメント",
      "id: p1",
      "tickets:",
      "  - t1 # 先に進める",
      "  - t2",
      'approved_by: ""',
      "updated_at: 2026-11-01T00:00:00Z",
      "",
    ].join("\n");
    const ours = base
      .replace('approved_by: ""', "approved_by: eiki")
      .replace("00:00:00Z", "00:00:05Z");
    const theirs = `${base.replace("00:00:00Z", "00:00:09Z")}closed_at: 2026-11-01T00:00:09Z\n`;
    const merged = await mergeDocuments(base, ours, theirs);
    expect(merged).toEqual({
      ok: true,
      text: `${ours.replace("00:00:05Z", "00:00:09Z")}closed_at: 2026-11-01T00:00:09Z\n`,
      resolved: [],
    });
    // 片側だけの変更なら、その側の YAML を 1 バイトも変えずに返す
    expect(await mergeDocuments(base, ours, base)).toEqual({ ok: true, text: ours, resolved: [] });
  });

  it("frontmatter のない YAML でも、両側が同じフィールドを違う値に変えたら競合として返し、形の揃わない 3 つは行単位に任せる", async () => {
    const base = "id: p1\napproved_by: null\n";
    const r = await mergeDocuments(
      base,
      "id: p1\napproved_by: eiki\n",
      "id: p1\napproved_by: agent\n",
    );
    expect(r).toEqual({
      ok: false,
      conflicts: ["approved_by"],
      details: [{ field: "approved_by", base: null, ours: "eiki", theirs: "agent" }],
    });
    expect(await mergeDocuments(base, doc({ id: "p1" }), base)).toBeUndefined();
  });

  it("Iteration の checkpoints は、両側が別の記録を足したら要素の和集合にして古い順に並べ、同じ記録（name・at・by）は 1 件にまとめる。採る側を渡しても片側を捨てない（t1053）", async () => {
    const record = (name: string, at: string, by = "eiki") => [
      `  - name: ${name}`,
      `    at: ${at}`,
      `    by: ${by}`,
    ];
    const iteration = (updatedAt: string, ...records: string[][]) =>
      [
        "id: s1",
        "name: S1",
        `updated_at: ${updatedAt}`,
        ...(records.length > 0 ? ["checkpoints:", ...records.flat()] : []),
        "",
      ].join("\n");
    const assign = record("assign", "2026-11-01T00:00:01Z");
    const inspect = record("inspect", "2026-11-01T00:00:05Z", "eiki/agent");
    const audit = record("audit", "2026-11-01T00:00:03Z");
    const base = iteration("2026-11-01T00:00:01Z", assign);
    const ours = iteration("2026-11-01T00:00:05Z", assign, inspect);
    const theirs = iteration("2026-11-01T00:00:03Z", assign, audit);
    // 分岐点の記録（assign）は 1 件のまま、両側の記録が at の古い順に並ぶ
    const merged = iteration("2026-11-01T00:00:05Z", assign, audit, inspect);
    expect(await mergeDocuments(base, ours, theirs)).toEqual({
      ok: true,
      text: merged,
      resolved: [],
    });
    // 逆の向き（もう片方の clone が解く）でも同じ結果になる
    expect(await mergeDocuments(base, theirs, ours)).toEqual({
      ok: true,
      text: merged,
      resolved: [],
    });
    // 人が側を選んでも（dg sync --resolve）、関所の記録は選ばせずに両方を残す
    for (const prefer of ["ours", "theirs"] as const)
      expect(await mergeDocuments(base, ours, theirs, prefer)).toEqual({
        ok: true,
        text: merged,
        resolved: [],
      });
    // 両側が同じ記録を足し（同じコミットを 2 つの経路で取り込んだ）、片側がもう 1 件足しても、同じ記録は 1 件
    expect(
      await mergeDocuments(
        base,
        iteration("2026-11-01T00:00:05Z", assign, audit, inspect),
        iteration("2026-11-01T00:00:03Z", assign, audit),
      ),
    ).toEqual({ ok: true, text: merged, resolved: [] });
    // 分岐点に checkpoints がなく、両側が初めての記録を足したときも両方を残す
    expect(
      await mergeDocuments(
        iteration("2026-11-01T00:00:00Z"),
        iteration("2026-11-01T00:00:05Z", inspect),
        iteration("2026-11-01T00:00:03Z", audit),
      ),
    ).toEqual({ ok: true, text: iteration("2026-11-01T00:00:05Z", audit, inspect), resolved: [] });
    // 配列でない値に変えた側があれば、和集合にせず競合のまま返す
    expect(
      await mergeDocuments(
        base,
        ours,
        base.replace(/checkpoints:[\s\S]*$/, "checkpoints: 壊れた値\n"),
      ),
    ).toMatchObject({ ok: false, conflicts: ["checkpoints"] });
  });

  it("採る側を渡すと、競合したフィールドと本文のぶつかった行だけその側を採り、採った値と捨てた値を返す", async () => {
    const body = "## 概要\n\n一\n二\n三\n四\n五\n";
    const base = doc(BASE, body);
    const ours = doc({ ...BASE, title: "ours の題", priority: "high" }, body.replace("三", "さん"));
    const theirs = doc(
      { ...BASE, title: "theirs の題", epic: "e1" },
      body.replace("三", "サン").replace("五", "ご"),
    );
    // prefer がなければ今までどおり競合
    expect(await mergeDocuments(base, ours, theirs)).toMatchObject({
      ok: false,
      conflicts: ["title", "body"],
    });
    const byOurs = await mergeDocuments(base, ours, theirs, "ours");
    expect(byOurs).toEqual({
      ok: true,
      text: doc(
        { ...BASE, title: "ours の題", priority: "high", epic: "e1" },
        body.replace("三", "さん").replace("五", "ご"),
      ),
      resolved: [
        { field: "title", taken: "ours の題", discarded: "theirs の題" },
        {
          field: "body",
          taken: body.replace("三", "さん"),
          discarded: body.replace("三", "サン").replace("五", "ご"),
        },
      ],
    });
    const byTheirs = await mergeDocuments(base, ours, theirs, "theirs");
    expect(byTheirs).toMatchObject({
      ok: true,
      text: doc(
        { ...BASE, title: "theirs の題", priority: "high", epic: "e1" },
        body.replace("三", "サン").replace("五", "ご"),
      ),
      resolved: [
        { field: "title", taken: "theirs の題", discarded: "ours の題" },
        { field: "body" },
      ],
    });
    // add/add（base が空）は採る側があっても行単位に任せる（仮番号の衝突を 1 つのチケットにまとめない）
    expect(await mergeDocuments("", ours, theirs, "ours")).toBeUndefined();
  });

  it("両側の status が同じで、ずれたのが状態と一緒に書く時刻だけなら、早い方を採って競合にせず auto として返す（SY-4）", async () => {
    // 同じ状態に着いた時刻は同じ遷移の記録なので、先に着いた側（早い方）を採る。どちらの順で渡しても同じ結果
    const base = doc({ ...BASE, status: "doing" });
    const late = doc({ ...BASE, status: "done", closed_at: "2026-11-01T00:00:09Z" });
    const early = doc({ ...BASE, status: "done", closed_at: "2026-11-01T00:00:05Z" });
    const closed = {
      field: "closed_at",
      taken: "2026-11-01T00:00:05Z",
      discarded: "2026-11-01T00:00:09Z",
      auto: true,
    };
    expect(await mergeDocuments(base, late, early)).toEqual({
      ok: true,
      text: early,
      resolved: [closed],
    });
    expect(await mergeDocuments(base, early, late)).toEqual({
      ok: true,
      text: early,
      resolved: [closed],
    });
    // 始めた時刻（started_at）も同じ規則
    const startedBase = doc({ ...BASE, status: "doing" });
    const startedLate = doc({ ...BASE, status: "doing", started_at: "2026-11-01T00:00:09Z" });
    const startedEarly = doc({ ...BASE, status: "doing", started_at: "2026-11-01T00:00:05Z" });
    expect(await mergeDocuments(startedBase, startedLate, startedEarly)).toEqual({
      ok: true,
      text: startedEarly,
      resolved: [{ ...closed, field: "started_at" }],
    });
  });

  it("status が違うとき、またはほかのフィールドや本文もぶつかるときは、時刻があっても競合のまま返す", async () => {
    const base = doc({ ...BASE, status: "todo" });
    // status が違う
    const done = doc({ ...BASE, status: "done", closed_at: "2026-11-01T00:00:09Z" });
    const doing = doc({ ...BASE, status: "doing", closed_at: "2026-11-01T00:00:05Z" });
    expect(await mergeDocuments(base, done, doing)).toMatchObject({
      ok: false,
      conflicts: ["status", "closed_at"],
    });
    // 同じ status でも、ほかのフィールドがぶつかる
    const baseDone = doc({ ...BASE, status: "done" });
    const titled = (title: string, at: string) =>
      doc({ ...BASE, title, status: "done", closed_at: at });
    expect(
      await mergeDocuments(
        baseDone,
        titled("A の題", "2026-11-01T00:00:09Z"),
        titled("B の題", "2026-11-01T00:00:05Z"),
      ),
    ).toMatchObject({ ok: false, conflicts: ["title", "closed_at"] });
    // 同じ status で時刻がずれ、本文の同じ行もぶつかる
    const bodyBase = doc({ ...BASE, status: "done" }, "## 概要\n\nZ\n");
    expect(
      await mergeDocuments(
        bodyBase,
        doc({ ...BASE, status: "done", closed_at: "2026-11-01T00:00:09Z" }, "## 概要\n\nX\n"),
        doc({ ...BASE, status: "done", closed_at: "2026-11-01T00:00:05Z" }, "## 概要\n\nY\n"),
      ),
    ).toMatchObject({ ok: false, conflicts: ["closed_at", "body"] });
  });

  it("承認の時刻（approved_at）も同じ status の規則で早い方を採り、auto として返す", async () => {
    // Plan の形（status のない素の YAML）は、次のテストで確かめる
    const base = doc({ ...BASE, status: "todo" });
    const late = doc({ ...BASE, status: "todo", approved_at: "2026-11-01T00:00:09Z" });
    const early = doc({ ...BASE, status: "todo", approved_at: "2026-11-01T00:00:05Z" });
    const approved = {
      field: "approved_at",
      taken: "2026-11-01T00:00:05Z",
      discarded: "2026-11-01T00:00:09Z",
      auto: true,
    };
    expect(await mergeDocuments(base, late, early)).toEqual({
      ok: true,
      text: early,
      resolved: [approved],
    });
    expect(await mergeDocuments(base, early, late)).toEqual({
      ok: true,
      text: early,
      resolved: [approved],
    });
  });

  /** Plan のファイルの形（status のない素の YAML）。値が undefined のフィールドは書かない */
  function plan(fields: Record<string, string | undefined>): string {
    const all: Record<string, string | undefined> = {
      pending_approval: "true",
      updated_at: "2026-11-01T00:00:00Z",
      ...fields,
    };
    const rest = Object.entries(all)
      .filter(([, v]) => v !== undefined)
      .map(([k, v]) => `${k}: ${v}\n`)
      .join("");
    return `id: p1\ntickets:\n  - t1\n${rest}`;
  }

  it("Plan の両側が承認した・閉じた時刻を持ち、その値だけが違うなら、status がなくても早い方を採って auto として返す（SY-4）", async () => {
    const approvedBy = { pending_approval: "false", approved_by: "eiki" };
    const time = (field: string) => ({
      field,
      taken: "2026-11-01T00:00:05Z",
      discarded: "2026-11-01T00:00:09Z",
      auto: true,
    });
    // 両側が承認した
    const base = plan({});
    const lateApproved = plan({ ...approvedBy, approved_at: "2026-11-01T00:00:09Z" });
    const earlyApproved = plan({ ...approvedBy, approved_at: "2026-11-01T00:00:05Z" });
    for (const [ours, theirs] of [
      [lateApproved, earlyApproved],
      [earlyApproved, lateApproved],
    ] as const) {
      expect(await mergeDocuments(base, ours, theirs)).toEqual({
        ok: true,
        text: earlyApproved,
        resolved: [time("approved_at")],
      });
    }
    // 両側が閉じた。片側だけが変えたフィールド（承認）はその側の値を採り、updated_at は新しい方を採る
    const lateClosed = plan({
      ...approvedBy,
      approved_at: "2026-11-01T00:00:01Z",
      updated_at: "2026-11-01T00:00:09Z",
      closed_at: "2026-11-01T00:00:09Z",
    });
    const earlyClosed = plan({
      updated_at: "2026-11-01T00:00:05Z",
      closed_at: "2026-11-01T00:00:05Z",
    });
    expect(await mergeDocuments(base, lateClosed, earlyClosed)).toEqual({
      ok: true,
      text: plan({
        ...approvedBy,
        approved_at: "2026-11-01T00:00:01Z",
        updated_at: "2026-11-01T00:00:09Z",
        closed_at: "2026-11-01T00:00:05Z",
      }),
      resolved: [time("closed_at")],
    });
    // 両側が承認して閉じ、どちらの時刻もずれた
    expect(
      await mergeDocuments(
        base,
        plan({
          ...approvedBy,
          approved_at: "2026-11-01T00:00:09Z",
          closed_at: "2026-11-01T00:00:05Z",
        }),
        plan({
          ...approvedBy,
          approved_at: "2026-11-01T00:00:05Z",
          closed_at: "2026-11-01T00:00:09Z",
        }),
      ),
    ).toMatchObject({ ok: true, resolved: [time("approved_at"), time("closed_at")] });
  });

  it("Plan でも、片側だけに時刻があるとき、時刻が読めないとき、ほかのフィールドもぶつかるときは競合のまま返す", async () => {
    const closed = plan({ closed_at: "2026-11-01T00:00:05Z" });
    // 片側は閉じた時刻を変え、もう片側は消した（片側だけに時刻がある）
    expect(
      await mergeDocuments(closed, plan({ closed_at: "2026-11-01T00:00:09Z" }), plan({})),
    ).toMatchObject({ ok: false, conflicts: ["closed_at"] });
    expect(
      await mergeDocuments(closed, plan({}), plan({ closed_at: "2026-11-01T00:00:09Z" })),
    ).toMatchObject({ ok: false, conflicts: ["closed_at"] });
    // 読めない時刻
    const base = plan({});
    expect(
      await mergeDocuments(
        base,
        plan({ closed_at: "いつか" }),
        plan({ closed_at: "2026-11-01T00:00:05Z" }),
      ),
    ).toMatchObject({ ok: false, conflicts: ["closed_at"] });
    expect(
      await mergeDocuments(base, plan({ approved_at: "いつか" }), plan({ approved_at: "明日" })),
    ).toMatchObject({ ok: false, conflicts: ["approved_at"] });
    // 時刻のほかに承認者もぶつかる
    expect(
      await mergeDocuments(
        base,
        plan({ approved_by: "eiki", approved_at: "2026-11-01T00:00:09Z" }),
        plan({ approved_by: "agent", approved_at: "2026-11-01T00:00:05Z" }),
      ),
    ).toMatchObject({ ok: false, conflicts: ["approved_by", "approved_at"] });
  });

  it("時刻が読めないとき、または片側だけに時刻があるときは、同じ status でも時刻の規則で解かず競合のまま返す", async () => {
    const base = doc({ ...BASE, status: "doing" });
    // 片側が読めない時刻（Date.parse が NaN）
    expect(
      await mergeDocuments(
        base,
        doc({ ...BASE, status: "done", closed_at: "いつか" }),
        doc({ ...BASE, status: "done", closed_at: "2026-11-01T00:00:05Z" }),
      ),
    ).toMatchObject({ ok: false, conflicts: ["closed_at"] });
    // 両側とも読めない
    expect(
      await mergeDocuments(
        base,
        doc({ ...BASE, status: "done", closed_at: "いつか" }),
        doc({ ...BASE, status: "done", closed_at: "明日" }),
      ),
    ).toMatchObject({ ok: false, conflicts: ["closed_at"] });
    // 片側だけ時刻があり、もう片側は時刻を消した（status は同じ done）。時刻の値がない側は文字列ではないので競合のまま
    const baseClosed = doc({ ...BASE, status: "done", closed_at: "2026-11-01T00:00:05Z" });
    expect(
      await mergeDocuments(
        baseClosed,
        doc({ ...BASE, status: "done", closed_at: "2026-11-01T00:00:09Z" }),
        doc({ ...BASE, status: "done" }),
      ),
    ).toMatchObject({ ok: false, conflicts: ["closed_at"] });
    // 両側とも status がないと、同じ status とはみなさず、時刻だけ違っても競合のまま（status の有無は見ない）
    const noStatus = doc(BASE);
    expect(
      await mergeDocuments(
        noStatus,
        doc({ ...BASE, closed_at: "2026-11-01T00:00:09Z" }),
        doc({ ...BASE, closed_at: "2026-11-01T00:00:05Z" }),
      ),
    ).toMatchObject({ ok: false, conflicts: ["closed_at"] });
  });

  it("採る側を渡したときは、同じ status の時刻の規則を使わず、その側を採る（人が選んだ解き方）", async () => {
    const base = doc({ ...BASE, status: "doing" });
    const late = doc({ ...BASE, status: "done", closed_at: "2026-11-01T00:00:09Z" });
    const early = doc({ ...BASE, status: "done", closed_at: "2026-11-01T00:00:05Z" });
    expect(await mergeDocuments(base, late, early, "theirs")).toEqual({
      ok: true,
      text: early,
      resolved: [
        {
          field: "closed_at",
          taken: "2026-11-01T00:00:05Z",
          discarded: "2026-11-01T00:00:09Z",
        },
      ],
    });
  });

  it("登録するコマンド行は空白や引用符を含むパスをシェル向けにクォートし、%O %A %B %P を付ける", () => {
    expect(mergeDriverCommandLine(["/usr/bin/node", "/a b/it's/dg.js", "merge-driver"])).toBe(
      `/usr/bin/node '/a b/it'\\''s/dg.js' merge-driver %O %A %B %P`,
    );
  });
});

/** Plan の範囲を、a は書いて push し、b は別の値で書く（時刻でないフィールドの競合。b は sync で止まる） */
async function scopeOnBothSides(a: CommandContext, b: CommandContext, id: string) {
  const scope = (ctx: CommandContext, text: string) =>
    withWrite(ctx, () => ctx.store.update("plan", id, { details: { t1: { scope: text } } }), {
      message: `${id} の範囲を書く`,
    });
  await scope(a, "リモートの範囲");
  await runCommand(sync, a, {});
  await scope(b, "ローカルの範囲");
}

/** start の次の秒から、呼び出しごとに 1 秒進める時計。last は最後に返した時刻 */
function clockFrom(start: number): { now: () => Date; last: () => number } {
  let tick = start;
  return { now: () => new Date((tick += 1000)), last: () => tick };
}

const openWith = (now: () => Date, cwd: string, initialize?: object) =>
  openContext({
    cwd,
    actor: { kind: "human", user: "eiki" },
    now,
    mergeDriver: DRIVER,
    initialize,
  });

/**
 * 雛形の準備で最後に返した時刻。各件の時計はこの次の秒から進める（雛形の時刻は実時間でなく固定の時計なので、
 * 雛形を作った時刻によらず、件の中の書き込みはいつも雛形の書き込みより後の時刻になる）
 */
let tickAfterSetup = 0;

/** 雛形の準備（テストファイルで 1 度だけ走る）：clone A で init して t1 を作って sync し、clone B で init する */
async function prepareTwoClones(f: Layout): Promise<void> {
  const clock = clockFrom(Date.parse("2026-11-01T00:00:00Z"));
  await runCommand(init, await openWith(clock.now, f.cloneA, {}), {});
  const a = await openWith(clock.now, f.cloneA);
  await runCommand(ticketCreate, a, { title: "ログイン" });
  await runCommand(sync, a, {});
  await runCommand(init, await openWith(clock.now, f.cloneB, {}), {});
  tickAfterSetup = clock.last();
}

/** init まで済ませた 2 つの clone の文脈（fixture の写しを開く）。時刻は雛形の準備の続きから、呼び出しごとに 1 秒進める */
async function twoClones(f: Fixture): Promise<{ a: CommandContext; b: CommandContext }> {
  const { now } = clockFrom(tickAfterSetup);
  const a = await openWith(now, f.cloneA);
  const b = await openWith(now, f.cloneB);
  return { a, b };
}

const t1 = (ctx: CommandContext) => readFile(path.join(ctx.repo.dataDir, "tickets/t1.md"), "utf8");

describe("同期のマージドライバ", () => {
  it("init が git config と deguboard ブランチの .gitattributes にドライバを登録する", async () => {
    const f = await fixture();
    const { a, b } = await twoClones(f);
    for (const ctx of [a, b]) {
      const driver = await git(ctx.repo.dataDir, ["config", "--get", "merge.deguboard.driver"]);
      expect(driver.stdout.trim()).toBe(mergeDriverCommandLine(DRIVER));
      const attr = await git(ctx.repo.dataDir, ["check-attr", "merge", "tickets/t1.md"]);
      expect(attr.stdout.trim()).toBe("tickets/t1.md: merge: deguboard");
    }
    const tracked = await git(a.repo.dataDir, ["ls-files", ".gitattributes"]);
    expect(tracked.stdout.trim()).toBe(".gitattributes");
    // dg が .gitattributes と git config に書く文も dg の出力なので英語（CL-8、t943）
    const text = await readFile(path.join(a.repo.dataDir, ".gitattributes"), "utf8");
    expect(text.split("\n")[0]).toBe(
      "# dg merge driver (merges frontmatter and YAML field by field)",
    );
    const name = await git(a.repo.dataDir, ["config", "--get", "merge.deguboard.name"]);
    expect(name.stdout.trim()).toBe(
      "Merges deguboard frontmatter and YAML field by field (registered by dg)",
    );
  });

  it("既存のリポジトリでは sync が取り込みの前にドライバを登録し、.gitattributes をコミットする", async () => {
    const f = await fixture();
    const { a } = await twoClones(f);
    await git(a.repo.dataDir, ["config", "--unset", "merge.deguboard.driver"]);
    await git(a.repo.dataDir, ["rm", "-q", ".gitattributes"]);
    await git(a.repo.dataDir, ["commit", "-qm", "古いリポジトリを模す"]);
    // 古い版の dg が作った（印のない）コミットを模すので、検査の基準をここに置く（SY-8）
    await recordBaseline(a.repo);
    await runCommand(sync, a, {});
    const driver = await git(a.repo.dataDir, ["config", "--get", "merge.deguboard.driver"]);
    expect(driver.stdout.trim()).toBe(mergeDriverCommandLine(DRIVER));
    const log = await git(a.repo.dataDir, ["log", "-1", "--format=%s", "--", ".gitattributes"]);
    expect(log.stdout.trim()).toBe("Add .gitattributes for the merge driver");
  });

  it("ドライバの登録がない、または登録したコマンドのパスが見つからないとき、sync が警告する（t759）", async () => {
    const f = await fixture();
    const { a } = await twoClones(f);
    const driverWarning = (warnings: string[]) =>
      warnings.filter((w) => w.includes("merge.deguboard.driver"));
    expect(driverWarning((await runCommand(sync, a, {})).warnings)).toEqual([]);

    // ドライバを渡さない入口（拡張の前の版）で、登録がない
    await git(a.repo.dataDir, ["config", "--unset", "merge.deguboard.driver"]);
    const bare = await openContext({ cwd: f.cloneA, actor: { kind: "human", user: "eiki" } });
    const missing = driverWarning((await runCommand(sync, bare, {})).warnings);
    expect(missing).toHaveLength(1);
    expect(missing[0]).toContain("is not registered");

    // node を上げて、前に登録した node が消えた
    const gone = path.join(f.root, "old node", "bin", "node");
    await git(a.repo.dataDir, [
      "config",
      "merge.deguboard.driver",
      mergeDriverCommandLine([gone, "/usr/lib/dg.js", "merge-driver"]),
    ]);
    const broken = driverWarning((await runCommand(sync, bare, {})).warnings);
    expect(broken).toHaveLength(1);
    expect(broken[0]).toContain(`runs ${gone}, which does not exist`);

    // ドライバを渡す入口の sync は登録し直し、警告を出さない
    expect(driverWarning((await runCommand(sync, a, {})).warnings)).toEqual([]);
  });

  it("同じチケットの別のフィールドを双方で変えた競合を、sync が両方の変更を残して自動で解く", async () => {
    const f = await fixture();
    const { a, b } = await twoClones(f);
    await runCommand(ticketUpdate, a, { ticket: "t1", priority: "high" });
    await runCommand(sync, a, {});
    await runCommand(ticketUpdate, b, { ticket: "t1", title: "ログイン画面" });
    // b の更新は a の push より後の時刻
    const synced = await runCommand(sync, b, {});
    expect(synced.data.conflicts).toEqual([]);
    expect(synced.data.pushed).toBe(true);
    const text = await t1(b);
    expect(text).toContain("title: ログイン画面");
    expect(text).toContain("priority: high");
    expect(b.store.tickets.get("t1")?.data).toMatchObject({
      title: "ログイン画面",
      priority: "high",
    });
    // a も取り込めば同じ内容になる
    await runCommand(sync, a, {});
    expect(await t1(a)).toBe(text);
  });

  it("両側が同じ status で閉じた時刻だけ違うとき、sync は競合にせず早い方を採り、警告に採った値と捨てた値を出す（SY-4）", async () => {
    const f = await fixture();
    const { a, b } = await twoClones(f);
    // 同じチケットを両側で完了にし、閉じた時刻だけ違える（b の方が早い）
    const close = (ctx: CommandContext, closedAt: string) =>
      withWrite(
        ctx,
        () => ctx.store.update("ticket", "t1", { status: "done", closed_at: closedAt }),
        {
          message: "t1 を完了にする",
        },
      );
    await close(a, "2026-11-01T00:00:09Z");
    await runCommand(sync, a, {});
    await close(b, "2026-11-01T00:00:05Z");
    const synced = await runCommand(sync, b, {});
    expect(synced.data.conflicts).toEqual([]);
    expect(synced.data.pushed).toBe(true);
    expect(synced.data.resolved).toEqual([
      {
        file: "tickets/t1.md",
        field: "closed_at",
        taken: "2026-11-01T00:00:05Z",
        discarded: "2026-11-01T00:00:09Z",
        auto: true,
      },
    ]);
    expect(synced.warnings.join("\n")).toContain(
      'tickets/t1.md closed_at (taken "2026-11-01T00:00:05Z", discarded "2026-11-01T00:00:09Z")',
    );
    expect(b.store.tickets.get("t1")?.data).toMatchObject({
      status: "done",
      closed_at: "2026-11-01T00:00:05Z",
    });
    // a も取り込めば同じ内容になる
    await runCommand(sync, a, {});
    expect(await t1(a)).toBe(await t1(b));
  });

  it("書き込み（作成）の取り込みで同じ status の時刻が自動で解けたら、書き込みの警告に採った値と捨てた値を出す（SY-4）", async () => {
    const f = await fixture();
    const { a, b } = await twoClones(f);
    // a が先に完了にして push する。b は未コミットで完了にしたまま、書き込み（作成）を行う
    await withWrite(
      a,
      () => a.store.update("ticket", "t1", { status: "done", closed_at: "2026-11-01T00:00:09Z" }),
      {
        message: "t1 を完了にする",
      },
    );
    await runCommand(sync, a, {});
    // b は未コミットのまま完了にする（manual）。作成は取り込みの前にまとめ待ちを 1 コミットにし、そのあと取り込む。
    // closed_at だけがぶつかり、b の時刻（早い方）を採る
    await runCommand(configSet, b, { key: "commit.mode", value: "manual", local: true });
    await withWrite(
      b,
      () => b.store.update("ticket", "t1", { status: "done", closed_at: "2026-11-01T00:00:05Z" }),
      {
        message: "t1 を完了にする",
      },
    );
    const created = await runCommand(ticketCreate, b, { title: "別の題" });
    expect(created.warnings.join("\n")).toContain(
      'Resolved automatically, not a conflict (both sides reached the same state and differ only in the time that goes with it, so the earlier time is taken): tickets/t1.md closed_at (taken "2026-11-01T00:00:05Z", discarded "2026-11-01T00:00:09Z")',
    );
    expect(created.warnings.join("\n")).not.toContain("Conflicts with remote changes");
    expect(b.store.tickets.get("t1")?.data).toMatchObject({
      status: "done",
      closed_at: "2026-11-01T00:00:05Z",
    });
  });

  it("push が拒否されて取り込み直す周回で同じ status の時刻が自動で解けたら、その周回の警告に採った値と捨てた値を出す（SY-4）", async () => {
    const f = await fixture();
    const { a, b } = await twoClones(f);
    // a の push の直前に b が遅い時刻で完了にして push する。a の push は拒否され、取り込み直す周回に入る
    const hooks = {
      beforePush: async () => {
        hooks.beforePush = async () => {};
        await withWrite(
          b,
          () =>
            b.store.update("ticket", "t1", { status: "done", closed_at: "2026-11-01T00:00:09Z" }),
          { message: "t1 を完了にする", immediate: true },
        );
      },
    };
    const { write } = await withWrite(
      { ...a, hooks },
      () => a.store.update("ticket", "t1", { status: "done", closed_at: "2026-11-01T00:00:05Z" }),
      { message: "t1 を完了にする", immediate: true },
    );
    expect(write).toMatchObject({ committed: true, pushed: true, attempts: 2 });
    expect(write.warnings.join("\n")).toContain(
      'Resolved automatically, not a conflict (both sides reached the same state and differ only in the time that goes with it, so the earlier time is taken): tickets/t1.md closed_at (taken "2026-11-01T00:00:05Z", discarded "2026-11-01T00:00:09Z")',
    );
    expect(write.warnings.join("\n")).not.toContain("Conflicts with remote changes");
    expect(a.store.tickets.get("t1")?.data).toMatchObject({
      status: "done",
      closed_at: "2026-11-01T00:00:05Z",
    });
  });

  it("同じフィールドを双方で変えた競合は、rebase を中止してローカルのコミットを残し報告する。data.conflict_fields がフィールドと分岐点・ローカル・リモートの値を返し、警告にもフィールドと両側の値を載せる。競合が残る間の sync の警告と起票の SYNC_CONFLICT は、同じ戻し方（人に remote か local を聞いて --resolve を 1 回呼ぶ）を案内する", async () => {
    const f = await fixture();
    const { a, b } = await twoClones(f);
    await runCommand(ticketUpdate, a, { ticket: "t1", title: "A の題" });
    await runCommand(sync, a, {});
    await runCommand(ticketUpdate, b, { ticket: "t1", title: "B の題" });
    const synced = await runCommand(sync, b, {});
    // conflicts はファイル名の配列のまま。updated_at は新しい方を採るので競合に入らない
    expect(synced.data.conflicts).toEqual(["tickets/t1.md"]);
    expect(synced.data.pushed).toBe(false);
    expect(synced.warnings.join("\n")).toContain("Conflicts with remote changes: tickets/t1.md");
    // ローカルのコミット（まとめ待ちを sync がコミットしたもの）は push されずに残る
    expect(synced.data.status).toMatchObject({ ahead: 1, behind: 1, dirty: false });
    expect((await git(b.repo.dataDir, ["show", "HEAD:tickets/t1.md"])).stdout).toContain(
      "title: B の題",
    );
    expect((await git(b.repo.dataDir, ["status", "--porcelain"])).stdout).toBe("");
    expect(await t1(b)).toContain("title: B の題");
    expect(synced.data.conflict_fields).toEqual([
      {
        file: "tickets/t1.md",
        field: "title",
        base: "ログイン",
        local: "B の題",
        remote: "A の題",
      },
    ]);
    expect(synced.warnings.join("\n")).toContain(
      'tickets/t1.md title (local "B の題", remote "A の題", base "ログイン")',
    );
    expect(synced.warnings.join("\n")).toContain(CONFLICT_REMEDY);
    // 戻し方は、自分では選ばずに人に remote か local を聞き、--resolve を 1 回呼ぶこと（--auto でも自動で選ばない）
    expect(CONFLICT_REMEDY).toContain("Do not choose yourself");
    expect(CONFLICT_REMEDY).toContain("dg sync --resolve <remote|local> once");
    expect(CONFLICT_REMEDY).toContain("It is not chosen automatically even with --auto");
    await expect(runCommand(ticketCreate, b, { title: "新しい題" })).rejects.toMatchObject({
      code: "SYNC_CONFLICT",
      message: expect.stringContaining(CONFLICT_REMEDY),
    });
    // CAS でない即時の書き込みは、取り込みと push の両方で競合しても戻し方を 1 回だけ案内する
    const written = await withWrite(
      b,
      async () => {
        await b.store.update("ticket", "t1", { priority: "high" });
      },
      { message: "t1 を更新", immediate: true },
    );
    expect(written.write.pushed).toBe(false);
    expect(written.write.warnings.join("\n").split(CONFLICT_REMEDY)).toHaveLength(2);
  });

  it("rebase が止まったコミットの後のコミットでぶつかるフィールドと、本文のぶつかった行の塊も data.conflict_fields に返す", async () => {
    const f = await fixture();
    const { a, b } = await twoClones(f);
    await runCommand(ticketCreate, a, { title: "検索" });
    await runCommand(ticketUpdate, a, { ticket: "t2", body: "## 概要\n\n一\n二\n三\n" });
    await runCommand(sync, a, {});
    await runCommand(sync, b, {});
    await runCommand(ticketUpdate, a, { ticket: "t1", title: "A の題" });
    await runCommand(ticketUpdate, a, {
      ticket: "t2",
      priority: "high",
      body: "## 概要\n\n一\nに\n三\n",
    });
    await runCommand(sync, a, {});
    // b の 1 つ目のコミットは t1 で、2 つ目のコミットは t2 でぶつかる
    await runCommand(ticketUpdate, b, { ticket: "t1", title: "B の題" });
    await runCommand(sync, b, {});
    await runCommand(ticketUpdate, b, {
      ticket: "t2",
      priority: "low",
      body: "## 概要\n\n一\nニ\n三\n",
    });
    const synced = await runCommand(sync, b, {});
    // rebase は 1 つ目のコミットで止まるので、git が報告するのは t1 だけ
    expect(synced.data.conflicts).toEqual(["tickets/t1.md"]);
    expect(synced.data.conflict_fields).toEqual([
      {
        file: "tickets/t1.md",
        field: "title",
        base: "ログイン",
        local: "B の題",
        remote: "A の題",
      },
      { file: "tickets/t2.md", field: "priority", base: "medium", local: "low", remote: "high" },
      { file: "tickets/t2.md", field: "body", base: "二", local: "ニ", remote: "に" },
    ]);
    expect(synced.warnings.join("\n")).toContain(
      'tickets/t2.md body lines (local "ニ", remote "に", base "二")',
    );
    // --resolve が解く競合と同じフィールドを示している
    const resolved = await runCommand(sync, b, { resolve: "remote" });
    expect(resolved.data.conflicts).toEqual([]);
    expect(resolved.data.resolved.map((r) => [r.file, r.field])).toEqual(
      synced.data.conflict_fields.map((c) => [c.file, c.field]),
    );
  });

  it("前の版の .gitattributes には、sync が Plan・Iteration の行を足してコミットする", async () => {
    const f = await fixture();
    const { a } = await twoClones(f);
    const file = path.join(a.repo.dataDir, ".gitattributes");
    const old = [
      "# dg のマージドライバ（frontmatter をフィールド単位でマージする）",
      "tickets/*.md merge=deguboard",
      "tickets/deleted/*.md merge=deguboard",
      "epics/*.md merge=deguboard",
      "",
    ].join("\n");
    await writeFile(file, old);
    await git(a.repo.dataDir, ["commit", "-qam", "前の版の .gitattributes を模す"]);
    await recordBaseline(a.repo);
    await runCommand(sync, a, {});
    const text = await readFile(file, "utf8");
    expect(text.startsWith(old)).toBe(true);
    // .gitattributes がまだリモートにないときに rebase へ渡すローカルの属性ファイルにも入る
    const local = await readFile(attributesFile(a.repo), "utf8");
    for (const p of ["plans/p1.yaml", "iterations/s1.yaml"]) {
      const line = `${p.split("/")[0]}/*.yaml merge=deguboard`;
      expect(text).toContain(line);
      expect(local).toContain(line);
      const attr = await git(a.repo.dataDir, ["check-attr", "merge", p]);
      expect(attr.stdout.trim()).toBe(`${p}: merge: deguboard`);
    }
    expect((await git(a.repo.dataDir, ["status", "--porcelain"])).stdout).toBe("");
    const log = await git(a.repo.dataDir, ["log", "-1", "--format=%s", "--", ".gitattributes"]);
    expect(log.stdout.trim()).toBe("Add .gitattributes for the merge driver");
  });

  it("同じ Plan の別のフィールドを双方で変えた分岐を、sync が競合なしで揃える", async () => {
    const f = await fixture();
    const { a, b } = await twoClones(f);
    const created = await runCommand(planCreate, a, { tickets: ["t1"] });
    const id = created.data.id;
    await runCommand(sync, a, {});
    await runCommand(sync, b, {});
    await runCommand(planApprove, a, { plan: id });
    await runCommand(sync, a, {});
    await runCommand(planClose, b, { plan: id });
    const synced = await runCommand(sync, b, {});
    expect(synced.data.conflicts).toEqual([]);
    expect(synced.data.pushed).toBe(true);
    expect(b.store.plans.get(id)?.data).toMatchObject({
      pending_approval: false,
      approved_by: "eiki",
      closed_at: expect.any(String),
    });
    await runCommand(sync, a, {});
    const file = `plans/${id}.yaml`;
    expect(await readFile(path.join(a.repo.dataDir, file), "utf8")).toBe(
      await readFile(path.join(b.repo.dataDir, file), "utf8"),
    );
  });

  it("同じ Plan を双方で閉じて閉じた時刻だけ違うとき、sync は競合にせず早い方を採り、警告と data.resolved（auto）で知らせる（SY-4）", async () => {
    const f = await fixture();
    const { a, b } = await twoClones(f);
    const created = await runCommand(planCreate, a, { tickets: ["t1"] });
    const id = created.data.id;
    await runCommand(sync, a, {});
    await runCommand(sync, b, {});
    await runCommand(planClose, a, { plan: id });
    await runCommand(sync, a, {});
    const remoteClosedAt = a.store.plans.get(id)?.data.closed_at;
    await runCommand(planClose, b, { plan: id });
    const localClosedAt = b.store.plans.get(id)?.data.closed_at;
    // 先に閉じた a の時刻が早い
    expect(Date.parse(String(remoteClosedAt))).toBeLessThan(Date.parse(String(localClosedAt)));
    const synced = await runCommand(sync, b, {});
    expect(synced.data.conflicts).toEqual([]);
    // 早い方を採ると b のコミットはリモートと同じ内容になって消え、push するものが残らない
    expect(synced.data.status).toMatchObject({ ahead: 0, behind: 0, dirty: false });
    const file = `plans/${id}.yaml`;
    expect(synced.data.resolved).toEqual([
      { file, field: "closed_at", taken: remoteClosedAt, discarded: localClosedAt, auto: true },
    ]);
    expect(synced.warnings.join("\n")).toContain(
      `${file} closed_at (taken "${remoteClosedAt}", discarded "${localClosedAt}")`,
    );
    expect(b.store.plans.get(id)?.data.closed_at).toBe(remoteClosedAt);
    await runCommand(sync, a, {});
    expect(await readFile(path.join(a.repo.dataDir, file), "utf8")).toBe(
      await readFile(path.join(b.repo.dataDir, file), "utf8"),
    );
  });

  describe("2 つの clone が同じ Iteration で別の関所を通す（t1053。EX-8・IT-1）", () => {
    /** a が Iteration s1 を作り、b も取り込んだ 2 つの clone。s1 の関所の記録（名前の並び）とファイルを読む */
    async function sharedIteration() {
      const f = await fixture();
      const { a, b } = await twoClones(f);
      await runCommand(iterationCreate, a, { name: "S1" });
      await runCommand(sync, b, {});
      const names = (ctx: CommandContext) =>
        (ctx.store.require("iteration", "s1").data.checkpoints ?? []).map((c) => c.name);
      const file = (ctx: CommandContext) =>
        readFile(path.join(ctx.repo.dataDir, "iterations/s1.yaml"), "utf8");
      const pass = (ctx: CommandContext, stage: string) =>
        runCommand(checkpoint, ctx, { stage, targets: ["s1"] });
      return { a, b, names, file, pass };
    }

    /** a の最初の push の直前に、b が audit の関所を通して push する。a の push は拒否され、取り込み直しに入る */
    function raceWith(b: CommandContext, pass: (ctx: CommandContext, stage: string) => unknown) {
      const hooks = {
        beforePush: async () => {
          hooks.beforePush = async () => {};
          await pass(b, "audit");
        },
      };
      return hooks;
    }

    it("push が競合しても、--resolve を使わずにマージドライバが両方の記録を 1 件ずつ残して push し、もう片方も取り込めば同じ内容になる", async () => {
      const { a, b, names, file, pass } = await sharedIteration();
      const passed = await pass({ ...a, hooks: raceWith(b, pass) }, "inspect");
      expect(passed.write).toMatchObject({ committed: true, pushed: true, attempts: 2 });
      expect(passed.write?.warnings.join("\n")).not.toContain("Conflicts with remote changes");
      // a の inspect は push の前に記録したので時刻が早く、その後に通した b の audit が続く。どちらも 1 件ずつ
      expect(names(a)).toEqual(["inspect", "audit"]);
      const synced = await runCommand(sync, b, {});
      expect(synced.data.conflicts).toEqual([]);
      expect(names(b)).toEqual(["inspect", "audit"]);
      expect(await file(b)).toBe(await file(a));
    });

    it("リモートに届かないまま通した関所も、後の sync が競合にせず両方の記録を 1 件ずつ残す", async () => {
      const { a, b, names, file, pass } = await sharedIteration();
      // b はリモートに届かない間に audit を通す（コミットは手元に残る）
      const url = (await git(b.repo.dataDir, ["remote", "get-url", "origin"])).stdout.trim();
      await git(b.repo.dataDir, ["remote", "set-url", "origin", path.join(url, "missing")]);
      const offline = await pass(b, "audit");
      expect(offline.write).toMatchObject({ committed: true, pushed: false });
      await git(b.repo.dataDir, ["remote", "set-url", "origin", url]);
      // その間に a が inspect を通して push する
      expect((await pass(a, "inspect")).write).toMatchObject({ committed: true, pushed: true });
      const synced = await runCommand(sync, b, {});
      expect(synced.data.conflicts).toEqual([]);
      expect(synced.data.pushed).toBe(true);
      expect(names(b)).toEqual(["audit", "inspect"]);
      await runCommand(sync, a, {});
      expect(names(a)).toEqual(["audit", "inspect"]);
      expect(await file(a)).toBe(await file(b));
    });

    it("push を拒まれた後の取り込み直しが途中で止まったら、自分の記録だけが消えて相手の記録は残り、もう一度通すと両方の記録が 1 件ずつになる", async () => {
      const { a, b, names, file, pass } = await sharedIteration();
      const hooks = raceWith(b, pass);
      const first = hooks.beforePush;
      hooks.beforePush = async () => {
        await first();
        // 取り込み直し（rebase で両方の記録を残した後）の、もう一度の push の直前で止める
        hooks.beforePush = async () => {
          throw new Error("取り込み直しの後のエラー");
        };
      };
      await expect(pass({ ...a, hooks }, "inspect")).rejects.toThrow("取り込み直しの後のエラー");
      // 積み直した自分のコミット（inspect）だけが捨てられ、取り込んだ b の記録は残る
      expect(names(a)).toEqual(["audit"]);
      expect((await git(a.repo.dataDir, ["status", "--porcelain"])).stdout).toBe("");
      expect(await file(a)).toBe(await file(b));
      // もう一度通すと push まで進み、inspect は 2 件にならない
      expect((await pass(a, "inspect")).write).toMatchObject({ committed: true, pushed: true });
      expect(names(a)).toEqual(["audit", "inspect"]);
      await runCommand(sync, b, {});
      expect(names(b)).toEqual(["audit", "inspect"]);
      expect(await file(b)).toBe(await file(a));
    });
  });

  it("同じ Plan の同じフィールド（時刻でないもの）を双方で違う値にした分岐は、今までどおり競合として報告する", async () => {
    const f = await fixture();
    const { a, b } = await twoClones(f);
    const created = await runCommand(planCreate, a, { tickets: ["t1"] });
    const id = created.data.id;
    await runCommand(sync, a, {});
    await runCommand(sync, b, {});
    await scopeOnBothSides(a, b, id);
    const synced = await runCommand(sync, b, {});
    expect(synced.data.conflicts).toEqual([`plans/${id}.yaml`]);
    expect(synced.data.pushed).toBe(false);
  });

  it("config.yaml だけが競合したただの sync は、どちらかを選ぶ手順ではなく手で解く手順を警告に出す", async () => {
    const f = await fixture();
    const { a, b } = await twoClones(f);
    await runCommand(configSet, a, { key: "commit.mode", value: "each" });
    await runCommand(sync, a, {});
    await runCommand(configSet, b, { key: "commit.mode", value: "manual" });
    const synced = await runCommand(sync, b, {});
    expect(synced.data.conflicts).toEqual(["config.yaml"]);
    expect(synced.data.conflict_fields).toEqual([]);
    const text = synced.warnings.join("\n");
    expect(text).toContain("config.yaml");
    expect(text).toContain(unresolvableRemedy(b.repo));
    // データの置き場所を変えていないボードでは、コードのリモートの deguboard を指す
    expect(text).toContain("git rebase origin/deguboard in the deguboard worktree");
    expect(text).not.toContain(CONFLICT_REMEDY);
  });

  it("config.yaml とチケットの項目が同時に競合したただの sync は、これまでどおりどちらかを選ぶ手順を出す", async () => {
    const f = await fixture();
    const { a, b } = await twoClones(f);
    await runCommand(configSet, a, { key: "commit.mode", value: "each" });
    await runCommand(ticketUpdate, a, { ticket: "t1", title: "A の題" });
    await runCommand(sync, a, {});
    await runCommand(configSet, b, { key: "commit.mode", value: "manual" });
    await runCommand(ticketUpdate, b, { ticket: "t1", title: "B の題" });
    const synced = await runCommand(sync, b, {});
    expect(synced.data.conflicts).toEqual(expect.arrayContaining(["config.yaml", "tickets/t1.md"]));
    expect(synced.data.conflict_fields).not.toEqual([]);
    const text = synced.warnings.join("\n");
    expect(text).toContain(CONFLICT_REMEDY);
    expect(text).not.toContain(unresolvableRemedy(b.repo));
  });
});

describe("dg sync --resolve（SY-4）", () => {
  /**
   * 同じ Plan の範囲を両側で違う値にした分岐（閉じた時刻のずれは自動で解けるので、時刻でないフィールドでぶつける）。
   * b は承認もし（競合したファイルの競合しないフィールド）、別のチケットも変える（競合しないコミット）
   */
  async function scopedOnBothSides(f: Fixture) {
    const { a, b } = await twoClones(f);
    const id = (await runCommand(planCreate, a, { tickets: ["t1"] })).data.id;
    await runCommand(sync, a, {});
    await runCommand(sync, b, {});
    await scopeOnBothSides(a, b, id);
    await runCommand(planApprove, b, { plan: id });
    await runCommand(sync, b, {}); // 競合で止まり、まとめ待ちはコミットされて残る
    await runCommand(ticketUpdate, b, { ticket: "t1", priority: "high" });
    await runCommand(sync, b, {});
    const remoteDetails = { t1: { scope: "リモートの範囲" } };
    const localDetails = { t1: { scope: "ローカルの範囲" } };
    expect(b.store.plans.get(id)?.data.details).toEqual(localDetails);
    return { a, b, id, remoteDetails, localDetails };
  }

  for (const side of ["remote", "local"] as const) {
    it(`--resolve ${side} は競合したフィールドだけ ${side} の値を採り、照合と push まで済ませて ahead 0 / behind 0 にする`, async () => {
      const f = await fixture();
      const { a, b, id, remoteDetails, localDetails } = await scopedOnBothSides(f);
      const before = await git(b.repo.dataDir, ["rev-list", "--count", "HEAD"]);
      const synced = await runCommand(sync, b, { resolve: side });
      expect(synced.data.conflicts).toEqual([]);
      expect(synced.data.pushed).toBe(true);
      expect(synced.data.status).toMatchObject({ ahead: 0, behind: 0, dirty: false });
      const [taken, discarded] =
        side === "remote" ? [remoteDetails, localDetails] : [localDetails, remoteDetails];
      expect(synced.data.resolved).toEqual([
        { file: `plans/${id}.yaml`, field: "details", taken, discarded },
      ]);
      // 競合しないフィールド（承認）と競合しないコミット（t1 の優先度）は残る
      expect(b.store.plans.get(id)?.data).toMatchObject({
        details: taken,
        approved_by: "eiki",
        pending_approval: false,
      });
      expect(b.store.tickets.get("t1")?.data.priority).toBe("high");
      // コミットは捨てずに積み直す（ローカルの 2 コミットがリモートの 1 コミットの上に載る）
      const after = await git(b.repo.dataDir, ["rev-list", "--count", "HEAD"]);
      expect(Number(after.stdout)).toBe(Number(before.stdout) + 1);
      // 基準はロックの中で更新されるので、次の書き込みが OUTSIDE_CHANGES で止まらない
      expect((await checkOutside(b.repo)).kind).toBe("clean");
      await expect(
        runCommand(ticketUpdate, b, { ticket: "t1", title: "続けて書ける" }),
      ).resolves.toBeDefined();
      // a が取り込むと同じ Plan になる
      await runCommand(sync, a, {});
      const file = `plans/${id}.yaml`;
      expect(await readFile(path.join(a.repo.dataDir, file), "utf8")).toBe(
        await readFile(path.join(b.repo.dataDir, file), "utf8"),
      );
    });
  }

  it("仮番号の衝突とまとめ待ちの変更が混ざっても、振り直し → まとめ待ちのコミット → resolve の順で 1 回で揃える", async () => {
    const f = await fixture();
    const { a, b } = await twoClones(f);
    // b はオフラインで t2 を起票する（仮番号）
    await git(f.cloneB, ["remote", "set-url", "origin", path.join(f.root, "nonexistent.git")]);
    const created = await runCommand(ticketCreate, b, { title: "B の 2" });
    expect(created.data.id).toBe("t2");
    expect(created.write).toMatchObject({ provisional: true });
    // その間に a が t2 を起票し、t1 の題を変えて push する
    await runCommand(ticketCreate, a, { title: "A の 2" });
    await runCommand(ticketUpdate, a, { ticket: "t1", title: "A の題" });
    await runCommand(sync, a, {});
    // b のまとめ待ち（未コミット）：仮番号の t2 の優先度と、a と競合する t1 の題
    await runCommand(ticketUpdate, b, { ticket: "t2", priority: "high" });
    await runCommand(ticketUpdate, b, { ticket: "t1", title: "B の題" });
    await git(f.cloneB, ["remote", "set-url", "origin", f.remoteDir]);

    const synced = await runCommand(sync, b, { resolve: "local" });
    expect(synced.data.renumbered).toEqual([{ from: "t2", to: "t3" }]);
    expect(synced.data.conflicts).toEqual([]);
    expect(synced.data.resolved).toEqual([
      { file: "tickets/t1.md", field: "title", taken: "B の題", discarded: "A の題" },
    ]);
    expect(synced.data.status).toMatchObject({ ahead: 0, behind: 0, dirty: false });
    expect([...b.store.tickets.values()].map((t) => `${t.id}:${t.data.title}`).sort()).toEqual([
      "t1:B の題",
      "t2:A の 2",
      "t3:B の 2",
    ]);
    // まとめ待ちの変更は振り直した番号のファイルに入り、振り直した起票の後にコミットされる
    expect(b.store.tickets.get("t3")?.data).toMatchObject({ priority: "high" });
    expect(b.store.tickets.get("t3")?.data.provisional).toBeUndefined();
    const log = (await git(b.repo.dataDir, ["log", "--format=%s", "-4"])).stdout.trim().split("\n");
    expect(log.slice(1, 3)).toEqual(["Commit batched changes", "File t3: B の 2"]);
    expect((await checkOutside(b.repo)).kind).toBe("clean");
  });

  it("config.yaml を両側で同じ行変えた分岐は、--resolve でも解けず data.conflicts に残し、push せず作業ツリーを clean にして rebase を中止する", async () => {
    const f = await fixture();
    const { a, b } = await twoClones(f);
    await runCommand(configSet, a, { key: "commit.mode", value: "each" });
    await runCommand(sync, a, {});
    // b は同じ行（commit.mode）を別の値にする。batch なので未コミットのまま sync が 1 コミットにする
    await runCommand(configSet, b, { key: "commit.mode", value: "manual" });
    const synced = await runCommand(sync, b, { resolve: "remote" });
    expect(synced.data.conflicts).toEqual(["config.yaml"]);
    expect(synced.data.resolved).toEqual([]);
    expect(synced.data.pushed).toBe(false);
    expect(synced.data.status).toMatchObject({ ahead: 1, behind: 1, dirty: false });
    expect(synced.warnings.join("\n")).toContain("Conflicts that --resolve cannot resolve remain");
    expect(synced.warnings.join("\n")).toContain("config.yaml");
    expect(synced.warnings.join("\n")).toContain(unresolvableRemedy(b.repo));
    expect((await git(b.repo.dataDir, ["status", "--porcelain"])).stdout).toBe("");
    // 途中で止めず rebase を中止したので、REBASE_HEAD が残らない
    const rebasing = await git(b.repo.dataDir, ["rev-parse", "-q", "--verify", "REBASE_HEAD"]).then(
      () => true,
      () => false,
    );
    expect(rebasing).toBe(false);
  });

  it("commit.mode が manual で未コミットの変更を持ったまま --resolve を呼ぶと、まとめてコミットしてから競合を解き、push して揃える", async () => {
    const f = await fixture();
    const { a, b } = await twoClones(f);
    await runCommand(ticketUpdate, a, { ticket: "t1", title: "A の題" });
    await runCommand(sync, a, {});
    // 個人の設定で manual にする（チームの config.yaml は変えない）。開き直して、新しい設定で書く
    await runCommand(configSet, b, { key: "commit.mode", value: "manual", local: true });
    const bManual = await openContext({
      cwd: f.cloneB,
      actor: { kind: "human", user: "eiki" },
      mergeDriver: DRIVER,
    });
    await runCommand(ticketUpdate, bManual, { ticket: "t1", title: "B の題" });
    // manual なので書き込みはコミットされず、作業ツリーに残ったまま
    expect((await git(bManual.repo.dataDir, ["status", "--porcelain"])).stdout).not.toBe("");
    const synced = await runCommand(sync, bManual, { resolve: "local" });
    expect(synced.data.conflicts).toEqual([]);
    expect(synced.data.resolved).toEqual([
      { file: "tickets/t1.md", field: "title", taken: "B の題", discarded: "A の題" },
    ]);
    expect(synced.data.pushed).toBe(true);
    expect(synced.data.status).toMatchObject({ ahead: 0, behind: 0, dirty: false });
    expect((await git(bManual.repo.dataDir, ["show", "HEAD:tickets/t1.md"])).stdout).toContain(
      "title: B の題",
    );
    await runCommand(sync, a, {});
    expect(await t1(a)).toContain("title: B の題");
  });
});

describe("ラベルの語彙（labels.yaml）のマージ", () => {
  const AT = "2026-11-01T00:00:00Z";
  const label = (name: string, description: string) =>
    `${name}:\n  axis: area\n  description: ${description}\n  created_at: ${AT}\n`;
  const labelsFile = (ctx: CommandContext) => path.join(ctx.repo.dataDir, "labels.yaml");
  const labels = (ctx: CommandContext) => readFile(labelsFile(ctx), "utf8");
  /**
   * label.add・label.update を通さず、labels.yaml を dg の書き込み（すぐ push する操作）として直に書き換える。
   * 見たいのはマージの経路で、created_at を AT に固定して両側の内容を文字どおり比べたいから（label.add は今の時刻を書き、
   * 軸の設定と governance.labels の判定も要る）
   */
  const rewrite = (ctx: CommandContext, change: (text: string) => string) =>
    withWrite(
      ctx,
      async () => writeFile(labelsFile(ctx), change(await labels(ctx).catch(() => ""))),
      { message: "語彙を書く", immediate: true },
    );
  const add = (ctx: CommandContext, name: string, description: string) =>
    rewrite(ctx, (text) => text + label(name, description));
  const describeUi = (ctx: CommandContext, description: string) =>
    rewrite(ctx, (text) => text.replace("description: 画面", `description: ${description}`));

  it("最上位のキー（ラベルの名前）ごとに解く：別々のラベルを両側で足せば両方を残し、同じラベルを違う値に変えたらその名前を競合として返し、採る側を渡せばその側を採る", async () => {
    const base = label("ui", "画面");
    const merged = await mergeDocuments(
      base,
      base + label("core", "中核"),
      base + label("docs", "文書"),
    );
    expect(merged).toEqual({
      ok: true,
      text: base + label("core", "中核") + label("docs", "文書"),
      resolved: [],
    });
    const ours = label("ui", "リモートの説明");
    const theirs = label("ui", "ローカルの説明") + label("docs", "文書");
    const entry = (description: string) => ({ axis: "area", description, created_at: AT });
    expect(await mergeDocuments(base, ours, theirs)).toEqual({
      ok: false,
      conflicts: ["ui"],
      details: [
        {
          field: "ui",
          base: entry("画面"),
          ours: entry("リモートの説明"),
          theirs: entry("ローカルの説明"),
        },
      ],
    });
    const settled = await mergeDocuments(base, ours, theirs, "theirs");
    expect(settled).toMatchObject({
      ok: true,
      resolved: [
        { field: "ui", taken: entry("ローカルの説明"), discarded: entry("リモートの説明") },
      ],
    });
    expect(settled?.ok && settled.text).toBe(theirs);
  });

  it("分岐点にない語彙のファイルだけは、空のマッピングから両側が足したものとして解く。ほかのファイルの add/add は変えない", async () => {
    expect(mergeBase("labels.yaml", "")).toBe("{}\n");
    expect(mergeBase("labels.yaml", undefined)).toBe("{}\n");
    expect(mergeBase("labels.yaml", label("ui", "画面"))).toBe(label("ui", "画面"));
    expect(mergeBase("plans/p1.yaml", "")).toBe("");
    expect(mergeBase("plans/p1.yaml", undefined)).toBeUndefined();
    expect(mergeBase(undefined, "")).toBe("");
    const merged = await mergeDocuments(
      mergeBase("labels.yaml", "") ?? "",
      label("ui", "画面"),
      label("core", "中核"),
    );
    expect(merged).toMatchObject({ ok: true, text: label("ui", "画面") + label("core", "中核") });
  });

  it("別々のラベルを 2 つの clone が足しても、sync は競合にせず両方を残す。両側が最初のラベルを足した（分岐点にファイルがない）ときも同じ", async () => {
    const f = await fixture();
    const { a, b } = await twoClones(f);
    const attr = await git(a.repo.dataDir, ["check-attr", "merge", "labels.yaml"]);
    expect(attr.stdout.trim()).toBe("labels.yaml: merge: deguboard");

    // b はリモートに届かない間に最初のラベルを足す（コミットは手元に残る）。その間に a も最初のラベルを足して push する
    const offline = async (write: () => Promise<unknown>) => {
      const url = (await git(b.repo.dataDir, ["remote", "get-url", "origin"])).stdout.trim();
      await git(b.repo.dataDir, ["remote", "set-url", "origin", path.join(url, "missing")]);
      await write();
      await git(b.repo.dataDir, ["remote", "set-url", "origin", url]);
    };
    await offline(() => add(b, "core", "中核"));
    expect((await add(a, "ui", "画面")).write).toMatchObject({ committed: true, pushed: true });
    const first = await runCommand(sync, b, {});
    expect(first.data.conflicts).toEqual([]);
    expect(first.data.pushed).toBe(true);
    expect([...b.store.labels.keys()].sort()).toEqual(["core", "ui"]);

    // ファイルがある後も、別々のラベルは競合しない
    await runCommand(sync, a, {});
    await offline(() => add(b, "docs", "文書"));
    await add(a, "web", "Web の画面");
    const second = await runCommand(sync, b, {});
    expect(second.data.conflicts).toEqual([]);
    expect(second.data.pushed).toBe(true);
    expect([...b.store.labels.keys()].sort()).toEqual(["core", "docs", "ui", "web"]);
    await runCommand(sync, a, {});
    expect(await labels(a)).toBe(await labels(b));
    expect(a.store.issues).toEqual([]);
  });

  it("両側が同じ最初のラベルを違う値で足した（分岐点にファイルがない）sync は、そのラベルを base なしの競合として返し、--resolve で戻せる", async () => {
    const f = await fixture();
    const { a, b } = await twoClones(f);
    // b はリモートに届かない間に最初のラベルを足す（コミットは手元に残る）。その間に a も同じ名前を違う説明で足して push する
    const url = (await git(b.repo.dataDir, ["remote", "get-url", "origin"])).stdout.trim();
    await git(b.repo.dataDir, ["remote", "set-url", "origin", path.join(url, "missing")]);
    await add(b, "ui", "ローカルの説明");
    await git(b.repo.dataDir, ["remote", "set-url", "origin", url]);
    expect((await add(a, "ui", "リモートの説明")).write).toMatchObject({ pushed: true });

    const entry = (description: string) => ({ axis: "area", description, created_at: AT });
    const stopped = await runCommand(sync, b, {});
    expect(stopped.data.conflicts).toEqual(["labels.yaml"]);
    expect(stopped.data.pushed).toBe(false);
    expect(stopped.data.conflict_fields).toEqual([
      {
        file: "labels.yaml",
        field: "ui",
        base: null,
        local: entry("ローカルの説明"),
        remote: entry("リモートの説明"),
      },
    ]);
    expect(await labels(b)).toBe(label("ui", "ローカルの説明"));

    const synced = await runCommand(sync, b, { resolve: "local" });
    expect(synced.data.conflicts).toEqual([]);
    expect(synced.data.status).toMatchObject({ ahead: 0, behind: 0, dirty: false });
    expect(synced.data.resolved).toEqual([
      {
        file: "labels.yaml",
        field: "ui",
        taken: entry("ローカルの説明"),
        discarded: entry("リモートの説明"),
      },
    ]);
    expect(b.store.labels.get("ui")).toEqual(entry("ローカルの説明"));
    await runCommand(sync, a, {});
    expect(await labels(a)).toBe(await labels(b));
  });

  for (const side of ["remote", "local"] as const) {
    it(`push が拒否されて取り込み直すとき、同じラベルを両側で違う値に変えた labels.yaml の競合で止まり、dg sync --resolve ${side} で戻せる`, async () => {
      const f = await fixture();
      const { a, b } = await twoClones(f);
      await add(a, "ui", "画面");
      await runCommand(sync, b, {});
      // a の push の直前に、b が同じラベルの説明を変えて push する。a の push は拒否され、取り込み直しに入る
      const hooks = {
        beforePush: async () => {
          hooks.beforePush = async () => {};
          await describeUi(b, "リモートの説明");
        },
      };
      const { write } = await describeUi({ ...a, hooks }, "ローカルの説明");
      // 競合で止まり、自分のコミットは push されずに手元に残る
      expect(write).toMatchObject({ committed: true, pushed: false });
      expect(write.warnings.join("\n")).toContain(
        "Conflicts with remote changes, so it cannot push (labels.yaml)",
      );
      expect(write.warnings.join("\n")).toContain(CONFLICT_REMEDY);
      expect(await labels(a)).toBe(label("ui", "ローカルの説明"));
      expect((await git(a.repo.dataDir, ["status", "--porcelain"])).stdout).toBe("");

      // ただの sync は、競合したラベルと両側の値を返す
      const entry = (description: string) => ({ axis: "area", description, created_at: AT });
      const stopped = await runCommand(sync, a, {});
      expect(stopped.data.conflicts).toEqual(["labels.yaml"]);
      expect(stopped.data.status).toMatchObject({ ahead: 1, behind: 1, dirty: false });
      expect(stopped.data.conflict_fields).toEqual([
        {
          file: "labels.yaml",
          field: "ui",
          base: entry("画面"),
          local: entry("ローカルの説明"),
          remote: entry("リモートの説明"),
        },
      ]);

      const synced = await runCommand(sync, a, { resolve: side });
      expect(synced.data.conflicts).toEqual([]);
      expect(synced.data.status).toMatchObject({ ahead: 0, behind: 0, dirty: false });
      const [taken, discarded] =
        side === "remote"
          ? ["リモートの説明", "ローカルの説明"]
          : ["ローカルの説明", "リモートの説明"];
      expect(synced.data.resolved).toEqual([
        { file: "labels.yaml", field: "ui", taken: entry(taken), discarded: entry(discarded) },
      ]);
      expect(a.store.labels.get("ui")).toEqual(entry(taken));
      // 続けて書け、b も取り込めば同じ内容になる
      expect((await add(a, "core", "中核")).write).toMatchObject({ committed: true, pushed: true });
      await runCommand(sync, b, {});
      expect(await labels(b)).toBe(await labels(a));
      expect(b.store.labels.get("ui")).toEqual(entry(taken));
    });
  }
});
