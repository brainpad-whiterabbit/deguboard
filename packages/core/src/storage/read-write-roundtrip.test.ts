// データの種類ごとの、読み書きの往復（フレーム read-write-roundtrip。DT-1・DT-2）。
// 種類をまたいで同じ形で回し、どの種類でも、書くと頼んだ項目だけが変わることと、読めないファイルがほかを止めないことを確かめる。
// やめた項目（RETIRED_*_KEYS・なくした config の項目）は種類ごとに違うので、store.test.ts と commands/ の結合テストにある

import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { amendRunning, closeRun } from "../run/record.js";
import { Store, type EntityKind } from "./store.js";

type FsPromises = typeof import("node:fs/promises");

/** 読むと失敗させるファイル。権限に頼ると root で動くテストでは失敗しないので、fs の呼び出しを失敗させる */
const unreadable = vi.hoisted(() => new Set<string>());

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<FsPromises>();
  const read = async (...args: Parameters<FsPromises["readFile"]>) => {
    if (unreadable.has(String(args[0]))) throw new Error("EACCES: 読めない");
    return actual.readFile(...args);
  };
  return { ...actual, readFile: read as FsPromises["readFile"] };
});

const dirs: string[] = [];
afterEach(async () => {
  unreadable.clear();
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

async function tempDir(files: Record<string, string>): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), "deguboard-roundtrip-"));
  dirs.push(root);
  for (const [rel, text] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, rel)), { recursive: true });
    await writeFile(path.join(root, rel), text);
  }
  return root;
}

const ts = "2026-10-31T04:00:00Z";
const sha = "a".repeat(40);
const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

interface KindCase {
  kind: EntityKind;
  /** 読めるファイルの ID と、読めないファイルに使う ID */
  id: string;
  brokenIds: [string, string, string, string, string, string];
  fileOf(id: string): string;
  /** 省ける項目を省き、知らない項目を最上位（memo）と入れ子（future）に持つファイル。YAML には人のコメントも置く */
  text: string;
  /** 省いた項目を補う既定の値（読んだ値にだけ出る） */
  defaults: Record<string, unknown>;
  /** 読んだ値に残る知らない項目 */
  unknown: Record<string, unknown>;
  patch: Record<string, unknown>;
  /** patch を当てたとき、ファイルの中で変わる所（前 → 後） */
  change: [from: string, to: string];
  /** 構文が壊れた中身と、そのときの code */
  syntax: [text: string, code: string][];
}

