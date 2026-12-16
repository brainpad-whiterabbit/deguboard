// 設定画面（config.tsx）の設定の本体と保存の状態。
// React に依存せず（React を import するファイルも読み込まない）、描かずに確かめられるように画面から分ける。
// 設定の本体は読んだ config（config.show）とブランチ戦略のモードとグラフ（config.branching）、保存の状態は
// 入力中の値・保存の前の確かめの待ち・行の下に開いた欄・保存中の印・「保存した」の知らせ・項目の下のメッセージ。
// 何を、どこへ、確かめてから書くかを決めるのは config-source.ts で、ここはその決定を受けて読み書きと状態の移り変わりを受け持つ。
// 画面は ConfigStateStore を useSyncExternalStore で読み、押した・変えたを ConfigStateStore のメソッドに渡すだけにする。
// 検索・絞り込み・タブ・節の開け閉めは描き方の状態なので画面に残す（数え方は config-counts.ts）

import type { CommandClient } from "@deguboard/core";
import { failureOf, failureText } from "../client/http.js";
import { shownDefault, tr } from "../l10n.js";
import type { Notice } from "../store.js";
import type {
  BranchingSetResult,
  BranchingView,
  ConfigField,
  ConfigScope,
  ConfigShowView,
} from "../types.js";
import {
  changeWrite,
  fieldSource,
  formatValue,
  openedWrite,
  unsetWrite,
  valueAt,
  withValueAt,
  type FieldWrite,
} from "./config-source.js";

/** 確かめを待っている保存 */
export interface Pending {
  /** 書き先（config-source.ts の FieldSource の layer） */
  layer: ConfigScope;
  key: string;
  value: unknown;
  /** 自分の値を外す（config.unset --local）。value は外した後に効くチームの値 */
  unset?: boolean;
}

/** 行の下に開いた欄。layer は書き先（local は「自分だけ変える」、team は「チームの値を変える」）、draft は入力中の値 */
export interface Opened {
  key: string;
  layer: ConfigScope;
  draft?: unknown;
}

/**
 * 保存の後の通知。1 つの一覧では同じ欄の書き先が上書きの有無で変わるので、書き先（全員に届くチームか、
 * この clone だけの自分の設定か）を文の頭に出す（layer）。text は何をどうしたか
 */
export interface Saved {
  layer: ConfigScope;
  text: string;
}

export interface FieldMessage {
  /**
   * error は保存できない。reload は保存は通ったが読み直せない（後で読み直せたら消す）。notice は書かなかった理由の知らせ
   * （行で開いた欄の値を書かずに戻した。開いた欄を閉じるか、その項目を保存したら消す）
   */
  kind: "error" | "reload" | "notice";
  text: string;
}

/** 設定の本体と保存の状態 */
export interface ConfigState {
  /** 読んだ config（config.show の fields つき）。読み終えるまでは null */
  view: ConfigShowView | null;
  /** 設定を読めなかった理由。読めたら null */
  loadError: string | null;
  /** ブランチ戦略の節に出す、値から読み取ったモードと git のグラフ（config.branching） */
  branching: BranchingView | null;
  /** config.branching を読めなかった理由（項目の欄は使えるので、節の中にだけ出す） */
  branchingError: string | null;
  /** 入力中の値（テキスト）。保存か取り消しかタブの切り替えで消す */
  drafts: Record<string, unknown>;
  /** 確かめを待っている保存 */
  pending: Pending | null;
  /** 行の下に開いた欄（「自分だけ変える」か「チームの値を変える」）。1 度に 1 つ。保存が通るか、やめるかタブの切り替えで閉じる */
  opened: Opened | null;
  /**
   * 「差し込み先を足す」で足した、値のない guide.notes.* の行。その行を保存するか、タブを切り替えると外す
   * （値を入れて保存した行は値があるので出たまま、空にして保存した行は「足す」の候補に戻る）
   */
  addedNotes: ReadonlySet<string>;
  /** 保存中の項目。項目ごとに持ち、自分の保存が終わったときだけその項目を外す（重なった保存で先の終わりが後の印を消さない） */
  saving: ReadonlySet<string>;
  saved: Saved | null;
  /** 項目の下に出すメッセージ（項目のキー → メッセージ） */
  messages: Record<string, FieldMessage>;
}

