// 設定画面（#/config）。config.show の fields で葉の項目を既定値・文（configDescription で表示言語の訳にする）・範囲（scope）つきで読み、
// 「チーム」と「自分」のタブで書き分ける。値を変えるたびに 1 項目ずつ保存する。
// 3 つ目のタブ「Workflow」は workflow.yaml を読むだけで出す（書き先ではない。中身は config-workflow.tsx）。
// 振り返りの観点（retro.perspectives）は観点ごとの入れ子で 1 つの欄に収まらず fields に入らないので、チームのタブの「振り返り」の節に
// view.team から読むだけで出す（入力欄は置かない。書くのは振り返りの dg retro。観点はチームだけが持つので自分のタブには出さない）。
// 名前と問いが既定（view.defaults）のままの観点は表示言語の訳で出し、書き換えた観点は書いたまま出す（shownRetroPerspectives）。
// 観点はほかの項目と同じ行（名前・ID・指標の数、下に問い）、指標はその子の行（ID と数え方の最初の文）で出し、指標の全文・出どころ・
// 測れないものは「詳しく」に畳む。既定と違う観点（名前・問いを変えた、足した）にはほかの項目と同じ左の線と「変更あり」を付ける（retroChanges）。
// 検索は観点の名前・問いと、指標の ID・数え方・出どころ・測れないものに当て、当たった指標の「詳しく」を開いて出す。
// ラベルの軸（labels.axes）も軸の一覧で fields に入らないので、チームのタブの「ラベル」の節に view.team から読むだけで出す
// （書くのは dg label axis。チームだけが持つので自分のタブには出さない）。書いていない（まだ決めていない）・[]（使わないと決めた）は
// その旨の 1 行を出し（どちらかは画面で見分けず、core が返す view.label_axes_state を出す）、一覧は軸ごとに名前と説明を出す。
// 名前と説明が dg の候補（view.label_axis_candidates）のままの軸は説明を表示言語の訳で出す（shownLabelAxes）。検索は軸の名前と説明に当てる。
// 「ブランチ戦略」のまとまりは、チームのタブでは先頭に、core の config.branching が値から読み取ったモードと git のグラフを読むだけで出す
// （config-branching.tsx）。config.show と一緒に読み、値を保存するたびに読み直す（モードは記録せず値から読むので、保存した値で描き直す）。
// その下に、モードと中の値を選んで 5 つの値をまとめて書く欄を出す（config-branching-set.tsx。値と前後を決めるのは core の config.branching.set）。
// 項目の行は 2 段にする：1 段目に名前（横に小さな「既定に戻す」か「自分の値を使う」と札）と欄を並べ（狭い幅では折り返す）、
// 2 段目に要約（summary）を 1 行出す。要約は「詳しく」の開け閉めを兼ね、開くとキー・選んでいる値の説明（option_descriptions）・
// 空のときの動き（empty）・詳しい説明（description）の全文を出す。空のときの動きは、欄の値が空のときだけ欄の下にも出す。
// 例（example）は入力欄のプレースホルダに出す。
// リモートの欄（git.remote・git.data_remote）は、欄の下に欄の値が指すリモートの URL を出す（config.show の remotes と、
// 保存済みのデータのリモートは core が決めた data_remotes。remoteHintOf）。
// guide.notes.* は同じ説明の項目なので、説明を 1 つだけ出し、差し込む先ごとの行の表にする。
// 検索は表示名・キー・要約・詳しい説明に当て、畳んだ文（キー・詳しい説明）だけに当たった項目は「詳しく」を開いて出す（当たった文が畳まれて見えないため）。
// 節（まとまり・振り返り・ラベル）は見出しを押して開け閉めし、見出しに項目の数と既定から変えた数（自分のタブでは上書きしている数）を出す。
// ブランチ戦略の節は閉じている間、見出しに読み取ったモードも出す。開け閉めは見た目の状態（ui-state.ts の CONFIG_SECTIONS_KEY）に残し、
// 人が開け閉めしていない節は、変えた項目のある節と「コミットと push」の節を開く（sectionOpen）。変えた項目があって開いた節は、
// その項目を既定に戻して保存しても画面を開いている間は閉じない。検索している間は当たった節をすべて開く。
// - チーム：fields の全項目を出し、チームで共有する config.yaml の値（view.team）を config.set で書く。欄に個人の上書きを重ねない
//   （重ねた値を出すと保存が効かなかったように見える）。自分で上書きしている項目には「自分：値」の印を出し、押すと自分のタブのその項目に移る
// - 自分：個人で上書きできる項目（scope が local）だけを出し、deguboard-local/config.yaml（view.local）を config.set --local で書く。
//   「自分の値を使う」を入れるとチームの値を自分の値として写し、外すと config.unset --local で上書きを外してチームの値を出す
// VS Code の settings.json は使わない（requirements.md 5.10）。左パネルのビューのタイトル行の歯車で開け閉めする。
// 選択欄とチェックは変えたらすぐ、テキストと数は Enter か欄を離れたとき、リストは足す・外すたびに保存する。
// 同期先とブランチの判定・worktree の置き場所・実行するコマンドを変える項目（CONFIRM_KEYS）は、どちらのタブでも保存の前に欄の下で確かめる
// （自分の値を外して効く値が変わるときも確かめる。空にすると既定に戻る項目を空にするときは、戻る既定の値を出す）。拒否されたら理由を項目の下にだけ出し（上の通知の帯には出さない）、値を保存されている値に戻す。
// 保存は通って読み直しだけが失敗したら、保存できたことと読み直せないことを分けて出し、欄は保存した値で出す。
// 項目の行と観点の行の名前の横には、エージェントに頼む吹き出しを出す（UI-15）。項目の行はそのキーを、観点の行は retro.perspectives.<id> を
// 渡すだけで、候補（項目は /dgconfig の説明と変更、観点は /dgretro の振り返り）と依頼文は core の ask が決める。
// 頼める場所は名前の行だけにする（行の全体にすると、入力欄の右クリックの切り取り・貼り付けまで止める）

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { failureOf } from "../client/http.js";
import { NO_DATA_REMOTE, useStore } from "../store.js";
import type {
  BranchingSetResult,
  BranchingView,
  ConfigField,
  ConfigScope,
  ConfigShowView,
  DataRemoteView,
  LabelAxis,
  LabelAxisCandidate,
  RetroMetric,
  RetroPerspective,
} from "../types.js";
import {
  configDescription,
  isDefaultPerspective,
  shownDefault,
  shownDefaultText,
  storedDefault,
  tr,
  msg,
} from "../l10n.js";
import { trNode } from "../l10n-node.js";
import { ASK_SECTIONS, AskSpotBox } from "../components/ask-menu.js";
import { useUiState } from "../host.js";
import { CONFIG_SECTIONS_KEY, type ConfigSectionsOpen } from "../ui-state.js";
import { BranchingOverview, branchingModeName } from "./config-branching.js";
import { BranchingSetForm } from "./config-branching-set.js";
import { formatValue, ListInput } from "./config-list.js";
import { WorkflowPanel } from "./config-workflow.js";

export { formatValue };

/** 振り返りの観点の行から頼むときに渡す項目の頭（core の ask の key：retro.perspectives.<id>。ASK_PERSPECTIVE_KEY の写しで、一致はテストが確かめる） */
export const RETRO_ITEM_PREFIX = "retro.perspectives.";

/** 「ブランチ戦略」のまとまりの ID */
const BRANCHING_GROUP = "branching";

/**
 * 画面のまとまり。ブランチ戦略のキーに挙がった項目はそのまとまりへ、ほかはキーの最上位（commit.mode なら commit）で振り分ける。
 * 「ブランチ戦略」は、どこから切ってどこへどう入れるかを決める項目（core の config.branching が読む値と、
 * マージの方法・後始末）を 1 つに集め、先頭に読み取ったモードと git のグラフを出す（config-branching.tsx）。
 * config.branching が読む値のキーは、web が core の定数を取り込めないので、その結果の keys から受け取る（groupOf の引数）
 */
const GROUPS: { id: string; label: string; tops: string[] }[] = [
  { id: "commit", label: msg("コミットと push"), tops: ["commit", "push"] },
  {
    id: "agent",
    label: msg("エージェント"),
    tops: ["actions", "work", "review", "lint", "models"],
  },
  { id: "metrics", label: msg("計測"), tops: ["metrics"] },
  { id: "notify", label: msg("通知"), tops: ["notify"] },
  { id: "git", label: "Git", tops: ["git", "worktree"] },
  {
    id: BRANCHING_GROUP,
    label: msg("ブランチ戦略"),
    tops: ["merge"],
  },
  { id: "ticket", label: msg("チケット"), tops: ["priority"] },
  { id: "guide", label: msg("ガイドの差し込み"), tops: ["guide"] },
];
/** GROUPS に入っていない項目（スキーマに足したばかりのもの）の受け皿 */
const OTHER_GROUP = { id: "other", label: msg("その他") };
/** 振り返りとラベルの節の ID（開け閉めを残す鍵に使う） */
const RETRO_GROUP = "retro";
const LABELS_GROUP = "labels";

const NO_IDS: ReadonlySet<string> = new Set();

/** 変えた項目がなくても初めから開いておく節。よく変える項目（コミットと push の仕方）の節 */
export const DEFAULT_OPEN_GROUP = "commit";

/**
 * 節を開いて出すか。検索している間（searching）は、当たった節（出している節）をすべて開き、その検索の間に人が閉じた節（closedInSearch）だけ閉じる。
 * 検索していなければ、人が開け閉めした節はそのとおり（stored。設定画面を開き直しても残る）、していない節は、
 * 既定から変えた項目（自分のタブでは上書きしている項目）がある節と DEFAULT_OPEN_GROUP を開く。
 * 変えた項目があって開いた節（autoOpened。画面を開いている間、タブごとに覚える）は、変えた数が 0 になっても開いたままにする
 * （その節の項目を既定に戻して保存した・上書きを外したとたんに節が閉じ、保存した行とその知らせが隠れないため）
 */
