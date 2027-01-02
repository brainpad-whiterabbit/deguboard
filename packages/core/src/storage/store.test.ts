import { mkdtemp, readFile, readdir, writeFile, mkdir, rm, unlink, utimes } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OperationError } from "../errors.js";
import { emptyUsage } from "../model/run.js";
import { DEFAULT_WORKFLOW } from "../workflow/resolve.js";
import { checkReferences, wouldCreateCycle } from "./integrity.js";
import { Store } from "./store.js";

const dirs: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

const ts = "2026-10-31T04:00:00Z";
const ticketText = (id: string, extra = "") =>
  `---\nid: ${id}\ntitle: ${id} のタイトル\nstatus: todo\npriority: medium # low | medium | high\nlabels: [frontend]\n${extra}created_at: ${ts}\nupdated_at: ${ts}\n---\n\n## 概要\n\n本文\n`;

async function fixture(files: Record<string, string>): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), "deguboard-store-"));
  dirs.push(root);
  await writeFile(path.join(root, "config.yaml"), "git:\n  remote: origin\n");
  for (const [rel, text] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, rel)), { recursive: true });
    await writeFile(path.join(root, rel), text);
  }
  return root;
}

describe("Store", () => {
  it("採番は墓標を含めた最大 + 1 になる", async () => {
    const root = await fixture({
      "tickets/t2.md": ticketText("t2"),
      "tickets/deleted/t9.md": "",
      "epics/e1.md": "",
    });
    const store = await Store.open(root);
    expect(store.nextId("ticket")).toBe("t10");
    expect(store.nextId("epic")).toBe("e2"); // 読めない e1 も番号を使う（索引には入らない）
    expect(store.nextId("iteration")).toBe("s1");
  });

  it("読めないファイルの番号も採番の最大に入り、同じ ID の作成は断って中身を変えない", async () => {
    // 4 種の文書それぞれに、スキーマに合わない最大の番号のファイルを置く（t10.md など）
    const brokenMarkdown = "## frontmatter なし\n";
    const brokenYaml = "title: [\n";
    const files = {
      "tickets/t10.md": brokenMarkdown,
      "epics/e10.md": brokenMarkdown,
      "iterations/s10.yaml": brokenYaml,
      "plans/p10.yaml": brokenYaml,
    };
    const root = await fixture(files);
    const store = await Store.open(root);
    expect(store.nextId("ticket")).toBe("t11");
    expect(store.nextId("epic")).toBe("e11");
    expect(store.nextId("iteration")).toBe("s11");
    expect(store.nextId("plan")).toBe("p11");

    // 次の番号で作ると、読めないファイルは変わらない
    await store.create("ticket", {
      id: "t11",
      title: "新規",
      status: "todo",
      depends_on: [],
      created_at: ts,
      updated_at: ts,
    });
    await store.create("epic", {
      id: "e11",
      title: "新規",
      status: "open",
      labels: [],
      created_at: ts,
      updated_at: ts,
    });
    await store.create("iteration", {
      id: "s11",
      name: "新規",
      goal: "",
      status: "planned",
    });
    await store.create("plan", {
      id: "p11",
      tickets: [],
      after: {},
      pending_approval: true,
      details: {},
    });
    expect(store.tickets.get("t11")?.data.title).toBe("新規");
    expect(store.epics.get("e11")?.data.title).toBe("新規");
    expect(store.iterations.get("s11")?.data.name).toBe("新規");
    expect(store.plans.get("p11")?.data.tickets).toEqual([]);

    // 読めないファイルと同じ番号では作れず、中身も変わらない
    const dup = {
      title: "重複",
      status: "todo",
      created_at: ts,
      updated_at: ts,
    };
    await expect(store.create("ticket", { ...dup, id: "t10" })).rejects.toMatchObject({
      code: "ALREADY_EXISTS",
    });
    await expect(store.create("epic", { ...dup, id: "e10", status: "open" })).rejects.toMatchObject(
      { code: "ALREADY_EXISTS" },
    );
    await expect(store.create("iteration", { id: "s10", name: "重複" })).rejects.toMatchObject({
      code: "ALREADY_EXISTS",
    });
    await expect(store.create("plan", { id: "p10", tickets: [] })).rejects.toMatchObject({
      code: "ALREADY_EXISTS",
    });
    for (const [rel, text] of Object.entries(files)) {
      expect(await readFile(path.join(root, rel), "utf8")).toBe(text);
    }
  });

  it("索引の後に別のプロセスが作ったファイルは、作成の直前に確かめて上書きしない", async () => {
    const root = await fixture({});
    const store = await Store.open(root);
    // 開いた後に、ほかのプロセス（CLI・git）が同じ番号のファイルを作った
    await mkdir(path.join(root, "tickets"), { recursive: true });
    await writeFile(path.join(root, "tickets/t3.md"), "## 別の人の書き込み\n");
    await expect(
      store.create("ticket", {
        id: "t3",
        title: "新規",
        status: "todo",
        created_at: ts,
        updated_at: ts,
      }),
    ).rejects.toMatchObject({ code: "ALREADY_EXISTS" });
    expect(await readFile(path.join(root, "tickets/t3.md"), "utf8")).toBe("## 別の人の書き込み\n");
  });

  it("t12 でも 12 でも同じチケットを引ける", async () => {
    const root = await fixture({ "tickets/t12.md": ticketText("t12") });
    const store = await Store.open(root);
    expect(store.resolve("ticket", "12")?.id).toBe("t12");
    expect(store.resolve("ticket", "t12")?.id).toBe("t12");
    expect(() => store.require("ticket", "t13")).toThrow(OperationError);
  });

  it("スキーマにないキーは読み書きの往復で消えない", async () => {
    const root = await fixture({ "tickets/t1.md": ticketText("t1", "estimate: 3\n") });
    const store = await Store.open(root);
    expect(store.tickets.get("t1")?.data["estimate"]).toBe(3);
    await store.update("ticket", "t1", { title: "新しい題" });
    const text = await readFile(path.join(root, "tickets/t1.md"), "utf8");
    expect(text).toContain("estimate: 3");
    expect(text).toContain("title: 新しい題");
  });

  it("frontmatter だけ更新しても本文とコメントとキー順が変わらない", async () => {
    const root = await fixture({ "tickets/t1.md": ticketText("t1") });
    const store = await Store.open(root);
    await store.update("ticket", "t1", { status: "in_progress", assignee: "eiki" });
    const text = await readFile(path.join(root, "tickets/t1.md"), "utf8");
    const keys = text
      .split("---")[1]!
      .trim()
      .split("\n")
      .map((l) => l.split(":")[0]);
    expect(keys).toEqual([
      "id",
      "title",
      "status",
      "priority",
      "labels",
      "created_at",
      "updated_at",
      "assignee",
    ]);
    expect(text).toContain("priority: medium # low | medium | high");
    expect(text).toContain("labels: [frontend]");
    expect(text.endsWith("---\n\n## 概要\n\n本文\n")).toBe(true);
  });

  it("読んだ Doc は YAML の Document を持たず、書き直しても値とコメントを保つ（t625）", async () => {
    const root = await fixture({ "tickets/t1.md": ticketText("t1", "estimate: 3 # 見積り\n") });
    const store = await Store.open(root);
    const doc = store.tickets.get("t1")!;
    expect("yaml" in doc).toBe(false);
    expect(doc.raw).toMatchObject({ id: "t1", estimate: 3 });
    const next = await store.update("ticket", "t1", { status: "in_progress" });
    expect(next.raw["status"]).toBe("in_progress");
    const text = await readFile(path.join(root, "tickets/t1.md"), "utf8");
    expect(text).toContain("estimate: 3 # 見積り");
    expect(text).toContain("priority: medium # low | medium | high");
  });

  it("壊れた YAML のチケットが 1 件あっても他は読め、Issue に path と理由が載る", async () => {
    const root = await fixture({
      "tickets/t1.md": ticketText("t1"),
      "tickets/t2.md": "---\nid: t2\ntitle: [\n---\n",
      "tickets/t3.md":
        "---\nid: t4\ntitle: x\nstatus: todo\ncreated_at: " +
        ts +
        "\nupdated_at: " +
        ts +
        "\n---\n",
      "tickets/t5.md": "## frontmatter なし\n",
    });
    const store = await Store.open(root);
    expect([...store.tickets.keys()]).toEqual(["t1"]);
    expect(store.issues.map((i) => [i.path, i.code])).toEqual([
      ["tickets/t2.md", "yaml_error"],
      ["tickets/t3.md", "id_mismatch"],
      ["tickets/t5.md", "frontmatter_missing"],
    ]);
  });

  it("スキーマに合わない更新は拒否され、ファイルは変わらない", async () => {
    const root = await fixture({ "tickets/t1.md": ticketText("t1") });
    const store = await Store.open(root);
    const before = await readFile(path.join(root, "tickets/t1.md"), "utf8");
    await expect(store.update("ticket", "t1", { status: "nope" })).rejects.toThrow(OperationError);
    expect(await readFile(path.join(root, "tickets/t1.md"), "utf8")).toBe(before);
    expect((await readdir(path.join(root, "tickets"))).filter((f) => f.endsWith(".tmp"))).toEqual(
      [],
    );
  });

  it("作成すると索引とファイルの両方に入り、削除すると墓標へ移る", async () => {
    const root = await fixture({});
    const store = await Store.open(root);
    const id = store.nextId("ticket");
    await store.create(
      "ticket",
      {
        id,
        title: "新規",
        status: "todo",
        depends_on: [],
        created_at: ts,
        updated_at: ts,
      },
      "## 概要\n",
    );
    expect(store.tickets.get("t1")?.data.title).toBe("新規");
    const text = await readFile(path.join(root, "tickets/t1.md"), "utf8");
    expect(text).toContain("depends_on: []");
    expect(text.endsWith("---\n## 概要\n")).toBe(true);
    await expect(
      store.create("ticket", {
        id,
        title: "重複",
        status: "todo",
        created_at: ts,
        updated_at: ts,
      }),
    ).rejects.toThrow(/already exists/);
    await store.deleteTicket("t1");
    expect(store.tickets.size).toBe(0);
    expect(await readdir(path.join(root, "tickets/deleted"))).toEqual(["t1.md"]);
    expect(store.nextId("ticket")).toBe("t2");
  });

  it("workflow.yaml がなければ Core の既定で読み、誤りのある定義は使わず Issue になり、書き直せば読める", async () => {
    const root = await fixture({});
    const store = await Store.open(root);
    expect(store.issues).toEqual([]);
    expect(store.workflow).toMatchObject({ exists: false, resolved: DEFAULT_WORKFLOW });

    await writeFile(
      path.join(root, "workflow.yaml"),
      "boundaries:\n  - { from: review, to: done, requires: [nope] }\n",
    );
    await store.rescan();
    expect(store.workflow).toBeUndefined();
    expect(store.issues.map((i) => [i.path, i.code])).toEqual([
      ["workflow.yaml", "workflow_condition_unknown"],
    ]);
    expect(() => store.requireWorkflow()).toThrow(/workflow\.yaml has errors/);

    await store.writeWorkflow({ states: { todo: { label: "Backlog" } } }, "カンバンの Workflow");
    const text = await readFile(path.join(root, "workflow.yaml"), "utf8");
    expect(text.startsWith("# カンバンの Workflow\n")).toBe(true);
    expect(store.issues).toEqual([]);
    expect(store.workflow?.resolved.labels).toMatchObject({ todo: "Backlog", review: "Review" });
    // 開き直しても同じ
    expect((await Store.open(root)).workflow).toEqual(store.workflow);
  });

  it("前の版の workflows/ は読まない。前の版が書いたチケットの workflow は誤りにせずに読み、値に出さない。workflow.yaml がない間は workflows/ が残ることを警告する", async () => {
    const root = await fixture({
      "tickets/t1.md": ticketText("t1", "workflow: custom\n"),
      "workflows/custom.yaml":
        "id: custom\nname: Custom\ntransitions:\n  - { from: todo, to: done, by: [] }\n",
      "workflows/broken.yaml": "id: [\n",
    });
    const store = await Store.open(root);
    // 中身は読まない（壊れたファイルも指摘しない）。by の制限が黙って既定に戻るので、残っていることだけを警告する
    expect(store.issues).toEqual([
      {
        severity: "warning",
        code: "retired_workflows_dir",
        path: "workflows",
        message: expect.stringContaining("dg workflow set"),
      },
    ]);
    expect(store.workflow).toMatchObject({ exists: false, resolved: DEFAULT_WORKFLOW });
    expect(store.tickets.get("t1")?.data).not.toHaveProperty("workflow");
    expect(checkReferences(store)).toEqual([]);

    // workflow.yaml を置けば警告は消える（残った workflows/ は workflow set が消す）
    await writeFile(path.join(root, "workflow.yaml"), "wip:\n  review: 1\n");
    await store.rescan();
    expect(store.issues).toEqual([]);
    expect(store.workflow?.exists).toBe(true);
  });

  it("config は既定値で補われ、部分的に書き換えられる", async () => {
    const root = await fixture({});
    const store = await Store.open(root);
    expect(store.config.git.remote).toBe("origin");
    await store.writeConfig({ commit: { mode: "each" } });
    expect(store.config.commit.mode).toBe("each");
    expect(
      (await readFile(path.join(root, "config.yaml"), "utf8")).startsWith(
        "git:\n  remote: origin\n",
      ),
    ).toBe(true);
  });

  it("前の版が書いた config の default_workflow は誤りにせずに読み、値に出さず、config を書くときに消える", async () => {
    const root = await fixture({});
    const config = path.join(root, "config.yaml");
    await writeFile(config, "default_workflow: custom # 前の版のキー\ncommit:\n  mode: batch\n");
    const store = await Store.open(root);
    expect(store.issues).toEqual([]);
    expect(store.config).not.toHaveProperty("default_workflow");
    expect(store.config.commit.mode).toBe("batch");
    // 読むだけではファイルを変えない
    expect(await readFile(config, "utf8")).toContain("default_workflow: custom");
    const written = await store.writeConfig({ commit: { mode: "each" } });
    expect(written).not.toHaveProperty("default_workflow");
    expect(await readFile(config, "utf8")).toBe("commit:\n  mode: each\n");
  });

  it("前の版の full_check を持つチケットと actions.* を持つ config.yaml は、誤りなく読めて操作でき、チケットを書くときに full_check だけが消える（t1668）", async () => {
    const ticket = `---\nid: t1\ntitle: 前のチケット\nstatus: done\nfull_check:\n  seconds: 212\n  commit: ${"a".repeat(40)}\n  at: ${ts}\nestimate: 3\ncreated_at: ${ts}\nupdated_at: ${ts}\n---\n\n本文\n`;
    const config =
      "commit:\n  mode: each\nactions:\n  test: [mise, run, verify:fast]\n  light_test: []\n  light_paths: []\n  pre_review_test: [mise, run, verify:related]\n";
    const root = await fixture({ "tickets/t1.md": ticket, "config.yaml": config });
    const store = await Store.open(root);
    // どちらも誤りにしない。config の全体は既定に戻らず、ほかの値は読める（なくした項目の警告は validate と config show が出す）
    expect(store.issues).toEqual([]);
    expect(store.teamConfigError).toBeUndefined();
    expect(store.config.commit.mode).toBe("each");
    expect(store.verifySettings().config).toEqual({ kind: "read", verify: {} });
    const read = store.tickets.get("t1")!.data;
    expect(read).not.toHaveProperty("full_check");
    expect(read.verify_runs).toBeUndefined();
    // 読むだけではファイルを変えない
    expect(await readFile(path.join(root, "tickets/t1.md"), "utf8")).toBe(ticket);
    // config のほかの項目を書ける（残った actions.* は人が消すまで残す）
    await store.writeConfig({ verify: { fast: ["mise", "run", "verify:fast"] } });
    const written = await readFile(path.join(root, "config.yaml"), "utf8");
    expect(written).toContain("pre_review_test");
    expect(written).toContain("verify:\n  fast:");
    // チケットを書くと full_check だけが消え、ほかのキーは残る
    await store.update("ticket", "t1", { title: "直した" });
    expect(await readFile(path.join(root, "tickets/t1.md"), "utf8")).toBe(
      `---\nid: t1\ntitle: 直した\nstatus: done\nestimate: 3\ncreated_at: ${ts}\nupdated_at: ${ts}\n---\n\n本文\n`,
    );
  });

  it("project を持たないチケット・Epic・Iteration・Plan を作成・読み書きでき、project を持つ前のファイルは読めて、書くときに project が消える", async () => {
    // 前の dg が書いた形（どれも project: default を持つ）。コメントとスキーマにないキーも置く
    const legacy = {
      "tickets/t1.md": `---\nid: t1\nproject: default # 前の版のキー\ntitle: 前のチケット\nstatus: todo\nestimate: 3\ncreated_at: ${ts}\nupdated_at: ${ts}\n---\n\n本文\n`,
      "epics/e1.md": `---\nid: e1\nproject: default\ntitle: 前の Epic\nstatus: open\ncreated_at: ${ts}\nupdated_at: ${ts}\n---\n\n本文\n`,
      "iterations/s1.yaml": "id: s1\nproject: default\nname: 前の Iteration\nstatus: planned\n",
      "plans/p1.yaml": "id: p1\nproject: default\ntickets:\n  - t1\n",
    };
    const root = await fixture(legacy);
    const store = await Store.open(root);
    // 読める。値には project を出さない
    expect(store.issues).toEqual([]);
    for (const doc of [
      store.tickets.get("t1"),
      store.epics.get("e1"),
      store.iterations.get("s1"),
      store.plans.get("p1"),
    ]) {
      expect(doc).toBeDefined();
      expect(doc?.data).not.toHaveProperty("project");
    }
    // 読むだけではファイルを変えない
    for (const [rel, text] of Object.entries(legacy))
      expect(await readFile(path.join(root, rel), "utf8")).toBe(text);
    // 書くと project だけが消え、ほかのキーは残る
    await store.update("ticket", "t1", { title: "直した" });
    await store.update("epic", "e1", { title: "直した" });
    await store.update("iteration", "s1", { goal: "目標" });
    await store.update("plan", "p1", { pending_approval: false });
    const written = async (rel: string) => readFile(path.join(root, rel), "utf8");
    for (const rel of Object.keys(legacy)) expect(await written(rel)).not.toContain("project");
    expect(await written("tickets/t1.md")).toBe(
      `---\nid: t1\ntitle: 直した\nstatus: todo\nestimate: 3\ncreated_at: ${ts}\nupdated_at: ${ts}\n---\n\n本文\n`,
    );
    expect(await written("iterations/s1.yaml")).toBe(
      "id: s1\nname: 前の Iteration\nstatus: planned\ngoal: 目標\n",
    );

    // project を持たない文書を作って、読み直して、書ける
    await store.create("ticket", {
      id: "t2",
      title: "新規",
      status: "todo",
      created_at: ts,
      updated_at: ts,
    });
    await store.create("epic", {
      id: "e2",
      title: "新規",
      status: "open",
      created_at: ts,
      updated_at: ts,
    });
    await store.create("iteration", { id: "s2", name: "新規" });
    await store.create("plan", { id: "p2", tickets: ["t2"] });
    const reopened = await Store.open(root);
    expect(reopened.issues).toEqual([]);
    expect(reopened.tickets.get("t2")?.data.title).toBe("新規");
    expect(reopened.epics.get("e2")?.data.title).toBe("新規");
    expect(reopened.iterations.get("s2")?.data.name).toBe("新規");
    expect(reopened.plans.get("p2")?.data.tickets).toEqual(["t2"]);
    await reopened.update("ticket", "t2", { status: "in_progress" });
    await reopened.update("plan", "p2", { pending_approval: false });
    for (const rel of ["tickets/t2.md", "epics/e2.md", "iterations/s2.yaml", "plans/p2.yaml"])
      expect(await written(rel)).not.toContain("project");
  });

  it("labels を持つ前の Epic は検証が通って読め、値に labels を出さず、書くときに labels だけが消える。チケットの labels は残る", async () => {
    // 前の dg が書いた形。今のスキーマでは読まない形（文字列）の labels も、やめた項目なので誤りにしない
    const legacy = {
      "epics/e1.md": `---\nid: e1\ntitle: 前の Epic\nstatus: open\nlabels: [core, cli]\nowner: maji\ncreated_at: ${ts}\nupdated_at: ${ts}\n---\n\n本文\n`,
      "epics/e2.md": `---\nid: e2\ntitle: 形の違う labels\nstatus: open\nlabels: core\ncreated_at: ${ts}\nupdated_at: ${ts}\n---\n\n本文\n`,
      "tickets/t1.md": ticketText("t1", "epic: e1\n"),
    };
    const root = await fixture(legacy);
    const store = await Store.open(root);
    expect(store.issues).toEqual([]);
    expect(checkReferences(store)).toEqual([]);
    for (const id of ["e1", "e2"] as const)
      expect(store.epics.get(id)?.data).not.toHaveProperty("labels");
    expect(store.epics.get("e1")?.data["owner"]).toBe("maji");
    expect(store.tickets.get("t1")?.data.labels).toEqual(["frontend"]);
    // 読むだけではファイルを変えない
    for (const [rel, text] of Object.entries(legacy))
      expect(await readFile(path.join(root, rel), "utf8")).toBe(text);
    await store.update("epic", "e1", { title: "直した" });
    await store.update("ticket", "t1", { title: "直した" });
    expect(await readFile(path.join(root, "epics/e1.md"), "utf8")).toBe(
      `---\nid: e1\ntitle: 直した\nstatus: open\nowner: maji\ncreated_at: ${ts}\nupdated_at: ${ts}\n---\n\n本文\n`,
    );
    expect(await readFile(path.join(root, "tickets/t1.md"), "utf8")).toContain(
      "labels: [frontend]",
    );
  });

  it("参照の整合を検査し、依存の循環を見つける", async () => {
    const root = await fixture({
      "tickets/t1.md": ticketText("t1", "depends_on: [t2]\nepic: e9\n"),
      "tickets/t2.md": ticketText("t2", "depends_on: [t1]\niteration: s1\n"),
    });
    const store = await Store.open(root);
    const codes = checkReferences(store)
      .map((i) => i.code)
      .sort();
    expect(codes).toEqual(["depends_on_cycle", "epic_missing", "iteration_missing"]);
    expect(wouldCreateCycle(store, "t3", ["t1"])).toBe(false);
    expect(wouldCreateCycle(store, "t1", ["t2"])).toBe(true);
  });

  it("Run を JSON で書いて読み直すと、null と estimated とスキーマにないキーが残る", async () => {
    const id = "r20261031-041500-3fa2";
    const root = await fixture({ "tickets/t1.md": ticketText("t1") });
    const store = await Store.open(root);
    await store.create("run", {
      id,
      ticket: "t1",
      step: "implement",
      agent: "claude-code",
      model: null,
      started_at: ts,
      finished_at: null,
      result: null,
      error: null,
      retries: 0,
      usage: { ...emptyUsage(), input: 1200, estimated: true, reasoning: 5 },
      files: ["src/a.ts"],
    });
    const text = await readFile(path.join(root, `runs/${id}.json`), "utf8");
    expect(JSON.parse(text)).toMatchObject({ model: null, usage: { output: null } });
    expect(text.endsWith("}\n")).toBe(true);

    // 別の版の dg が足したキーを置いてから、読み直して更新する
    const raw = JSON.parse(text);
    await writeFile(
      path.join(root, `runs/${id}.json`),
      JSON.stringify({ ...raw, future: { a: 1 } }),
    );
    const reopened = await Store.open(root);
    expect(reopened.issues).toEqual([]);
    const run = reopened.runs.get(id)!.data;
    expect(run.model).toBeNull();
    expect(run.usage).toEqual({ ...emptyUsage(), input: 1200, estimated: true, reasoning: 5 });
    await reopened.update("run", id, {
      finished_at: "2026-10-31T05:00:00Z",
      result: "success",
    });
    const after = JSON.parse(await readFile(path.join(root, `runs/${id}.json`), "utf8"));
    expect(after).toMatchObject({
      result: "success",
      model: null,
      error: null,
      files: ["src/a.ts"],
      future: { a: 1 },
      usage: { input: 1200, output: null, estimated: true, reasoning: 5 },
    });
    expect(Object.keys(after).slice(0, 2)).toEqual(["id", "ticket"]);
    expect(checkReferences(reopened).filter((i) => i.path.startsWith("runs/"))).toEqual([]);
  });

  it("読めない Run は Issue になり、ほかの Run とチケットの読み込みは止まらない", async () => {
    const good = (id: string, ticket = "t1") =>
      JSON.stringify({
        id,
        ticket,
        step: "review",
        agent: "codex",
        model: "gpt",
        started_at: ts,
        finished_at: ts,
        result: "failure",
        error: "テストが落ちた",
        retries: 2,
        usage: emptyUsage(),
      });
    const root = await fixture({
      "tickets/t1.md": ticketText("t1"),
      "runs/r20261031-040000-0001.json": good("r20261031-040000-0001"),
      "runs/r20261031-040000-0002.json": "{ 壊れた",
      "runs/r20261031-040000-0003.json": good("r20261031-040000-0003").replace(
        '"failure"',
        '"done"',
      ),
      "runs/r20261031-040000-0004.json": good("r20261031-040000-0005"),
      "runs/r20261031-040000-0006.json": "[]",
      "runs/r1.json": good("r1"),
      "runs/r20261031-040000-0007.json": good("r20261031-040000-0007", "t9"),
    });
    const store = await Store.open(root);
    expect([...store.tickets.keys()]).toEqual(["t1"]);
    expect([...store.runs.keys()]).toEqual(["r20261031-040000-0001", "r20261031-040000-0007"]);
    expect(store.issues.map((i) => [i.path, i.severity, i.code])).toEqual([
      ["runs/r1.json", "warning", "unexpected_file"],
      ["runs/r20261031-040000-0002.json", "error", "json_error"],
      ["runs/r20261031-040000-0003.json", "error", "schema_error"],
      ["runs/r20261031-040000-0004.json", "error", "id_mismatch"],
      ["runs/r20261031-040000-0006.json", "error", "json_error"],
    ]);
    const runRefs = checkReferences(store).filter((i) => i.path.startsWith("runs/"));
    expect(runRefs.map((i) => [i.id, i.code])).toEqual([
      ["r20261031-040000-0007", "ticket_missing"],
    ]);
  });
  it("rescan は変わっていないファイルを読み直さず、書き換え・追加・削除したファイルだけを取り込む", async () => {
    const root = await fixture({
      "tickets/t1.md": ticketText("t1"),
      "tickets/t2.md": ticketText("t2"),
      "tickets/t3.md": "---\nid: t3\ntitle: [\n---\n",
    });
    // 時計を進め、どのファイルも更新が十分に古いものとして覚えさせる
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000);
    const store = await Store.open(root);
    await store.writeWorkflow({ wip: { review: 2 } });
    // 自分で書いた Workflow の 1 ファイルだけを読み直す
    await store.rescan();
    const files = store.lastScan.read + store.lastScan.reused;
    expect(store.lastScan.read).toBe(1);
    const before = store.tickets.get("t1");

    await store.rescan();
    expect(store.lastScan).toEqual({ read: 0, reused: files });
    // 前の結果をそのまま使い、読めないファイルの Issue も残る
    expect(store.tickets.get("t1")).toBe(before);
    expect(store.issues.map((i) => [i.path, i.code])).toEqual([["tickets/t3.md", "yaml_error"]]);
    expect(store.workflow?.resolved.wip).toEqual({ review: 2 });

    // 同じ大きさで同じファイルに上書きする。経過時間に頼らないよう、更新時刻は前と違う値に決めて付ける
    const t1 = path.join(root, "tickets/t1.md");
    await writeFile(t1, ticketText("t1").replace("本文", "本日"));
    await utimes(t1, new Date("2020-01-01T00:00:00Z"), new Date("2020-01-01T00:00:00Z"));
    await writeFile(path.join(root, "tickets/t4.md"), ticketText("t4"));
    await unlink(path.join(root, "tickets/t2.md"));
    await store.rescan();
    expect(store.lastScan).toEqual({ read: 2, reused: files - 2 });
    expect([...store.tickets.keys()]).toEqual(["t1", "t4"]);
    expect(store.tickets.get("t1")?.body).toContain("本日");
  });

  it("localDir を渡すと個人の config.yaml を重ねて読み、無ければ読まず、あれば変わらない間は読み直さない（t437）", async () => {
    const root = await fixture({});
    const localDir = await mkdtemp(path.join(os.tmpdir(), "deguboard-store-local-"));
    dirs.push(localDir);
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000);
    // 無い：チームの値のまま。読み直した数にも数えない
    const store = await Store.open(root, { localDir });
    const files = store.lastScan.read;
    expect(store.config.commit.mode).toBe("batch");
    expect(store.localConfig).toEqual({});
    await store.rescan();
    expect(store.lastScan).toEqual({ read: 0, reused: files });
    // 置くと次の rescan で重なり、変わらなければ覚えた結果を使う
    await writeFile(
      path.join(localDir, "config.yaml"),
      "commit:\n  mode: each\nmerge:\n  delete_branch: true\n",
    );
    await store.rescan();
    expect(store.lastScan.read).toBe(1);
    expect(store.config.commit.mode).toBe("each");
    expect(store.teamConfig.commit.mode).toBe("batch");
    expect(store.localConfig).toEqual({ "commit.mode": "each" });
    expect(store.issues.map((i) => [i.severity, i.code, i.path])).toEqual([
      ["warning", "local_config_ignored", "deguboard-local/config.yaml"],
    ]);
    await store.rescan();
    expect(store.lastScan).toEqual({ read: 0, reused: files + 1 });
    expect(store.config.commit.mode).toBe("each");
    // writeLocalConfig は無視されている項目（merge.delete_branch）を残して葉だけ書き、消して空になればファイルも消す
    await store.writeLocalConfig("models.light", "sonnet");
    expect(await readFile(path.join(localDir, "config.yaml"), "utf8")).toContain(
      "delete_branch: true",
    );
    expect(store.config.models.light).toBe("sonnet");
    await store.writeLocalConfig("commit.mode", undefined);
    expect(store.config.commit.mode).toBe("batch");
    expect(store.localConfig).toEqual({ "models.light": "sonnet" });
    // 新たに無視される項目（チーム専用）を書こうとすると拒む。前から無視されている merge.delete_branch は書き換えても拒まない
    await expect(store.writeLocalConfig("metrics.read_transcripts", true)).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
    });
    await store.writeLocalConfig("merge.delete_branch", false);
    expect(store.config.merge.delete_branch).toBe(false);
    // localDir を渡さなければ個人の設定は書けない
    const plain = await Store.open(root);
    await expect(plain.writeLocalConfig("commit.mode", "each")).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
    });
  });

  it("個人の config.yaml がマップでない（`- a` や `42`）ときは schema_error の警告を出し、個人の設定を無視してチームの値で動く", async () => {
    for (const text of ["- a\n- b\n", "42\n"]) {
      const root = await fixture({});
      const localDir = await mkdtemp(path.join(os.tmpdir(), "deguboard-store-local-"));
      dirs.push(localDir);
      await writeFile(path.join(localDir, "config.yaml"), text);
      const store = await Store.open(root, { localDir });
      expect(store.localConfig).toEqual({});
      expect(store.config.commit.mode).toBe("batch");
      expect(store.issues.map((i) => [i.severity, i.code, i.path])).toEqual([
        ["warning", "schema_error", "deguboard-local/config.yaml"],
      ]);
      expect(store.issues[0]?.message).toContain("Not a key-value map");
    }
  });

  it("更新が新しいファイルは印が同じでも覚えずに毎回読み、時刻が過ぎてから覚える", async () => {
    const root = await fixture({ "tickets/t1.md": ticketText("t1") });
    const now = vi.spyOn(Date, "now");
    const base = Date.now();
    // 書いた直後：同じ刻みの中で書き直されても印が変わらないことがあるので、覚えない
    now.mockReturnValue(base);
    const store = await Store.open(root);
    const files = store.lastScan.read;
    await store.rescan();
    expect(store.lastScan).toEqual({ read: files, reused: 0 });
    // 刻みの中で同じ大きさに書き直す。覚えていないので、印が変わっても変わらなくても取り込む
    await writeFile(path.join(root, "tickets/t1.md"), ticketText("t1").replace("本文", "本日"));
    await store.rescan();
    expect(store.tickets.get("t1")?.body).toContain("本日");
    // 幅（3 秒）を過ぎたら覚え、次からは読み直さない
    now.mockReturnValue(base + 10_000);
    await store.rescan();
    expect(store.lastScan).toEqual({ read: files, reused: 0 });
    await store.rescan();
    expect(store.lastScan).toEqual({ read: 0, reused: files });
  });
});

