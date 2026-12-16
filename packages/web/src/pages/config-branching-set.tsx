// 設定画面の「ブランチ戦略」の節の先頭（UI-14）：モードを選んで書く欄と、その下の図（config-branching.tsx）。
// core の返したモードから選び、そのモードの中の値を入れて、config のブランチ戦略の値をまとめて書く。中の値の欄は、core が選択肢を返したもの（choices。feature の単位）は選択欄、ほかは文字の欄。
// 値を作るのも、入れ始めの中の値・選択肢・書く前後を決めるのも core（config.branching の starts と choices、config.branching.set）で、画面は選んだモードと欄の値を渡し、返った前後を出すだけにする。
// 選んでいる間は、欄が変わるたびに config.branching.set を dry_run で呼び、返ったグラフを図に描いて下見にする（保存していない印は図の側が付ける）。
// 今の値から変わらないとき・空の欄があるとき・core が断ったとき・やめたときは、今の値の図に戻す。
// 保存の前に config.branching.set を dry_run で呼んで値の変更前と変更後を見せ、「保存する」で同じ入力を書く。
// 書き先はチームの config.yaml だけ。
// モードと単位の項目（CHOOSER_KEYS）は行を持たず、行にあったものもここが受け持つ：頼む吹き出し、既定から変えた印と「既定に戻す」、
// 「詳しく」の説明（中身は設定画面が渡す）。「既定に戻す」は欄を既定の値にして、同じ前後の確かめを開く。今のモードが使わない単位は
// config.branching.set で書けないので、設定画面の 1 項目の保存（config.set）を同じ形の確かめの枠で待つ

import { useEffect, useRef, useState, type ReactNode } from "react";
import { failureText } from "../client/http.js";
import { ASK_SECTIONS, AskSpotBox } from "../components/ask-menu.js";
import { msg, tr } from "../l10n.js";
import { trNode } from "../l10n-node.js";
import { useStore } from "../store.js";
import type {
  BranchingChange,
  BranchingMode,
  BranchingModeName,
  BranchingSetResult,
  BranchingUnit,
  BranchingView,
} from "../types.js";
import { BranchingOverview, modeValueLabel } from "./config-branching.js";
import { formatValue } from "./config-source.js";

/** モードを選ぶ欄の下の注記 */
const SET_NOTE = msg("選んだモードの値で、ブランチ戦略の値をまとめて書く");

const MODE_KEY = "git.branching.mode";
/** この欄だけで変える項目。設定画面はここにある項目の行を出さない */
export const CHOOSER_KEYS: readonly string[] = [MODE_KEY, "git.branching.unit"];

/** 既定から変えたモードか単位（CHOOSER_KEYS の項目） */
export interface ChangedValue {
  key: string;
  /** 項目の表示名 */
  name: string;
  /** 今の値と既定の値 */
  value: string;
  initial: string;
}

/** 単位の選択肢の表示名。鍵は core の BranchingUnit で、単位を足すか変えると型が知らせる。ここにない選択肢は値のまま出す */
const UNIT_LABELS: Record<BranchingUnit, string> = {
  epic: msg("Epic ごと"),
  iteration: msg("Iteration ごと"),
};

/** 選択肢の表示名 */
function choiceLabel(value: string): string {
  const label = (UNIT_LABELS as Record<string, string | undefined>)[value];
  return label === undefined ? value : tr(label);
}

/** 欄の値。鍵は core の BranchingMode の中の値の名前（base・unit）で、値は文字 */
type ModeDraft = Record<string, string>;

/** モードの中の値（mode のほか）を、欄の値にする。並びは core の返したまま */
function draftOf(mode: BranchingMode): ModeDraft {
  return Object.fromEntries(
    Object.entries(mode)
      .filter(([key]) => key !== "mode")
      .map(([key, value]) => [key, String(value)]),
  );
}

/** 文字の欄を打っている間、最後の 1 字から下見を聞くまでの待ち（ミリ秒）。選択欄は待たない */
const TYPING_DELAY = 250;