/** 空の ID の集まり（足した行・保存中の初めの値。画面の節の開け閉めも使う） */
export const NO_IDS: ReadonlySet<string> = new Set();

export const INITIAL_CONFIG_STATE: ConfigState = {
  view: null,
  loadError: null,
  branching: null,
  branchingError: null,
  drafts: {},
  pending: null,
  opened: null,
  addedNotes: NO_IDS,
  saving: NO_IDS,
  saved: null,
  messages: {},
};

/** 読み書きに使う画面の外のもの（画面は useStore の client・notify・reload を渡す） */
export interface ConfigStateHost {
  client: CommandClient;
  /** 上の通知の帯に出す（保存の警告） */
  notify(notice: Notice): void;
  /** 画面全体を読み直す（保存の後） */
  reload(): Promise<void>;
}

/** key を外した写し */
function without<T>(record: Record<string, T>, key: string): Record<string, T> {
  const next = { ...record };
  delete next[key];
  return next;
}

/** id を外した写し */
function withoutId(ids: ReadonlySet<string>, id: string): ReadonlySet<string> {
  const next = new Set(ids);
  next.delete(id);
  return next;
}

/** kind のメッセージをすべて外した写し（なければそのまま返す） */
function withoutMessages(
  messages: Record<string, FieldMessage>,
  kind: FieldMessage["kind"],
): Record<string, FieldMessage> {
  const stale = Object.keys(messages).filter((k) => messages[k]!.kind === kind);
  return stale.length ? stale.reduce((d, k) => without(d, k), messages) : messages;
}

/**
 * 項目の値の表示。既定のままの値は、訳のある既定なら表示言語の訳で出す（shownDefault。UI-11）。field がなければ値のまま
 * （保存した・外した・チームの値・確かめの文が使う）
 */
export function valueText(field: ConfigField | undefined, value: unknown): string {
  return formatValue(field ? shownDefault(value, field.default) : value);
}

/** 書き込み（config-source.ts の FieldWrite）を、保存か確かめの待ちに渡す形にする */
function pendingOf(
  key: string,
  write: Exclude<FieldWrite, { kind: "none" }>,
): Pending & { confirm: boolean } {
  return write.kind === "unset"
    ? { layer: "local", key, value: write.value, unset: true, confirm: write.confirm }
    : { layer: write.layer, key, value: write.value, confirm: write.confirm };
}

/** 自分の設定に保存した後の「保存した」の文。kept は上書きが残ったか */
function localSaved(
  key: string,
  config: ConfigShowView["config"],
  kept: boolean,
  field: ConfigField | undefined,
): Saved {
  const value = valueText(field, valueAt(config, key));
  return {
    layer: "local",
    text: kept
      ? tr("{0} を {1} にした", key, value)
      : tr("{0} の自分の値を外した（チームの {1} を使う）", key, value),
  };
}

/**
 * 項目がいま保存の状態を持つか（入力中・確かめ待ち・開いた欄・保存中・項目の下のメッセージ）。持つ項目は、行に出さない
 * 差し込み先でも行を出したままにする（config-counts.ts の noteShown の held）
 */
export function fieldHeld(state: ConfigState, key: string): boolean {
  return (
    state.addedNotes.has(key) ||
    Object.hasOwn(state.drafts, key) ||
    state.pending?.key === key ||
    state.opened?.key === key ||
    state.saving.has(key) ||
    state.messages[key] !== undefined
  );
}

/** 項目の欄の錠（確かめを待つ間は待っている項目のほかを、保存中はその項目を触れない）と、開いた欄を開け閉めできないか */
export function fieldLocks(
  state: ConfigState,
  key: string,
): { locked: boolean; toggleLocked: boolean } {
  const saving = state.saving.has(key);
  return {
    // 確かめを待つ間は、待っている項目のほかは入力欄も「既定に戻す」も触れない
    // （触れると待ちが移り、元の項目の下書きが確かめの枠なしで残る）
    locked: saving || (state.pending !== null && state.pending.key !== key),
    // 欄を開け閉めするボタンは、確かめを待つ間と保存中は押せない（待ちの欄を閉じると、確かめの枠だけが残る）
    toggleLocked: saving || state.pending !== null,
  };
}