const KINDS: KindCase[] = [
  {
    kind: "ticket",
    id: "t1",
    brokenIds: ["t11", "t12", "t13", "t14", "t15", "t16"],
    fileOf: (id) => `tickets/${id}.md`,
    text: `---\nid: t1 # 人のコメント\ntitle: 前の題\nstatus: done\nmemo: 残す # 知らない項目\nmerged:\n  commit: ${sha}\n  head: ${sha}\n  at: ${ts}\n  by: eiki\n  future: 1\ncreated_at: ${ts}\nupdated_at: ${ts}\n---\n\n## 概要\n\n本文\n`,
    defaults: { priority: "medium", labels: [], depends_on: [] },
    unknown: { memo: "残す", merged: { future: 1 } },
    patch: { title: "後の題" },
    change: ["title: 前の題", "title: 後の題"],
    syntax: [
      ["---\nid: t11\ntitle: [\n---\n", "yaml_error"],
      ["本文だけ\n", "frontmatter_missing"],
      ["---\nid: t13\n", "frontmatter_unterminated"],
    ],
  },
  {
    kind: "epic",
    id: "e1",
    brokenIds: ["e11", "e12", "e13", "e14", "e15", "e16"],
    fileOf: (id) => `epics/${id}.md`,
    text: `---\nid: e1 # 人のコメント\ntitle: 前の題\nstatus: open\nmemo: 残す # 知らない項目\nbase_created:\n  branch: feature/e1\n  at: ${ts}\n  by: eiki\n  ticket: t1\n  future: 1\ncreated_at: ${ts}\nupdated_at: ${ts}\n---\n\n## 概要\n\n本文\n`,
    defaults: {},
    unknown: { memo: "残す", base_created: { future: 1 } },
    patch: { title: "後の題" },
    change: ["title: 前の題", "title: 後の題"],
    syntax: [
      ["---\nid: e11\ntitle: [\n---\n", "yaml_error"],
      ["本文だけ\n", "frontmatter_missing"],
      ["---\nid: e13\n", "frontmatter_unterminated"],
    ],
  },
  {
    kind: "iteration",
    id: "s1",
    brokenIds: ["s11", "s12", "s13", "s14", "s15", "s16"],
    fileOf: (id) => `iterations/${id}.yaml`,
    text: `id: s1 # 人のコメント\nname: 前の名前\nmemo: 残す # 知らない項目\ncheckpoints:\n  - name: audit\n    at: ${ts}\n    by: eiki\n    future: 1\n`,
    defaults: { goal: "", status: "planned" },
    unknown: { memo: "残す", checkpoints: [{ future: 1 }] },
    patch: { name: "後の名前" },
    change: ["name: 前の名前", "name: 後の名前"],
    syntax: [["name: [\n", "yaml_error"]],
  },
  {
    kind: "plan",
    id: "p1",
    brokenIds: ["p11", "p12", "p13", "p14", "p15", "p16"],
    fileOf: (id) => `plans/${id}.yaml`,
    text: `id: p1 # 人のコメント\napproved_by: 前の人\nmemo: 残す # 知らない項目\ndetails:\n  t1:\n    scope: 範囲\n    future: 1\n`,
    defaults: { tickets: [], after: {}, pending_approval: true },
    unknown: { memo: "残す", details: { t1: { future: 1 } } },
    patch: { approved_by: "後の人" },
    change: ["approved_by: 前の人", "approved_by: 後の人"],
    syntax: [["tickets: [\n", "yaml_error"]],
  },
  {
    kind: "run",
    id: "r20261031-040000-0001",
    brokenIds: [
      "r20261031-040000-0011",
      "r20261031-040000-0012",
      "r20261031-040000-0013",
      "r20261031-040000-0014",
      "r20261031-040000-0015",
      "r20261031-040000-0016",
    ],
    fileOf: (id) => `runs/${id}.json`,
    // retry_reasons・tools・session・review などの項目ができる前の形でもある
    text: json({
      id: "r20261031-040000-0001",
      ticket: "t1",
      step: "implement",
      agent: "claude-code",
      model: null,
      started_at: ts,
      finished_at: ts,
      result: "failure",
      error: "前の理由",
      retries: 0,
      usage: { input: null, output: null, cache_read: null, cache_write: null, future: 1 },
      memo: "残す",
    }),
    defaults: {
      retry_reasons: [],
      tools: null,
      session: null,
      review: null,
      waited_seconds: null,
      check_seconds: null,
      waiting_since: null,
      settling_since: null,
    },
    unknown: { memo: "残す", usage: { future: 1 } },
    patch: { error: "後の理由" },
    change: ['"error": "前の理由"', '"error": "後の理由"'],
    syntax: [
      ["{ 壊れた", "json_error"],
      ["[]", "json_error"],
    ],
  },
];

/** 5 種類の読めるファイルを 1 つずつ */
const READABLE = Object.fromEntries(KINDS.map((k) => [k.fileOf(k.id), k.text]));

/** 種類ごとの、読めた ID */
const idsIn = (store: Store) =>
  Object.fromEntries(KINDS.map((k) => [k.kind, [...store[`${k.kind}s`].keys()]]));