export function sectionOpen(
  id: string,
  changed: number,
  stored: ConfigSectionsOpen,
  searching: boolean,
  closedInSearch: ReadonlySet<string>,
  autoOpened: ReadonlySet<string> = NO_IDS,
): boolean {
  if (searching) return !closedInSearch.has(id);
  const chosen = Object.hasOwn(stored, id) ? stored[id] : undefined;
  if (typeof chosen === "boolean") return chosen;
  return changed > 0 || autoOpened.has(id) || id === DEFAULT_OPEN_GROUP;
}

/** 項目の表示名。ないものはキーをそのまま出す */
const NAMES: Record<string, string> = {
  "commit.mode": msg("コミットの仕方"),
  "push.mode": msg("push の仕方"),
  "actions.test": msg("テストのコマンド"),
  "actions.light_test": msg("軽い検査のコマンド"),
  "actions.light_paths": msg("軽い検査で済ませるパス"),
  "actions.pre_review_test": msg("見直しの前の検査のコマンド"),
  "work.parallel": msg("同時に進めるチケットの上限"),
  "merge.method": msg("マージの方法"),
  "merge.base_methods": msg("向き先ごとのマージの方法"),
  "merge.delete_branch": msg("マージしたら作業ブランチを消す"),
  "merge.update_base": msg("マージしたらローカルの base を最新にする"),
  "review.mode": msg("見直しとマージの進め方"),
  "review.heavy_categories": msg("重いとみなす見直しの指摘の種類"),
  "lint.require_iteration": msg("Iteration に入れてから進める"),
  "models.light": msg("段階 light のモデル"),
  "models.standard": msg("段階 standard のモデル"),
  "models.heavy": msg("段階 heavy のモデル"),
  // agent ごとの上書き。core の、呼んだ agent を判定できる Adapter の一覧を写すので、そういう Adapter を足したらここにも足す（どの項目にも名前があることをテストが確かめる）
  "models.claude-code.light": msg("段階 light のモデル（Claude Code）"),
  "models.claude-code.standard": msg("段階 standard のモデル（Claude Code）"),
  "models.claude-code.heavy": msg("段階 heavy のモデル（Claude Code）"),
  "models.codex.light": msg("段階 light のモデル（Codex）"),
  "models.codex.standard": msg("段階 standard のモデル（Codex）"),
  "models.codex.heavy": msg("段階 heavy のモデル（Codex）"),
  "metrics.read_transcripts": msg("会話記録から使用量を読む"),
  "metrics.check_commands": msg("検査とテストに数えるコマンドに足すもの"),
  "notify.approvals": msg("承認待ちが増えたら通知する"),
  "git.remote": msg("コードのリモート"),
  "git.data_remote": msg("データのリモート"),
  "git.data_branch": msg("データのブランチ"),
  "git.base_branch": msg("基準のブランチ"),
  "git.label_bases": msg("ラベルごとの base のブランチ"),
  "git.label_prefixes": msg("ラベルごとの作業ブランチの接頭辞"),
  "git.promotions": msg("ブランチどうしの統合の流れ"),
  "worktree.root": msg("worktree の置き場所"),
  "worktree.setup": msg("worktree の準備のコマンド"),
  "priority.high": msg("優先度 high の判断基準"),
  "priority.medium": msg("優先度 medium の判断基準"),
  "priority.low": msg("優先度 low の判断基準"),
  "guide.notes.overview": msg("差し込む文書（概要）"),
  "guide.notes.import": msg("差し込む文書（起票）"),
  "guide.notes.assign": msg("差し込む文書（割り当て）"),
  "guide.notes.check": msg("差し込む文書（点検）"),
  "guide.notes.plan": msg("差し込む文書（計画）"),
  "guide.notes.work": msg("差し込む文書（作業）"),
  "guide.notes.run": msg("差し込む文書（Run）"),
  "guide.notes.parallel": msg("差し込む文書（並べて進める）"),
  "guide.notes.review": msg("差し込む文書（見直しと品質ゲート）"),
  "guide.notes.audit": msg("差し込む文書（リポジトリの見直し）"),
  "guide.notes.release": msg("差し込む文書（リリース）"),
  "guide.notes.done": msg("差し込む文書（完了）"),
  "guide.notes.change": msg("差し込む文書（書き換え）"),
  "guide.notes.discuss": msg("差し込む文書（検討）"),
  "guide.notes.status": msg("差し込む文書（様子）"),
  "guide.notes.explain": msg("差し込む文書（説明）"),
  "guide.notes.retro": msg("差し込む文書（振り返り）"),
  "guide.notes.config": msg("差し込む文書（設定）"),
  "guide.notes.all": msg("差し込む文書（一気通し）"),
};

/**
 * guide.notes.* の表の行に出す、差し込む先（ガイドの topic）の短い名前。ないものは topic をそのまま出す。
 * core の GUIDE_TOPICS を写すので、topic を足したらここにも足す（どの topic にも名前があることをテストが確かめる）
 */
const NOTE_LABELS: Record<string, string> = {
  overview: msg("概要"),
  import: msg("チケットの起票"),
  assign: msg("割り当て"),
  check: msg("点検"),
  plan: msg("計画"),
  work: msg("作業"),
  run: "Run",
  parallel: msg("並べて進める"),
  review: msg("見直しと品質ゲート"),
  audit: msg("リポジトリの見直し"),
  release: msg("リリース"),
  done: msg("完了"),
  change: msg("書き換え"),
  discuss: msg("検討"),
  status: msg("様子"),
  explain: msg("説明"),
  retro: msg("振り返り"),
  config: msg("設定"),
  all: msg("一気通し"),
};

const NOTE_PREFIX = "guide.notes.";

/** guide.notes.* の項目か（説明を 1 つにまとめて表で出す） */
function isNoteKey(key: string): boolean {
  return key.startsWith(NOTE_PREFIX);
}

/** guide.notes.* の表の行の名前 */
function noteLabel(key: string): string {
  const topic = key.slice(NOTE_PREFIX.length);
  const label = NOTE_LABELS[topic];
  return label === undefined ? topic : tr(label);
}

/**
 * 保存の前に確かめる項目と、確かめの文に出す変わること。誤ると同期・照合・worktree・実行するコマンドを壊し、
 * 戻すまで気づきにくい（チームのタブでは全員に効く）。どちらのタブでも確かめる。
 * actions.test・actions.light_test・actions.pre_review_test と worktree.setup は確認なしで実行するコマンドなので、シェルの許可と同じ重さで扱う
 */
export const CONFIRM_KEYS: ReadonlyMap<string, string> = new Map([
  ["git.remote", msg("作業ブランチと PR の先が変わる（git.data_remote が空ならデータの同期先も）")],
  ["git.data_remote", msg("データの同期先が変わる")],
  ["git.data_branch", msg("データの同期先のブランチが変わる")],
  ["git.base_branch", msg("マージ済みの判定の基準が変わる")],
  ["worktree.root", msg("作業場所が変わる")],
  ["worktree.setup", msg("claim のたびに確認なしで回すコマンドが変わる（シェルを許すのと同じ）")],
  ["actions.test", msg("テストとして確認なしで実行するコマンドが変わる（シェルを許すのと同じ）")],
  [
    "actions.light_test",
    msg("軽い検査として確認なしで実行するコマンドが変わる（シェルを許すのと同じ）"),
  ],
  [
    "actions.pre_review_test",
    msg("見直しの前の検査として確認なしで実行するコマンドが変わる（シェルを許すのと同じ）"),
  ],
]);

type Values = Record<string, unknown>;

/** key を外した写し */
function without<T>(record: Record<string, T>, key: string): Record<string, T> {
  const next = { ...record };
  delete next[key];
  return next;
}

/** config（入れ子）から項目のキー（commit.mode）の値を引く */
export function valueAt(config: unknown, key: string): unknown {
  let cursor = config;
  for (const k of key.split(".")) {
    if (typeof cursor !== "object" || cursor === null) return undefined;
    cursor = (cursor as Record<string, unknown>)[k];
  }
  return cursor;
}

/**
 * 項目の値の表示。既定のままの値は、訳のある既定なら表示言語の訳で出す（shownDefault。UI-11）。field がなければ値のまま
 * （保存した・外した・チームの値・確かめの文が使う）
 */
function valueText(field: ConfigField | undefined, value: unknown): string {
  return formatValue(field ? shownDefault(value, field.default) : value);
}

/** 既定の値の表示。既定そのものを出すので比べずに訳を引く（shownDefaultText。UI-11） */
function defaultText(field: ConfigField): string {
  return formatValue(shownDefaultText(field.default));
}

/** 既定から変えたか。リストは中身で比べる */
export function isModified(value: unknown, defaultValue: unknown): boolean {
  return JSON.stringify(value) !== JSON.stringify(defaultValue);
}

/**
 * 項目のまとまり。branchingKeys は config.branching の結果の keys で、読めるまでと読めなかったときは空
 * （そのあいだ git.* の項目は Git の節に出し、読めたらブランチ戦略の節へ移す）
 */
export function groupOf(key: string, branchingKeys: readonly string[]): string {
  if (branchingKeys.includes(key)) return BRANCHING_GROUP;
  const top = key.split(".")[0] ?? key;
  return GROUPS.find((g) => g.tops.includes(top))?.id ?? OTHER_GROUP.id;
}

export function nameOf(key: string): string {
  const name = NAMES[key];
  return name === undefined ? key : tr(name);
}

/** 項目がいつも出す要約（今の言語）。要約がない項目は詳しい説明を要約の代わりに出す */
function summaryOf(field: ConfigField): string {
  return configDescription(field.summary || field.description);
}

/** 「詳しく」に畳む詳しい説明（今の言語）。要約と同じ文（要約がない項目も）なら畳むものはない（null） */
function detailOf(field: ConfigField): string | null {
  if (!field.summary || !field.description || field.summary === field.description) return null;
  return configDescription(field.description);
}

/**
 * 検索語がどこに当たるか（大文字小文字は区別しない）。表示名・要約（今の言語で出している文）に当たれば shown、
 * 「詳しく」に畳んだキーか詳しい説明にだけ当たれば detail（画面は「詳しく」を開いて出す）、どれにも当たらなければ null。検索語が空なら shown
 */