/**
 * ブランチ戦略のモードを書いた結果を、config.branching の結果に当てる。モード・グラフ・入れ始めの中の値（starts）を書いた値にする。
 * graph を返さない応答（前の版の core）では、モードと図が食い違わないよう何も変えない
 */
function branchingAfterSet(view: BranchingView, { mode, graph }: BranchingSetResult) {
  if (!graph) return view;
  const written = mode as unknown as Record<string, unknown>;
  const starts = Object.fromEntries(
    Object.entries(view.starts ?? {}).map(([name, start]) => [
      name,
      Object.fromEntries(
        Object.entries(start).map(([key, value]) => [
          key,
          key === "mode" ? value : (written[key] ?? value),
        ]),
      ),
    ]),
  ) as unknown as BranchingView["starts"];
  return { ...view, mode, graph, starts: view.starts && starts };
}

/**
 * 設定の本体と保存の状態を持ち、読み書きで移す。状態は変えるたびに新しい値に置き換え（画面は useSyncExternalStore で読む）、
 * 変えた後に購読者へ知らせる
 */
export class ConfigStateStore {
  private current: ConfigState = INITIAL_CONFIG_STATE;
  private readonly listeners = new Set<() => void>();
  /**
   * config.show の読み始めの連番。読み直しは逆の順に返りうるので、最後に始めた読み直しの応答だけを画面に出す
   * （開いたときの読み込みと保存の後の読み直しで共有する）。保存の応答を状態に入れるときも進め、
   * 保存より前に始まった読み込みの古い応答を後から出さない
   */
  private showSeq = 0;
  /** 保存の始めの連番。2 つの保存が重なったら、後に始めた保存の「保存した」だけを出す */
  private saveSeq = 0;
  /** config.branching の読み始めの連番（showSeq と同じく、最後に始めた読み直しの応答だけを出す） */
  private branchingSeq = 0;

  constructor(private host: ConfigStateHost) {}

  /** 読み書きに使う host を差し替える（画面は描いた後に今の useStore の値を渡す。始めた読み書きは始めたときの host を使う） */
  setHost(host: ConfigStateHost): void {
    this.host = host;
  }

  readonly getState = (): ConfigState => this.current;

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /** 状態を変える。どの値も今と同じ（Object.is）なら、状態を置き換えず購読者にも知らせない（画面を描き直させない） */
  private update(next: (s: ConfigState) => Partial<ConfigState>): void {
    const patch = next(this.current);
    const keys = Object.keys(patch) as (keyof ConfigState)[];
    if (keys.every((k) => Object.is(patch[k], this.current[k]))) return;
    this.current = { ...this.current, ...patch };
    for (const l of this.listeners) l();
  }

  /** 項目の定義（既定の表示と値の表示に使う）。読み終えるまでは undefined */
  fieldFor(key: string): ConfigField | undefined {
    return this.current.view?.fields.find((f) => f.key === key);
  }

  /** 設定を読む。後に始めた読み直しがあれば、古い応答は状態に入れない（読んだ値は返す） */
  async show(): Promise<ConfigShowView> {
    const seq = ++this.showSeq;
    const res = await this.host.client.run<ConfigShowView>("config.show", { fields: true });
    if (seq === this.showSeq)
      // 読み直せたので、前の保存の「読み直せない」は古い
      this.update((s) => ({ view: res.data, messages: withoutMessages(s.messages, "reload") }));
    return res.data;
  }

  /**
   * ブランチ戦略の節の先頭に出すモードとグラフを読む（config.branching）。後に始めた読み直しがあれば古い応答は出さない。
   * 読めなくても項目の欄は使えるので、理由は節の中にだけ出す
   */
  async loadBranching(): Promise<void> {
    const seq = ++this.branchingSeq;
    try {
      const res = await this.host.client.run<BranchingView>("config.branching", {});
      if (seq !== this.branchingSeq) return;
      this.update(() => ({ branching: res.data, branchingError: null }));
    } catch (error) {
      if (seq === this.branchingSeq)
        this.update(() => ({ branchingError: failureOf(error).message }));
    }
  }

