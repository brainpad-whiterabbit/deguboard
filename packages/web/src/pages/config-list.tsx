// 設定画面のリストの値の部品：値の短い書き方（formatValue）と、リストの入力欄（ListInput）。
// 項目の行（config.tsx）と、ブランチ戦略のモードを選んで書く欄（config-branching-set.tsx）が使う

import { useState } from "react";
import { tr } from "../l10n.js";

/** 保存した値の短い書き方。リストは [a, b]、空のリストは「空」 */
export function formatValue(value: unknown): string {
  if (Array.isArray(value)) return value.length === 0 ? tr("空") : `[${value.join(", ")}]`;
  return String(value);
}

/**
 * リストの入力欄。項目を札で並べ、× で外し、下の欄に打って Enter か「足す」で末尾に足す。
 * 例のある項目は足す欄のプレースホルダに例を出し、選択肢のある項目（choices）は入っていない選択肢を候補（datalist）に出す
 */
export function ListInput({
  id,
  items,
  placeholder,
  choices,
  disabled,
  onChange,
}: {
  id: string;
  items: string[];
  placeholder: string | undefined;
  choices: string[] | undefined;
  disabled: boolean;
  onChange(items: string[]): void;
}) {
  const rest = choices?.filter((c) => !items.includes(c));
  const listId = `${id}-choices`;
  const [text, setText] = useState("");
  const add = () => {
    const v = text.trim();
    if (!v) return;
    setText("");
    onChange([...items, v]);
  };
  return (
    <div className="config-list">
      {items.length === 0 ? <span className="muted">{tr("空")}</span> : null}
      <ul aria-label={tr("項目")}>
        {items.map((item, i) => (
          <li key={`${i}-${item}`} className="config-list-item">
            <code>{item}</code>
            <button
              type="button"
              aria-label={tr("{0} を外す", item)}
              disabled={disabled}
              onClick={() => onChange(items.filter((_, j) => j !== i))}
            >
              ×
            </button>
          </li>
        ))}
      </ul>
      <span className="config-list-add">
        <input
          id={id}
          type="text"
          placeholder={placeholder ?? tr("項目を足す")}
          list={rest ? listId : undefined}
          value={text}
          disabled={disabled}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") add();
          }}
        />
        <button type="button" onClick={add} disabled={disabled || !text.trim()}>
          {tr("足す")}
        </button>
        {rest ? (
          <datalist id={listId}>
            {rest.map((c) => (
              <option key={c} value={c} />
            ))}
          </datalist>
        ) : null}
      </span>
    </div>
  );
}
