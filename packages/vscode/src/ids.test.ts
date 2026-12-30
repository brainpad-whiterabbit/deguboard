import { readFileSync } from "node:fs";
import { bundleTranslator, setTranslator } from "./l10n.js";
import { describe, expect, it } from "vitest";
import {
  buildIdIndex,
  createIdIndexStore,
  hoverMarkdown,
  type IdIndex,
  ID_DOCUMENT_SELECTOR,
  linksOf,
  openIdArgs,
  openIdCommandUri,
} from "./ids.js";

// 文言は日本語の訳で確かめる（表示言語が日本語のときに今までと同じ文言が出ること）。英語は l10n.test.ts で確かめる
setTranslator(
  bundleTranslator(
    JSON.parse(
      readFileSync(new URL("../l10n/bundle.l10n.ja.json", import.meta.url), "utf8"),
    ) as Record<string, string>,
  ),
);

const index = buildIdIndex({
  tickets: [{ id: "t1", title: "ホバー *強調*", status: "in_progress", assignee: "maji/agent" }],
  iterations: [{ id: "s1", name: "sprint1", status: "active", goal: "最初の版" }],
  epics: [{ id: "e1", title: "CLI", status: "open", progress: { total: 4, done: 1 } }],
  plans: [{ id: "p1", status: "approved", tickets: ["t1", "t2"] }],
});

describe("buildIdIndex・hoverMarkdown", () => {
  it("存在する ID だけが索引に載る", () => {
    expect(index.has("t1")).toBe(true);
    expect(index.has("t999")).toBe(false);
  });
  it("チケットはタイトル・Status・担当を出し、Markdown の記号は文字として出す", () => {
    const text = hoverMarkdown(index.get("t1")!);
    expect(text).toContain("t1");
    expect(text).toContain("in_progress");
    expect(text).toContain("maji/agent");
    expect(text).toContain("\\*強調\\*");
  });
  it("担当がなければ「なし」と出す", () => {
    const i = buildIdIndex({
      tickets: [{ id: "t2", title: "x", status: "todo", assignee: null }],
      iterations: [],
      epics: [],
      plans: [],
    });
    expect(hoverMarkdown(i.get("t2")!)).toContain("担当: なし");
  });
  it("Iteration・Epic・Plan もそれぞれの要約を出す", () => {
    expect(hoverMarkdown(index.get("s1")!)).toContain("sprint1");
    expect(hoverMarkdown(index.get("e1")!)).toContain("1/4");
    expect(hoverMarkdown(index.get("p1")!)).toContain("approved");
  });
});

describe("openIdCommandUri", () => {
  it("コマンド URI の引数に ID が入る", () => {
    const uri = openIdCommandUri("t12", "file:///w");
    expect(uri.startsWith("command:deguboard.openId?")).toBe(true);
    expect(JSON.parse(decodeURIComponent(uri.split("?")[1]!))).toEqual(["t12", "file:///w"]);
  });
});

describe("openIdArgs", () => {
  it("VS Code がばらして渡す (id, folder) と、配列のままの [id, folder] の両方を受ける", () => {
    expect(openIdArgs("t1", "file:///w")).toEqual({ id: "t1", folder: "file:///w" });
    expect(openIdArgs(["t1", "file:///w"])).toEqual({ id: "t1", folder: "file:///w" });
    expect(openIdArgs("t1")).toEqual({ id: "t1" });
  });
  it("ID が文字列でなければ undefined", () => {
    expect(openIdArgs(undefined)).toBeUndefined();
    expect(openIdArgs([1, "x"])).toBeUndefined();
  });
});

describe("linksOf", () => {
  it("存在する ID だけを返す（存在しない ID は外す）", () => {
    const found = linksOf("t1 t999 s1 e1 p1 e9", index).map((f) => f.id);
    expect(found).toEqual(["t1", "s1", "e1", "p1"]);
  });
});