  /** 設定とモード・グラフを読む。設定を読めなければ理由を loadError に置く */
  async load(): Promise<void> {
    void this.loadBranching();
    try {
      await this.show();
      this.update(() => ({ loadError: null }));
    } catch (error) {
      this.update(() => ({ loadError: error instanceof Error ? error.message : String(error) }));
    }
  }

  /** 入力中の値と確かめの待ち・開いた欄・足した行・メッセージ・「保存した」を捨てる（タブを切り替えて欄が見えなくなったとき） */
  reset(): void {
    this.update(() => ({
      drafts: {},
      pending: null,
      opened: null,
      addedNotes: NO_IDS,
      messages: {},
      saved: null,
    }));
  }

  /** 行の欄に入力中の値 */
  draft(key: string, value: unknown): void {
    this.update((s) => ({ drafts: { ...s.drafts, [key]: value } }));
  }

  /** 行の下に開いた欄に入力中の値（その欄が開いていなければ何もしない） */
  draftOpened(key: string, value: unknown): void {
    this.update((s) => ({
      opened: s.opened?.key === key ? { ...s.opened, draft: value } : s.opened,
    }));
  }

  /** 「差し込み先を足す」で値のない差し込み先の行を足す（書かない） */
  addNote(key: string): void {
    this.update((s) => ({ addedNotes: new Set(s.addedNotes).add(key) }));
  }

  /** 項目の保存中の印を付ける（on）か外す（!on）。ほかの項目の印には触れない */
  private markSaving(key: string, on: boolean): void {
    this.update((s) => {
      if (s.saving.has(key) === on) return {};
      const saving = new Set(s.saving);
      if (on) saving.add(key);
      else saving.delete(key);
      return { saving };
    });
  }