export function fieldMatch(field: ConfigField, query: string): "shown" | "detail" | null {
  const q = query.trim().toLowerCase();
  if (!q) return "shown";
  const hit = (s: string) => s.toLowerCase().includes(q);
  if ([nameOf(field.key), summaryOf(field)].some(hit)) return "shown";
  const detail = detailOf(field);
  return hit(field.key) || (detail !== null && hit(detail)) ? "detail" : null;
}

/** 例の値の書き方（プレースホルダ）。リストの例は 1 つなら中身だけ、複数なら [a, b] */
function exampleText(field: ConfigField): string | undefined {
  const { example } = field;
  if (example === undefined) return undefined;
  const text =
    Array.isArray(example) && example.length === 1 ? String(example[0]) : formatValue(example);
  return tr("例 {0}", text);
}

/** 書き分ける先：チームの config.yaml か、個人の deguboard-local/config.yaml */
type Tab = ConfigScope;

/** Workflow のタブ。書き先ではなく、workflow.yaml を読むだけで出す */
const WORKFLOW_TAB = "workflow";
/** 画面のタブ：書き先の 2 つと Workflow */
type PageTab = Tab | typeof WORKFLOW_TAB;

/**
 * 空にすると既定に戻る（core の config.set が値を消す）項目と値か。
 * どの項目がそうかは core の項目の定義（config.show の fields の clears_to_default）が決め、画面では型や既定値から判断しない
 */
export function clearsToDefault(field: ConfigField, value: unknown): boolean {
  return field.clears_to_default && (value === "" || value === undefined || value === null);
}

/**
 * リモートの欄（git.remote・git.data_remote）の下に出すもの（core の DataRemoteView と同じ形）。url はそのリモートの URL
 * （from_code はデータのリモートが空なので git.remote のリモートを使っている）、none はデータを同期しない、
 * missing はこのクローンにその名前のリモートがない、by_url はデータのリモートに書いた URL を指すリモートがこのクローンにない。
 * unsaved だけは画面のもの：保存する前のデータのリモートの値で、指すリモートは保存してから core が決める
 */
export type RemoteHint = DataRemoteView | { kind: "unsaved" };

/** 保存済みの git.data_remote（同じタブで効く値）と、core がその値について返した、このクローンで指すもの（config.show の data_remotes） */
export interface SavedDataRemote {
  value: unknown;
  hint: DataRemoteView | null | undefined;
}

/**
 * リモートの欄の値が指すリモート（UI-14）。value は欄に出している値、codeRemote は同じタブで効く git.remote の値、
 * remotes は config.show の remotes（URL は core が認証情報を落としてある）。リモートの欄でない・remotes を返さない古い応答・
 * 名前が空なら null。
 * データのリモートの欄が保存済みの値のときは、core が決めたもの（saved.hint）をそのまま出す：URL を手元のリモートと比べるのも、
 * 値が名前か URL かを見分けるのも core だけがする（画面に写すと、https と ssh の違いなどでずれる。t1266）。
 * 保存する前の値（入力中・確かめを待つ間）は core に聞いていないので、画面でわかるものだけを出す：none は同期しないこと、
 * 空は git.remote のリモート、このクローンのリモートの名前はその URL。ほかは、名前か URL かを画面で決めないので、
 * 保存すると出すことだけを知らせる（unsaved）
 */
export function remoteHintOf(
  key: string,
  value: unknown,
  codeRemote: unknown,
  remotes: ConfigShowView["remotes"] | undefined,
  saved?: SavedDataRemote,
): RemoteHint | null {
  if (remotes === undefined) return null;
  const urlOf = (name: string, fromCode: boolean): RemoteHint | null => {
    const found = remotes.find((r) => r.name === name);
    return found ? { kind: "url", name, url: found.url, from_code: fromCode } : null;
  };
  const v = String(value ?? "");
  if (key === "git.remote")
    return v === "" ? null : (urlOf(v, false) ?? { kind: "missing", name: v });
  if (key !== "git.data_remote") return null;
  if (saved && v === String(saved.value ?? "")) return saved.hint ?? null;
  if (v === NO_DATA_REMOTE) return { kind: "none" };
  const name = v === "" ? String(codeRemote ?? "") : v;
  if (name === "") return null;
  return urlOf(name, v === "") ?? { kind: "unsaved" };
}

/** リモートの欄の下の 1 行（remoteHintOf） */
function RemoteHintLine({ hint }: { hint: RemoteHint }) {
  let text: ReactNode;
  if (hint.kind === "none") text = tr("データを同期しない（このクローンにだけ置く）");
  else if (hint.kind === "missing")
    text = trNode("このクローンに {0} というリモートはない", <code>{hint.name}</code>);
  else if (hint.kind === "unsaved") text = tr("保存すると、この値が指すリモートを出す");
  else if (hint.kind === "by_url")
    text = tr(
      "URL で、同じリポジトリを指すリモートはこのクローンにない（使うときに dg が足す。足せなければデータを同期しない）",
    );
  else {
    const name = <code>{hint.name}</code>;
    const url = <code className="config-remote-url-value">{hint.url}</code>;
    text = hint.from_code
      ? trNode("空なので git.remote の {0} を使う: {1}", name, url)
      : trNode("{0} の URL: {1}", name, url);
  }
  return <p className="config-hint config-remote-url muted">{text}</p>;
}

interface Pending {
  tab: Tab;
  key: string;
  value: unknown;
  /** 自分の値を外す（config.unset --local）。value は外した後に効くチームの値 */
  unset?: boolean;
}

interface FieldMessage {
  /** error は保存できない。reload は保存は通ったが読み直せない（後で読み直せたら消す） */
  kind: "error" | "reload";
  text: string;
}

