import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { bundleTranslator, setTranslator } from "./l10n.js";
import { afterEach, describe, expect, it } from "vitest";
import {
  type ClipboardPaste,
  describeTerminals,
  pasteViaClipboard,
  setupCommandLine,
  startTerminalPlan,
  terminalInput,
} from "./terminals.js";

// 文言は日本語の訳で確かめる（表示言語が日本語のときに今までと同じ文言が出ること）。英語は l10n.test.ts で確かめる
setTranslator(
  bundleTranslator(
    JSON.parse(
      readFileSync(new URL("../l10n/bundle.l10n.ja.json", import.meta.url), "utf8"),
    ) as Record<string, string>,
  ),
);

describe("pasteViaClipboard", () => {
  /** 呼ばれた順を記録する操作。fail に入れた操作（read、write の n 回目は write1・write2）は失敗する */
  function fakeIo(clipboard: string, fail: readonly string[] = []) {
    const calls: string[] = [];
    let writes = 0;
    const state = { clipboard };
    const io: ClipboardPaste = {
      read: async () => {
        calls.push("read");
        if (fail.includes("read")) throw new Error("read");
        return state.clipboard;
      },
      write: async (text) => {
        writes++;
        calls.push(`write:${text}`);
        if (fail.includes(`write${writes}`)) throw new Error("write");
        state.clipboard = text;
      },
      show: () => void calls.push("show"),
      paste: async () => {
        calls.push(`paste:${state.clipboard}`);
        if (fail.includes("paste")) throw new Error("paste");
      },
    };
    return { io, calls, state };
  }

  it("読む → show → 書く → 貼る → 戻す の順に呼び、クリップボードを元に戻す", async () => {
    const { io, calls, state } = fakeIo("前の中身");
    expect(await pasteViaClipboard("a\nb", io)).toEqual({ clipboardKept: false });
    expect(calls).toEqual(["read", "show", "write:a\nb", "paste:a\nb", "write:前の中身"]);
    expect(state.clipboard).toBe("前の中身");
  });

  it("空のクリップボードも、空に戻す", async () => {
    const { io, state } = fakeIo("");
    expect(await pasteViaClipboard("a\nb", io)).toEqual({ clipboardKept: false });
    expect(state.clipboard).toBe("");
  });

  it("最初に読めないときも貼り、戻さずに clipboardKept を返す", async () => {
    const { io, calls, state } = fakeIo("前の中身", ["read"]);
    expect(await pasteViaClipboard("a\nb", io)).toEqual({ clipboardKept: true });
    expect(calls).toEqual(["read", "show", "write:a\nb", "paste:a\nb"]);
    expect(state.clipboard).toBe("a\nb");
  });

  it("戻す書き込みが失敗したら、投げずに clipboardKept を返す", async () => {
    const { io, calls, state } = fakeIo("前の中身", ["write2"]);
    expect(await pasteViaClipboard("a\nb", io)).toEqual({ clipboardKept: true });
    expect(calls).toEqual(["read", "show", "write:a\nb", "paste:a\nb", "write:前の中身"]);
    expect(state.clipboard).toBe("a\nb");
  });

  it("依頼文を書けなければ、貼らずに投げる（送れていない）", async () => {
    const { io, calls } = fakeIo("前の中身", ["write1"]);
    await expect(pasteViaClipboard("a\nb", io)).rejects.toThrow("write");
    expect(calls).toEqual(["read", "show", "write:a\nb"]);
  });

  it("貼り付けが失敗したら、クリップボードを元に戻してから、貼り付けのエラーを投げる", async () => {
    const { io, calls, state } = fakeIo("前の中身", ["paste"]);
    await expect(pasteViaClipboard("a\nb", io)).rejects.toThrow("paste");
    expect(calls).toEqual(["read", "show", "write:a\nb", "paste:a\nb", "write:前の中身"]);
    expect(state.clipboard).toBe("前の中身");
  });

  it("貼り付けの失敗の後に、戻す書き込みも失敗したら、貼り付けのエラーを投げる", async () => {
    const { io, calls } = fakeIo("前の中身", ["paste", "write2"]);
    await expect(pasteViaClipboard("a\nb", io)).rejects.toThrow("paste");
    expect(calls).toEqual(["read", "show", "write:a\nb", "paste:a\nb", "write:前の中身"]);
  });

  it("最初に読めず、貼り付けも失敗したら、戻さずに貼り付けのエラーを投げる", async () => {
    const { io, calls } = fakeIo("前の中身", ["read", "paste"]);
    await expect(pasteViaClipboard("a\nb", io)).rejects.toThrow("paste");
    expect(calls).toEqual(["read", "show", "write:a\nb", "paste:a\nb"]);
  });
});

describe("describeTerminals", () => {
  it("開いているターミナルを id と表示名にし、同じ名前は 2 つ目から番号を足して見分ける", () => {
    expect(
      describeTerminals([
        { id: 1, name: "zsh" },
        { id: 2, name: "claude" },
        { id: 5, name: "zsh" },
        { id: 6, name: "zsh" },
      ]),
    ).toEqual([
      { id: 1, label: "zsh" },
      { id: 2, label: "claude" },
      { id: 5, label: "zsh (2)" },
      { id: 6, label: "zsh (3)" },
    ]);
  });

  it("アクティブなターミナルには active を付ける", () => {
    expect(
      describeTerminals([
        { id: 1, name: "a" },
        { id: 2, name: "b", active: true },
      ]),
    ).toEqual([
      { id: 1, label: "a" },
      { id: 2, label: "b", active: true },
    ]);
  });

  it("名前が空のターミナルは「ターミナル」と出し、ターミナルがなければ空", () => {
    expect(describeTerminals([{ id: 1, name: "  " }])).toEqual([{ id: 1, label: "ターミナル" }]);
    expect(describeTerminals([])).toEqual([]);
  });
});

