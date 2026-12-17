import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { CommandClient } from "@deguboard/core";
import { describe, expect, it } from "vitest";
import { ClientError } from "../client/http.js";
import type { Notice } from "../store.js";
import type { ConfigField } from "../types.js";
import {
  ConfigStateStore,
  fieldHeld,
  fieldLocks,
  INITIAL_CONFIG_STATE,
  type ConfigState,
} from "./config-state.js";
import { valueAt } from "./config-source.js";

/** 設定の項目（core の configFields と同じ形のものを、状態を確かめるのに要るだけ） */
const FIELDS: ConfigField[] = [
  {
    key: "git.remote",
    type: "string",
    summary: "コードのリモート",
    description: "コードのリモート",
    default: "origin",
    scope: "local",
    clears_to_default: true,
  },
  {
    key: "commit.mode",
    type: "enum",
    options: ["each", "batch", "manual"],
    summary: "コミットの仕方",
    description: "コミットの仕方",
    default: "batch",
    scope: "local",
    clears_to_default: false,
  },
  {
    key: "push.mode",
    type: "enum",
    options: ["auto", "manual"],
    summary: "push の仕方",
    description: "push の仕方",
    default: "auto",
    scope: "local",
    clears_to_default: false,
  },
  {
    key: "metrics.read_transcripts",
    type: "boolean",
    summary: "会話記録を読む",
    description: "会話記録を読む",
    default: false,
    scope: "team",
    clears_to_default: false,
  },
  {
    key: "models.light",
    type: "string",
    summary: "段階 light のモデル",
    description: "段階 light のモデル",
    default: "",
    scope: "local",
    clears_to_default: false,
  },
  {
    key: "models.sample",
    type: "string",
    summary: "作りものの項目",
    description: "作りものの項目",
    default: "inherit",
    scope: "local",
    clears_to_default: true,
  },
];

const field = (key: string) => FIELDS.find((f) => f.key === key)!;

type Handler = (input: Record<string, unknown>) => unknown;

/**
 * core と同じ振る舞いの config.show・config.set・config.unset・config.branching を持つ client。
 * チームの値（team）と個人の上書き（local。ドット区切りの項目名 → 値）を持ち、--local の書き込みは重ねた値を、
 * --local なしはチームの値を返す。空にすると既定に戻る項目（clears_to_default）に空文字を渡すと、core と同じく上書きか値を消す
 */
function backend(initialLocal: Record<string, unknown> = {}) {
  const team = {
    git: { remote: "origin" },
    commit: { mode: "each" },
    push: { mode: "auto" },
    metrics: { read_transcripts: false },
    models: { light: "", sample: "inherit" },
  } as Record<string, Record<string, unknown>>;
  const local: Record<string, unknown> = { ...initialLocal };
  const merged = () => {
    const out = structuredClone(team);
    for (const [key, value] of Object.entries(local)) {
      const [top, leaf] = key.split(".") as [string, string];
      out[top]![leaf] = value;
    }
    return out;
  };
  const calls: { name: string; input: Record<string, unknown> }[] = [];
  const handlers: Record<string, Handler> = {
    "config.show": () => ({
      config: merged(),
      team: structuredClone(team),
      local: { ...local },
      fields: FIELDS,
    }),
    "config.branching": () => ({ mode: { mode: "github-flow", base: "main" }, keys: [] }),
    "config.set": (input) => {
      const key = input["key"] as string;
      let value = input["value"];
      if (value === "bad")
        throw new ClientError({
          code: "VALIDATION_FAILED",
          message: `${key} の値が正しくない`,
          detail: "選択肢にない",
        });
      const clears = field(key).clears_to_default && value === "";
      const [top, leaf] = key.split(".") as [string, string];
      if (input["local"]) {
        if (clears) delete local[key];
        else local[key] = value;
        return merged();
      }
      if (clears) value = field(key).default;
      team[top]![leaf] = value;
      return structuredClone(team);
    },
    "config.unset": (input) => {
      delete local[input["key"] as string];
      return merged();
    },
  };
  const client: CommandClient = {
    async run<O>(name: string, input: unknown = {}) {
      calls.push({ name, input: input as Record<string, unknown> });
      const h = handlers[name];
      if (!h) throw new Error(`テストの応答がない: ${name}`);
      return { data: (await h(input as Record<string, unknown>)) as O, warnings: [] };
    },
    async status() {
      throw new Error("使わない");
    },
  };
  const notices: Notice[] = [];
  let reloads = 0;
  const store = new ConfigStateStore({
    client,
    notify: (n) => notices.push(n),
    reload: async () => {
      reloads++;
    },
  });
  return {
    store,
    team,
    local,
    calls,
    handlers,
    notices,
    reloads: () => reloads,
    /** 書き込みの呼び出し（config.set か config.unset） */
    writes: (name: "config.set" | "config.unset") =>
      calls.filter((c) => c.name === name).map((c) => c.input),
    /** 応答を止める。呼ばれた順に held に並び、呼ぶと返す。呼ばれた時点の値で応答を作る */
    hold(name: string) {
      const original = handlers[name]!;
      const held: (() => void)[] = [];
      handlers[name] = (input) => {
        const data = structuredClone(original(input));
        return new Promise((resolve) => held.push(() => resolve(data)));
      };
      return { held, restore: () => (handlers[name] = original) };
    },
  };
}