export function ConfigPage() {
  const store = useStore();
  const [view, setView] = useState<ConfigShowView | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [tab, setTab] = useState<PageTab>("team");
  const [query, setQuery] = useState("");
  /** 入力中の値（テキスト）。保存か取り消しかタブの切り替えで消す */
  const [drafts, setDrafts] = useState<Values>({});
  /** 確かめを待っている保存 */
  const [pending, setPending] = useState<Pending | null>(null);
  /** 保存中の項目。項目ごとに持ち、自分の保存が終わったときだけその項目を外す（重なった保存で先の終わりが後の印を消さない） */
  const [saving, setSaving] = useState<ReadonlySet<string>>(() => new Set());
  const [saved, setSaved] = useState<string | null>(null);
  const [messages, setMessages] = useState<Record<string, FieldMessage>>({});
  /** チームのタブの「自分：値」から移ったとき、自分のタブで前に出す項目 */
  const [focusKey, setFocusKey] = useState<string | null>(null);
  /** 人が開け閉めした節（見た目の状態に残す。sectionOpen） */
  const [storedOpen, setStoredOpen] = useUiState<ConfigSectionsOpen>(CONFIG_SECTIONS_KEY, {});
  const stored: ConfigSectionsOpen =
    typeof storedOpen === "object" && storedOpen !== null ? storedOpen : {};
  /** 検索の間に人が閉じた節と、そのときの検索語（検索語が変わったら、当たった節をまた全部開く。残さない） */
  const [searchClosed, setSearchClosed] = useState<{ query: string; ids: ReadonlySet<string> }>(
    () => ({ query: "", ids: new Set() }),
  );
  const searching = query.trim() !== "";
  const closedInSearch = searchClosed.query === query ? searchClosed.ids : NO_IDS;
  /**
   * 変えた項目があって既定で開いた節（タブごと。sectionOpen の autoOpened）。見た目の状態には残さず、画面を開いている間だけ覚える
   * （下の効果で、変えた数が 1 以上になった節を足していく。足すだけで減らさない）
   */
  const [autoOpened, setAutoOpened] = useState<Record<Tab, ReadonlySet<string>>>(() => ({
    team: new Set(),
    local: new Set(),
  }));
  const tabAutoOpened = tab === WORKFLOW_TAB ? NO_IDS : autoOpened[tab];
  const isOpen = (id: string, changed: number) =>
    sectionOpen(id, changed, stored, searching, closedInSearch, tabAutoOpened);
  /** 人が節の見出しを押したとき。検索の間はその検索の間だけ、ほかは見た目の状態に残す */
  const setOpen = (id: string, open: boolean) => {
    if (searching) {
      const ids = new Set(closedInSearch);
      if (open) ids.delete(id);
      else ids.add(id);
      setSearchClosed({ query, ids });
    } else setStoredOpen({ ...stored, [id]: open });
  };
  /** 節の見出しに出す変えた数（チームのタブは既定から変えた項目、自分のタブは上書きしている項目） */
  const changedText = (n: number) => (tab === "local" ? tr("自分の値 {0}", n) : tr("変更 {0}", n));

  /**
   * config.show の読み始めの連番。読み直しは逆の順に返りうるので、最後に始めた読み直しの応答だけを画面に出す
   * （開いたときの読み込みと保存の後の読み直しで共有する）。保存の応答を画面に入れるときも進め、
   * 保存より前に始まった読み込みの古い応答を後から出さない
   */
  const showSeq = useRef(0);
  /** 保存の始めの連番。2 つの保存が重なったら、後に始めた保存の「保存した」だけを出す */
  const saveSeq = useRef(0);
  /** ブランチ戦略の節に出す、値から読み取ったモードと git のグラフ（config.branching）と、読めなかった理由 */
  const [branching, setBranching] = useState<BranchingView | null>(null);
  const [branchingError, setBranchingError] = useState<string | null>(null);
  /** config.branching の読み始めの連番（showSeq と同じく、最後に始めた読み直しの応答だけを出す） */
  const branchingSeq = useRef(0);

  /** 設定を読む。後に始めた読み直しがあれば、古い応答は画面に出さない（読んだ値は返す） */
  const show = useCallback(async (): Promise<ConfigShowView> => {
    const seq = ++showSeq.current;
    const res = await store.client.run<ConfigShowView>("config.show", { fields: true });
    if (seq === showSeq.current) {
      setView(res.data);
      // 読み直せたので、前の保存の「読み直せない」は古い
      setMessages((m) => {
        const stale = Object.keys(m).filter((k) => m[k]!.kind === "reload");
        return stale.length ? stale.reduce((d, k) => without(d, k), m) : m;
      });
    }
    return res.data;
  }, [store.client]);

  /**
   * ブランチ戦略の節の先頭に出すモードとグラフを読む（config.branching）。後に始めた読み直しがあれば古い応答は出さない。
   * 読めなくても項目の欄は使えるので、理由は節の中にだけ出す
   */
  const loadBranching = useCallback(async () => {
    const seq = ++branchingSeq.current;
    try {
      const res = await store.client.run<BranchingView>("config.branching", {});
      if (seq !== branchingSeq.current) return;
      setBranching(res.data);
      setBranchingError(null);
    } catch (error) {
      if (seq === branchingSeq.current) setBranchingError(failureOf(error).message);
    }
  }, [store.client]);

  const load = useCallback(async () => {
    void loadBranching();
    try {
      await show();
      setLoadError(null);
    } catch (error) {
      setLoadError(error instanceof Error ? error.message : String(error));
    }
  }, [show, loadBranching]);

  // 開いたときと、読み直し（同期・ファイルの変化・ほかの書き込み）が終わるたびに読み直す。
  // useCommandData は使わない：一覧が変わったとき（store.tickets）でなく、読み直しが終わったとき（store.loading）を合図にし、読み直しの間も読まないため
  useEffect(() => {
    // load は await の後でしか状態を変えないが、規則は同期の setState と見なす
    // oxlint-disable-next-line react/set-state-in-effect
    if (!store.loading) void load();
  }, [store.loading, load]);

  // 「自分：値」から移ったら、その項目を見える所に出し、「自分の値を使う」に焦点を移す
  useEffect(() => {
    if (tab !== "local" || focusKey === null) return;
    const row = document.querySelector<HTMLElement>(`.config-page [data-key="${focusKey}"]`);
    row?.scrollIntoView?.({ block: "center" });
    row?.querySelector<HTMLElement>(".config-own input")?.focus();
    // oxlint-disable-next-line react/set-state-in-effect
    setFocusKey(null);
  }, [tab, focusKey]);

  /**
   * タブを切り替える。入力中の値と確かめの待ちはタブごとの値に対するものなので捨てる。
   * 移った先で前に出す項目（key）があれば、その項目の節を開く（閉じた節の中の行は見えないため）
   */
  const switchTab = (next: PageTab, key: string | null = null) => {
    setTab(next);
    setDrafts({});
    setPending(null);
    setMessages({});
    setSaved(null);
    setFocusKey(key);
    setSearchClosed({ query: "", ids: new Set() });
    if (key !== null) setStoredOpen({ ...stored, [groupOf(key, branching?.keys ?? [])]: true });
  };

  /** 項目の定義（既定の表示と値の表示に使う）。読み終えるまでは undefined */
  const fieldFor = useCallback((key: string) => view?.fields.find((f) => f.key === key), [view]);

  /** 項目の保存中の印を付ける（on）か外す（!on）。ほかの項目の印には触れない */
  const markSaving = useCallback((key: string, on: boolean) => {
    setSaving((s) => {
      if (s.has(key) === on) return s;
      const next = new Set(s);
      if (on) next.add(key);
      else next.delete(key);
      return next;
    });
  }, []);

  const save = useCallback(
    async (p: Pending) => {
      const { key } = p;
      const seq = ++saveSeq.current;
      const latest = () => seq === saveSeq.current;
      setPending(null);
      markSaving(key, true);
      setSaved(null);
      // store.run は失敗を上の通知の帯にも出すので使わない（拒否の理由は項目の下にだけ出す）。
      // 保存の失敗と、保存は通って読み直しだけが失敗したときは分けて出す
      let warnings: string[];
      /** 自分のタブの保存が返した、個人を重ねた値 */
      let merged: ConfigShowView["config"] | null = null;
      try {
        if (p.tab === "team") {
          // --local なしの config.set はチームの値を返す
          const res = await store.client.run<ConfigShowView["team"]>("config.set", {
            key,
            value: p.value,
          });
          warnings = res.warnings;
          // 保存より前に始まった読み込みの応答は、この保存の値を古い値に戻すので画面に出さない（showSeq を進める）
          showSeq.current++;
          setView((v) => (v ? { ...v, team: res.data } : v));
          if (latest())
            setSaved(
              tr("{0} を {1} にした", key, valueText(fieldFor(key), valueAt(res.data, key))),
            );
        } else {
          // --local の config.set・unset は個人を重ねた値しか返さない。上書きが残ったか（空文字で既定に戻す項目は
          // set でも上書きを消す）は core が決めるので、画面で推し量らずに config.show で個人の上書きを読み直す
          const res = p.unset
            ? await store.client.run<ConfigShowView["config"]>("config.unset", { key, local: true })
            : await store.client.run<ConfigShowView["config"]>("config.set", {
                key,
                value: p.value,
                local: true,
              });
          warnings = res.warnings;
          merged = res.data;
        }
      } catch (error) {
        // 値は保存されている値に戻す（下書きを消すと欄は view の値を出す）
        const [message, detail] = failureText(error);
        setMessages((m) => ({
          ...m,
          [key]: { kind: "error", text: tr("保存できない: {0}{1}", message, detail) },
        }));
        markSaving(key, false);
        setDrafts((d) => without(d, key));
        return;
      }
      setMessages((d) => without(d, key));
      // モードとグラフは値から作るので、保存した値で読み直して描き直す（store.reload の後の読み直しを待たない）
      void loadBranching();
      if (warnings.length) store.notify({ kind: "info", text: warnings.join(" / ") });
      try {
        if (p.tab === "local") {
          const next = await show();
          if (latest()) setSaved(localSaved(key, next.config, key in next.local, fieldFor(key)));
        }
      } catch (error) {
        // 保存は通っている。下書きを消すと欄は view の値を出すので、保存した値を view に入れて保存前の値に戻さない
        // （上書きが残ったかは推し量る。空文字で上書きを消す項目は clearsToDefault で外すほうに回っている）
        const kept = !p.unset;
        if (merged) {
          const config = merged;
          showSeq.current++;
          setView((v) =>
            v
              ? {
                  ...v,
                  config,
                  local: kept ? { ...v.local, [key]: p.value } : without(v.local, key),
                }
              : v,
          );
          if (latest()) setSaved(localSaved(key, config, kept, fieldFor(key)));
        }
        // 読み直せなかったことは項目の下に分けて出す
        const [message, detail] = failureText(error);
        setMessages((m) => ({
          ...m,
          [key]: { kind: "reload", text: tr("保存したが、読み直せない: {0}{1}", message, detail) },
        }));
      } finally {
        markSaving(key, false);
        setDrafts((d) => without(d, key));
      }
      void store.reload();
    },
    [store, show, fieldFor, markSaving, loadBranching],
  );

  /**
   * ブランチ戦略のモードを選んで書いた後（config.branching.set）。書いた 5 つの値の入力中の値と項目の下のメッセージだけを
   * 捨てて（ほかの項目の入力中の値と保存のメッセージは、黙って消さない）、設定とモード・グラフを読み直す
   * （読み直せなければ、load が理由を上に出す）
   */
  const branchingWritten = useCallback(
    (result: BranchingSetResult, warnings: string[]) => {
      const drop = <T,>(record: Record<string, T>) =>
        result.changes.reduce((rest, c) => without(rest, c.key), record);
      setDrafts(drop);
      setMessages(drop);
      setSaved(tr("ブランチ戦略の値を {0} の値にした", result.mode.mode));
      if (warnings.length) store.notify({ kind: "info", text: warnings.join(" / ") });
      void load().then(() => store.reload());
    },
    [store, load],
  );

  /** 自分の値を外す。確かめる項目で効く値が変わるときは確かめ、確かめの文は外すときのものにする */
  const unsetOwn = useCallback(
    (key: string) => {
      if (!view) return;
      const team = valueAt(view.team, key);
      const p: Pending = { tab: "local", key, value: team, unset: true };
      if (CONFIRM_KEYS.has(key) && isModified(view.local[key], team)) setPending(p);
      else void save(p);
    },
    [view, save],
  );

  /** 値を変えたとき。確かめる項目は待たせ、それ以外はすぐ保存する。変わっていなければ待ちを解くだけ */
  const change = useCallback(
    (key: string, value: unknown) => {
      // Workflow のタブには入力欄がない
      if (!view || tab === WORKFLOW_TAB) return;
      const current = tab === "team" ? valueAt(view.team, key) : view.local[key];
      if (!isModified(value, current)) {
        setDrafts((d) => without(d, key));
        // 確かめを待つ間に保存されている値へ戻したら、待っている古い値を保存させない
        setPending((p) => (p?.key === key ? null : p));
        return;
      }
      // 自分のタブで空にすると既定に戻る項目（clears_to_default）を空にすると、core は上書きを消す（config set --help）。外すのと同じに扱う
      const field = view.fields.find((f) => f.key === key);
      if (tab === "local" && field && clearsToDefault(field, value)) {
        unsetOwn(key);
        return;
      }
      const p: Pending = { tab, key, value };
      if (CONFIRM_KEYS.has(key)) setPending(p);
      else void save(p);
    },
    [view, tab, save, unsetOwn],
  );

  /**
   * 「自分の値を使う」の付け外し。入れるとチームの値を自分の値として写す（効く値は変わらないので確かめない）。
   * 外すと上書きを外してチームの値に戻す。確かめる項目で効く値が変わるときは確かめる
   */
  const toggleOwn = useCallback(
    (key: string, on: boolean) => {
      if (!view) return;
      if (on) void save({ tab: "local", key, value: valueAt(view.team, key) });
      else unsetOwn(key);
    },
    [view, save, unsetOwn],
  );

  const cancel = useCallback(() => {
    if (pending) setDrafts((d) => without(d, pending.key));
    setPending(null);
  }, [pending]);

  /**
   * 出す項目のまとまりと、詳しい説明にだけ当たった項目（「詳しく」を開いて出す）。count と changed は節の見出しに出す数で、
   * 検索で絞る前のタブの項目の数と、そのうちチームのタブでは既定から変えた項目、自分のタブでは上書きしている項目の数
   */
  const { groups, detailHits } = useMemo(() => {
    const detailHits = new Set<string>();
    const tabFields = (view?.fields ?? []).filter(
      (f) => tab !== WORKFLOW_TAB && (tab === "team" || f.scope === "local"),
    );
    const matched = new Set(
      tabFields
        .filter((f) => {
          const match = fieldMatch(f, query);
          if (match === "detail") detailHits.add(f.key);
          return match !== null;
        })
        .map((f) => f.key),
    );
    const changedOf = (f: ConfigField) =>
      tab === "team" ? isModified(valueAt(view?.team, f.key), f.default) : f.key in view!.local;
    const branchingKeys = branching?.keys ?? [];
    const groups = [...GROUPS, OTHER_GROUP]
      .map((g) => {
        const all = tabFields.filter((f) => groupOf(f.key, branchingKeys) === g.id);
        return {
          ...g,
          count: all.length,
          changed: all.filter(changedOf).length,
          fields: all.filter((f) => matched.has(f.key)),
        };
      })
      .filter((g) => g.fields.length > 0);
    return { groups, detailHits };
  }, [view, tab, query, branching]);

  /** 振り返りの節に出す観点（チームのタブだけ）。既定のままの観点は表示言語の訳にしてから検索する。検索に当たらなければ空 */
  const retro = useMemo(
    () =>
      view && tab === "team"
        ? retroMatches(
            shownRetroPerspectives(
              view.team.retro?.perspectives ?? {},
              view.defaults?.retro?.perspectives ?? {},
            ),
            query,
          )
        : [],
    [view, tab, query],
  );
  /** 既定と違う観点。訳す前の書いたままの観点を既定と比べる */
  const retroChanged = useMemo(
    () =>
      retroChanges(view?.team.retro?.perspectives ?? {}, view?.defaults?.retro?.perspectives ?? {}),
    [view],
  );
  const hasRetro = tab === "team" && view?.team.retro?.perspectives !== undefined;

  // 変えた項目のある節を、そのタブの autoOpened に足す。描いた後に足すので、保存で変えた数が 0 になる前に足してある
  useEffect(() => {
    if (tab === WORKFLOW_TAB) return;
    const ids = groups.filter((g) => g.changed > 0).map((g) => g.id);
    if (hasRetro && Object.keys(retroChanged).length > 0) ids.push(RETRO_GROUP);
    const known = autoOpened[tab];
    const added = ids.filter((id) => !known.has(id));
    if (added.length === 0) return;
    // oxlint-disable-next-line react/set-state-in-effect
    setAutoOpened((a) => ({ ...a, [tab]: new Set([...a[tab], ...added]) }));
  }, [tab, groups, hasRetro, retroChanged, autoOpened]);

  /**
   * チームの軸（書いていなければ undefined）と、その状態（core が判定する）。ラベルの節はチームのタブだけに出し、
   * 状態と候補を返さない古い応答では出さない（軸を知らない版）
   */
  const teamAxes = view?.team.labels?.axes;
  const labelAxesState = view?.label_axes_state;
  const hasLabels =
    tab === "team" && labelAxesState !== undefined && view?.label_axis_candidates !== undefined;
  /** ラベルの節に出す軸。候補のままの軸は説明を表示言語の訳にしてから検索する。検索に当たらなければ空 */
  const labelAxes = useMemo(
    () =>
      hasLabels
        ? labelAxisMatches(shownLabelAxes(teamAxes ?? [], view?.label_axis_candidates ?? []), query)
        : [],
    [hasLabels, teamAxes, view, query],
  );

  const overrides = view ? Object.keys(view.local).length : 0;

  return (
    <div className="config-page">
      <h2 className="config-head">{tr("設定")}</h2>
      <div className="config-tabs" role="tablist" aria-label={tr("設定の書き先")}>
        <button
          type="button"
          role="tab"
          id="config-tab-team"
          aria-selected={tab === "team"}
          aria-controls="config-panel"
          className={`config-tab${tab === "team" ? " active" : ""}`}
          onClick={() => switchTab("team")}
        >
          {tr("チーム")}
        </button>
        <button
          type="button"
          role="tab"
          id="config-tab-local"
          aria-selected={tab === "local"}
          aria-controls="config-panel"
          className={`config-tab${tab === "local" ? " active" : ""}`}
          onClick={() => switchTab("local")}
        >
          {tr("自分")}
          {overrides > 0 ? (
            <span className="badge" title={tr("自分で上書きしている項目 {0} 件", overrides)}>
              {overrides}
            </span>
          ) : null}
        </button>
        <button
          type="button"
          role="tab"
          id="config-tab-workflow"
          aria-selected={tab === WORKFLOW_TAB}
          aria-controls="config-panel"
          className={`config-tab${tab === WORKFLOW_TAB ? " active" : ""}`}
          onClick={() => switchTab(WORKFLOW_TAB)}
        >
          Workflow
        </button>
      </div>
      <div id="config-panel" role="tabpanel" aria-labelledby={`config-tab-${tab}`}>
        {tab === WORKFLOW_TAB ? (
          <p className="config-scope config-workflow" role="note">
            <strong>{tr("カンバンの流れと権限（読むだけ）")}</strong>
            <span>
              {trNode(
                "deguboard ブランチの {0} の今効いている値（省いた値は既定）。変えるには、行か節の見出しの吹き出しからエージェントに頼む",
                <code>workflow.yaml</code>,
              )}
            </span>
          </p>
        ) : tab === "team" ? (
          <p className="config-scope config-team" role="note">
            <strong>{tr("チーム全員に効く設定")}</strong>
            <span>
              {trNode(
                "deguboard ブランチの {0} に保存し、push すると同じリポジトリを使う全員に効く。自分だけ変えたい項目は「自分」のタブで上書きする",
                <code>config.yaml</code>,
              )}
            </span>
          </p>
        ) : (
          <p className="config-scope config-local" role="note">
            <strong>{tr("自分だけに効く設定")}</strong>
            <span>
              {trNode(
                "Git に入らない {0} に保存し、コミットも push もしない。上書きできる項目だけを出し、使わない項目はチームの値が効く",
                <code>deguboard-local/config.yaml</code>,
              )}
            </span>
          </p>
        )}
        <div className="config-tools">
          <input
            type="search"
            placeholder={
              tab === WORKFLOW_TAB
                ? tr("Workflow を検索（名前・キー・値）")
                : tr("設定を検索（名前・キー・説明）")
            }
            aria-label={tr("設定を検索")}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>
        {tab === WORKFLOW_TAB ? (
          <WorkflowPanel workflow={store.workflow} query={query} />
        ) : (
          settingsBody()
        )}
      </div>
    </div>
  );

  /** チームと自分のタブの中身：保存の知らせ・読み込みの状態・まとまりごとの項目・振り返りの節 */
  function settingsBody() {
    return (
      <>
        <p className="config-saved muted" role="status" aria-live="polite">
          {saved ? tr("保存した: {0}", saved) : null}
        </p>
        {loadError ? <p className="error">{trNode("設定を読めない: {0}", loadError)}</p> : null}
        {!view && !loadError ? <p className="muted">{tr("読み込み中…")}</p> : null}
        {view && groups.length === 0 && retro.length === 0 && labelAxes.length === 0 ? (
          <p className="empty">{tr("該当する設定がない")}</p>
        ) : null}
        {groups.map((g) => {
          const notes = g.fields.filter((f) => isNoteKey(f.key));
          const open = isOpen(g.id, g.changed);
          return (
            <ConfigFold
              key={g.id}
              id={g.id}
              label={tr(g.label)}
              count={tr("{0} 項目", g.count)}
              changed={g.changed > 0 ? changedText(g.changed) : null}
              // 閉じている間は、節の先頭のモードが見えないので見出しに出す（モードを出すのはチームのタブだけ）
              mode={
                g.id === BRANCHING_GROUP && tab === "team" && !open && branching
                  ? branchingModeName(branching.mode)
                  : null
              }
              open={open}
              onOpen={(next) => setOpen(g.id, next)}
            >
              {/* 読み取ったモードとグラフはチームの値から作るので、チームのタブにだけ出す（モードとグラフを作る値はどれもチームだけが持つ） */}
              {g.id === BRANCHING_GROUP && tab === "team" ? (
                <>
                  <BranchingOverview view={branching} error={branchingError} />
                  {/* モードを選んで書く欄。書き先はチームの config.yaml だけ。項目の保存や確かめの間は触れない */}
                  <BranchingSetForm
                    view={branching}
                    local={view?.local ?? {}}
                    disabled={pending !== null || saving.size > 0}
                    onWritten={branchingWritten}
                  />
                </>
              ) : null}
              {g.fields.filter((f) => !isNoteKey(f.key)).map((f) => rowOf(f, "block"))}
              {notes.length > 0 ? (
                <NotesTable field={notes[0]!} detailOpen={notes.some((f) => detailHits.has(f.key))}>
                  {notes.map((f) => rowOf(f, "note"))}
                </NotesTable>
              ) : null}
            </ConfigFold>
          );
        })}
        {hasRetro && (retro.length > 0 || !query.trim()) ? (
          <RetroSection
            perspectives={retro}
            count={Object.keys(view?.team.retro?.perspectives ?? {}).length}
            changes={retroChanged}
            open={isOpen(RETRO_GROUP, Object.keys(retroChanged).length)}
            onOpen={(next) => setOpen(RETRO_GROUP, next)}
          />
        ) : null}
        {hasLabels && labelAxesState && (labelAxes.length > 0 || !query.trim()) ? (
          <LabelsSection
            state={labelAxesState}
            axes={labelAxes}
            count={teamAxes?.length ?? 0}
            // 軸は既定を持たない（書いていないのが既定）ので、変えた数は出さず、変えた節として開くこともしない
            open={isOpen(LABELS_GROUP, 0)}
            onOpen={(next) => setOpen(LABELS_GROUP, next)}
          />
        ) : null}
      </>
    );
  }

  /** 項目の行。block は説明つきの 1 項目、note は guide.notes.* の表の 1 行（説明は表の上に 1 つだけ出す） */
  function rowOf(f: ConfigField, layout: "block" | "note") {
    const team = valueAt(view!.team, f.key);
    const own = f.key in view!.local;
    const value = tab === "local" && own ? view!.local[f.key] : team;
    // 確かめを待つ間は、待っている項目のほかは入力欄も「既定に戻す」も触れない
    // （触れると待ちが移り、元の項目の下書きが確かめの枠なしで残る）
    const locked = saving.has(f.key) || (pending !== null && pending.key !== f.key);
    const confirm =
      pending?.key === f.key ? (
        <ConfirmBox
          field={f}
          pending={pending}
          onSave={() => void save(pending)}
          onCancel={cancel}
        />
      ) : null;
    // データのリモートが空のときに使う git.remote と、保存済みのデータのリモートが指すものは、同じタブで効く値のもの
    // （チームのタブはチームの値、自分のタブは個人を重ねた値）
    const shown = tab === "team" ? "team" : "config";
    const remote = remoteHintOf(
      f.key,
      drafts[f.key] ?? value,
      valueAt(view![shown], "git.remote"),
      view!.remotes,
      { value, hint: view!.data_remotes?.[shown] },
    );
    // チームと自分のタブで違うのは、印・札・名前の横の操作・欄の後ろの文と、欄を触れるかだけ。行の形は FieldRow が 1 つで決める
    const modified = tab === "team" && isModified(team, f.default);
    return (
      <FieldRow
        key={f.key}
        field={f}
        layout={layout}
        detailOpen={detailHits.has(f.key)}
        current={drafts[f.key] ?? value}
        remote={remote}
        marked={tab === "team" ? modified : own}
        badges={
          tab === "team" ? (
            <>
              {modified ? (
                <span className="badge config-modified" title={tr("既定は {0}", defaultText(f))}>
                  {tr("変更あり")}
                </span>
              ) : null}
              {own ? (
                <button
                  type="button"
                  className="badge config-override"
                  title={tr("自分の値で上書きしている。押すと「自分」のタブで開く")}
                  onClick={() => switchTab("local", f.key)}
                >
                  {tr("自分：{0}", valueText(f, view!.local[f.key]))}
                </button>
              ) : null}
            </>
          ) : own && isModified(value, team) ? (
            <span className="badge config-team-value">{tr("チーム：{0}", valueText(f, team))}</span>
          ) : null
        }
        busy={saving.has(f.key)}
        message={messages[f.key]}
        confirm={confirm}
        nameAction={
          tab === "team" ? (
            modified ? (
              // 名前の横の小さなボタン。押したときの動きは既定の値を選んだときと同じ（確かめる項目は確かめる）
              <button
                type="button"
                className="config-reset"
                onClick={() => change(f.key, f.default)}
                disabled={locked}
                aria-label={tr("既定に戻す")}
                title={tr("既定の {0} に戻す", defaultText(f))}
              >
                ↺
              </button>
            ) : null
          ) : (
            <>
              <label className="config-check config-own">
                <input
                  type="checkbox"
                  checked={own}
                  disabled={locked}
                  onChange={(e) => toggleOwn(f.key, e.target.checked)}
                />
                {tr("自分の値を使う")}
              </label>
              {own ? null : (
                <span className="config-own-note muted">{tr("チームの値を使っている")}</span>
              )}
            </>
          )
        }
      >
        <FieldInput
          field={f}
          value={value}
          draft={drafts[f.key]}
          disabled={locked || (tab === "local" && !own)}
          onDraft={(v) => setDrafts((d) => ({ ...d, [f.key]: v }))}
          onChange={(v) => change(f.key, v)}
        />
      </FieldRow>
    );
  }
}

