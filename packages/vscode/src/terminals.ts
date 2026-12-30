// 頼む小窓の依頼文を、すでに開いているターミナルの入力へ送る部分のうち、VS Code の API に触れない純粋な処理（UI-15・ADR-027）。
// 拡張はターミナルを起動しない（EX-1）。送り先は vscode.window.terminals の中から人が選ぶ

import { shellQuote, type TerminalChoice, type TerminalSendResult } from "@deguboard/core";
import { t } from "./l10n.js";

/**
 * 開いているターミナルを小窓の送り先の一覧にする。同じ名前が並ぶとき（zsh が 2 つなど）は、
 * 2 つ目から「zsh (2)」と番号を足して見分ける。空の名前は「ターミナル」にする。
 * 名前は一覧を作った時点のもの。開閉・アクティブの変化・状態の変化で作り直すが、名前の変化だけを知らせる通知は VS Code にないので、古くなりうる
 */
export function describeTerminals(
  terminals: readonly { id: number; name: string; active?: boolean }[],
): TerminalChoice[] {
  const seen = new Map<string, number>();
  return terminals.map(({ id, name, active }) => {
    const base = name.trim() || t("Terminal");
    const n = (seen.get(base) ?? 0) + 1;
    seen.set(base, n);
    return { id, label: n === 1 ? base : `${base} (${n})`, ...(active ? { active: true } : {}) };
  });
}

/** ターミナルへ入れる方法。line は sendText（Enter は押さない）、paste は VS Code の貼り付けコマンドに任せる */
export type TerminalInput = { kind: "line" | "paste"; text: string };

/**
 * 依頼文をターミナルへ入れる方法と文字列を決める。Enter は押さない約束を、複数行でも守るための処理：
 * - 制御文字（ESC など）は取り除く。依頼文の中の ESC[201~ が貼り付けの終わりを偽り、後ろを入力として実行させないため。改行は残す
 * - 1 行は sendText(text, false) で送る。タブは空白にする（補完が動かないように）
 * - 複数行は sendText の改行が Enter（\r）になり、シェルが行ごとに実行するので使わない。クリップボード → terminal.show() →
 *   VS Code の既存コマンド workbench.action.terminal.paste の貼り付けに任せる。VS Code は入力が bracketed paste を有効にしているときだけ
 *   包み、そうでなければ複数行の貼り付けの警告（terminal.integrated.enableMultiLinePasteWarning）を出す。自前で ESC[200~ を付けて包まない。
 *   使うのは既にあるコマンドだけで、ターミナルもエージェントも起動しない（EX-1）
 */
export function terminalInput(text: string): TerminalInput {
  const clean = text
    .replace(/\r\n?/g, "\n")
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "")
    .replace(/\t/g, " ");
  return clean.includes("\n") ? { kind: "paste", text: clean } : { kind: "line", text: clean };
}

/** pasteViaClipboard が使う操作。extension.ts が VS Code の API（クリップボード・ターミナル・貼り付けのコマンド）を渡す */
export interface ClipboardPaste {
  /** 今のクリップボードを読む */
  read(): Promise<string>;
  /** クリップボードに書く */
  write(text: string): Promise<void>;
  /** 送り先のターミナルを前に出す（貼り付けは今アクティブなターミナルに入る） */
  show(): void;
  /** VS Code の貼り付け（workbench.action.terminal.paste） */
  paste(): Promise<void>;
}

/**
 * 複数行の依頼文を、利用者のクリップボードを借りてターミナルに貼り、貼った後に元へ戻す。順は 読む → show → 書く → 貼る → 戻す：
 * - show の後に書き込みの一往復を待ってから貼るので、その間にメインスレッドが送り先を active にしている（書き込みを show の前に置くと待ちがなくなる）
 * - paste は警告の小窓を出す前にクリップボードを読むので、paste の await の後に戻して安全
 * clipboardKept は、依頼文がクリップボードに残っていること：最初に読めなかった（戻すものが分からない）か、戻す書き込みが失敗したとき。
 * 依頼文の書き込みと貼り付けの失敗はそのまま投げる（送れていない）。貼り付けの失敗は、元へ戻してから投げる。
 * そのとき戻す書き込みも失敗したら、送れなかった理由を隠さないように貼り付けのエラーの方を投げる
 */
export async function pasteViaClipboard(
  text: string,
  io: ClipboardPaste,
): Promise<TerminalSendResult> {
  let previous: string | undefined;
  try {
    previous = await io.read();
  } catch {
    previous = undefined;
  }
  /** 元の中身に戻す。失敗しても投げず、依頼文が残っているかを返す */
  const restore = async (): Promise<TerminalSendResult> => {
    if (previous === undefined) return { clipboardKept: true };
    try {
      await io.write(previous);
      return { clipboardKept: false };
    } catch {
      return { clipboardKept: true };
    }
  };
  io.show();
  await io.write(text);
  try {
    await io.paste();
  } catch (e) {
    await restore();
    throw e;
  }
  return restore();
}

/**
 * 導入のチェックリストのボタン（UI-12）がターミナルに入れる 1 行（Enter まで送る）。commands（git init・dg init・dg skill install など）を
 * &&（途中で失敗したら続けない）でつなぐ。dg は起動ファイル（launcher.ts）の絶対パスで呼び、PATH の dg は使わない。
 * 先頭で cwd（確かめたフォルダ）へ移る：開いたままの deguboard のターミナルを使い回すので、人が中で移動していても、画面に見せたフォルダで実行する。
 * パスは core の shellQuote で囲む（そのまま渡せないパスだけをシングルクォートで囲み、空白や ' を含んでも 1 つの引数のまま。sh・bash・zsh・fish で同じに読める）
 */
export function setupCommandLine(
  launcher: string,
  cwd: string,
  commands: readonly string[],
): string {
  return [
    `cd ${shellQuote(cwd)}`,
    ...commands.map((c) =>
      c === "dg" || c.startsWith("dg ") ? `${shellQuote(launcher)}${c.slice(2)}` : c,
    ),
  ].join(" && ");
}

/** チェックリストのボタンが開くターミナルの名前（ほかの処理は同じ名前のターミナルを開かない） */
export const START_TERMINAL_NAME = "deguboard";

/**
 * チェックリストのボタンが次に何をするかを決める。閉じていない deguboard のターミナル（exitStatus がない）を再利用し、新しく開かない。
 * - running（ボタンの 1 行を送り、まだ終わっていないと分かっているターミナル）があれば、送らずに見せるだけにする。
 *   1 回目の init が終わる前の 2 回目で同じコマンドが二重に走り、同時に競うため
 * - running でなければ、開いているもの（前の実行が終わった、または失敗したターミナル）に同じ 1 行を送り直す。
 *   開いたままのターミナルを見せるだけだと、dg init などが失敗した後のやり直しができないため
 * - 開いているものがなければ、terminal は undefined（新しく開く）
 */
export function startTerminalPlan<T extends { name: string; exitStatus?: unknown }>(
  terminals: readonly T[],
  running: ReadonlySet<T>,
): { kind: "show"; terminal: T } | { kind: "send"; terminal: T | undefined } {
  const open = terminals.filter(
    (t) => t.name === START_TERMINAL_NAME && t.exitStatus === undefined,
  );
  const busy = open.find((t) => running.has(t));
  if (busy) return { kind: "show", terminal: busy };
  return { kind: "send", terminal: open[0] };
}