/**
 * 始めた読み書き（await の後に続く処理）を流しきる。store も backend もタイマーを使わず、続きはすべてマイクロタスクで、
 * マイクロタスクは次のマクロタスクの前に（続きが続きを呼んでも）空になるまで流れるので、マクロタスクを 1 つ待てば足りる
 * （回数で待たない。止めた応答（hold）の続きは、呼ぶまで流れない）
 */
async function settle() {
  await new Promise((r) => setTimeout(r, 0));
}

/** 読み込みを終えた store */
async function loaded(initialLocal: Record<string, unknown> = {}) {
  const b = backend(initialLocal);
  await b.store.load();
  await settle();
  return b;
}

const teamValue = (s: ConfigState, key: string) => valueAt(s.view!.team, key);

describe("設定の本体の読み込み", () => {
  it("読み込みで設定とブランチ戦略のモードを状態に入れ、読めなければ理由を置き、読めたら消す", async () => {
    const b = backend();
    expect(b.store.getState()).toBe(INITIAL_CONFIG_STATE);
    const show = b.handlers["config.show"]!;
    b.handlers["config.show"] = () => {
      throw new ClientError({ code: "IO_ERROR", message: "読めない" });
    };
    await b.store.load();
    await settle();
    expect(b.store.getState().view).toBeNull();
    expect(b.store.getState().loadError).toBe("読めない");
    // モードは設定と別に読むので、設定が読めなくても入る
    expect(b.store.getState().branching?.mode.mode).toBe("github-flow");
    b.handlers["config.show"] = show;
    await b.store.load();
    expect(b.store.getState().loadError).toBeNull();
    expect(b.store.getState().view?.fields).toHaveLength(FIELDS.length);
  });

  it("ブランチ戦略のモードを読めなければ、理由を節の中にだけ置き（loadError にしない）、読めたら消す", async () => {
    const b = backend();
    const branching = b.handlers["config.branching"]!;
    b.handlers["config.branching"] = () => {
      throw new ClientError({ code: "IO_ERROR", message: "git がない" });
    };
    await b.store.load();
    await settle();
    expect(b.store.getState().branchingError).toBe("git がない");
    expect(b.store.getState().loadError).toBeNull();
    b.handlers["config.branching"] = branching;
    await b.store.loadBranching();
    expect(b.store.getState().branchingError).toBeNull();
  });

  it("状態を変えるたびに購読者へ知らせ、外した購読者には知らせない", async () => {
    const b = backend();
    let count = 0;
    const off = b.store.subscribe(() => count++);
    await b.store.load();
    await settle();
    expect(count).toBeGreaterThan(0);
    off();
    const before = count;
    b.store.draft("commit.mode", "manual");
    expect(count).toBe(before);
  });

  it("中身が変わらない操作では状態を置き換えず、購読者にも知らせない", async () => {
    const b = await loaded();
    let count = 0;
    b.store.subscribe(() => count++);
    const before = b.store.getState();
    // 開いた欄も書かなかった理由の知らせもないときに閉じる・確かめの待ちがないときにやめる
    b.store.closeOpened();
    b.store.cancel();
    expect(count).toBe(0);
    expect(b.store.getState()).toBe(before);
    b.store.toggleOpened("push.mode", "local");
    expect(count).toBe(1);
  });

  it("config-state.ts は React を import するファイルを（たどった先でも）読み込まない", () => {
    const seen = new Set<string>();
    const visit = (file: string) => {
      if (seen.has(file)) return;
      seen.add(file);
      const text = readFileSync(file, "utf8");
      // import type は実行時に読まないので数えない
      for (const [, spec] of text.matchAll(/^import (?!type )[^;]*?from "([^"]+)"/gms)) {
        expect(spec, file).not.toMatch(/^react(-dom)?(\/|$)/);
        if (spec!.startsWith(".")) {
          const target = resolve(dirname(file), spec!.replace(/\.js$/, ".ts"));
          // .tsx（React の部品）を読み込んでいれば、.ts が見つからない
          expect(existsSync(target), `${file} → ${spec}`).toBe(true);
          visit(target);
        }
      }
    };
    visit(fileURLToPath(new URL("./config-state.ts", import.meta.url)));
    expect(seen.size).toBeGreaterThan(1);
  });
});