/**
 * 設定画面の 1 つの節。見出しを押すと開け閉めし、見出しに節の名前・項目の数（count）・変えた数（changed。ないときは null）と、
 * ブランチ戦略の節が閉じている間は読み取ったモード（mode）を出す。開いているか（open）は親が決め（sectionOpen）、
 * 人が見出しを押したときだけ onOpen を呼ぶ（親が open を変えて描き直したときにも toggle は起きるが、そのときは
 * 要素の開け閉めが open と同じなので呼ばない。呼ぶと既定で開いた節まで人が開けたものとして残る）
 */
function ConfigFold({
  id,
  label,
  count,
  changed,
  mode,
  open,
  onOpen,
  className,
  children,
}: {
  id: string;
  label: string;
  count: string;
  changed: string | null;
  mode?: string | null;
  open: boolean;
  onOpen(open: boolean): void;
  className?: string;
  children: ReactNode;
}) {
  return (
    <section
      className={`config-group${className ? ` ${className}` : ""}`}
      data-group={id}
      aria-labelledby={`config-group-${id}`}
    >
      <details
        className="config-fold fold"
        open={open}
        onToggle={(e) => {
          if (e.currentTarget.open !== open) onOpen(e.currentTarget.open);
        }}
      >
        <summary>
          <h3 id={`config-group-${id}`}>{label}</h3>
          <span className="config-group-count muted">{count}</span>
          {changed !== null ? <span className="badge config-group-changed">{changed}</span> : null}
          {mode ? (
            <span className="config-group-mode muted">
              {trNode("モード {0}", <span className="badge">{mode}</span>)}
            </span>
          ) : null}
        </summary>
        {children}
      </details>
    </section>
  );
}