/** 下見の答え。どの入力と、どの config.branching の結果のときに聞いたものかを持つ */
interface PreviewAnswer {
  request: string;
  view: BranchingView | null;
  /** config.branching.set の dry_run の結果。断られたか失敗したら null */
  result: BranchingSetResult | null;
  /** 下見を出せない理由 */
  problem: string | null;
}

/** 欄が空。空の値は core が受け付けないので、確かめる前に埋めてもらう */
function isBlank(value: string): boolean {
  return value.trim() === "";
}

/**
 * モードを選んで書く欄と、その下の読み取ったモードと図（error は config.branching を読めなかった理由）。
 * view は config.branching の結果（starts がモードごとの入れ始めの中の値、inputs が中の値の名前から config.branching.set の入力の名前、choices が選んで入れる中の値の選択肢）。書けたら onWritten を呼ぶ（設定画面が値とモードを読み直す）。
 * ブランチ戦略の値はどれもチーム専用（core の configScopeOf）で個人の上書きがないので、確かめの枠は個人の設定を見ない
 */
export function BranchingSection({
  view,
  error: viewError,
  disabled,
  changed,
  about,
  aboutOpen,
  resetting,
  message,
  onReset,
  onWritten,
}: {
  view: BranchingView | null;
  error: string | null;
  disabled: boolean;
  /** 既定から変えたモードと単位（印と「既定に戻す」を出す） */
  changed: readonly ChangedValue[];
  /** 「詳しく」の中身（モードと単位の名前・キー・説明）と、検索が当たったので開いて出すか */
  about: ReactNode;
  aboutOpen: boolean;
  /** config.set で既定に戻す確かめの待ち（onReset の後。待っていなければ null） */
  resetting: { change: BranchingChange; onSave(): void; onCancel(): void } | null;
  /** その保存のメッセージ */
  message: ReactNode;
  /** 今のモードが使わない値を既定に戻す（確かめを resetting に出す） */
  onReset(key: string): void;
  onWritten(result: BranchingSetResult, warnings: string[]): void;
}) {
  const { client } = useStore();
  const [name, setName] = useState<BranchingModeName | "">("");
  const [values, setValues] = useState<ModeDraft>({});
  /** 確かめを待っている書き込み（dry_run の結果） */
  const [confirming, setConfirming] = useState<BranchingSetResult | null>(null);
  /** 最後に届いた下見の答え。次の答えが届くまでは残す：見出しの値も同じ結果から出すので、図と食い違わない */
  const [answer, setAnswer] = useState<PreviewAnswer | null>(null);
  const delay = useRef(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const starts = view?.starts;
  const inputs = view?.inputs;
  const entries = Object.entries(values);
  const incomplete = entries.some(([, value]) => isBlank(value));
  const input = (mode = name, draft = values) => ({
    mode,
    ...Object.fromEntries(
      Object.entries(draft).map(([key, value]) => [inputs![key as keyof typeof inputs], value]),
    ),
  });

  /** 下見を聞く入力。選んでいないときと空の欄があるときは聞かない */
  const request = name !== "" && inputs && !incomplete ? JSON.stringify(input()) : null;
  // 入力が変わるたびに下見を聞く。view を読み直したとき（Epic・Iteration の base が変わりうる）も聞き直す。
  // 入力が変わった後に届いた前の答えは、後始末で立てる stale で捨てる（新しい図を古い図で戻さない）
  useEffect(() => {
    if (request === null) return;
    let stale = false;
    const ask = async () => {
      let next: PreviewAnswer;
      try {
        const res = await client.run<BranchingSetResult>("config.branching.set", {
          ...(JSON.parse(request) as Record<string, unknown>),
          dry_run: true,
        });
        // graph を返さない応答（前の版の core）では、今の値の図のままにする
        next = { request, view, result: res.data.graph ? res.data : null, problem: null };
      } catch (e) {
        const [message, detail] = failureText(e);
        next = {
          request,
          view,
          result: null,
          problem: tr("選んだ値の図を出せないので、図は今の値のもの: {0}{1}", message, detail),
        };
      }
      if (!stale) setAnswer(next);
    };
    const timer = setTimeout(() => void ask(), delay.current);
    return () => {
      stale = true;
      clearTimeout(timer);
    };
  }, [client, request, view]);

  const result = request === null ? null : (answer?.result ?? null);
  const overview = (
    <BranchingOverview
      view={view}
      error={viewError}
      preview={result?.changes.some((c) => c.changed) ? result : null}
      problem={
        name !== "" && incomplete
          ? tr("空の欄があるので、図は今の値のもの")
          : answer !== null && answer.request === request
            ? answer.problem
            : null
      }
      drawing={request !== null && (answer?.request !== request || answer.view !== view)}
    />
  );
  // starts か inputs を返さない応答（前の版の core）と、まだ読めていないときは、選んで書く欄を出さない
  if (!starts || !inputs) return <div className="config-branching">{overview}</div>;
  // choices を返さない応答（前の版の core）では、どの中の値も文字の欄で出す
  const choices: Record<string, readonly string[] | undefined> = view?.choices ?? {};

  /** モードを選ぶ。欄はそのモードの入れ始めの中の値にし、確かめの待ちは捨てる */
  const choose = (next: BranchingModeName | "") => {
    delay.current = 0;
    setName(next);
    setValues(next === "" ? {} : draftOf(starts[next]));
    setConfirming(null);
    setError(null);
    // やめた後にまた選んだとき、前に選んだ値の下見を出さない
    if (next === "") setAnswer(null);
  };
  /** 欄を書き換える。前の値で確かめた前後は古いので捨てる */
  const edit = (key: string, value: string) => {
    delay.current = choices[key] ? 0 : TYPING_DELAY;
    setValues((v) => ({ ...v, [key]: value }));
    setConfirming(null);
    setError(null);
  };

  /** 書く前後を core に聞く（何も書かない）。欄を替えた直後に聞くときは、描き直す前なのでその入力を渡す */
  const check = async (asked = input()) => {
    setBusy(true);
    setError(null);
    try {
      const res = await client.run<BranchingSetResult>("config.branching.set", {
        ...asked,
        dry_run: true,
      });
      setConfirming(res.data);
    } catch (e) {
      const [message, detail] = failureText(e);
      setError(tr("確かめられない: {0}{1}", message, detail));
    } finally {
      setBusy(false);
    }
  };
  /** 既定に戻す。欄を既定の値にして前後の確かめを開く。書くのは「保存する」を押したとき */
  const reset = ({ key, initial }: ChangedValue) => {
    const mode = key === MODE_KEY ? (initial as BranchingModeName) : view.mode.mode;
    const draft = draftOf(starts[mode]);
    if (key !== MODE_KEY) {
      const value = key.slice(key.lastIndexOf(".") + 1);
      if (!Object.hasOwn(draft, value)) {
        choose("");
        onReset(key);
        return;
      }
      draft[value] = initial;
    }
    choose(mode);
    setValues(draft);
    void check(input(mode, draft));
  };
  /** 確かめた入力のまま書く。前後は core が書くときの値で決め直して返す */
  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await client.run<BranchingSetResult>("config.branching.set", input());
      // 書いた値を先に画面へ渡す（下見を先に捨てると、保存前の図が一瞬出る）
      onWritten(res.data, res.warnings);
      choose("");
    } catch (e) {
      setConfirming(null);
      const [message, detail] = failureText(e);
      setError(tr("保存できない: {0}{1}", message, detail));
    } finally {
      setBusy(false);
    }
  };

  const locked = disabled || busy;
  return (
    <div className="config-branching">
      <div className="config-branching-set">
        <div className="config-branching-set-head">
          <AskSpotBox
            className="config-field-head"
            targets={[]}
            label={tr("設定の項目 {0}", MODE_KEY)}
            section={ASK_SECTIONS.configRow}
            item={MODE_KEY}
          >
            <label htmlFor="config-branching-set-mode">
              <strong>{tr("モードを選んで書く")}</strong>
            </label>
          </AskSpotBox>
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
        </div>
        {changed.length > 0 ? (
          <ul className="config-branching-changed" aria-label={tr("既定から変えたモードと単位")}>
            {changed.map((c) => (
              <li key={c.key} data-changed={c.key}>
                {c.name}: <code>{c.value}</code>{" "}
                <button
                  type="button"
                  className="config-reset"
                  disabled={locked}
                  onClick={() => reset(c)}
                  aria-label={tr("{0} を既定に戻す", c.name)}
                  title={tr("既定の {0} に戻す", c.initial)}
                >
                  ↺
                </button>
                <span className="badge config-modified" title={tr("既定は {0}", c.initial)}>
                  {tr("変更あり")}
                </span>
              </li>
            ))}
          </ul>
        ) : null}
        <details className="config-more config-field-more" open={aboutOpen}>
          <summary>
            <span className="config-summary config-branching-line-note muted">{tr(SET_NOTE)}</span>
            <span className="config-more-label">{tr("詳しく")}</span>
          </summary>
          {about}
        </details>
        {name !== "" ? (
          <>
            <div className="config-branching-set-values">
              {entries.map(([key, value]) => {
                const id = `config-branching-set-${key}`;
                const options = choices[key];
                return (
                  <div key={key} className="config-branching-set-value" data-mode-value={key}>
                    <label htmlFor={id}>{modeValueLabel(key)}</label>
                    {options ? (
                      <select
                        id={id}
                        value={value}
                        disabled={locked}
                        onChange={(e) => edit(key, e.target.value)}
                      >
                        {options.map((o) => (
                          <option key={o} value={o}>
                            {choiceLabel(o)}
                          </option>
                        ))}
                      </select>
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
            {confirming === null ? (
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
        {message}
        {confirming !== null ? (
          <ConfirmChanges
            changes={confirming.changes}
            busy={locked}
            onSave={() => void save()}
            onCancel={() => setConfirming(null)}
          >
            {trNode(
              "モード {0} の値で、チームの {1} のブランチ戦略の値を置き換える",
              <code>{confirming.mode.mode}</code>,
              <code>config.yaml</code>,
            )}
          </ConfirmChanges>
        ) : resetting !== null ? (
          // 待ちの間は欄を触れない（disabled）が、この枠のボタンは押せる
          <ConfirmChanges
            changes={[resetting.change]}
            busy={false}
            onSave={resetting.onSave}
            onCancel={resetting.onCancel}
          >
            {trNode(
              "チームの {0} の {1} を既定の値に戻す",
              <code>config.yaml</code>,
              <code>{resetting.change.key}</code>,
            )}
          </ConfirmChanges>
        ) : null}
      </div>
      {overview}
    </div>
  );
}

/** 保存の前に出す枠：何を書くか（children）と、ブランチ戦略の値の変更前と変更後。保存するまで config.yaml に書かない */
function ConfirmChanges({
  changes,
  busy,
  onSave,
  onCancel,
  children,
}: {
  changes: readonly BranchingChange[];
  busy: boolean;
  onSave(): void;
  onCancel(): void;
  children: ReactNode;
}) {
  const changed = changes.some((c) => c.changed);
  return (
    <div
      className="config-confirm config-branching-confirm"
      role="alertdialog"
      aria-label={tr("ブランチ戦略の保存の確認")}
    >
      <p>{children}</p>
      <table className="config-branching-changes">
        <thead>
          <tr>
            <th scope="col">{tr("キー")}</th>
            <th scope="col">{tr("変更前")}</th>
            <th scope="col">{tr("変更後")}</th>
          </tr>
        </thead>
        <tbody>
          {changes.map((c) => (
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