describe("保存と保存の前の確かめ", () => {
  it("確かめない項目は変えたらすぐチームに保存し、保存中の印を付けて外し、「保存した」と画面全体の読み直しを出す", async () => {
    const b = await loaded();
    b.store.change(field("metrics.read_transcripts"), true, false);
    expect(b.store.getState().saving.has("metrics.read_transcripts")).toBe(true);
    await settle();
    expect(b.writes("config.set")).toEqual([{ key: "metrics.read_transcripts", value: true }]);
    const s = b.store.getState();
    expect(s.saving.size).toBe(0);
    expect(s.saved).toEqual({ layer: "team", text: "metrics.read_transcripts を true にした" });
    expect(teamValue(s, "metrics.read_transcripts")).toBe(true);
    expect(b.reloads()).toBe(1);
  });

  it("欄の値が保存されている値と同じなら書かず、入力中の値だけを捨てる", async () => {
    const b = await loaded();
    b.store.draft("commit.mode", "each");
    b.store.change(field("commit.mode"), "each", false);
    await settle();
    expect(b.writes("config.set")).toEqual([]);
    expect(b.store.getState().drafts).toEqual({});
  });

  it("確かめる項目は保存せずに待たせ、待つ間は待っている項目のほかを錠で止める。保存すると書いて待ちを解く", async () => {
    const b = await loaded();
    b.store.change(field("git.remote"), "upstream", true);
    await settle();
    expect(b.writes("config.set")).toEqual([]);
    const s = b.store.getState();
    expect(s.pending).toEqual({ layer: "team", key: "git.remote", value: "upstream" });
    expect(fieldLocks(s, "git.remote")).toEqual({ locked: false, toggleLocked: true });
    expect(fieldLocks(s, "commit.mode")).toEqual({ locked: true, toggleLocked: true });
    await b.store.save(s.pending!);
    expect(b.writes("config.set")).toEqual([{ key: "git.remote", value: "upstream" }]);
    expect(b.store.getState().pending).toBeNull();
    expect(fieldLocks(b.store.getState(), "commit.mode")).toEqual({
      locked: false,
      toggleLocked: false,
    });
  });

  it("確かめを待つ間も、ほかの欄の下書きは残り、保存してもやめても待っていた項目の下書きだけを捨てる", async () => {
    const b = await loaded();
    b.store.draft("push.mode", "manual");
    b.store.draft("models.light", "haiku");
    b.store.draft("git.remote", "upstream");
    b.store.change(field("git.remote"), "upstream", true);
    expect(b.store.getState().pending?.key).toBe("git.remote");
    expect(b.store.getState().drafts).toEqual({
      "push.mode": "manual",
      "models.light": "haiku",
      "git.remote": "upstream",
    });
    await b.store.save(b.store.getState().pending!);
    expect(b.store.getState().drafts).toEqual({ "push.mode": "manual", "models.light": "haiku" });

    b.store.draft("git.remote", "fork");
    b.store.change(field("git.remote"), "fork", true);
    b.store.cancel();
    expect(b.store.getState().drafts).toEqual({ "push.mode": "manual", "models.light": "haiku" });
    await settle();
    expect(b.writes("config.set")).toEqual([{ key: "git.remote", value: "upstream" }]);
  });

  it("確かめを待つ間に保存されている値へ戻すと、待ちを解いて書かない", async () => {
    const b = await loaded();
    b.store.draft("git.remote", "upstream");
    b.store.change(field("git.remote"), "upstream", true);
    b.store.change(field("git.remote"), "origin", true);
    await settle();
    expect(b.store.getState().pending).toBeNull();
    expect(b.store.getState().drafts).toEqual({});
    expect(b.writes("config.set")).toEqual([]);
  });

  it("確かめをやめると、待ちと入力中の値を捨て、開いた欄は開いたまま入力中の値をチームの値に戻す", async () => {
    const b = await loaded();
    b.store.toggleOpened("git.remote", "local");
    b.store.draftOpened("git.remote", "fork");
    b.store.changeOpened(field("git.remote"), "local", "fork", true);
    expect(b.store.getState().pending).toEqual({
      layer: "local",
      key: "git.remote",
      value: "fork",
    });
    b.store.cancel();
    const s = b.store.getState();
    expect(s.pending).toBeNull();
    expect(s.opened).toEqual({ key: "git.remote", layer: "local" });
    await settle();
    expect(b.writes("config.set")).toEqual([]);
  });

  it("拒否されたら理由を項目の下のメッセージに置き、入力中の値を捨て、開いた欄は開いたままチームの値に戻す", async () => {
    const b = await loaded();
    b.store.toggleOpened("models.light", "team");
    b.store.draftOpened("models.light", "bad");
    b.store.draft("models.light", "bad");
    b.store.changeOpened(field("models.light"), "team", "bad", false);
    await settle();
    const s = b.store.getState();
    expect(s.messages["models.light"]).toEqual({
      kind: "error",
      text: "保存できない: models.light の値が正しくない（選択肢にない）",
    });
    expect(s.drafts).toEqual({});
    expect(s.opened).toEqual({ key: "models.light", layer: "team" });
    expect(s.saving.size).toBe(0);
    expect(s.saved).toBeNull();
    // 保存が通ったら消す
    b.store.change(field("models.light"), "haiku", false);
    await settle();
    expect(b.store.getState().messages).toEqual({});
  });

  it("自分の設定への保存そのものが失敗したら、保存できない旨を置き、読み直さない", async () => {
    const b = await loaded({ "push.mode": "manual" });
    b.handlers["config.set"] = () => {
      throw new ClientError({ code: "VALIDATION_FAILED", message: "push.mode の値が正しくない" });
    };
    const shows = b.calls.filter((c) => c.name === "config.show").length;
    b.store.change(field("push.mode"), "auto", false);
    await settle();
    expect(b.store.getState().messages["push.mode"]?.text).toBe(
      "保存できない: push.mode の値が正しくない",
    );
    expect(b.store.getState().saved).toBeNull();
    expect(b.calls.filter((c) => c.name === "config.show")).toHaveLength(shows);
    expect(b.reloads()).toBe(0);
  });

  it("上書きしている項目を変えると自分の設定に書き、上書きが残ったかは config.show で読み直す", async () => {
    const b = await loaded({ "push.mode": "manual", "models.sample": "mine" });
    // 画面の判断を通らない経路（core が上書きを消す）でも、読み直した値に従う
    delete b.local["models.sample"];
    b.store.change(field("push.mode"), "auto", false);
    await settle();
    expect(b.writes("config.set")).toEqual([{ key: "push.mode", value: "auto", local: true }]);
    const s = b.store.getState();
    expect(s.view!.local).toEqual({ "push.mode": "auto" });
    expect(s.saved).toEqual({ layer: "local", text: "push.mode を auto にした" });
  });

  it("上書きしている、空にしても既定に戻らない項目を空にすると、外さずに空の値を自分の設定に保存する", async () => {
    const b = await loaded({ "models.light": "sonnet" });
    b.store.change(field("models.light"), "", false);
    await settle();
    expect(b.writes("config.set")).toEqual([{ key: "models.light", value: "", local: true }]);
    expect(b.writes("config.unset")).toEqual([]);
    expect(b.store.getState().view!.local).toEqual({ "models.light": "" });
  });

  it("上書きしている、空にすると既定に戻る項目を空にすると、外すのと同じに扱い、戻るチームの値を出して確かめる", async () => {
    const b = await loaded({ "models.sample": "mine" });
    b.store.change(field("models.sample"), "", false);
    expect(b.store.getState().pending).toEqual({
      layer: "local",
      key: "models.sample",
      value: "inherit",
      unset: true,
    });
    await b.store.save(b.store.getState().pending!);
    expect(b.writes("config.unset")).toEqual([{ key: "models.sample", local: true }]);
    expect(b.store.getState().view!.local).toEqual({});
    expect(b.store.getState().saved).toEqual({
      layer: "local",
      text: "models.sample の自分の値を外した（チームの inherit を使う）",
    });
  });

  it("「外す」は、自分の値がチームの値と同じなら確かめずに外す", async () => {
    const b = await loaded({ "push.mode": "auto" });
    b.store.unsetOwn(field("push.mode"));
    await settle();
    expect(b.writes("config.unset")).toEqual([{ key: "push.mode", local: true }]);
    expect(b.store.getState().view!.local).toEqual({});
  });

  it("自分の設定への保存が通って読み直しだけが失敗したら、保存した値を状態に入れ、読み直せないことを分けて置く。後で読み直せたら消す", async () => {
    const b = await loaded({ "push.mode": "auto", "commit.mode": "manual" });
    const show = b.handlers["config.show"]!;
    b.handlers["config.show"] = () => {
      throw new ClientError({ code: "IO_ERROR", message: "読めない" });
    };
    b.store.change(field("push.mode"), "manual", false);
    await settle();
    let s = b.store.getState();
    expect(s.saved).toEqual({ layer: "local", text: "push.mode を manual にした" });
    expect(s.messages["push.mode"]).toEqual({
      kind: "reload",
      text: "保存したが、読み直せない: 読めない",
    });
    // 欄は保存前の値に戻さず、保存した値（上書きしたまま）で出す
    expect(s.view!.local["push.mode"]).toBe("manual");
    expect(valueAt(s.view!.config, "push.mode")).toBe("manual");

    // 外すほうも、読み直せなくても上書きなしにする
    b.store.unsetOwn(field("push.mode"));
    await b.store.save(b.store.getState().pending!);
    s = b.store.getState();
    expect(s.view!.local["push.mode"]).toBeUndefined();
    expect(s.saved?.text).toBe("push.mode の自分の値を外した（チームの auto を使う）");

    b.handlers["config.show"] = show;
    b.store.change(field("commit.mode"), "batch", false);
    await settle();
    expect(b.store.getState().messages).toEqual({});
  });

  it("2 つの保存の読み直しが逆の順に返っても、後に始めた保存の結果を残す", async () => {
    const b = await loaded({ "push.mode": "manual", "commit.mode": "manual" });
    const { held, restore } = b.hold("config.show");
    b.store.change(field("push.mode"), "auto", false);
    await settle();
    b.store.change(field("commit.mode"), "batch", false);
    await settle();
    expect(held).toHaveLength(2);
    // 後に始めた保存（commit.mode）の読み直しが先に返り、先に始めた保存（push.mode）の古い応答が後で返る
    held[1]!();
    await settle();
    held[0]!();
    restore();
    await settle();
    const s = b.store.getState();
    expect(s.view!.local).toEqual({ "push.mode": "auto", "commit.mode": "batch" });
    expect(s.saved).toEqual({ layer: "local", text: "commit.mode を batch にした" });
  });

  it("チームの値を保存した後に、保存の前に始まった読み込みの古い応答が返っても、保存した値のまま", async () => {
    const b = await loaded();
    const { held, restore } = b.hold("config.show");
    // 保存の前に始まった読み込み（false を読んだ）
    void b.store.load();
    await settle();
    expect(held).toHaveLength(1);
    b.store.change(field("metrics.read_transcripts"), true, false);
    await settle();
    expect(teamValue(b.store.getState(), "metrics.read_transcripts")).toBe(true);
    held[0]!();
    restore();
    await settle();
    expect(teamValue(b.store.getState(), "metrics.read_transcripts")).toBe(true);
  });

  it("保存の後に始まった読み込みの応答は、状態に入る", async () => {
    const b = await loaded();
    b.store.change(field("metrics.read_transcripts"), true, false);
    await settle();
    // チームの値が外から false に変わった
    b.team["metrics"]!["read_transcripts"] = false;
    await b.store.load();
    expect(teamValue(b.store.getState(), "metrics.read_transcripts")).toBe(false);
  });

  it("2 つの項目の保存が重なり、後の保存が先に終わっても、先の保存の保存中の印は自分の保存が終わったときだけ外す", async () => {
    const b = await loaded();
    const set = b.handlers["config.set"]!;
    const held: (() => void)[] = [];
    b.handlers["config.set"] = (input) => {
      if (input["key"] !== "commit.mode") return set(input);
      const data = set(input);
      return new Promise((resolve) => held.push(() => resolve(data)));
    };
    b.store.change(field("commit.mode"), "manual", false);
    await settle();
    b.store.change(field("metrics.read_transcripts"), true, false);
    await settle();
    let s = b.store.getState();
    expect([...s.saving]).toEqual(["commit.mode"]);
    expect(fieldLocks(s, "commit.mode").locked).toBe(true);
    // 「保存した」は後に始めた保存のもの
    expect(s.saved?.text).toBe("metrics.read_transcripts を true にした");
    held[0]!();
    await settle();
    s = b.store.getState();
    expect(s.saving.size).toBe(0);
    expect(s.saved?.text).toBe("metrics.read_transcripts を true にした");
  });
});