describe("チケット・Epic・Iteration・Plan・Run の読み書きの往復", () => {
  it.each(KINDS)(
    "$kind：省いた項目は既定で補って読み、知らない項目（最上位と入れ子）も読む。1 項目を書くと、その項目だけが変わり、補った既定はファイルに残らない",
    async (k) => {
      const root = await tempDir(READABLE);
      const file = path.join(root, k.fileOf(k.id));
      const store = await Store.open(root);
      expect(store.issues).toEqual([]);
      const read = store[`${k.kind}s`] as ReadonlyMap<string, { data: unknown }>;
      expect(read.get(k.id)?.data).toMatchObject({ ...k.defaults, ...k.unknown });

      const written = await store.update(k.kind, k.id, k.patch);
      expect(k.text).toContain(k.change[0]);
      expect(await readFile(file, "utf8")).toBe(k.text.replace(...k.change));
      // 開き直しても、書いた戻りと同じ値になる
      const reopened = await Store.open(root);
      expect(reopened.issues).toEqual([]);
      const again = reopened[`${k.kind}s`] as ReadonlyMap<string, { data: unknown }>;
      expect(again.get(k.id)?.data).toEqual(written.data);
      expect(written.data).toMatchObject({ ...k.defaults, ...k.unknown, ...k.patch });
    },
  );

  it.each(KINDS)(
    "$kind：読めないファイル（構文・スキーマ・ID の食い違い・開けない）は理由ごとに報告し、同じ種類もほかの種類も読める。読めないファイルには書かない",
    async (k) => {
      const [schemaId, mismatchId, deniedId] = k.brokenIds.slice(3) as [string, string, string];
      const broken: [id: string, text: string, code: string][] = [
        ...k.syntax.map(([text, code], i): [string, string, string] => [
          k.brokenIds[i]!,
          text,
          code,
        ]),
        // 文字列の項目の値が {}
        [
          schemaId,
          k.text
            .replace(k.id, schemaId)
            .replace(/("?(title|name|approved_by|error)"?: )[^,\n]+/, "$1{}"),
          "schema_error",
        ],
        [mismatchId, k.text, "id_mismatch"],
        [deniedId, k.text.replace(k.id, deniedId), "read_error"],
      ];
      const files = Object.fromEntries(broken.map(([id, text]) => [k.fileOf(id), text]));
      const root = await tempDir({ ...READABLE, ...files });
      const denied = path.join(root, k.fileOf(deniedId));
      unreadable.add(denied);

      const store = await Store.open(root);
      const expected = broken.map(([id, , code]) => ["error", id, k.fileOf(id), code]);
      const issues = () => store.issues.map((i) => [i.severity, i.id, i.path, i.code]);
      expect(issues()).toEqual(expected);
      const readable = Object.fromEntries(KINDS.map((other) => [other.kind, [other.id]]));
      expect(idsIn(store)).toEqual(readable);

      // 読めないファイルは更新も、同じ ID の作成もできない。同じ種類の読めるファイルは書ける
      const valid = { ...store[`${k.kind}s`].values().next().value!.raw };
      for (const [id] of broken) {
        await expect(store.update(k.kind, id, k.patch)).rejects.toMatchObject({
          code: "NOT_FOUND",
        });
        await expect(store.create(k.kind, { ...valid, id })).rejects.toMatchObject({
          code: "ALREADY_EXISTS",
        });
      }
      await store.update(k.kind, k.id, k.patch);
      await store.rescan();
      expect(issues()).toEqual(expected);
      expect(idsIn(store)).toEqual(readable);
      unreadable.clear();
      for (const [rel, text] of Object.entries(files))
        expect(await readFile(path.join(root, rel), "utf8")).toBe(text);
    },
  );

  it("旧名の claimed_by は assignee として読み、担当者に関わらない項目を書いても失わない", async () => {
    const ticket = KINDS[0]!;
    const text = ticket.text.replace("memo:", "claimed_by: eiki\nmemo:");
    const root = await tempDir({ "tickets/t1.md": text });
    const store = await Store.open(root);
    const written = await store.update("ticket", "t1", ticket.patch);
    expect(written.data.assignee).toBe("eiki");
    expect(written.data).not.toHaveProperty("claimed_by");
    expect(await readFile(path.join(root, "tickets/t1.md"), "utf8")).toBe(
      text.replace(...ticket.change),
    );
  });
});