  /** 保存する（確かめを待っていたものも、確かめないものも） */
  async save(p: Pending): Promise<void> {
    const { key } = p;
    const { host } = this;
    const seq = ++this.saveSeq;
    const latest = () => seq === this.saveSeq;
    this.update(() => ({ pending: null }));
    this.markSaving(key, true);
    this.update(() => ({ saved: null }));
    // store.run は失敗を上の通知の帯にも出すので使わない（拒否の理由は項目の下にだけ出す）。
    // 保存の失敗と、保存は通って読み直しだけが失敗したときは分けて出す
    let warnings: string[];
    /** 自分の設定への保存が返した、個人を重ねた値 */
    let merged: ConfigShowView["config"] | null = null;
    try {
      if (p.layer === "team") {
        // --local なしの config.set はチームの値を返す
        const res = await host.client.run<ConfigShowView["team"]>("config.set", {
          key,
          value: p.value,
        });
        warnings = res.warnings;
        // 保存より前に始まった読み込みの応答は、この保存の値を古い値に戻すので状態に入れない（showSeq を進める）
        this.showSeq++;
        this.update((s) => ({ view: s.view ? { ...s.view, team: res.data } : s.view }));
        if (latest())
          this.update(() => ({
            saved: {
              layer: "team",
              text: tr(
                "{0} を {1} にした",
                key,
                valueText(this.fieldFor(key), valueAt(res.data, key)),
              ),
            },
          }));
      } else {
        // --local の config.set・unset は個人を重ねた値しか返さない。上書きが残ったか（空文字で既定に戻す項目は
        // set でも上書きを消す）は core が決めるので、推し量らずに config.show で個人の上書きを読み直す
        const res = p.unset
          ? await host.client.run<ConfigShowView["config"]>("config.unset", { key, local: true })
          : await host.client.run<ConfigShowView["config"]>("config.set", {
              key,
              value: p.value,
              local: true,
            });
        warnings = res.warnings;
        merged = res.data;
      }
    } catch (error) {
      // 値は保存されている値に戻す（下書きを消すと欄は view の値を出す）。開いた欄は開いたまま、チームの値に戻す
      const [message, detail] = failureText(error);
      this.update((s) => ({
        messages: {
          ...s.messages,
          [key]: { kind: "error", text: tr("保存できない: {0}{1}", message, detail) },
        },
      }));
      this.markSaving(key, false);
      this.update((s) => ({
        drafts: without(s.drafts, key),
        opened: s.opened?.key === key ? { key, layer: s.opened.layer } : s.opened,
      }));
      return;
    }
    this.update((s) => ({ messages: without(s.messages, key) }));
    // モードとグラフは値から作るので、保存した値で読み直して描き直す（画面全体の読み直しの後の読み直しを待たない）
    void this.loadBranching();
    if (warnings.length) host.notify({ kind: "info", text: warnings.join(" / ") });
    try {
      if (p.layer === "local") {
        const next = await this.show();
        if (latest())
          this.update(() => ({
            saved: localSaved(key, next.config, key in next.local, this.fieldFor(key)),
          }));
      }
    } catch (error) {
      // 保存は通っている。下書きを消すと欄は view の値を出すので、保存した値を view に入れて保存前の値に戻さない
      // （上書きが残ったかは推し量る。空文字で上書きを消す項目は clearsToDefault で外すほうに回っている）
      const kept = !p.unset;
      if (merged) {
        const config = merged;
        this.showSeq++;
        this.update((s) => ({
          view: s.view
            ? {
                ...s.view,
                config,
                local: kept ? { ...s.view.local, [key]: p.value } : without(s.view.local, key),
              }
            : s.view,
        }));
        if (latest())
          this.update(() => ({ saved: localSaved(key, config, kept, this.fieldFor(key)) }));
      }
      // 読み直せなかったことは項目の下に分けて出す
      const [message, detail] = failureText(error);
      this.update((s) => ({
        messages: {
          ...s.messages,
          [key]: { kind: "reload", text: tr("保存したが、読み直せない: {0}{1}", message, detail) },
        },
      }));
    } finally {
      this.markSaving(key, false);
      this.update((s) => ({
        drafts: without(s.drafts, key),
        // 開いた欄から書いたら閉じる（自分だけ変えたなら行は上書き中になり、チームの値を変えたなら 2 段目に新しいチームの値が出る）。
        // 自分の設定に書いたときは読み直しの後に閉じ、読み直す前の行（上書きなし）を一瞬出さない
        opened: s.opened?.key === key ? null : s.opened,
        // 足した差し込み先の行は、保存したら足した印を外す（値があれば出たまま、空なら「足す」の候補に戻る）
        addedNotes: s.addedNotes.has(key) ? withoutId(s.addedNotes, key) : s.addedNotes,
      }));
    }
    void host.reload();
  }

  /**
   * ブランチ戦略のモードを選んで書いた後（config.branching.set）。書いた値の入力中の値と項目の下のメッセージだけを
   * 捨てて（ほかの項目の入力中の値と保存のメッセージは、黙って消さない）、設定とモード・グラフを読み直す
   * （読み直せなければ、load が理由を loadError に置く）。読み直しが届くまで保存前の値と図に戻らないよう、書いた結果を先に当てる
   * （書く前に始まった読み込みの古い応答は、load が連番を進めるので捨てられる）
   */
  branchingWritten(result: BranchingSetResult, warnings: string[]): void {
    const { host } = this;
    const drop = <T>(record: Record<string, T>) =>
      result.changes.reduce((rest, c) => without(rest, c.key), record);
    this.update((s) => ({
      drafts: drop(s.drafts),
      messages: drop(s.messages),
      branching: s.branching && branchingAfterSet(s.branching, result),
      view: s.view && {
        ...s.view,
        team: result.changes.reduce((team, c) => withValueAt(team, c.key, c.after), s.view.team),
      },
      // config.branching.set はチームの config.yaml にだけ書く（--local はない）
      saved: { layer: "team", text: tr("ブランチ戦略の値を {0} の値にした", result.mode.mode) },
    }));
    if (warnings.length) host.notify({ kind: "info", text: warnings.join(" / ") });
    void this.load().then(() => host.reload());
  }