describe("createIdIndexStore", () => {
  /** 呼ぶたびに、テストが後から結果を決められる読み込みを返す reader。calls は読んだ回数 */
  function deferredReader() {
    const resolvers: ((value: IdIndex | undefined) => void)[] = [];
    const read = () => new Promise<IdIndex | undefined>((resolve) => resolvers.push(resolve));
    return {
      read,
      get calls() {
        return resolvers.length;
      },
      /** n 回目（0 始まり）の読み込みを終える */
      finish: (n: number, value: IdIndex | undefined) => resolvers[n]!(value),
    };
  }
  /** 読み込みが read を呼ぶところまで進める */
  const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
  const other: IdIndex = new Map();

  it("読んだ索引を覚え、次の要求では読まない", async () => {
    const store = createIdIndexStore();
    let calls = 0;
    const read = () => Promise.resolve((calls++, index));
    expect(await store.get("w", read)).toBe(index);
    expect(await store.get("w", read)).toBe(index);
    expect(calls).toBe(1);
  });

  it("読み込み中の要求は同じ読み込みに相乗りし、重ねて読まない。フォルダが違えば別に読む", async () => {
    const store = createIdIndexStore();
    const r = deferredReader();
    const first = store.get("w", r.read);
    const second = store.get("w", r.read);
    const loaded = store.load("w", r.read);
    const elsewhere = store.get("v", r.read);
    await tick();
    expect(r.calls).toBe(2);
    r.finish(0, index);
    r.finish(1, other);
    expect(await Promise.all([first, second, loaded])).toEqual([index, index, index]);
    expect(await elsewhere).toBe(other);
  });

  it("読み込み中に変化が来たら、終わったあとで 1 回だけ読み直し、新しい方を返す", async () => {
    const store = createIdIndexStore();
    const r = deferredReader();
    const first = store.load("w", r.read);
    await tick();
    void store.load("w", r.read, { changed: true });
    void store.load("w", r.read, { changed: true });
    r.finish(0, other);
    await tick();
    expect(r.calls).toBe(2);
    r.finish(1, index);
    expect(await first).toBe(index);
    await tick();
    expect(r.calls).toBe(2);
    expect(await store.get("w", r.read)).toBe(index);
  });

  it("読み込みを待つだけの要求では読み直さない", async () => {
    const store = createIdIndexStore();
    const r = deferredReader();
    const first = store.load("w", r.read);
    await tick();
    const waiting = store.get("w", r.read);
    r.finish(0, index);
    expect(await first).toBe(index);
    expect(await waiting).toBe(index);
    await tick();
    expect(r.calls).toBe(1);
  });

  it("読めなかったことを retryMs の間覚えて読まず、過ぎたら読み直す", async () => {
    let now = 1000;
    const store = createIdIndexStore({ now: () => now, retryMs: 30_000 });
    let calls = 0;
    const fail = () => Promise.resolve((calls++, undefined));
    expect(await store.get("w", fail)).toBeUndefined();
    now += 29_999;
    expect(await store.get("w", fail)).toBeUndefined();
    expect(calls).toBe(1);
    now += 1;
    expect(await store.get("w", fail)).toBeUndefined();
    expect(calls).toBe(2);
  });

  it("覚えた失敗は、retry の要求と forgetFailure の後の要求で読み直す", async () => {
    const store = createIdIndexStore({ now: () => 0 });
    let calls = 0;
    const fail = () => Promise.resolve((calls++, undefined));
    await store.get("w", fail);
    await store.get("w", fail, { retry: true });
    expect(calls).toBe(2);
    store.forgetFailure("w");
    await store.get("w", fail);
    expect(calls).toBe(3);
    await store.get("w", fail);
    expect(calls).toBe(3);
  });

  it("読み直しが失敗しても前の索引を残し、失敗を覚えない", async () => {
    const store = createIdIndexStore({ now: () => 0 });
    await store.get("w", () => Promise.resolve(index));
    expect(await store.load("w", () => Promise.resolve(undefined), { changed: true })).toBe(index);
    let calls = 0;
    expect(await store.get("w", () => Promise.resolve((calls++, undefined)))).toBe(index);
    expect(calls).toBe(0);
  });

  it("forget でフォルダの索引と覚えた失敗を捨てる", async () => {
    const store = createIdIndexStore({ now: () => 0 });
    await store.get("w", () => Promise.resolve(index));
    await store.get("v", () => Promise.resolve(undefined));
    store.forget("w");
    store.forget("v");
    expect(await store.get("w", () => Promise.resolve(other))).toBe(other);
    expect(await store.get("v", () => Promise.resolve(other))).toBe(other);
  });

  it("読み込み中に外したフォルダの索引は、読み込みが終わっても残らない", async () => {
    const store = createIdIndexStore({ now: () => 0 });
    const r = deferredReader();
    const stale = store.load("w", r.read);
    await tick();
    // 変化の印が立っていても、外した後は読み直さない
    void store.load("w", r.read, { changed: true });
    store.forget("w");
    r.finish(0, index);
    expect(await stale).toBeUndefined();
    await tick();
    expect(r.calls).toBe(1);
    // 足し直したときは古い索引を使わず、読み直す
    expect(await store.get("w", () => Promise.resolve(other))).toBe(other);
  });

  it("外して足し直した後の読み込みを、外す前の読み込みの終わりが邪魔しない", async () => {
    const store = createIdIndexStore({ now: () => 0 });
    const r = deferredReader();
    const stale = store.load("w", r.read);
    await tick();
    store.forget("w");
    const fresh = store.get("w", r.read);
    const riding = store.get("w", r.read);
    await tick();
    expect(r.calls).toBe(2);
    // 古い読み込みが失敗で終わっても、失敗を覚えず、新しい読み込みの相乗りも外さない
    r.finish(0, undefined);
    expect(await stale).toBeUndefined();
    void store.load("w", r.read);
    await tick();
    expect(r.calls).toBe(2);
    r.finish(1, index);
    expect(await Promise.all([fresh, riding])).toEqual([index, index]);
  });

  it("clear は読み込み中のものも含めてすべて捨てる", async () => {
    const store = createIdIndexStore({ now: () => 0 });
    await store.get("v", () => Promise.resolve(index));
    const r = deferredReader();
    const stale = store.load("w", r.read);
    await tick();
    store.clear();
    r.finish(0, index);
    expect(await stale).toBeUndefined();
    expect(await store.get("v", () => Promise.resolve(other))).toBe(other);
    expect(await store.get("w", () => Promise.resolve(other))).toBe(other);
  });
});

describe("ID_DOCUMENT_SELECTOR", () => {
  it("コミットメッセージの入力欄（vscode-scm）を含む", () => {
    expect(ID_DOCUMENT_SELECTOR.map((s) => s.scheme)).toContain("vscode-scm");
  });
});