describe("実行中の Run の記録（deguboard-local/runs/）の読み書きの往復", () => {
  const id = "r20261031-041500-3fa2";
  const rel = `runs/${id}.json`;
  const review = { heavy: 0, light: 1, passed: true };
  const text = json({
    id,
    ticket: "t1",
    step: "review",
    agent: "claude-code",
    model: null,
    started_at: ts,
    finished_at: null,
    result: null,
    error: null,
    retries: 0,
    usage: { input: 1, output: null, cache_read: null, cache_write: null, future: 1 },
    memo: "残す",
  });

  it("知らない項目（最上位と入れ子）は、途中の書き換えでも、閉じて runs/ に書く集計でも残る", async () => {
    const [dataDir, localDir] = [await tempDir({}), await tempDir({ [rel]: text })];
    const repo = { dataDir, localDir };
    await amendRunning(repo, id, { review });
    // 途中の書き換えは、頼んだ項目だけを足す
    expect(await readFile(path.join(localDir, rel), "utf8")).toBe(
      json({ ...JSON.parse(text), review }),
    );
    const store = await Store.open(dataDir);
    await closeRun(store, repo, id, {
      result: "success",
      usage: { input: 2 },
      now: new Date("2026-10-31T05:00:00Z"),
    });
    expect(JSON.parse(await readFile(path.join(dataDir, rel), "utf8"))).toMatchObject({
      result: "success",
      review,
      memo: "残す",
      usage: { input: 2, output: null, future: 1 },
    });
  });

  it("読めない記録は途中の書き換えを断り、中身を変えない", async () => {
    const localDir = await tempDir({ [rel]: "{ 壊れた" });
    await expect(
      amendRunning({ dataDir: await tempDir({}), localDir }, id, { review }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(await readFile(path.join(localDir, rel), "utf8")).toBe("{ 壊れた");
  });
});

describe("config.yaml（チームと個人）の読み書きの往復", () => {
  const SCOPES = [
    {
      scope: "チーム",
      write: (store: Store) => store.writeConfig({ commit: { mode: "each" } }),
    },
    {
      scope: "個人",
      write: (store: Store) => store.writeLocalConfig("commit.mode", "each"),
    },
  ];

  /** scope のファイルに text を置き、読めるチケットを 1 つ添えて開く */
  async function opened(scope: string, text: string) {
    const team = scope === "チーム";
    const root = await tempDir({
      "tickets/t1.md": KINDS[0]!.text,
      ...(team ? { "config.yaml": text } : {}),
    });
    const localDir = await tempDir(team ? {} : { "config.yaml": text });
    const file = path.join(team ? root : localDir, "config.yaml");
    const store = await Store.open(root, { localDir });
    return { store, read: () => readFile(file, "utf8") };
  }

  it.each(SCOPES)(
    "$scope：1 項目を書くと、その項目だけが変わり、ほかの節のコメントと知らない項目（最上位と入れ子）は残り、補った既定はファイルに残らない",
    async ({ scope, write }) => {
      const text =
        "# 先頭のコメント\ngit:\n  remote: upstream # 人のコメント\n  future: 1\nmemo: 残す # 知らない項目\ncommit:\n  mode: manual\n";
      const { store, read } = await opened(scope, text);
      expect(store.config.git.remote).toBe("upstream");
      expect(store.config.commit.mode).toBe("manual");
      await write(store);
      expect(store.config.commit.mode).toBe("each");
      expect(await read()).toBe(text.replace("mode: manual", "mode: each"));
    },
  );

  it.each([
    ["YAML として読めない", "git:\n  remote: upstream\ncommit: [\n", "yaml_error"],
    ["スキーマに合わない", "git:\n  remote: upstream\nwork:\n  parallel: 0\n", "schema_error"],
  ])(
    "チーム：%sときは誤りを報告し、既定の値で動いてほかのファイルを読む。別の項目を書く操作は断り、中身を変えない",
    async (_name, text, code) => {
      const { store, read } = await opened("チーム", text);
      expect(store.issues.map((i) => [i.severity, i.path, i.code])).toEqual([
        ["error", "config.yaml", code],
      ]);
      expect(store.config.git.remote).toBe("origin");
      expect([...store.tickets.keys()]).toEqual(["t1"]);
      await expect(store.writeConfig({ commit: { mode: "each" } })).rejects.toThrow();
      expect(await read()).toBe(text);
    },
  );

  it.each([
    ["YAML として読めない", "git:\n  remote: upstream\ncommit: [\n", "yaml_error"],
    ["マップでない", "- a\n", "schema_error"],
  ])(
    "個人：%sときは警告し、チームの値で動いてほかのファイルを読む。書く操作は断り、中身を変えない",
    async (_name, text, code) => {
      const { store, read } = await opened("個人", text);
      expect(store.issues.map((i) => [i.severity, i.path, i.code])).toEqual([
        ["warning", "deguboard-local/config.yaml", code],
      ]);
      expect(store.localConfig).toEqual({});
      expect([...store.tickets.keys()]).toEqual(["t1"]);
      await expect(store.writeLocalConfig("commit.mode", "each")).rejects.toThrow();
      expect(await read()).toBe(text);
    },
  );
});