function FieldRow({
  field,
  layout,
  detailOpen,
  current,
  marked,
  badges,
  busy,
  message,
  confirm,
  nameAction,
  remote,
  children,
}: {
  field: ConfigField;
  /** block は名前と欄の 1 行・要約の 1 行（「詳しく」を兼ねる）の 1 項目、note は guide.notes.* の表の 1 行（説明は表の上の NotesTable が出す） */
  layout: "block" | "note";
  /** 検索が畳んだ文（キー・詳しい説明）にだけ当たったので「詳しく」を開いて出す */
  detailOpen: boolean;
  /** 欄に出している値（入力中の値があればそれ）。選択肢の説明と空のときの 1 行はこの値で決める */
  current: unknown;
  /** 左の線で示す（チームは既定から変えた項目、自分は上書きしている項目） */
  marked: boolean;
  badges: ReactNode;
  busy: boolean;
  message: FieldMessage | undefined;
  confirm: ReactNode;
  /** 名前の横に置く小さな操作（チームのタブの「既定に戻す」、自分のタブの「自分の値を使う」と「チームの値を使っている」） */
  nameAction: ReactNode;
  /** リモートの欄の下に出す、欄の値が指すリモート（remoteHintOf。リモートの欄でなければ null） */
  remote: RemoteHint | null;
  children: ReactNode;
}) {
  const id = inputId(field.key);
  const className = `config-field${layout === "note" ? " config-note" : ""}${marked ? " modified" : ""}`;
  const name = (
    <>
      <label
        htmlFor={id}
        className="config-name"
        title={layout === "note" ? `${nameOf(field.key)} (${field.key})` : undefined}
      >
        {layout === "note" ? noteLabel(field.key) : nameOf(field.key)}
      </label>
      {nameAction}
      {badges}
      {busy ? <span className="muted">{tr("保存中…")}</span> : null}
    </>
  );
  const control = <div className={`config-control config-control-${field.type}`}>{children}</div>;
  // 欄の下に出すもの：値が指すリモート・値が空のときの動き（空のときだけ）・確かめ・保存のメッセージ
  const below = (
    <>
      {remote ? <RemoteHintLine hint={remote} /> : null}
      {layout === "block" && field.empty !== undefined && isEmptyValue(current) ? (
        <p className="config-hint config-empty-now muted">
          {tr("空のとき: {0}", configDescription(field.empty))}
        </p>
      ) : null}
      {confirm}
      {message ? (
        <p className="config-error error" role="alert">
          {message.text}
        </p>
      ) : null}
    </>
  );
  // 行からエージェントに頼む（UI-15）。対象は持たず、項目のキーを渡す（候補と依頼文は core の ask が決める）
  const askSpot = {
    targets: [],
    label: tr("設定の項目 {0}", field.key),
    section: ASK_SECTIONS.configRow,
    item: field.key,
  };
  if (layout === "note")
    return (
      <tr className={className} data-key={field.key}>
        <AskSpotBox as="th" scope="row" {...askSpot}>
          {name}
        </AskSpotBox>
        <td>
          {control}
          {below}
        </td>
      </tr>
    );
  return (
    <div className={className} data-key={field.key}>
      <div className="config-field-line">
        <AskSpotBox className="config-field-head" {...askSpot}>
          {name}
        </AskSpotBox>
        {control}
      </div>
      <FieldMore field={field} keyText={field.key} current={current} open={detailOpen} />
      {below}
    </div>
  );
}

/** 空の値か（空のときの動きを欄の下に出す）。リストは中身がないとき */
function isEmptyValue(value: unknown): boolean {
  return (
    value === undefined ||
    value === null ||
    value === "" ||
    (Array.isArray(value) && value.length === 0)
  );
}

/**
 * 項目の 2 段目：要約の 1 行が「詳しく」の開け閉めを兼ね、開くとキー・選んでいる値の説明・空のときの動き・説明の全文を出す。
 * 要約は幅に収まらない分を … で切るので、全文は詳しい説明がなければ要約の文を出す。
 * keyText は「詳しく」に出すキー（guide.notes.* の表は差し込む先ごとのキーをまとめた形）
 */
function FieldMore({
  field,
  keyText,
  current,
  open,
}: {
  field: ConfigField;
  keyText: string;
  current: unknown;
  open: boolean;
}) {
  const summary = summaryOf(field);
  return (
    <details className="config-more config-field-more" open={open}>
      <summary>
        <span className="config-summary muted" title={summary}>
          {summary}
        </span>
        <span className="config-more-label">{tr("詳しく")}</span>
      </summary>
      <div className="config-detail">
        <code className="config-key">{keyText}</code>
        <FieldHints field={field} current={current} />
        <p className="config-detail-text">{detailOf(field) ?? summary}</p>
      </div>
    </details>
  );
}

