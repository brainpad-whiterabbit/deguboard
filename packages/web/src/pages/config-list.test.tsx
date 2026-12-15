// @vitest-environment jsdom
// 設定画面のリストの値の部品（config-list.tsx）を確かめる。項目の行に置いたときの保存と確かめは config.test.tsx、
// ブランチ戦略の欄での使い方は config-branching-set.test.tsx が見る。ここに置くのは、config-list.tsx を変えたときに
// mise run test:related が名前の対で選ぶため（t1399）
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { setLanguage } from "../l10n.js";
import { formatValue, ListInput } from "./config-list.js";

afterEach(() => {
  cleanup();
  setLanguage("ja");
});

/** ListInput を描き、onChange に渡されたリストを集める */
function mount(props: {
  items: string[];
  placeholder?: string;
  choices?: string[];
  disabled?: boolean;
}): string[][] {
  const changes: string[][] = [];
  render(
    <ListInput
      id="list"
      items={props.items}
      placeholder={props.placeholder}
      choices={props.choices}
      disabled={props.disabled ?? false}
      onChange={(items) => changes.push(items)}
    />,
  );
  return changes;
}

/** 足す欄 */
function addInput(): HTMLInputElement {
  return document.getElementById("list") as HTMLInputElement;
}

describe("値の短い書き方（formatValue）", () => {
  it("リストは [a, b]、空のリストは「空」、ほかは文字列にする", () => {
    expect(formatValue([])).toBe("空");
    expect(formatValue(["a", "b"])).toBe("[a, b]");
    expect(formatValue(false)).toBe("false");
    expect(formatValue(3)).toBe("3");
  });

  it("英語の表示では空のリストを訳で書く", () => {
    setLanguage("en");
    expect(formatValue([])).toBe("Empty");
  });
});

describe("リストの入力欄（ListInput）", () => {
  it("項目を札で並べ、× で押した項目だけを外したリストを渡す", () => {
    const changes = mount({ items: ["a", "b", "a"] });
    expect(
      [...document.querySelectorAll(".config-list-item code")].map((e) => e.textContent),
    ).toEqual(["a", "b", "a"]);
    // 同じ値の項目が並んでも、押した位置の 1 つだけを外す
    fireEvent.click(screen.getAllByRole("button", { name: "a を外す" })[1]!);
    expect(changes).toEqual([["a", "b"]]);
  });

  it("空のリストは「空」を出す", () => {
    mount({ items: [] });
    expect(document.querySelector(".config-list > .muted")?.textContent).toBe("空");
  });

  it("打った値を前後の空白を除いて末尾に足し、Enter でも「足す」でも足して欄を空にする", () => {
    const changes = mount({ items: ["a"] });
    fireEvent.change(addInput(), { target: { value: "  b " } });
    fireEvent.keyDown(addInput(), { key: "Enter" });
    expect(addInput().value).toBe("");
    fireEvent.change(addInput(), { target: { value: "c" } });
    fireEvent.click(screen.getByRole("button", { name: "足す" }));
    expect(changes).toEqual([
      ["a", "b"],
      ["a", "c"],
    ]);
    expect(addInput().value).toBe("");
  });

  it("空白だけの値は足さず、「足す」も押せない", () => {
    const changes = mount({ items: [] });
    fireEvent.change(addInput(), { target: { value: "   " } });
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "足す" }).disabled).toBe(true);
    fireEvent.keyDown(addInput(), { key: "Enter" });
    expect(changes).toEqual([]);
  });

  it("プレースホルダは例があれば例を、なければ「項目を足す」を出す", () => {
    mount({ items: [], placeholder: "例 [pnpm, install]" });
    expect(addInput().placeholder).toBe("例 [pnpm, install]");
    cleanup();
    mount({ items: [] });
    expect(addInput().placeholder).toBe("項目を足す");
  });

  it("選択肢のある項目は、入っていない選択肢だけを候補に出し、選択肢のない項目は候補を置かない", () => {
    mount({ items: ["b"], choices: ["a", "b", "c"] });
    expect(addInput().getAttribute("list")).toBe("list-choices");
    expect(
      [...document.querySelectorAll("#list-choices option")].map((e) => e.getAttribute("value")),
    ).toEqual(["a", "c"]);
    cleanup();
    mount({ items: ["b"] });
    expect(addInput().getAttribute("list")).toBeNull();
    expect(document.querySelector("datalist")).toBeNull();
  });

  it("触れない間は、外す・打つ・足すのどれもできない", () => {
    mount({ items: ["a"], disabled: true });
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "a を外す" }).disabled).toBe(true);
    expect(addInput().disabled).toBe(true);
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "足す" }).disabled).toBe(true);
  });
});
