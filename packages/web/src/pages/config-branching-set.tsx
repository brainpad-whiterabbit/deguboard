// 設定画面の「ブランチ戦略」の節の、モードを選んで書く欄（UI-14）。4 つのモードから選び、そのモードの中の値を入れて、
// config の 5 つの値をまとめて書く。値を作るのも、入れ始めの中の値・書く前後・使わないキーを空にすることを決めるのも
// core（config.branching の starts と、config.branching.set）で、画面は選んだモードと欄の値を渡し、返った前後を出すだけにする。
// 保存の前に config.branching.set を dry_run で呼んで 5 つの値の変更前と変更後を見せ、「保存する」で同じ入力を書く。
// モードの名前は記録しない（書くのは値だけ）。書き先はチームの config.yaml だけ

import { useState } from "react";
import { failureOf } from "../client/http.js";
import { msg, tr } from "../l10n.js";
import { trNode } from "../l10n-node.js";
import { useStore } from "../store.js";
import type {
  BranchingMode,
  BranchingModeName,
  BranchingSetResult,
  BranchingView,
} from "../types.js";
import { modeValueLabel } from "./config-branching.js";
import { formatValue, ListInput } from "./config-list.js";

/** モードを選ぶ欄の下の注記 */
const SET_NOTE = msg(
  "選んだモードの値で、ブランチ戦略の 5 つの値をまとめて書く（使わない値は空にする）",
);

/** 欄の値。鍵は core の BranchingMode の中の値の名前で、一覧の値（branches・envs）は配列 */
type ModeDraft = Record<string, string | string[]>;

/** モードの中の値（mode のほか）を、欄の値にする。並びは core の返したまま */
function draftOf(mode: BranchingMode): ModeDraft {
  return Object.fromEntries(
    Object.entries(mode)
      .filter(([key]) => key !== "mode")
      .map(([key, value]) => [key, Array.isArray(value) ? [...value] : String(value)]),
  );
}

/** 中の値の名前を、config.branching.set の入力の名前にする（hotfixLabel は hotfix_label） */
function inputKey(key: string): string {
  return key.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
}

/** 欄が空（文字が空か、一覧が 0 件）。空の値は core が受け付けないので、確かめる前に埋めてもらう */
function isBlank(value: string | string[]): boolean {
  return Array.isArray(value) ? value.length === 0 : value.trim() === "";
}

/** 失敗の理由と、括弧で包んだ詳細（なければ空） */
function failureText(error: unknown): [string, string] {
  const f = failureOf(error);
  return [f.message, f.detail ? tr("（{0}）", f.detail) : ""];
}

/**
 * モードを選んで書く欄。view は config.branching の結果（starts がモードごとの入れ始めの中の値）、local は個人の上書き
 * （config.show の local。5 つの値に上書きがあれば、チームの値を書いても効き続けることを確かめの枠に出す）。
 * 書けたら onWritten を呼ぶ（設定画面が値とモードを読み直す）
 */