describe("行の下に開いた欄と足した行", () => {
  it("欄は 1 度に 1 つで、同じ欄をもう一度押すと閉じ、開いた欄から書いたら閉じる", async () => {
    const b = await loaded();
    b.store.toggleOpened("push.mode", "local");
    b.store.toggleOpened("commit.mode", "local");
    expect(b.store.getState().opened).toEqual({ key: "commit.mode", layer: "local" });
    b.store.toggleOpened("commit.mode", "local");
    expect(b.store.getState().opened).toBeNull();

    b.store.toggleOpened("push.mode", "local");
    // チームの値のままなら書かない（同じ値の上書きを作らない）
    b.store.changeOpened(field("push.mode"), "local", "auto", false);
    await settle();
    expect(b.writes("config.set")).toEqual([]);
    expect(b.store.getState().opened).toEqual({ key: "push.mode", layer: "local" });
    b.store.changeOpened(field("push.mode"), "local", "manual", false);
    await settle();
    expect(b.writes("config.set")).toEqual([{ key: "push.mode", value: "manual", local: true }]);
    expect(b.store.getState().opened).toBeNull();
    expect(b.store.getState().view!.local).toEqual({ "push.mode": "manual" });
  });

  it("「チームの値を変える」で書くとチームに書き、自分の値は効いたまま残る", async () => {
    const b = await loaded({ "push.mode": "manual" });
    b.store.toggleOpened("push.mode", "team");
    b.store.changeOpened(field("push.mode"), "team", "manual", false);
    await settle();
    expect(b.writes("config.set")).toEqual([{ key: "push.mode", value: "manual" }]);
    const s = b.store.getState();
    expect(teamValue(s, "push.mode")).toBe("manual");
    expect(s.view!.local).toEqual({ "push.mode": "manual" });
    expect(s.opened).toBeNull();
  });

  it("「自分だけ変える」で空にすると既定に戻る項目を空にすると、書かずに理由を置き、欄を閉じるかほかの欄を開くと消す", async () => {
    const b = await loaded();
    const notice = {
      kind: "notice",
      text: "空にするとチームの値に戻る項目なので、空の自分の値は書かない。欄をチームの値に戻した",
    };
    b.store.toggleOpened("models.sample", "local");
    b.store.draftOpened("models.sample", "");
    b.store.changeOpened(field("models.sample"), "local", "", false);
    await settle();
    expect(b.writes("config.set")).toEqual([]);
    expect(b.store.getState().opened).toEqual({ key: "models.sample", layer: "local" });
    expect(b.store.getState().messages["models.sample"]).toEqual(notice);
    b.store.closeOpened();
    expect(b.store.getState().messages).toEqual({});

    b.store.toggleOpened("models.sample", "local");
    b.store.changeOpened(field("models.sample"), "local", "", false);
    b.store.toggleOpened("push.mode", "local");
    expect(b.store.getState().messages).toEqual({});
  });

  it("足した差し込み先の行と保存の状態のある項目は行に出したままにし、保存したら足した印を外す", async () => {
    const b = await loaded();
    expect(fieldHeld(b.store.getState(), "models.light")).toBe(false);
    b.store.addNote("models.light");
    expect(fieldHeld(b.store.getState(), "models.light")).toBe(true);
    b.store.change(field("models.light"), "haiku", false);
    await settle();
    expect(b.store.getState().addedNotes.size).toBe(0);
    expect(fieldHeld(b.store.getState(), "models.light")).toBe(false);
    b.store.draft("push.mode", "manual");
    expect(fieldHeld(b.store.getState(), "push.mode")).toBe(true);
  });

  it("タブの切り替え（reset）で、入力中の値・確かめの待ち・開いた欄・足した行・メッセージ・「保存した」を捨て、読んだ設定は残す", async () => {
    const b = await loaded();
    b.store.change(field("metrics.read_transcripts"), true, false);
    await settle();
    b.store.draft("push.mode", "manual");
    b.store.addNote("models.light");
    b.store.toggleOpened("commit.mode", "local");
    b.store.change(field("git.remote"), "upstream", true);
    b.store.reset();
    const s = b.store.getState();
    expect(s).toMatchObject({
      drafts: {},
      pending: null,
      opened: null,
      messages: {},
      saved: null,
    });
    expect(s.addedNotes.size).toBe(0);
    expect(s.view).not.toBeNull();
  });
});

