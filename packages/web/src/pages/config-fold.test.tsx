// @vitest-environment jsdom
// 設定画面の節の枠（config-fold.tsx）を確かめる。どの節を開くかの決め方と、開け閉めを残すことは config.test.tsx が見る。
// ここに置くのは、config-fold.tsx を変えたときに mise run test:related が名前の対で選ぶため（t1399 と同じ理由）
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ConfigFold } from "./config-fold.js";

afterEach(() => {
  cleanup();
});

describe("設定画面の節の枠", () => {
  it("見出しに名前と数を出し、変えた数・自分の数・モードは渡したときだけ出す", () => {
    const fold = { id: "x", label: "節", count: "2 項目", open: true, onOpen: () => {} };
    const { rerender } = render(
      <ConfigFold {...fold} changed={null}>
        中身
      </ConfigFold>,
    );
    const head = () => screen.getByRole("region", { name: "節" }).querySelector("summary")!;
    expect(head().textContent).toBe("節2 項目");
    rerender(
      <ConfigFold {...fold} changed="変更 1" own="自分の値 1" mode="feature">
        中身
      </ConfigFold>,
    );
    expect(head().textContent).toBe("節2 項目変更 1自分の値 1モード feature");
  });

  it("人が開け閉めしたときだけ onOpen を呼び、親が open を変えて起きた toggle では呼ばない", () => {
    const calls: boolean[] = [];
    const fold = (open: boolean) => (
      <ConfigFold
        id="x"
        label="節"
        count="1 項目"
        changed={null}
        open={open}
        onOpen={(o) => calls.push(o)}
      >
        中身
      </ConfigFold>
    );
    const { container, rerender } = render(fold(false));
    const details = container.querySelector("details")!;
    const toggle = () => act(() => void details.dispatchEvent(new Event("toggle")));
    // 親が開いた：要素の開け閉めは open と同じ
    rerender(fold(true));
    toggle();
    expect(calls).toEqual([]);
    // 人が閉じた（jsdom は summary を押しても開け閉めしないので、open を替えて toggle を起こす）
    details.open = false;
    toggle();
    expect(calls).toEqual([false]);
  });
});