export function BranchingSetForm({
  view,
  local,
  disabled,
  onWritten,
}: {
  view: BranchingView | null;
  local: Readonly<Record<string, unknown>>;
  disabled: boolean;
  onWritten(result: BranchingSetResult, warnings: string[]): void;
}) {
  const store = useStore();
  const [name, setName] = useState<BranchingModeName | "">("");
  const [values, setValues] = useState<ModeDraft>({});
  /** 確かめを待っている書き込み（dry_run の結果） */
  const [preview, setPreview] = useState<BranchingSetResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // starts を返さない応答（前の版の core）では、選んで書く欄を出さない
  const starts = view?.starts;
  if (!starts) return null;

  /** モードを選ぶ。欄はそのモードの入れ始めの中の値にし、確かめの待ちは捨てる */
  const choose = (next: BranchingModeName | "") => {
    setName(next);
    setValues(next === "" ? {} : draftOf(starts[next]));
    setPreview(null);
    setError(null);
  };
  /** 欄を書き換える。前の値で確かめた前後は古いので捨てる */
  const edit = (key: string, value: string | string[]) => {
    setValues((v) => ({ ...v, [key]: value }));
    setPreview(null);
    setError(null);
  };
  const input = () => ({
    mode: name,
    ...Object.fromEntries(Object.entries(values).map(([key, value]) => [inputKey(key), value])),
  });

  /** 書く前後を core に聞く（何も書かない） */
  const check = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await store.client.run<BranchingSetResult>("config.branching.set", {
        ...input(),
        dry_run: true,
      });
      setPreview(res.data);
    } catch (e) {
      const [message, detail] = failureText(e);
      setError(tr("確かめられない: {0}{1}", message, detail));
    } finally {
      setBusy(false);
    }
  };
  /** 確かめた入力のまま書く。前後は core が書くときの値で決め直して返す */
  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await store.client.run<BranchingSetResult>("config.branching.set", input());
      choose("");
      onWritten(res.data, res.warnings);
    } catch (e) {
      setPreview(null);
      const [message, detail] = failureText(e);
      setError(tr("保存できない: {0}{1}", message, detail));
    } finally {
      setBusy(false);
    }
  };

  const locked = disabled || busy;
  const entries = Object.entries(values);
  const incomplete = entries.some(([, value]) => isBlank(value));
  return (
    <div className="config-branching-set">
      <p className="config-branching-set-head">
        <label htmlFor="config-branching-set-mode">
          <strong>{tr("モードを選んで書く")}</strong>
        </label>{" "}
        <select
          id="config-branching-set-mode"
          value={name}
          disabled={locked}
          onChange={(e) => choose(e.target.value as BranchingModeName | "")}
        >
          <option value="">{tr("モードを選ぶ…")}</option>
          {Object.keys(starts).map((mode) => (
            <option key={mode} value={mode}>
              {mode}
            </option>
          ))}
        </select>
      </p>
      {/* 図の直下に出るので 1 行に収める（収まらない分は … にし、全文はツールチップ）。書く前後は確かめの枠が出す */}
      <p className="config-summary config-branching-line-note muted" title={tr(SET_NOTE)}>
        {tr(SET_NOTE)}
      </p>
      {name !== "" ? (
        <>
          <div className="config-branching-set-values">
            {entries.map(([key, value]) => {
              const id = `config-branching-set-${key}`;
              return (
                <div key={key} className="config-branching-set-value" data-mode-value={key}>
                  <label htmlFor={id}>{modeValueLabel(key)}</label>
                  {Array.isArray(value) ? (
                    <ListInput
                      id={id}
                      items={value}
                      placeholder={undefined}
                      choices={undefined}
                      disabled={locked}
                      onChange={(items) => edit(key, items)}
                    />
                  ) : (
                    <input
                      id={id}
                      type="text"
                      className="config-text"
                      value={value}
                      disabled={locked}
                      onChange={(e) => edit(key, e.target.value)}
                    />
                  )}
                </div>
              );
            })}
          </div>
          {preview === null ? (
            <div className="config-confirm-actions">
              <button
                type="button"
                className="primary"
                disabled={locked || incomplete}
                title={incomplete ? tr("空の欄がある") : undefined}
                onClick={() => void check()}
              >
                {tr("変更を確かめる")}
              </button>
              <button type="button" disabled={busy} onClick={() => choose("")}>
                {tr("やめる")}
              </button>
            </div>
          ) : null}
        </>
      ) : null}
      {error !== null ? <p className="error config-error">{error}</p> : null}
      {preview !== null ? (
        <ConfirmChanges
          preview={preview}
          local={local}
          busy={locked}
          onSave={() => void save()}
          onCancel={() => setPreview(null)}
        />
      ) : null}
    </div>
  );
}

/** 保存の前に出す枠：5 つの値の変更前と変更後。保存するまで config.yaml に書かない */
function ConfirmChanges({
  preview,
  local,
  busy,
  onSave,
  onCancel,
}: {
  preview: BranchingSetResult;
  local: Readonly<Record<string, unknown>>;
  busy: boolean;
  onSave(): void;
  onCancel(): void;
}) {
  const changed = preview.changes.some((c) => c.changed);
  // 5 つのキーは今はどれもチーム専用（core の configScopeOf が team を返す）で、個人の設定には書けず、config.show の local にも
  // 入らない。だから下の上書きの知らせは今のボードでは出ない。個人の上書きを許すキーが 5 つの中にできたときのために残す
  const overridden = preview.changes.map((c) => c.key).filter((key) => key in local);
  return (
    <div
      className="config-confirm config-branching-confirm"
      role="alertdialog"
      aria-label={tr("ブランチ戦略の保存の確認")}
    >
      <p>
        {trNode(
          "モード {0} の値で、チームの {1} の 5 つの値を置き換える",
          <code>{preview.mode.mode}</code>,
          <code>config.yaml</code>,
        )}
      </p>
      {preview.previous.mode === "custom" ? (
        <p className="config-branching-custom">
          {tr(
            "今の値はカスタム（どのモードの値とも一致しない）。手で入れた決まりは消え、選んだモードの値に置き換わる",
          )}
        </p>
      ) : null}
      <table className="config-branching-changes">
        <thead>
          <tr>
            <th scope="col">{tr("キー")}</th>
            <th scope="col">{tr("変更前")}</th>
            <th scope="col">{tr("変更後")}</th>
          </tr>
        </thead>
        <tbody>
          {preview.changes.map((c) => (
            <tr key={c.key} data-change={c.key} className={c.changed ? "changed" : undefined}>
              <th scope="row">
                <code>{c.key}</code>
              </th>
              <td>
                <code>{formatValue(c.before)}</code>
              </td>
              <td>
                <code>{formatValue(c.after)}</code>
                {c.changed ? null : <span className="muted"> {tr("（変わらない）")}</span>}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {overridden.map((key) => (
        <p key={key} className="config-branching-own" data-own={key}>
          {trNode(
            "{0} は「自分」の設定で {1} に上書きしている。チームの値を書いても、自分にはその上書きが効き続ける",
            <code>{key}</code>,
            <code>{formatValue(local[key])}</code>,
          )}
        </p>
      ))}
      <p>{changed ? tr("チーム全員に効く。保存する？") : tr("変わる値はない")}</p>
      <div className="config-confirm-actions">
        {changed ? (
          <button type="button" className="primary" disabled={busy} onClick={onSave}>
            {tr("保存する")}
          </button>
        ) : null}
        <button type="button" disabled={busy} onClick={onCancel}>
          {tr("やめる")}
        </button>
      </div>
    </div>
  );
}