describe("ブランチ戦略のモードを書いた後", () => {
  it("書いた値の入力中の値とメッセージだけを捨て、「保存した」を出して設定とモードを読み直す", async () => {
    const b = await loaded();
    b.store.draft("git.remote", "x");
    b.store.draft("push.mode", "manual");
    const shows = () => b.calls.filter((c) => c.name === "config.show").length;
    const before = shows();
    b.store.branchingWritten(
      {
        mode: { mode: "github-flow", base: "main" },
        changes: [{ key: "git.remote", after: "origin" }],
      } as unknown as Parameters<ConfigStateStore["branchingWritten"]>[0],
      ["警告"],
    );
    const s = b.store.getState();
    expect(s.drafts).toEqual({ "push.mode": "manual" });
    expect(s.saved).toEqual({ layer: "team", text: "ブランチ戦略の値を github-flow の値にした" });
    expect(b.notices).toEqual([{ kind: "info", text: "警告" }]);
    await settle();
    expect(shows()).toBe(before + 1);
    // 画面全体の読み直しは、設定を読み直した後
    expect(b.reloads()).toBe(1);
  });

  it("読み直しが届く前に、書いた結果のモード・グラフ・入れ始めの値と設定の値を出す。書く前に始まった読み込みの応答では戻さない（t1450）", async () => {
    const b = await loaded();
    const view = b.handlers["config.branching"]!;
    b.handlers["config.branching"] = (input) => ({
      ...(view(input) as object),
      graph: { lanes: ["前"], forks: [], merges: [] },
      starts: {
        "github-flow": { mode: "github-flow", base: "main" },
        feature: { mode: "feature", base: "main", unit: "epic" },
      },
    });
    await b.store.load();
    await settle();
    const branching = b.hold("config.branching");
    const show = b.hold("config.show");
    // 書く前に始まった読み込み
    void b.store.load();
    const graph = { lanes: ["後"], forks: [], merges: [] };
    b.store.branchingWritten(
      {
        mode: { mode: "feature", base: "dev", unit: "iteration" },
        changes: [
          { key: "git.base_branch", before: "main", after: "dev", changed: true },
          { key: "git.branching.mode", before: "github-flow", after: "feature", changed: true },
        ],
        graph,
      } as unknown as Parameters<ConfigStateStore["branchingWritten"]>[0],
      [],
    );
    const expectWritten = () => {
      const s = b.store.getState();
      expect(s.branching).toMatchObject({
        mode: { mode: "feature", base: "dev", unit: "iteration" },
        graph,
        starts: {
          "github-flow": { mode: "github-flow", base: "dev" },
          feature: { mode: "feature", base: "dev", unit: "iteration" },
        },
      });
      expect(teamValue(s, "git.base_branch")).toBe("dev");
      expect(teamValue(s, "git.branching.mode")).toBe("feature");
      // 書いていない値は残す
      expect(teamValue(s, "git.remote")).toBe("origin");
    };
    expectWritten();
    // 先に始まった読み込みの応答（保存前の値）が届いても戻らない
    branching.held[0]!();
    show.held[0]!();
    await settle();
    expectWritten();
  });

  it("graph を返さない結果（前の版の core）では、モードも図も入れ始めの値も今のまま残し、書いた設定の値だけを当てる", async () => {
    const b = await loaded();
    const current = {
      mode: { mode: "github-flow", base: "main" },
      keys: [],
      graph: { lanes: ["前"], forks: [], merges: [] },
      starts: { "github-flow": { mode: "github-flow", base: "main" } },
    };
    b.handlers["config.branching"] = () => current;
    await b.store.load();
    await settle();
    // 読み直しの応答は届かせない：書いた結果を当てた直後の状態を見る
    b.hold("config.branching");
    b.store.branchingWritten(
      {
        mode: { mode: "feature", base: "dev", unit: "epic" },
        changes: [{ key: "git.base_branch", before: "main", after: "dev", changed: true }],
      } as unknown as Parameters<ConfigStateStore["branchingWritten"]>[0],
      [],
    );
    const s = b.store.getState();
    expect(s.branching).toEqual(current);
    expect(teamValue(s, "git.base_branch")).toBe("dev");
  });
});