  /**
   * 書き込み（何を、どこへ、確かめてからか。決めるのは config-source.ts）を進める。確かめるものは待たせ、ほかはすぐ保存する。
   * 何もしない（欄の値が保存されている値と同じ）なら、入力中の値と待ちを解くだけ
   */
  apply(key: string, write: FieldWrite): void {
    if (write.kind === "none") {
      this.update((s) => ({
        drafts: without(s.drafts, key),
        // 確かめを待つ間に保存されている値へ戻したら、待っている古い値を保存させない
        pending: s.pending?.key === key ? null : s.pending,
      }));
      return;
    }
    const { confirm, ...p } = pendingOf(key, write);
    if (confirm) this.update(() => ({ pending: p }));
    else void this.save(p);
  }

  /** 自分の値を外す（「外す」）。効く値が変わるときは、戻るチームの値を出して確かめる */
  unsetOwn(field: ConfigField): void {
    const { view } = this.current;
    if (view) this.apply(field.key, unsetWrite(fieldSource(field, view.team, view.local)));
  }

  /**
   * 欄の値を変えたとき。書き先は欄の値の出どころ（上書き中なら自分の設定、ほかはチームの config.yaml）。
   * confirm は保存の前に確かめる項目か（画面の CONFIRM_KEYS）
   */
  change(field: ConfigField, value: unknown, confirm: boolean): void {
    const { view } = this.current;
    if (!view) return;
    const source = fieldSource(field, view.team, view.local);
    this.apply(field.key, changeWrite(field, source, value, confirm));
  }

  /** 書かなかった理由の知らせ（notice）を外す。開いた欄を閉じたか、ほかの欄を開いたとき */
  private dropNotices(): void {
    this.update((s) => {
      const messages = withoutMessages(s.messages, "notice");
      return messages === s.messages ? {} : { messages };
    });
  }

  /**
   * 行の下に開いた欄の値を変えたとき。書き先は開いた欄の layer で、チームの値と比べる（config-source.ts の openedWrite）。
   * 書かない（チームの値のまま・自分だけ変えるで空にして既定に戻す）なら、欄は開いたまま入力中の値をチームの値に戻す。
   * 空にして既定に戻る項目を空にしたときは、黙って戻すと保存が効かなかったように見えるので、理由を欄の下に出す
   */
  changeOpened(field: ConfigField, layer: ConfigScope, value: unknown, confirm: boolean): void {
    const { view } = this.current;
    if (!view) return;
    const source = fieldSource(field, view.team, view.local);
    const write = openedWrite(field, source, layer, value, confirm);
    if (write.kind === "none") {
      this.update((s) => ({
        opened:
          s.opened?.key === field.key ? { key: s.opened.key, layer: s.opened.layer } : s.opened,
      }));
      if (write.reason === "clears_to_default")
        this.update((s) => ({
          messages: {
            ...s.messages,
            [field.key]: {
              kind: "notice",
              text: tr(
                "空にするとチームの値に戻る項目なので、空の自分の値は書かない。欄をチームの値に戻した",
              ),
            },
          },
        }));
    }
    this.apply(field.key, write);
  }

  /** 行の下に欄を開く（同じ欄が開いていれば閉じる）。ほかの行の開いた欄は閉じる */
  toggleOpened(key: string, layer: ConfigScope): void {
    this.dropNotices();
    this.update((s) => ({
      opened: s.opened?.key === key && s.opened.layer === layer ? null : { key, layer },
    }));
  }

  /** 行の下に開いた欄を書かずに閉じる */
  closeOpened(): void {
    this.dropNotices();
    this.update(() => ({ opened: null }));
  }

  /** 確かめをやめる。待っていた項目の入力中の値を捨て、開いた欄は開いたままチームの値に戻す */
  cancel(): void {
    const { pending } = this.current;
    if (pending)
      this.update((s) => ({
        drafts: without(s.drafts, pending.key),
        opened:
          s.opened?.key === pending.key ? { key: s.opened.key, layer: s.opened.layer } : s.opened,
      }));
    this.update(() => ({ pending: null }));
  }
}