describe("terminalInput", () => {
  it("1 行は sendText で送る文字列にし、末尾に改行を足さない（Enter を押さない）", () => {
    expect(terminalInput("/dgwork t380")).toEqual({ kind: "line", text: "/dgwork t380" });
  });

  it("複数行は貼り付けに任せ、ESC[200~ で自前では包まない。改行は \\n にそろえる", () => {
    expect(terminalInput("/dgplan t1\r\n指示 1\n指示 2")).toEqual({
      kind: "paste",
      text: "/dgplan t1\n指示 1\n指示 2",
    });
  });

  it("制御文字を取り除き、貼り付けの終わりを偽って後ろを入力として実行させない", () => {
    expect(terminalInput("a\u001b[201~rm -rf ~\nb")).toEqual({
      kind: "paste",
      text: "a[201~rm -rf ~\nb",
    });
    expect(terminalInput("a\u0003b\u0007")).toEqual({ kind: "line", text: "ab" });
  });

  it("1 行のタブは空白にする", () => {
    expect(terminalInput("a\tb")).toEqual({ kind: "line", text: "a b" });
  });
});

describe("setupCommandLine（チェックリストのボタンが入れる 1 行）", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it("フォルダへ移ってからコマンドを && でつなぎ、dg は起動ファイルの絶対パスで呼ぶ（PATH の dg は使わない）。git はそのまま呼ぶ", () => {
    const launcher = "/home/u/.local/share/deguboard/dg";
    expect(setupCommandLine(launcher, "/work/repo", ["dg skill install", "dg hooks install"])).toBe(
      `cd /work/repo && ${launcher} skill install && ${launcher} hooks install`,
    );
    expect(setupCommandLine(launcher, "/work/repo", ["dg init --new-board"])).toBe(
      `cd /work/repo && ${launcher} init --new-board`,
    );
    expect(setupCommandLine(launcher, "/work/repo", ["git init"])).toBe(
      "cd /work/repo && git init",
    );
  });

  it("そのまま渡せないパスだけを単一引用符で囲む（core の shellQuote）", () => {
    expect(setupCommandLine("/opt/my tools/dg", "/work/it's here", ["dg init"])).toBe(
      `cd '/work/it'\\''s here' && '/opt/my tools/dg' init`,
    );
  });

  it("パスに空白と ' があっても 1 つの引数のまま、sh がフォルダへ移ってから順に実行し、途中で失敗したら止まる", () => {
    const root = mkdtempSync(path.join(tmpdir(), "deguboard-start-"));
    dirs.push(root);
    // 起動ファイルの代わりに、動いた場所と引数を log に書き、FAIL と同じ引数なら失敗するスクリプトを置く
    const dir = path.join(root, "it's here");
    mkdirSync(dir);
    const launcher = path.join(dir, "dg");
    writeFileSync(
      launcher,
      '#!/bin/sh\necho "$(pwd -P): $*" >> "$LOG"\n[ "$1" = "$FAIL" ] && exit 1\nexit 0\n',
      { mode: 0o755 },
    );
    const log = path.join(root, "log");
    const cwd = realpathSync(dir);
    const run = (fail: string) =>
      spawnSync(
        "sh",
        [
          "-c",
          setupCommandLine(launcher, cwd, ["dg init", "dg skill install", "dg hooks install"]),
        ],
        // ターミナルを使い回すので、ほかの場所にいても確かめたフォルダで実行する
        { cwd: root, env: { ...process.env, LOG: log, FAIL: fail }, encoding: "utf8" },
      );
    expect(run("none").status).toBe(0);
    expect(readFileSync(log, "utf8")).toBe(
      `${cwd}: init\n${cwd}: skill install\n${cwd}: hooks install\n`,
    );
    rmSync(log);
    expect(run("skill").status).not.toBe(0);
    expect(readFileSync(log, "utf8")).toBe(`${cwd}: init\n${cwd}: skill install\n`);
  });
});

describe("startTerminalPlan（チェックリストのボタンの再利用・二重押し・やり直し）", () => {
  const none = new Set<{ name: string; exitStatus?: unknown }>();

  it("ボタンの 1 行が実行中の deguboard のターミナルは送らず、見せるだけにする（二重に走らせない）", () => {
    const other = { name: "zsh" };
    const busy = { name: "deguboard" };
    const idle = { name: "deguboard" };
    expect(startTerminalPlan([other, idle, busy], new Set([busy]))).toEqual({
      kind: "show",
      terminal: busy,
    });
  });

  it("前の実行が終わった（または失敗した）開いたままの deguboard のターミナルに、同じ 1 行を送り直す", () => {
    const idle = { name: "deguboard" };
    expect(startTerminalPlan([idle], none)).toEqual({ kind: "send", terminal: idle });
  });

  it("閉じた deguboard のターミナルと別の名前のターミナルは再利用せず、なければ新しく開く", () => {
    const other = { name: "zsh" };
    const exited = { name: "deguboard", exitStatus: { code: 0 } };
    expect(startTerminalPlan([other, exited], none)).toEqual({ kind: "send", terminal: undefined });
    expect(startTerminalPlan([], none)).toEqual({ kind: "send", terminal: undefined });
  });

  it("実行中のものが閉じていれば（running に残っていても）送らず、ほかに開いたものがあればそこに送る", () => {
    const closedBusy = { name: "deguboard", exitStatus: { code: 1 } };
    const idle = { name: "deguboard" };
    expect(startTerminalPlan([closedBusy, idle], new Set([closedBusy]))).toEqual({
      kind: "send",
      terminal: idle,
    });
  });
});