/**
 * 「詳しく」の中の、選択肢のある項目は選んでいる値（リストは入っている値ごと）の説明と、空にできる項目は空のときの動き。
 * 選択肢の説明は欄に出している値から引くので、値を変えると説明も替わる
 */
function FieldHints({ field, current }: { field: ConfigField; current: unknown }) {
  const options = field.option_descriptions;
  const chosen = options
    ? (Array.isArray(current) ? current : [current])
        .map(String)
        .filter((v) => Object.hasOwn(options, v))
    : [];
  return (
    <>
      {chosen.length > 0 ? (
        <ul className="config-hint config-option-hints" aria-label={tr("選んでいる値の説明")}>
          {chosen.map((v) => (
            <li key={v}>
              <code>{v}</code> {configDescription(options![v]!)}
            </li>
          ))}
        </ul>
      ) : null}
      {field.empty !== undefined ? (
        <p className="config-hint config-empty">
          {tr("空のとき: {0}", configDescription(field.empty))}
        </p>
      ) : null}
    </>
  );
}

/**
 * 詳しい説明の全文。畳んで出し、検索が詳しい説明にだけ当たったときは開いて出す（開いた後は利用者が開け閉めできる）。
 * children を渡すと、文の代わりにそれを畳む（振り返りの指標の全文・出どころ・測れないもの）
 */
function FieldDetail({
  text,
  open,
  children,
}: {
  text?: string;
  open: boolean;
  children?: ReactNode;
}) {
  return (
    <details className="config-more" open={open}>
      <summary>{tr("詳しく")}</summary>
      {children ?? <p className="config-detail muted">{text}</p>}
    </details>
  );
}

/**
 * guide.notes.* の表。どの行も同じ説明（core の noteField）なので、要約（「詳しく」を兼ねる）を表の上に 1 つだけ出し、
 * 行は差し込む先の名前と入力欄だけにする（キーは名前のツールチップと「詳しく」の guide.notes.*）。field は説明を引く代表の項目
 */
function NotesTable({
  field,
  detailOpen,
  children,
}: {
  field: ConfigField;
  detailOpen: boolean;
  children: ReactNode;
}) {
  return (
    <div className="config-notes">
      <FieldMore field={field} keyText={`${NOTE_PREFIX}*`} current={undefined} open={detailOpen} />
      <table className="config-notes-table config-notes-fields">
        <tbody>{children}</tbody>
      </table>
    </div>
  );
}

/**
 * 指標の 1 行の要約：数え方の最初の文。日本語の「。」と英語の文の終わり（「. 」）のうち先に来るところまでで切り、
 * どちらもなければ全文（推薦の指標と新しいリポジトリの既定は英語で書くので、英語の文も切る）
 */
export function metricSummary(definition: string): string {
  const ends = [definition.indexOf("。"), definition.indexOf(". ")].filter((i) => i >= 0);
  return ends.length === 0 ? definition : definition.slice(0, Math.min(...ends) + 1);
}

/**
 * 振り返りの観点を画面に出す形にする。既定（config.show の defaults の同じ ID の観点）のままの観点（isDefaultPerspective）だけ、
 * 名前と問いを表示言語の訳で出す（shownDefaultText。UI-11）。片方でも書き換えた観点と、既定にない観点は書いたまま出す
 * （観点ごとに決める。名前だけ訳して問いが別の言語になるのを避ける）。指標の定義は訳さない
 */
export function shownRetroPerspectives(
  perspectives: Record<string, RetroPerspective>,
  defaults: Record<string, RetroPerspective>,
): Record<string, RetroPerspective> {
  return Object.fromEntries(
    Object.entries(perspectives).map(([id, p]) => {
      const d = defaultPerspectiveOf(id, defaults);
      if (d === undefined || !isDefaultPerspective(p, d)) return [id, p];
      // 名前と問いは既定と同じと決まったので、比べずに既定の文の訳を引く
      return [
        id,
        {
          ...p,
          name: String(shownDefaultText(d.name)),
          question: String(shownDefaultText(d.question)),
        },
      ];
    }),
  );
}

function defaultPerspectiveOf(
  id: string,
  defaults: Record<string, RetroPerspective>,
): RetroPerspective | undefined {
  return Object.hasOwn(defaults, id) ? defaults[id] : undefined;
}

/**
 * 既定と違う観点（ほかの項目の「変更あり」と同じ印を付ける）。値は名前か問いを書き換えた観点の既定の観点で、既定にない ID の観点は "added"。
 * 既定と同じかは shownRetroPerspectives と同じ isDefaultPerspective で決める。
 * 既定を渡さない古い応答では比べられないので、どの観点にも印を付けない
 */
export function retroChanges(
  perspectives: Record<string, RetroPerspective>,
  defaults: Record<string, RetroPerspective>,
): Record<string, RetroPerspective | "added"> {
  if (Object.keys(defaults).length === 0) return {};
  const out: Record<string, RetroPerspective | "added"> = {};
  for (const [id, p] of Object.entries(perspectives)) {
    const d = defaultPerspectiveOf(id, defaults);
    if (d === undefined) out[id] = "added";
    else if (!isDefaultPerspective(p, d)) out[id] = d;
  }
  return out;
}

/** 振り返りの節に出す観点 1 つ。指標の open は検索に当たったので「詳しく」を開いて出す */
export interface RetroMatch {
  id: string;
  perspective: RetroPerspective;
  metrics: { id: string; metric: RetroMetric; open: boolean }[];
}

/** 評価の基準を画面に出す文（表示言語の訳）。検索もこの文に当てるので、出す文と検索する文を 1 か所で作る */
function gradeText(grade: NonNullable<RetroMetric["grade"]>): string {
  return grade.better === "higher"
    ? tr("高いほど良い。{0} 以上は A、{1} 以上は B、ほかは C", grade.a, grade.b)
    : tr("低いほど良い。{0} 以下は A、{1} 以下は B、ほかは C", grade.a, grade.b);
}

/**
 * 振り返りの節に出す観点と指標。検索語が空ならすべてを、「詳しく」を閉じて出す。検索語があれば、名前・問いに当たった観点は指標をすべて、
 * 指標の ID・数え方・出どころ・測れないもの・評価の基準（画面に出す文）に当たった観点はその指標だけを出し、当たった指標の「詳しく」を開く（大文字小文字は区別しない）
 */
export function retroMatches(
  perspectives: Record<string, RetroPerspective>,
  query: string,
): RetroMatch[] {
  const q = query.trim().toLowerCase();
  const hit = (s: string | undefined) => s !== undefined && s.toLowerCase().includes(q);
  const out: RetroMatch[] = [];
  for (const [id, perspective] of Object.entries(perspectives)) {
    const metrics = Object.entries(perspective.metrics).map(([mid, metric]) => ({
      id: mid,
      metric,
      open:
        q !== "" &&
        [
          mid,
          metric.definition,
          metric.unmeasured,
          ...metric.sources,
          metric.grade !== undefined ? gradeText(metric.grade) : undefined,
        ].some((s) => hit(s)),
    }));
    if (!q) {
      out.push({ id, perspective, metrics });
      continue;
    }
    const own = hit(perspective.name) || hit(perspective.question);
    const shown = own ? metrics : metrics.filter((m) => m.open);
    if (own || shown.length > 0) out.push({ id, perspective, metrics: shown });
  }
  return out;
}

/**
 * チームのタブの「振り返り」の節。読むだけで入力欄は置かない（観点と定義は振り返りの dg retro が検査して書く）。
 * 観点はほかの項目と同じ行（名前・ID・札、その下に問いを 1 行の説明として折り返して出す）、指標はその子の行（ID と数え方の最初の文）にし、
 * 指標の全文・出どころ・測れないもの・評価の基準（ある指標だけ）は「詳しく」（FieldDetail）に畳む。検索で当たった指標は「詳しく」を開いて出す。
 * changes は既定と違う観点（retroChanges）で、ほかの項目と同じ左の線と「変更あり」の札を付ける
 */
