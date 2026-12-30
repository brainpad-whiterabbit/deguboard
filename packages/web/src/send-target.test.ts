import { describe, expect, it } from "vitest";
import { resolveSendTarget, sentMessage, switchedMessage } from "./send-target.js";

const A = { id: 1, label: "zsh" };
const B = { id: 2, label: "claude" };

describe("送る（UI-15）の判断", () => {
  it("選んだターミナルを返し、閉じていたり未選択なら先頭、なければ null", () => {
    expect(resolveSendTarget([A, B], 2)).toBe(B);
    expect(resolveSendTarget([A, B], 9)).toBe(A);
    // 未選択・閉じたときの既定は、アクティブなターミナル
    const active = { ...B, active: true };
    expect(resolveSendTarget([A, active], null)).toBe(active);
    expect(resolveSendTarget([A, active], 9)).toBe(active);
    expect(switchedMessage(active)).toContain("claude");
    expect(resolveSendTarget([A, B], null)).toBe(A);
    expect(resolveSendTarget([], 1)).toBeNull();
  });

  it("送った知らせに送り先の名前と、Enter を押していないことを書く", () => {
    expect(sentMessage(B)).toContain("claude");
    expect(sentMessage(B)).toContain("Enter を押して");
  });

  it("複数行の知らせは、クリップボードを戻せなかったときだけ、クリップボードを通したことを添える", () => {
    const kept = sentMessage(B, { multiline: true, clipboardKept: true });
    expect(kept).toBe(
      "✓ claude に送りました（貼り付けの確認が出たら選んでください）。クリップボードを通して貼り付けました。内容を確かめて Enter を押してください",
    );
    const restored = sentMessage(B, { multiline: true });
    expect(restored).toBe(
      "✓ claude に送りました（貼り付けの確認が出たら選んでください）。内容を確かめて Enter を押してください",
    );
    // 1 行は sendText で送り、クリップボードを使わないので添えない
    expect(sentMessage(B, { clipboardKept: true })).not.toContain("クリップボード");
  });
});