describe("ディスクに残した読みの結果", () => {
  /** 比べる索引の中身。キャッシュの有無で同じになることを確かめる */
  const contents = (store: Store) => ({
    tickets: [...store.tickets.values()],
    workflow: store.workflow,
    config: store.config,
    issues: store.issues,
  });

  /** 読めないチケットと Workflow を含むデータと、キャッシュの置き場所。時計を進め、どのファイルも更新が十分に古いものとして覚えさせる */
  async function cachedFixture() {
    const root = await fixture({
      "tickets/t1.md": ticketText("t1"),
      "tickets/t2.md": ticketText("t2"),
      "tickets/t3.md": "---\nid: t3\ntitle: [\n---\n",
    });
    const cacheDir = path.join(root, "..", `${path.basename(root)}-cache`);
    dirs.push(cacheDir);
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000);
    await (await Store.open(root)).writeWorkflow({ wip: { review: 2 } });
    const open = () => Store.open(root, { cacheDir });
    const cacheFile = async () => {
      const files = await readdir(cacheDir);
      expect(files).toHaveLength(1);
      return path.join(cacheDir, files[0]!);
    };
    return { root, cacheDir, open, cacheFile, plain: () => Store.open(root) };
  }

  it("別に開いたストア（次の CLI の呼び出し）は、変わっていないファイルを読み直さず解析もしない。変わったファイルだけを読む", async () => {
    const { root, open, plain } = await cachedFixture();
    const first = await open();
    const files = first.lastScan.read;
    expect(first.lastScan).toEqual({ read: files, reused: 0 });

    const second = await open();
    expect(second.lastScan).toEqual({ read: 0, reused: files });
    expect(contents(second)).toEqual(contents(await plain()));

    // 書き換え・追加・削除したファイルだけを読む
    const t1 = path.join(root, "tickets/t1.md");
    await writeFile(t1, ticketText("t1").replace("本文", "本日"));
    await utimes(t1, new Date("2020-01-01T00:00:00Z"), new Date("2020-01-01T00:00:00Z"));
    await writeFile(path.join(root, "tickets/t4.md"), ticketText("t4"));
    await unlink(path.join(root, "tickets/t2.md"));
    const third = await open();
    expect(third.lastScan).toEqual({ read: 2, reused: files - 2 });
    expect([...third.tickets.keys()]).toEqual(["t1", "t4"]);
    expect(third.tickets.get("t1")?.body).toContain("本日");
    expect(contents(third)).toEqual(contents(await plain()));
    expect((await open()).lastScan).toEqual({ read: 0, reused: files });
  });

  it("鍵（dg の版・キャッシュの形・読みのコード）の違うキャッシュは使わずに読み直す", async () => {
    const { root, open, cacheFile } = await cachedFixture();
    const files = (await open()).lastScan.read;
    const file = await cacheFile();
    // dg の版・読みのコードの印（スキーマを変えた作り直し）・キャッシュの形の版のどれが違っても使わない
    for (const changed of [{ version: "0.0.1" }, { code: "0".repeat(64) }, { format: 0 }]) {
      const saved = JSON.parse(await readFile(file, "utf8")) as {
        key: string;
        entries: Record<string, { stamp: string; value: { ok: boolean; doc: { body: string } } }>;
      };
      const key = JSON.parse(saved.key) as Record<string, unknown>;
      expect(key).toMatchObject({ format: 2, root: path.resolve(root) });
      expect(key["version"]).toMatch(/^\d+\.\d+\.\d+/);
      expect(key["code"]).toMatch(/^[0-9a-f]{64}$/);
      // 同じ印のまま値だけを差し替え、鍵の違う dg が書いたキャッシュに見せる。使えば本文が変わって見える
      saved.entries["tickets/t1.md"]!.value.doc.body = "古い版の値";
      await writeFile(
        file,
        JSON.stringify({ ...saved, key: JSON.stringify({ ...key, ...changed }) }),
      );
      const store = await open();
      expect(store.lastScan, JSON.stringify(changed)).toEqual({ read: files, reused: 0 });
      expect(store.tickets.get("t1")?.body).toContain("本文");
    }
  });

  it("キャッシュを消しても、壊れたもの・形の違うものを置いても、ストアの結果は同じになる", async () => {
    const { cacheDir, open, cacheFile, plain } = await cachedFixture();
    const files = (await open()).lastScan.read;
    const expected = contents(await plain());
    const file = await cacheFile();
    const good = await readFile(file, "utf8");
    const broken = [
      good.slice(0, good.length / 2),
      "",
      "[]",
      JSON.stringify({ key: JSON.parse(good).key, entries: [] }),
      JSON.stringify({ key: JSON.parse(good).key, entries: { "tickets/t1.md": { stamp: 1 } } }),
    ];
    for (const text of broken) {
      await writeFile(file, text);
      const store = await open();
      expect(store.lastScan).toEqual({ read: files, reused: 0 });
      expect(contents(store)).toEqual(expected);
      // 読み直した結果で書き直し、次からは使える
      expect((await open()).lastScan).toEqual({ read: 0, reused: files });
    }
    await rm(cacheDir, { recursive: true });
    const store = await open();
    expect(store.lastScan).toEqual({ read: files, reused: 0 });
    expect(contents(store)).toEqual(expected);
  });

  it("並んで動く dg が古い索引のキャッシュを後から書いても、他のプロセスが書き換えたファイルは読み直す", async () => {
    const { root, open, cacheFile } = await cachedFixture();
    const a = await open();
    const files = a.lastScan.read;
    // 遅いプロセスが書き換え前に覚えたキャッシュ
    const stale = await readFile(await cacheFile(), "utf8");
    // 別のプロセスが t1 を同じ大きさに書き換え、時刻も古い値に付け直す
    const b = await open();
    await b.update("ticket", "t1", { title: "t1 の新しい題" });
    const t1 = path.join(root, "tickets/t1.md");
    await utimes(t1, new Date("2020-01-01T00:00:00Z"), new Date("2020-01-01T00:00:00Z"));
    // 遅いプロセスが古いキャッシュを最後に書いた
    await writeFile(await cacheFile(), stale);
    const c = await open();
    expect(c.lastScan).toEqual({ read: 1, reused: files - 1 });
    expect(c.tickets.get("t1")?.data.title).toBe("t1 の新しい題");
    // 古い索引を持つ a も、rescan で取り込む
    await a.rescan();
    expect(a.tickets.get("t1")?.data.title).toBe("t1 の新しい題");
  });

  it("読めるキャッシュがなく書き直すときは、鍵の違うキャッシュを新しい 3 つだけ残し、古い一時ファイルも消す", async () => {
    const { cacheDir, open } = await cachedFixture();
    await mkdir(cacheDir, { recursive: true });
    const others = ["a", "b", "c", "d", "e"].map((n) => path.join(cacheDir, `${n}.json`));
    for (const [i, file] of others.entries()) {
      await writeFile(file, "{}");
      const at = new Date(Date.UTC(2026, 0, 1 + i));
      await utimes(file, at, at);
    }
    const tmp = path.join(cacheDir, ".x.json.1.ab.tmp");
    await writeFile(tmp, "");
    await utimes(tmp, new Date("2020-01-01T00:00:00Z"), new Date("2020-01-01T00:00:00Z"));
    await open();
    const left = await readdir(cacheDir);
    expect(left.filter((f) => others.some((o) => o.endsWith(`/${f}`))).sort()).toEqual([
      "c.json",
      "d.json",
      "e.json",
    ]);
    expect(left).toHaveLength(4);
  });

  it("cacheDir を渡さなければディスクに何も残さない", async () => {
    const { cacheDir, plain } = await cachedFixture();
    await plain();
    await expect(readdir(cacheDir)).rejects.toMatchObject({ code: "ENOENT" });
  });
});
