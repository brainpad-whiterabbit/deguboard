import { describe, expect, it } from "vitest";
import { defaultConfig } from "../model/config.js";
import { checkCommandsOf, commandParts, isCheckCommand } from "./check-commands.js";

/** このリポジトリの設定と同じ形：verify の名前ごとのコマンドと、足したコマンド */
const counted = checkCommandsOf({
  verify: {
    fast: ["mise", "run", "check"],
    related: ["mise", "run", "check:related"],
  },
  metrics: {
    read_transcripts: true,
    check_commands: ["mise run test:related", "  mise   run test "],
  },
});

describe("検査とテストに数えるコマンド（MT-1）", () => {
  it("数えるコマンドは config の verify の名前ごとのコマンド（場面への割り当てによらない）と、metrics.check_commands の各行を空白で分けた語。空の項目は入れない", () => {
    expect(counted).toEqual([
      ["mise", "run", "check"],
      ["mise", "run", "check:related"],
      ["mise", "run", "test:related"],
      ["mise", "run", "test"],
    ]);
    // 既定は verify も足したコマンドも空で、語の並びで数えるコマンドはない（dg gate <場面> だけを数える）
    expect(checkCommandsOf(defaultConfig())).toEqual([]);
    expect(
      checkCommandsOf({
        verify: { fast: ["make", "check"] },
        metrics: { read_transcripts: true, check_commands: ["   "] },
      }),
    ).toEqual([["make", "check"]]);
  });

  it.each([
    ["数えるコマンドそのもの", "mise run check"],
    ["verify のもう 1 つの名前のコマンド", "mise run check:related"],
    ["足したコマンド", "mise run test:related"],
    ["後ろに引数が続く", "mise run test -- packages/core/src/model/run.test.ts"],
    ["後ろにリダイレクトとパイプが続く", "mise run check 2>&1 | tail -20"],
    ["cd の後に && でつなぐ", "cd /repo/worktree && mise run test:related"],
    ["; でつなぐ", "mise run format; mise run check"],
    ["|| でつなぐ", "mise run build || mise run check"],
    ["改行でつなぐ", "cd /repo\nmise run test"],
    ["行の継続（\\ と改行）をまたぐ", "mise run \\\n  check"],
    ["先頭に代入が付く", "CI=1 FORCE_COLOR=0 mise run test"],
    ["括弧の中", "(cd /repo && mise run check)"],
    ["語を引用符で囲む", "mise run 'check'"],
    ["語の間の空白がいくつもある", "mise   run\tcheck"],
    ["mise run dg -- での dg gate push", "mise run dg -- --json --actor agent gate push t12"],
    ["PATH の dg での dg gate review", "dg gate review t12"],
    ["node で呼ぶ dg gate ready", "node packages/cli/bin/dg.js gate ready 12"],
    ["絶対パスの dg での dg gate merge", "/usr/local/bin/dg --json gate merge t12 2>&1 | tail -3"],
    ["pnpm run で呼ぶ dg gate push", "pnpm run dg gate push t12"],
    [
      "呼び出しの形にオプションが付く dg gate push",
      "node --enable-source-maps packages/cli/bin/dg.js gate push t12",
    ],
    ["先頭に代入が付く dg gate push", "CI=1 mise run dg -- gate push t12"],
  ])("数える：%s", (_name, command) => {
    expect(isCheckCommand(command, counted)).toBe(true);
  });

  it.each([
    ["ほかのコマンド", "git status"],
    ["語の途中までが同じ（test と test:related）", "mise run test:layout"],
    ["語の途中までが同じ（check と check:docs）", "mise run check:docs"],
    ["数えるコマンドより語が少ない", "mise run"],
    ["前に別のコマンドが付く", "timeout 600 mise run check"],
    ["部分の先頭でない", "echo mise run check"],
    [
      "引用符の中の文（コミットメッセージ）",
      'git commit -m "fix; mise run check && mise run test"',
    ],
    ["単引用符の中の文", "echo 'a | mise run test'"],
    ["引用符で 1 語にまとめたもの", '"mise run check"'],
    ["エスケープした空白で 1 語になったもの", "mise\\ run\\ check"],
    ["場面のない dg gate（前の形）", "mise run dg -- --json gate t12"],
    ["前の形の dg gate --only check", "dg gate t12 --only check"],
    ["場面でない語が続く dg gate", "dg gate --help"],
    ["場面がチケットの後ろにある", "dg gate t12 push"],
    ["gate でない dg のコマンド", "dg ticket show push"],
    ["dg でないコマンドの gate push", "other gate push t12"],
    ["語の末尾だけが dg", "mydg gate push t12"],
    ["dg gate と場面が別の部分にある", "dg gate && echo push t12"],
    ["dg gate の前に echo が付く", "echo dg gate push t1"],
    ["dg gate の前に別のコマンドが付く", "timeout 600 dg gate push t1"],
    ["呼び出しの形の前に別のコマンドが付く", "timeout 600 mise run dg -- gate push t1"],
    ["ほかのタスクの引数にある dg gate", "mise run build -- dg gate push t1"],
    ["空のコマンド", ""],
  ])("数えない：%s", (_name, command) => {
    expect(isCheckCommand(command, counted)).toBe(false);
  });

  it.each(["push", "review", "ready", "merge"])(
    "数えるコマンドがなくても、dg gate %s は数える",
    (scene) => {
      expect(isCheckCommand(`dg gate ${scene} t1`, [])).toBe(true);
      expect(isCheckCommand("mise run check", [])).toBe(false);
    },
  );

  it("コマンドの文字列を、つなぎと括弧で部分に分け、引用符の中では分けない", () => {
    expect(commandParts(`A=1 a "b c" && d 'e;f' | g; (h)\ni &`)).toEqual([
      ["A=1", "a", "b c"],
      ["d", "e;f"],
      ["g"],
      ["h"],
      ["i"],
    ]);
    // 空の引用符も語にし、二重引用符の中の \ は次の字をそのまま入れる
    expect(commandParts(`a "" "x\\"y"`)).toEqual([["a", "", 'x"y']]);
    // 閉じていない引用符は、最後までを 1 語にする
    expect(commandParts(`a "b; c`)).toEqual([["a", "b; c"]]);
  });
});