function RetroSection({
  perspectives,
  count,
  changes,
  open,
  onOpen,
}: {
  perspectives: RetroMatch[];
  /** 見出しに出す観点の数（検索で絞る前） */
  count: number;
  changes: Record<string, RetroPerspective | "added">;
  open: boolean;
  onOpen(open: boolean): void;
}) {
  const changed = Object.keys(changes).length;
  return (
    <ConfigFold
      id={RETRO_GROUP}
      className="config-retro"
      label={tr("振り返り")}
      count={tr("観点 {0}", count)}
      changed={changed > 0 ? tr("変更 {0}", changed) : null}
      open={open}
      onOpen={onOpen}
    >
      <p className="config-summary muted">
        {trNode(
          "振り返りの観点と、人が承認した指標の定義。ここでは読むだけで、定義は振り返りで承認したものを {0} が書く",
          <code>dg retro metric</code>,
        )}
      </p>
      {perspectives.length === 0 ? <p className="empty">{tr("観点がない")}</p> : null}
      {perspectives.map(({ id, perspective, metrics }) => {
        const count = Object.keys(perspective.metrics).length;
        const change = Object.hasOwn(changes, id) ? changes[id] : undefined;
        return (
          <div
            key={id}
            className={`config-field config-retro-perspective${change !== undefined ? " modified" : ""}`}
            data-perspective={id}
          >
            {/* 観点の行からは、その観点だけの振り返りを頼む（項目は retro.perspectives.<id>。候補と依頼文は core の ask が決める） */}
            <AskSpotBox
              className="config-field-head"
              targets={[]}
              label={tr("振り返りの観点 {0}", id)}
              section={ASK_SECTIONS.configRow}
              item={`${RETRO_ITEM_PREFIX}${id}`}
            >
              <strong className="config-name">{perspective.name}</strong>
              <code className="config-key">{id}</code>
              {change !== undefined ? (
                <span
                  className="badge config-modified"
                  title={
                    change === "added"
                      ? tr("既定にない観点")
                      : tr(
                          "既定は {0}",
                          `${String(shownDefaultText(change.name))}: ${String(shownDefaultText(change.question))}`,
                        )
                  }
                >
                  {tr("変更あり")}
                </span>
              ) : null}
              {count > 0 ? (
                <span className="badge config-retro-count">{tr("指標 {0}", count)}</span>
              ) : (
                <span className="badge config-retro-none">{tr("指標なし")}</span>
              )}
            </AskSpotBox>
            <p className="config-summary muted config-retro-question">{perspective.question}</p>
            {count === 0 ? (
              <p className="config-hint muted">
                {tr("指標は振り返りで提案し、人が承認するとここに出る")}
              </p>
            ) : null}
            {metrics.map((m) => (
              <div key={m.id} className="config-retro-metric" data-metric={`${id}.${m.id}`}>
                <div className="config-field-head">
                  <code className="config-key">{m.id}</code>
                  <span className="config-retro-summary">{metricSummary(m.metric.definition)}</span>
                </div>
                <FieldDetail open={m.open}>
                  <dl className="config-detail">
                    <dt>{tr("数え方")}</dt>
                    <dd>{m.metric.definition}</dd>
                    <dt>{tr("数字の出どころ")}</dt>
                    <dd>
                      <ul>
                        {m.metric.sources.map((s, i) => (
                          <li key={`${i}-${s}`}>
                            <code>{s}</code>
                          </li>
                        ))}
                      </ul>
                    </dd>
                    {m.metric.unmeasured !== undefined ? (
                      <>
                        <dt>{tr("この指標で測れないもの")}</dt>
                        <dd>{m.metric.unmeasured}</dd>
                      </>
                    ) : null}
                    {/* 評価の基準は任意。基準のない指標は評価しないので、見出しごと出さない */}
                    {m.metric.grade !== undefined ? (
                      <>
                        <dt>{tr("評価の基準")}</dt>
                        <dd className="config-retro-grade">{gradeText(m.metric.grade)}</dd>
                      </>
                    ) : null}
                  </dl>
                </FieldDetail>
              </div>
            ))}
          </div>
        );
      })}
    </ConfigFold>
  );
}

/**
 * ラベルの軸を画面に出す形にする。名前と説明が dg の候補（config.show の label_axis_candidates の同じ名前の軸）のままの軸だけ、
 * 説明を表示言語の訳で出す（shownDefaultText。UI-11）。説明を書き換えた軸と、候補にない軸は書いたまま出す。名前は ID なので訳さない
 */
export function shownLabelAxes(
  axes: readonly LabelAxis[],
  candidates: readonly LabelAxisCandidate[],
): LabelAxis[] {
  return axes.map((axis) => {
    const candidate = candidates.find((c) => c.name === axis.name);
    return candidate !== undefined && candidate.description === axis.description
      ? { ...axis, description: String(shownDefaultText(candidate.description)) }
      : axis;
  });
}

/** ラベルの節に出す軸。検索語が空ならすべてを、あれば名前か説明に当たった軸だけを出す（大文字小文字は区別しない） */
export function labelAxisMatches(axes: readonly LabelAxis[], query: string): LabelAxis[] {
  const q = query.trim().toLowerCase();
  return axes.filter((a) => [a.name, a.description].some((s) => s.toLowerCase().includes(q)));
}

/**
 * チームのタブの「ラベル」の節。読むだけで入力欄は置かない（軸は dg label axis が検査して書く）。
 * 軸を書いていない（undecided）ときと、使わないと決めた（off。labels.axes が []）ときは、その旨の 1 行だけを出す。
 * 軸はほかの項目と同じ行（名前と、その下に説明を 1 行の説明として折り返して出す）にする
 */
function LabelsSection({
  state,
  axes,
  count,
  open,
  onOpen,
}: {
  state: ConfigShowView["label_axes_state"];
  axes: LabelAxis[];
  /** 見出しに出す軸の数（検索で絞る前） */
  count: number;
  open: boolean;
  onOpen(open: boolean): void;
}) {
  return (
    <ConfigFold
      id={LABELS_GROUP}
      className="config-labels"
      label={tr("ラベル")}
      count={tr("軸 {0}", count)}
      changed={null}
      open={open}
      onOpen={onOpen}
    >
      <p className="config-summary muted">
        {trNode(
          "チケットのラベルを付ける軸（触る部分・変更の種類など）。ここでは読むだけで、軸は {0} が書く",
          <code>dg label axis set</code>,
        )}
      </p>
      {state === "undecided" ? (
        <p className="empty">{tr("軸をまだ決めていない（ラベルは自由に付けられる）")}</p>
      ) : state === "off" ? (
        <p className="empty">{tr("軸を使わないと決めている（ラベルは自由に付けられる）")}</p>
      ) : null}
      {axes.map((axis) => (
        <div key={axis.name} className="config-field config-label-axis" data-axis={axis.name}>
          <div className="config-field-head">
            <code className="config-name">{axis.name}</code>
          </div>
          <p className="config-summary muted">{axis.description}</p>
        </div>
      ))}
    </ConfigFold>
  );
}

/** 自分のタブで保存した後の「保存した」の文。kept は上書きが残ったか */
function localSaved(
  key: string,
  config: ConfigShowView["config"],
  kept: boolean,
  field: ConfigField | undefined,
): string {
  const value = valueText(field, valueAt(config, key));
  return kept
    ? tr("{0} を自分だけ {1} にした", key, value)
    : tr("{0} の自分の値を外した（チームの {1} を使う）", key, value);
}

/** 項目の下に出す失敗の理由と、括弧で包んだ詳細（なければ空） */
function failureText(error: unknown): [string, string] {
  const f = failureOf(error);
  return [f.message, f.detail ? tr("（{0}）", f.detail) : ""];
}

function inputId(key: string): string {
  return `config-${key.replace(/\./g, "-")}`;
}

function FieldInput({
  field,
  value,
  draft,
  disabled,
  onDraft,
  onChange,
}: {
  field: ConfigField;
  value: unknown;
  draft: unknown;
  disabled: boolean;
  onDraft(value: unknown): void;
  onChange(value: unknown): void;
}) {
  const id = inputId(field.key);
  switch (field.type) {
    case "enum":
      return (
        <select
          id={id}
          value={String(draft ?? value ?? "")}
          disabled={disabled}
          onChange={(e) => {
            onDraft(e.target.value);
            onChange(e.target.value);
          }}
        >
          {(field.options ?? []).map((o) => (
            <option key={o} value={o}>
              {o}
              {o === field.default ? tr("（既定）") : ""}
            </option>
          ))}
        </select>
      );
    case "boolean": {
      const checked = (draft ?? value) === true;
      return (
        <label className="config-check">
          <input
            id={id}
            type="checkbox"
            checked={checked}
            disabled={disabled}
            onChange={(e) => {
              onDraft(e.target.checked);
              onChange(e.target.checked);
            }}
          />
          {checked ? tr("有効") : tr("無効")}
        </label>
      );
    }
    case "list":
      return (
        <ListInput
          id={id}
          items={(draft ?? value ?? []) as string[]}
          placeholder={exampleText(field)}
          choices={field.option_descriptions ? Object.keys(field.option_descriptions) : undefined}
          disabled={disabled}
          onChange={(items) => {
            onDraft(items);
            onChange(items);
          }}
        />
      );
    default:
      // 数の項目（work.parallel）も打った文のまま送り、core の config.set が数に直して範囲を確かめる
      return (
        <input
          id={id}
          type={field.type === "number" ? "number" : "text"}
          className="config-text"
          placeholder={exampleText(field)}
          value={String(draft ?? shownDefault(value, field.default) ?? "")}
          disabled={disabled}
          onChange={(e) => onDraft(e.target.value)}
          onBlur={(e) => {
            // 表示した文のまま離れたら値を変えない（何もしないで離れて、訳の文を config.yaml に書き込まないため）。
            // 文を書き換えたときだけ、訳の文なら既定の値に戻す（storedDefault）
            const text = e.target.value;
            const shown = String(shownDefault(value, field.default) ?? "");
            onChange(text === shown ? value : storedDefault(text, field.default));
          }}
          onKeyDown={(e) => {
            // 欄を離れたときに保存する（Enter と blur で 2 回保存しない）
            if (e.key === "Enter") (e.target as HTMLInputElement).blur();
            if (e.key === "Escape") onDraft(undefined);
          }}
        />
      );
  }
}

/** 確かめる項目の保存の前に出す枠。保存するまで値は config.yaml（自分のタブでは deguboard-local/config.yaml）に書かない */
function ConfirmBox({
  field,
  pending,
  onSave,
  onCancel,
}: {
  field: ConfigField;
  pending: Pending;
  onSave(): void;
  onCancel(): void;
}) {
  const key = <code>{field.key}</code>;
  const value = <code>{valueText(field, pending.value)}</code>;
  const effect = tr(CONFIRM_KEYS.get(field.key) ?? "");
  return (
    <div
      className="config-confirm"
      role="alertdialog"
      aria-label={tr("{0} の保存の確認", field.key)}
    >
      <p>
        {pending.tab === "team"
          ? clearsToDefault(field, pending.value)
            ? // 空にすると core が値を消して既定に戻す（config.set の clears_to_default）。空の値でなく戻る既定の値を出す
              trNode(
                "{0} を空にし、既定の {1} に戻す。{2}。チーム全員に効く。保存する？",
                key,
                <code>{defaultText(field)}</code>,
                effect,
              )
            : trNode("{0} を {1} にする。{2}。チーム全員に効く。保存する？", key, value, effect)
          : pending.unset
            ? trNode(
                "{0} の自分の値を外し、チームの {1} に戻す。{2}。自分だけに効く。保存する？",
                key,
                value,
                effect,
              )
            : trNode("{0} を {1} にする。{2}。自分だけに効く。保存する？", key, value, effect)}
      </p>
      <div className="config-confirm-actions">
        <button type="button" className="primary" onClick={onSave}>
          {tr("保存する")}
        </button>
        <button type="button" onClick={onCancel}>
          {tr("やめる")}
        </button>
      </div>
    </div>
  );
}
