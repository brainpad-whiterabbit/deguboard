// 設定画面（#/config）。config.show の fields で葉の項目を既定値・文（configDescription で表示言語の訳にする）・範囲（scope）つきで読み、
// 「設定」のタブの 1 つの一覧に出す。欄は効いている値（個人の上書きがあれば自分の値、なければチームの値）を出し、
// 直すとその値の出どころ（チームの config.yaml か、個人の deguboard-local/config.yaml）に書く（決めるのは config-source.ts）。
// 値を変えるたびに 1 項目ずつ保存する。
// もう 1 つのタブ「Workflow」は workflow.yaml を読むだけで出す（書き先ではない。中身は config-workflow.tsx）。
// 振り返りの観点（retro.perspectives）は観点ごとの入れ子で 1 つの欄に収まらず fields に入らないので、「振り返り」の節に
// view.team から読むだけで出す（入力欄は置かない。書くのは振り返りの dg retro。観点はチームだけが持つ）。
// 名前と問いが既定（view.defaults）のままの観点は表示言語の訳で出し、書き換えた観点は書いたまま出す（shownRetroPerspectives）。
// 観点はほかの項目と同じ行（名前・ID・指標の数、下に問い）で出し、その下に指標の ID のチップを並べる。指標の定義・出どころ・
// 測れないものはチップを押したときだけ出す。既定と違う観点（名前・問いを変えた、足した）にはほかの項目と同じ左の線と「変更あり」を付ける（retroChanges）。
// 検索は観点の名前・問いと、指標の ID・数え方・出どころ・測れないものに当て、当たった指標の定義を開いて出す。
// ラベルの軸（labels.axes）も軸の一覧で fields に入らないので、「ラベル」の節に view.team から読むだけで出す
// （書くのは dg label axis。チームだけが持つ）。書いていない（まだ決めていない）・[]（使わないと決めた）は
// その旨の 1 行を出し（どちらかは画面で見分けず、core が返す view.label_axes_state を出す）、一覧は軸ごとに名前と説明を出す。
// 名前と説明が dg の候補（view.label_axis_candidates）のままの軸は説明を表示言語の訳で出す（shownLabelAxes）。検索は軸の名前と説明に当てる。
// 「ブランチ戦略」のまとまりは、先頭に、core の config.branching が値から読み取ったモードと git のグラフを読むだけで出す
// （config-branching.tsx）。config.show と一緒に読み、値を保存するたびに読み直す（モードは記録せず値から読むので、保存した値で描き直す）。
// グラフの直下に、モードと中の値を選んで 5 つの値をまとめて書く欄を出す（config-branching-set.tsx。値と前後を決めるのは core の config.branching.set）。
// 節の項目は git.base_branch だけをその下に出し、ほかは「個別に調整」に畳む（branchingMore）。
// 項目の行は 2 段にする：1 段目に名前（横に小さな「既定に戻す」と札）と欄を並べ（狭い幅では折り返す）、
// 2 段目に要約（summary）を 1 行出す（上書き中の行は、その前に「自分」の印・チームの値・「チームの値を変える」・「外す」を、
// 上書きできて上書きしていない行は「自分だけ変える」を出す）。
// 要約は「詳しく」の開け閉めを兼ね、開くとキー・選んでいる値の説明（option_descriptions）・
// 空のときの動き（empty）・詳しい説明（description）の全文を出す。空のときの動きは、欄の値が空のときだけ欄の下にも出す。
// 例（example）は入力欄のプレースホルダに出す。
// リモートの欄（git.remote・git.data_remote）は、欄の下に欄の値が指すリモートの URL を出す（config.show の remotes と、
// 保存済みのデータのリモートは core が決めた data_remotes。remoteHintOf）。
// guide.notes.* は同じ説明の項目なので、説明を節の頭に 1 つだけ出し、値のある差し込み先だけを行の表にする。値のない差し込み先は
// 説明の下の「差し込み先を足す」で選ぶと行が開き、空にして保存すると候補に戻る。検索語があるときは当たった差し込み先をすべて行に出す。
// models.<tier> と agent ごとの models.<agent>.<tier> は、行が段階・列が共通と agent の 1 つの表にする（分け方は config-models.ts、描くのは modelsTable）。
// 欄ごとの保存・上書き・既定に戻す・検索と絞り込みはほかの行と同じで、agent の列の空の欄は従う共通の値を薄く出す。
// 表は項目の名前と要約を出さないので、検索語があるときは表の上の「詳しく」を開き、当たった項目の名前と文をそこで見せる。
// 検索は表示名・キー・要約・詳しい説明に当て、畳んだ文（キー・詳しい説明）だけに当たった項目は「詳しく」を開いて出す（当たった文が畳まれて見えないため）。
// 節（まとまり・振り返り・ラベル）は見出しを押して開け閉めし、見出しに項目の数・チームが既定から変えた数・自分で上書きしている数を出す。
// ブランチ戦略の節は閉じている間、見出しに読み取ったモードも出す。開け閉めは見た目の状態（ui-state.ts の CONFIG_SECTIONS_KEY）に残し、
// 人が開け閉めしていない節は、変えた項目か上書きのある節と「コミットと push」の節を開く（sectionOpen）。そうして開いた節は、
// その項目を既定に戻して保存しても（上書きを外しても）画面を開いている間は閉じない。検索か絞り込みをしている間は当たった節をすべて開く。
// 検索欄の横には絞り込み（すべて・チームで変えた・自分で変えている・自分で変えられる。判定は config-source.ts の filterHit）を
// 検索に当たった数（行に出るものだけ。「差し込み先を足す」の候補は数えない）と一緒に並べ、検索と重ねて当てる。書き先の範囲の説明は、検索欄の下の一覧の先頭に 1 行（見出しだけ。押すと説明を開く）で出す（上に貼り付けない）。
// - 上書きしていない項目：欄はチームで共有する config.yaml の値（view.team。書いていなければ既定）を出し、config.set で書く。
//   既定から変えた項目には左の線・「変更あり」・「既定に戻す」を出す。個人で上書きできる項目（scope が local）には
//   「自分だけ変える」を出し、押すとチームの値を入れた欄を行の下に開く。値を変えて確定するまで書かず（開いただけで
//   チームと同じ値の上書きを作ると、チームの値が変わっても追わなくなる）、変えたら config.set --local で上書きを始める
// - 上書きしている項目（view.local にキーがある）：欄は自分の値を出し、config.set --local で deguboard-local/config.yaml に書く。
//   チームの値を欄に重ねて隠さず、2 段目に「自分」の印とチームの値を並べ、左の線は別の色にする。「外す」は config.unset --local で
//   上書きを外す。自分の値がチームの値と同じ行は、その旨と、チームの値が変わっても追わないことを出す。
//   「チームの値を変える」はチームの値を入れた欄を行の下に開き、変えたら config.set でチームに書く（自分の値は効いたまま残る）
// 行の下に開く欄（OpenedField）は 1 度に 1 つで、書き先（この clone だけか、全員か）を 1 行で出す。開いている間は行の欄を触れない。
// 「自分だけ変える」で空にすると既定に戻る項目を空にして確定したら、書かずに欄をチームの値に戻し、その理由を欄の下に出す
// VS Code の settings.json は使わない（requirements.md 5.10）。左パネルのビューのタイトル行の歯車で開け閉めする。
// 選択欄とチェックは変えたらすぐ、テキストと数は Enter か欄を離れたとき、リストは足す・外すたびに保存する。
// 同期先とブランチの判定・worktree の置き場所・実行するコマンドを変える項目（CONFIRM_KEYS）は、書き先がどちらでも保存の前に欄の下で確かめる
// （空にすると既定に戻る項目を空にするときは、戻る既定の値を出す）。上書きを外して効く値が変わるときは、どの項目でも戻るチームの値を出して確かめる。
// 拒否されたら理由を項目の下にだけ出し（上の通知の帯には出さない）、値を保存されている値に戻す。
// 保存は通って読み直しだけが失敗したら、保存できたことと読み直せないことを分けて出し、欄は保存した値で出す。
// 項目の行と観点の行の名前の横には、エージェントに頼む吹き出しを出す（UI-15）。項目の行はそのキーを、観点の行は retro.perspectives.<id> を
// 渡すだけで、候補（項目は /dgconfig の説明と変更、観点は /dgretro の振り返り）と依頼文は core の ask が決める。
// 頼める場所は名前の行だけにする（行の全体にすると、入力欄の右クリックの切り取り・貼り付けまで止める）

import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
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
import { cellKey, COMMON_COLUMN, modelGrid, type ModelGrid } from "./config-models.js";
import {
  changeWrite,
  clearsToDefault,
  FIELD_FILTERS,
  fieldSource,
  filterHit,
  isModified,
  openedWrite,
  unsetWrite,
  valueAt,
  type FieldFilter,
  type FieldSource,
  type FieldWrite,
} from "./config-source.js";
import { WorkflowPanel } from "./config-workflow.js";

export { clearsToDefault, formatValue, isModified, valueAt };

/** 振り返りの観点の行から頼むときに渡す項目の頭（core の ask の key：retro.perspectives.<id>。ASK_PERSPECTIVE_KEY の写しで、一致はテストが確かめる） */
export const RETRO_ITEM_PREFIX = "retro.perspectives.";

/** 「ブランチ戦略」のまとまりの ID */
const BRANCHING_GROUP = "branching";
/**
 * ブランチ戦略の節の「個別に調整」の ID（開け閉めを残す鍵。節と同じく sectionOpen で決めるが、変えた項目があっても既定では閉じ、
 * 見出しに変えた数を出す）。節の値はふつう図の下のモードを選んで書く欄でまとめて書くので、個別の項目は畳み、
 * よく 1 つだけ変える基準のブランチ（BRANCHING_LEAD_KEY）だけを書く欄の下に出す
 */
export const BRANCHING_MORE_GROUP = "branching-more";
const BRANCHING_LEAD_KEY = "git.base_branch";

/** ブランチ戦略の節で「個別に調整」に畳む項目か */
function isBranchingMore(f: ConfigField): boolean {
  return f.key !== BRANCHING_LEAD_KEY;
}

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

/** 検索欄の横の絞り込みの名前（並びは FIELD_FILTERS） */
const FILTER_LABELS: Record<FieldFilter, string> = {
  all: msg("すべて"),
  team: msg("チームで変えた"),
  own: msg("自分で変えている"),
  overridable: msg("自分で変えられる"),
};

/**
 * 節を開いて出すか。検索か絞り込みをしている間（searching）は、当たった節（出している節）をすべて開き、その検索と絞り込みの間に人が閉じた節（closedInSearch）だけ閉じる。
 * どちらもしていなければ、人が開け閉めした節はそのとおり（stored。設定画面を開き直しても残る）、していない節は、
 * 既定から変えた項目か上書きしている項目がある節（changed はその数の合計）と DEFAULT_OPEN_GROUP を開く。
 * 変えた項目があって開いた節（autoOpened。画面を開いている間だけ覚える）は、変えた数が 0 になっても開いたままにする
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
  // models.* の 9 項目は表（modelsTable）の欄に出し、名前は欄の入力欄の名前と、保存の確かめ・メッセージの見出しに使う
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

/**
 * models の表（config-models.ts）の agent の列の見出し。製品名なので訳さない。ないものは agent の名前をそのまま出す。
 * core の、呼んだ agent を判定できる Adapter の一覧を写すので、そういう Adapter を足したらここにも足す（どの列にも名前があることをテストが確かめる）
 */
const AGENT_LABELS: Record<string, string> = {
  "claude-code": "Claude Code",
  codex: "Codex",
};

/** models の表の上に出す要約（「詳しく」を兼ねる） */
const MODELS_SUMMARY = msg(
  "Plan の段階ごとに使うモデル。agent の列は、その agent が dg next を呼んだときに共通の値の代わりに使い、空なら共通の値に従う",
);

/** models の表の列の見出し */
function modelColumnLabel(column: string): string {
  return column === COMMON_COLUMN ? tr("共通") : (AGENT_LABELS[column] ?? column);
}

/** models の表の欄に出すもの（FieldRow の cell）。placeholder は agent の列の空の欄に出す、従う共通の値 */
interface CellInfo {
  placeholder?: string;
  /** 欄の値が空で、共通の値に従っている（agent の列だけ） */
  inherits: boolean;
}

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
 * 戻すまで気づきにくい（チームの値は全員に効く）。書き先がチームでも自分でも確かめる。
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

/** id を外した写し */
function withoutId(ids: ReadonlySet<string>, id: string): ReadonlySet<string> {
  const next = new Set(ids);
  next.delete(id);
  return next;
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

/** 設定のタブ。チームの値と個人の上書きを 1 つの一覧に出す */
const SETTINGS_TAB = "settings";
/** Workflow のタブ。書き先ではなく、workflow.yaml を読むだけで出す */
const WORKFLOW_TAB = "workflow";
/** 画面のタブ */
type PageTab = typeof SETTINGS_TAB | typeof WORKFLOW_TAB;

/**
 * リモートの欄（git.remote・git.data_remote）の下に出すもの（core の DataRemoteView と同じ形）。url はそのリモートの URL
 * （from_code はデータのリモートが空なので git.remote のリモートを使っている）、none はデータを同期しない、
 * missing はこのクローンにその名前のリモートがない、by_url はデータのリモートに書いた URL を指すリモートがこのクローンにない。
 * unsaved だけは画面のもの：保存する前のデータのリモートの値で、指すリモートは保存してから core が決める
 */
export type RemoteHint = DataRemoteView | { kind: "unsaved" };

/** 保存済みの git.data_remote（欄に出している値）と、core がその値について返した、このクローンで指すもの（config.show の data_remotes） */
export interface SavedDataRemote {
  value: unknown;
  hint: DataRemoteView | null | undefined;
}

/**
 * リモートの欄の値が指すリモート（UI-14）。value は欄に出している値、codeRemote は効いている git.remote の値、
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
  /** 書き先（config-source.ts の FieldSource の layer） */
  layer: ConfigScope;
  key: string;
  value: unknown;
  /** 自分の値を外す（config.unset --local）。value は外した後に効くチームの値 */
  unset?: boolean;
}

/** 書き込み（config-source.ts の FieldWrite）を、保存か確かめの待ちに渡す形にする */
function pendingOf(
  key: string,
  write: Exclude<FieldWrite, { kind: "none" }>,
): Pending & {
  confirm: boolean;
} {
  return write.kind === "unset"
    ? { layer: "local", key, value: write.value, unset: true, confirm: write.confirm }
    : { layer: write.layer, key, value: write.value, confirm: write.confirm };
}

/** 行の下に開いた欄。layer は書き先（local は「自分だけ変える」、team は「チームの値を変える」）、draft は入力中の値 */
interface Opened {
  key: string;
  layer: ConfigScope;
  draft?: unknown;
}

/**
 * 保存の後の通知。1 つの一覧では同じ欄の書き先が上書きの有無で変わるので、書き先（全員に届くチームか、
 * この clone だけの自分の設定か）を文の頭に出す（layer）。text は何をどうしたか
 */
interface Saved {
  layer: ConfigScope;
  text: string;
}

interface FieldMessage {
  /**
   * error は保存できない。reload は保存は通ったが読み直せない（後で読み直せたら消す）。notice は書かなかった理由の知らせ
   * （行で開いた欄の値を書かずに戻した。開いた欄を閉じるか、その項目を保存したら消す）
   */
  kind: "error" | "reload" | "notice";
  text: string;
}

/** 項目の欄の下に出すメッセージ。書けなかったことは error の色で、書かなかった理由の知らせは控えめに出す */
function FieldMessageLine({ message }: { message: FieldMessage }) {
  return message.kind === "notice" ? (
    <p className="config-hint config-notice muted" role="status">
      {message.text}
    </p>
  ) : (
    <p className="config-error error" role="alert">
      {message.text}
    </p>
  );
}

export function ConfigPage() {
  const store = useStore();
  const [view, setView] = useState<ConfigShowView | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [tab, setTab] = useState<PageTab>(SETTINGS_TAB);
  const [query, setQuery] = useState("");
  /** 検索欄の横の絞り込み。検索と重ねて当てる（設定のタブだけ） */
  const [filter, setFilter] = useState<FieldFilter>("all");
  /** 入力中の値（テキスト）。保存か取り消しかタブの切り替えで消す */
  const [drafts, setDrafts] = useState<Values>({});
  /** 確かめを待っている保存 */
  const [pending, setPending] = useState<Pending | null>(null);
  /** 行の下に開いた欄（「自分だけ変える」か「チームの値を変える」）。1 度に 1 つ。保存が通るか、やめるかタブの切り替えで閉じる */
  const [opened, setOpened] = useState<Opened | null>(null);
  /**
   * 「差し込み先を足す」で足した、値のない guide.notes.* の行（notesShown）。その行を保存するか、タブを切り替えると外す
   * （値を入れて保存した行は値があるので出たまま、空にして保存した行は「足す」の候補に戻る）
   */
  const [addedNotes, setAddedNotes] = useState<ReadonlySet<string>>(NO_IDS);
  /** 足した行の欄に、描いた後で移すフォーカスの先（足した項目のキー） */
  const [noteFocus, setNoteFocus] = useState<string | null>(null);
  useEffect(() => {
    if (noteFocus === null) return;
    document.getElementById(inputId(noteFocus))?.focus();
    // oxlint-disable-next-line react/set-state-in-effect
    setNoteFocus(null);
  }, [noteFocus]);
  /** 保存中の項目。項目ごとに持ち、自分の保存が終わったときだけその項目を外す（重なった保存で先の終わりが後の印を消さない） */
  const [saving, setSaving] = useState<ReadonlySet<string>>(() => new Set());
  const [saved, setSaved] = useState<Saved | null>(null);
  const [messages, setMessages] = useState<Record<string, FieldMessage>>({});
  /** 人が開け閉めした節（見た目の状態に残す。sectionOpen） */
  const [storedOpen, setStoredOpen] = useUiState<ConfigSectionsOpen>(CONFIG_SECTIONS_KEY, {});
  const stored: ConfigSectionsOpen =
    typeof storedOpen === "object" && storedOpen !== null ? storedOpen : {};
  /**
   * 検索か絞り込みの間に人が閉じた節と、そのときの検索語と絞り込み（どちらかが変わったら、当たった節をまた全部開く。残さない）
   */
  const [searchClosed, setSearchClosed] = useState<{
    query: string;
    filter: FieldFilter;
    ids: ReadonlySet<string>;
  }>(() => ({ query: "", filter: "all", ids: new Set() }));
  const searching = query.trim() !== "" || (tab === SETTINGS_TAB && filter !== "all");
  const closedInSearch =
    searchClosed.query === query && searchClosed.filter === filter ? searchClosed.ids : NO_IDS;
  /**
   * 変えた項目か上書きがあって既定で開いた節（sectionOpen の autoOpened）。見た目の状態には残さず、画面を開いている間だけ覚える
   * （下の効果で、変えた数が 1 以上になった節を足していく。足すだけで減らさない）
   */
  const [autoOpened, setAutoOpened] = useState<ReadonlySet<string>>(NO_IDS);
  const isOpen = (id: string, changed: number) =>
    sectionOpen(id, changed, stored, searching, closedInSearch, autoOpened);
  /** 人が節の見出しを押したとき。検索か絞り込みの間はその間だけ、ほかは見た目の状態に残す */
  const setOpen = (id: string, open: boolean) => {
    if (searching) {
      const ids = new Set(closedInSearch);
      if (open) ids.delete(id);
      else ids.add(id);
      setSearchClosed({ query, filter, ids });
    } else setStoredOpen({ ...stored, [id]: open });
  };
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

  /** タブを切り替える。入力中の値と確かめの待ちは、欄が見えなくなるので捨てる */
  const switchTab = (next: PageTab) => {
    setTab(next);
    setDrafts({});
    setPending(null);
    setOpened(null);
    setAddedNotes(NO_IDS);
    setMessages({});
    setSaved(null);
    setSearchClosed({ query: "", filter: "all", ids: new Set() });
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
      /** 自分の設定への保存が返した、個人を重ねた値 */
      let merged: ConfigShowView["config"] | null = null;
      try {
        if (p.layer === "team") {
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
            setSaved({
              layer: "team",
              text: tr("{0} を {1} にした", key, valueText(fieldFor(key), valueAt(res.data, key))),
            });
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
        // 開いた欄は開いたまま、チームの値に戻す
        setOpened((o) => (o?.key === key ? { key, layer: o.layer } : o));
        return;
      }
      setMessages((d) => without(d, key));
      // モードとグラフは値から作るので、保存した値で読み直して描き直す（store.reload の後の読み直しを待たない）
      void loadBranching();
      if (warnings.length) store.notify({ kind: "info", text: warnings.join(" / ") });
      try {
        if (p.layer === "local") {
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
        // 開いた欄から書いたら閉じる（自分だけ変えたなら行は上書き中になり、チームの値を変えたなら 2 段目に新しいチームの値が出る）。
        // 自分の設定に書いたときは読み直しの後に閉じ、読み直す前の行（上書きなし）を一瞬出さない
        setOpened((o) => (o?.key === key ? null : o));
        // 足した差し込み先の行は、保存したら足した印を外す（値があれば出たまま、空なら「足す」の候補に戻る）
        setAddedNotes((s) => (s.has(key) ? withoutId(s, key) : s));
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
      // config.branching.set はチームの config.yaml にだけ書く（--local はない）
      setSaved({ layer: "team", text: tr("ブランチ戦略の値を {0} の値にした", result.mode.mode) });
      if (warnings.length) store.notify({ kind: "info", text: warnings.join(" / ") });
      void load().then(() => store.reload());
    },
    [store, load],
  );

  /**
   * 書き込み（何を、どこへ、確かめてからか。決めるのは config-source.ts）を進める。確かめるものは待たせ、ほかはすぐ保存する。
   * 何もしない（欄の値が保存されている値と同じ）なら、入力中の値と待ちを解くだけ
   */
  const apply = useCallback(
    (key: string, write: FieldWrite) => {
      if (write.kind === "none") {
        setDrafts((d) => without(d, key));
        // 確かめを待つ間に保存されている値へ戻したら、待っている古い値を保存させない
        setPending((p) => (p?.key === key ? null : p));
        return;
      }
      const { confirm, ...p } = pendingOf(key, write);
      if (confirm) setPending(p);
      else void save(p);
    },
    [save],
  );

  /** 自分の値を外す（「外す」）。効く値が変わるときは、戻るチームの値を出して確かめる */
  const unsetOwn = useCallback(
    (field: ConfigField) => {
      if (view) apply(field.key, unsetWrite(fieldSource(field, view.team, view.local)));
    },
    [view, apply],
  );

  /** 欄の値を変えたとき。書き先は欄の値の出どころ（上書き中なら自分の設定、ほかはチームの config.yaml） */
  const change = useCallback(
    (field: ConfigField, value: unknown) => {
      if (!view) return;
      const source = fieldSource(field, view.team, view.local);
      apply(field.key, changeWrite(field, source, value, CONFIRM_KEYS.has(field.key)));
    },
    [view, apply],
  );

  /** 書かなかった理由の知らせ（notice）を外す。開いた欄を閉じたか、ほかの欄を開いたとき */
  const dropNotices = useCallback(() => {
    setMessages((m) => {
      const stale = Object.keys(m).filter((k) => m[k]!.kind === "notice");
      return stale.length ? stale.reduce((d, k) => without(d, k), m) : m;
    });
  }, []);

  /**
   * 行の下に開いた欄の値を変えたとき。書き先は開いた欄の layer で、チームの値と比べる（config-source.ts の openedWrite）。
   * 書かない（チームの値のまま・自分だけ変えるで空にして既定に戻す）なら、欄は開いたまま入力中の値をチームの値に戻す。
   * 空にして既定に戻る項目を空にしたときは、黙って戻すと保存が効かなかったように見えるので、理由を欄の下に出す
   */
  const changeOpened = useCallback(
    (field: ConfigField, layer: ConfigScope, value: unknown) => {
      if (!view) return;
      const source = fieldSource(field, view.team, view.local);
      const write = openedWrite(field, source, layer, value, CONFIRM_KEYS.has(field.key));
      if (write.kind === "none") {
        setOpened((o) => (o?.key === field.key ? { key: o.key, layer: o.layer } : o));
        if (write.reason === "clears_to_default")
          setMessages((m) => ({
            ...m,
            [field.key]: {
              kind: "notice",
              text: tr(
                "空にするとチームの値に戻る項目なので、空の自分の値は書かない。欄をチームの値に戻した",
              ),
            },
          }));
      }
      apply(field.key, write);
    },
    [view, apply],
  );

  /** 行の下に欄を開く（同じ欄が開いていれば閉じる）。ほかの行の開いた欄は閉じる */
  const toggleOpened = useCallback(
    (key: string, layer: ConfigScope) => {
      dropNotices();
      setOpened((o) => (o?.key === key && o.layer === layer ? null : { key, layer }));
    },
    [dropNotices],
  );

  const cancel = useCallback(() => {
    if (pending) {
      setDrafts((d) => without(d, pending.key));
      setOpened((o) => (o?.key === pending.key ? { key: o.key, layer: o.layer } : o));
    }
    setPending(null);
  }, [pending]);

  /**
   * 出す項目のまとまりと、詳しい説明にだけ当たった項目（「詳しく」を開いて出す）と、検索に当たった項目（searchHits）。
   * count・changed・own は節の見出しに出す数で、検索と絞り込みの前の項目の数と、そのうち上書きしていなくてチームが既定から変えた項目の数、
   * 自分で上書きしている項目の数（行の左の線と同じ分け方。上書き中の行はチームの値が既定と違っても own にだけ数える）。
   * 節に出す項目は、検索と絞り込みの両方に当たった項目
   */
  const { groups, detailHits, searchHits } = useMemo(() => {
    const detailHits = new Set<string>();
    const searchHits: { field: ConfigField; source: FieldSource }[] = [];
    const fields = view?.fields ?? [];
    const shown = new Set<string>();
    for (const f of fields) {
      const match = fieldMatch(f, query);
      if (match === null) continue;
      if (match === "detail") detailHits.add(f.key);
      const source = fieldSource(f, view!.team, view!.local);
      searchHits.push({ field: f, source });
      if (filterHit(filter, f, source)) shown.add(f.key);
    }
    const branchingKeys = branching?.keys ?? [];
    const groups = [...GROUPS, OTHER_GROUP]
      .map((g) => {
        const all = fields.filter((f) => groupOf(f.key, branchingKeys) === g.id);
        const sources = all.map((f) => fieldSource(f, view!.team, view!.local));
        const countsOf = (keep: (f: ConfigField) => boolean) => {
          const s = sources.filter((_, i) => keep(all[i]!));
          return {
            count: s.length,
            changed: s.filter((x) => x.modified).length,
            own: s.filter((x) => x.layer === "local").length,
          };
        };
        return {
          ...g,
          ...countsOf(() => true),
          // ブランチ戦略の節の「個別に調整」に畳む項目の数（検索と絞り込みの前）
          more: g.id === BRANCHING_GROUP ? countsOf(isBranchingMore) : null,
          fields: all.filter((f) => shown.has(f.key)),
        };
      })
      .filter((g) => g.fields.length > 0);
    return { groups, detailHits, searchHits };
  }, [view, query, filter, branching]);

  /**
   * 検索に当たった項目の絞り込みごとの数。数えるのは行に出る項目だけで、行に出ない差し込み先（「差し込み先を足す」の候補。
   * notesTable の分け方）は数えない（ボタンの数と、押して出る行の数を揃える）
   */
  const fieldHits: Record<FieldFilter, number> = { all: 0, team: 0, own: 0, overridable: 0 };
  for (const { field, source } of searchHits) {
    if (isNoteKey(field.key) && query.trim() === "" && !notesShown(field)) continue;
    for (const k of FIELD_FILTERS) if (filterHit(k, field, source)) fieldHits[k]++;
  }

  /** 振り返りの節に出す観点。既定のままの観点は表示言語の訳にしてから検索する。検索に当たらなければ空 */
  const retro = useMemo(
    () =>
      view
        ? retroMatches(
            shownRetroPerspectives(
              view.team.retro?.perspectives ?? {},
              view.defaults?.retro?.perspectives ?? {},
            ),
            query,
          )
        : [],
    [view, query],
  );
  /** 既定と違う観点。訳す前の書いたままの観点を既定と比べる */
  const retroChanged = useMemo(
    () =>
      retroChanges(view?.team.retro?.perspectives ?? {}, view?.defaults?.retro?.perspectives ?? {}),
    [view],
  );
  const hasRetro = view?.team.retro?.perspectives !== undefined;

  // 変えた項目か上書きのある節を autoOpened に足す。描いた後に足すので、保存で数が 0 になる前に足してある
  useEffect(() => {
    const ids = groups.filter((g) => g.changed + g.own > 0).map((g) => g.id);
    if (hasRetro && Object.keys(retroChanged).length > 0) ids.push(RETRO_GROUP);
    const added = ids.filter((id) => !autoOpened.has(id));
    if (added.length === 0) return;
    // oxlint-disable-next-line react/set-state-in-effect
    setAutoOpened((a) => new Set([...a, ...added]));
  }, [groups, hasRetro, retroChanged, autoOpened]);

  /**
   * チームの軸（書いていなければ undefined）と、その状態（core が判定する）。ラベルの節は、
   * 状態と候補を返さない古い応答では出さない（軸を知らない版）
   */
  const teamAxes = view?.team.labels?.axes;
  const labelAxesState = view?.label_axes_state;
  const hasLabels = labelAxesState !== undefined && view?.label_axis_candidates !== undefined;
  /** ラベルの節に出す軸。候補のままの軸は説明を表示言語の訳にしてから検索する。検索に当たらなければ空 */
  const labelAxes = useMemo(
    () =>
      hasLabels
        ? labelAxisMatches(shownLabelAxes(teamAxes ?? [], view?.label_axis_candidates ?? []), query)
        : [],
    [hasLabels, teamAxes, view, query],
  );
  /**
   * 絞り込みで出す観点と軸。観点はチームだけが持つので、「チームで変えた」には既定と違う観点（retroChanged）を出し、自分の 2 つには出さない。
   * 軸は既定を持たず（書いていないのが既定）チームだけが持つので、「すべて」のときだけ出す
   */
  const shownRetro =
    filter === "all"
      ? retro
      : filter === "team"
        ? retro.filter((m) => Object.hasOwn(retroChanged, m.id))
        : [];
  const shownAxes = filter === "all" ? labelAxes : [];
  /** 絞り込みごとの数。検索に当たったもの（項目・観点・軸）を数える */
  const filterCounts: Record<FieldFilter, number> = {
    ...fieldHits,
    all: fieldHits.all + retro.length + labelAxes.length,
    team: fieldHits.team + retro.filter((m) => Object.hasOwn(retroChanged, m.id)).length,
  };

  return (
    <div className="config-page">
      <h2 className="config-head">{tr("設定")}</h2>
      <div className="config-tabs" role="tablist" aria-label={tr("設定の種類")}>
        <button
          type="button"
          role="tab"
          id="config-tab-settings"
          aria-selected={tab === SETTINGS_TAB}
          aria-controls="config-panel"
          className={`config-tab${tab === SETTINGS_TAB ? " active" : ""}`}
          onClick={() => switchTab(SETTINGS_TAB)}
        >
          {tr("設定")}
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
          {tab === SETTINGS_TAB ? (
            <div className="config-filters" role="group" aria-label={tr("設定を絞り込む")}>
              {FIELD_FILTERS.map((k) => (
                <button
                  key={k}
                  type="button"
                  className={`config-filter${filter === k ? " active" : ""}`}
                  aria-pressed={filter === k}
                  data-filter={k}
                  onClick={() => setFilter(k)}
                >
                  {tr(FILTER_LABELS[k])}
                  <span className="config-filter-count">{view ? filterCounts[k] : ""}</span>
                </button>
              ))}
            </div>
          ) : null}
        </div>
        {/* 範囲の説明は一覧の先頭の 1 行（見出しだけ。押すと説明を開く）にし、スクロールで流す（上に貼り付けたり、
            説明の全文を出したままにしたりすると、狭い左パネルで一覧の見える高さを削るため。書き先は行の 2 段目と保存の確かめ・知らせにも出る） */}
        {tab === WORKFLOW_TAB ? (
          <div className="config-scope config-workflow" role="note">
            <details>
              <summary>
                <strong>{tr("カンバンの流れと権限（読むだけ）")}</strong>
              </summary>
              <p>
                {trNode(
                  "deguboard ブランチの {0} の今効いている値（省いた値は既定）。変えるには、行か節の見出しの吹き出しからエージェントに頼む",
                  <code>workflow.yaml</code>,
                )}
              </p>
            </details>
          </div>
        ) : (
          <div className="config-scope config-team" role="note">
            <details>
              <summary>
                <strong>{tr("チームの設定と自分の上書き")}</strong>
              </summary>
              <p>
                {trNode(
                  "欄は今効いている値。直すと deguboard ブランチの {0} に書き、push すると全員に効く。「自分」の印の項目は、直すと Git に入らない {1} に書く",
                  <code>config.yaml</code>,
                  <code>deguboard-local/config.yaml</code>,
                )}
              </p>
            </details>
          </div>
        )}
        {tab === WORKFLOW_TAB ? (
          <WorkflowPanel workflow={store.workflow} query={query} />
        ) : (
          settingsBody()
        )}
      </div>
    </div>
  );

  /** 設定のタブの中身：保存の知らせ・読み込みの状態・まとまりごとの項目・振り返りとラベルの節 */
  function settingsBody() {
    return (
      <>
        <p className="config-saved muted" role="status" aria-live="polite">
          {saved
            ? saved.layer === "team"
              ? tr("チームに保存した（全員に届く）: {0}", saved.text)
              : tr("自分の設定に保存した（この clone だけ）: {0}", saved.text)
            : null}
        </p>
        {loadError ? <p className="error">{trNode("設定を読めない: {0}", loadError)}</p> : null}
        {!view && !loadError ? <p className="muted">{tr("読み込み中…")}</p> : null}
        {view && groups.length === 0 && shownRetro.length === 0 && shownAxes.length === 0 ? (
          <p className="empty">{tr("該当する設定がない")}</p>
        ) : null}
        {groups.map((g) => {
          const notes = g.fields.filter((f) => isNoteKey(f.key));
          // models.* の段階ごとのモデルは、行が段階・列が共通と agent の 1 つの表にする（config-models.ts）
          const { grid, rest } = modelGrid(g.fields.filter((f) => !isNoteKey(f.key)));
          const open = isOpen(g.id, g.changed + g.own);
          return (
            <ConfigFold
              key={g.id}
              id={g.id}
              label={tr(g.label)}
              count={tr("{0} 項目", g.count)}
              changed={g.changed > 0 ? tr("変更 {0}", g.changed) : null}
              own={g.own > 0 ? tr("自分の値 {0}", g.own) : null}
              // 閉じている間は、節の先頭のモードが見えないので見出しに出す
              mode={
                g.id === BRANCHING_GROUP && !open && branching
                  ? branchingModeName(branching.mode)
                  : null
              }
              open={open}
              onOpen={(next) => setOpen(g.id, next)}
            >
              {/* 読み取ったモードとグラフはチームの値から作る（モードとグラフを作る値はどれもチームだけが持つ） */}
              {g.id === BRANCHING_GROUP ? (
                <>
                  {/* モードを選んで書く欄は図の直下に出す。書き先はチームの config.yaml だけ。項目の保存や確かめの間は触れない */}
                  <BranchingOverview view={branching} error={branchingError}>
                    <BranchingSetForm
                      view={branching}
                      local={view?.local ?? {}}
                      disabled={pending !== null || saving.size > 0}
                      onWritten={branchingWritten}
                    />
                  </BranchingOverview>
                  {rest.filter((f) => !isBranchingMore(f)).map((f) => rowOf(f, "block"))}
                  {g.more ? branchingMore(g.more, rest.filter(isBranchingMore)) : null}
                </>
              ) : (
                rest.map((f) => rowOf(f, "block"))
              )}
              {grid ? modelsTable(grid) : null}
              {notes.length > 0 ? notesTable(notes) : null}
            </ConfigFold>
          );
        })}
        {/* 検索か絞り込みの間は、当たった観点か軸がなければ節ごと出さない */}
        {hasRetro && (shownRetro.length > 0 || !searching) ? (
          <RetroSection
            perspectives={shownRetro}
            query={query}
            count={Object.keys(view?.team.retro?.perspectives ?? {}).length}
            changes={retroChanged}
            open={isOpen(RETRO_GROUP, Object.keys(retroChanged).length)}
            onOpen={(next) => setOpen(RETRO_GROUP, next)}
          />
        ) : null}
        {hasLabels && labelAxesState && (shownAxes.length > 0 || !searching) ? (
          <LabelsSection
            state={labelAxesState}
            axes={shownAxes}
            count={teamAxes?.length ?? 0}
            // 軸は既定を持たない（書いていないのが既定）ので、変えた数は出さず、変えた節として開くこともしない
            open={isOpen(LABELS_GROUP, 0)}
            onOpen={(next) => setOpen(LABELS_GROUP, next)}
          />
        ) : null}
      </>
    );
  }

  /**
   * ブランチ戦略の節の「個別に調整」（git.base_branch のほかの項目。fields は検索と絞り込みに当たった項目）。見出しには畳んだ項目の数と、
   * チームが既定から変えた数・自分で上書きしている数（counts。検索と絞り込みの前）を出す。開け閉めは節と同じ sectionOpen で決め、
   * 変えた数は渡さない（変えた項目があっても既定では閉じ、見出しの数で知らせる）。検索か絞り込みの間は当たった項目があれば開いて出し、
   * なければ出さない。項目の確かめを待つ間・開いた欄・保存中は、その項目の行を隠さないよう開いておく
   */
  function branchingMore(
    counts: { count: number; changed: number; own: number },
    fields: ConfigField[],
  ) {
    if (searching && fields.length === 0) return null;
    const busy = fields.some(
      (f) => pending?.key === f.key || opened?.key === f.key || saving.has(f.key),
    );
    const open = busy || isOpen(BRANCHING_MORE_GROUP, 0);
    return (
      <details
        className="config-fold config-subfold fold"
        data-group={BRANCHING_MORE_GROUP}
        open={open}
        onToggle={(e) => {
          if (e.currentTarget.open !== open) setOpen(BRANCHING_MORE_GROUP, e.currentTarget.open);
        }}
      >
        <summary>
          <h4>{tr("個別に調整")}</h4>
          <span className="config-group-count muted">{tr("{0} 項目", counts.count)}</span>
          {counts.changed > 0 ? (
            <span className="badge config-group-changed">{tr("変更 {0}", counts.changed)}</span>
          ) : null}
          {counts.own > 0 ? (
            <span className="badge config-group-own">{tr("自分の値 {0}", counts.own)}</span>
          ) : null}
        </summary>
        {fields.map((f) => rowOf(f, "block"))}
      </details>
    );
  }

  /**
   * guide.notes.* の表（notes は検索と絞り込みに当たった項目）。行に出すのは notesShown の項目だけで、ほかは表の上の
   * 「差し込み先を足す」の候補にする（どの差し込み先も同じ説明なので、値のない 19 の行で同じ例の文を繰り返さない）。
   * 検索語があるときは当たった項目をすべて行に出す（値のない差し込み先を名前で探して、そのまま書けるように）
   */
  function notesTable(notes: ConfigField[]) {
    const rows = query.trim() !== "" ? notes : notes.filter(notesShown);
    const candidates = notes.filter((f) => !rows.includes(f));
    return (
      <NotesTable
        field={notes[0]!}
        detailOpen={notes.some((f) => detailHits.has(f.key))}
        add={
          candidates.length > 0 ? (
            <NoteAdd
              candidates={candidates}
              disabled={pending !== null}
              onAdd={(key) => {
                setAddedNotes((s) => new Set(s).add(key));
                setNoteFocus(key);
              }}
            />
          ) : null
        }
      >
        {rows.map((f) => rowOf(f, "note"))}
      </NotesTable>
    );
  }

  /**
   * guide.notes.* の行に出すか。効いている値があるか、上書きしているか（自分の空の値で隠れたチームの値を見失わない）、
   * 「足す」で足したか、入力中・確かめ待ち・開いた欄・保存中・項目の下のメッセージがある（出したものを行ごと隠さない）
   */
  function notesShown(f: ConfigField): boolean {
    const source = fieldSource(f, view!.team, view!.local);
    return (
      !isEmptyValue(source.value) ||
      source.layer === "local" ||
      addedNotes.has(f.key) ||
      Object.hasOwn(drafts, f.key) ||
      pending?.key === f.key ||
      opened?.key === f.key ||
      saving.has(f.key) ||
      messages[f.key] !== undefined
    );
  }

  /**
   * 項目の欄の状態と、欄の下に出す確かめ（confirm）と行の下に開いた欄（openedNode）。行（rowOf）と、
   * models の表の欄の下の行（modelsTable。欄の幅は狭いので、確かめと開いた欄は表の行の幅で出す）が使う
   */
  function partsOf(f: ConfigField) {
    // 欄に出す値と書き先は、効いている値の出どころで決まる（config-source.ts）
    const source = fieldSource(f, view!.team, view!.local);
    // 確かめを待つ間は、待っている項目のほかは入力欄も「既定に戻す」も触れない
    // （触れると待ちが移り、元の項目の下書きが確かめの枠なしで残る）
    const locked = saving.has(f.key) || (pending !== null && pending.key !== f.key);
    /** この行の下に開いた欄（開いている間は行の欄・「既定に戻す」・「外す」を触れない） */
    const open = opened?.key === f.key ? opened : null;
    /** 欄を開け閉めするボタンは、確かめを待つ間と保存中は押せない（待ちの欄を閉じると、確かめの枠だけが残る） */
    const toggleLocked = saving.has(f.key) || pending !== null;
    const confirm =
      pending?.key === f.key ? (
        <ConfirmBox
          field={f}
          pending={pending}
          onSave={() => void save(pending)}
          onCancel={cancel}
        />
      ) : null;
    const openedNode = open ? (
      <OpenedField
        layer={open.layer}
        onClose={() => {
          dropNotices();
          setOpened(null);
        }}
        closeDisabled={toggleLocked}
      >
        <FieldInput
          field={f}
          id={`${inputId(f.key)}-${open.layer}`}
          label={
            open.layer === "local"
              ? tr("{0} の自分の値", nameOf(f.key))
              : tr("{0} のチームの値", nameOf(f.key))
          }
          value={source.team}
          draft={open.draft}
          disabled={locked}
          onDraft={(v) => setOpened((o) => (o?.key === f.key ? { ...o, draft: v } : o))}
          onChange={(v) => changeOpened(f, open.layer, v)}
        />
      </OpenedField>
    ) : null;
    return { source, locked, open, toggleLocked, confirm, openedNode };
  }

  /**
   * models の表（config-models.ts の modelGrid。行が段階、列が共通と agent）。欄はほかの行と同じ rowOf で描き、保存・上書き・
   * 既定に戻すも同じ処理を通る。説明は表の上に 1 つの「詳しく」にまとめ（各項目の名前・キー・要約・詳しい説明・空のときの動き）、
   * 検索語があれば開く（表は項目の名前と要約を出さないので、どこに当たっても当たった文はここでしか見えない）。agent の列の空の欄は、従う共通の値（効いている値）をプレースホルダに薄く出す。
   * 欄の下の確かめ・行の下に開いた欄・保存のメッセージは、欄の幅では狭いので、段階の行の下に表の幅の行を足して出す
   */
  function modelsTable(grid: ModelGrid) {
    const fields = [...grid.cells.values()];
    const commonOf = (tier: string) => {
      const common = fieldFor(`models.${tier}`);
      return common ? { field: common, ...fieldSource(common, view!.team, view!.local) } : null;
    };
    return (
      <div className="config-models">
        <details
          className="config-more config-field-more"
          // 表は項目の名前と要約を出さない（見出しは段階と列、要約は表で 1 つ）ので、検索語があるときは当たった文
          // （名前・要約・キー・詳しい説明のどれか）が見えるよう、「詳しく」を開いて項目ごとに出す。表の欄は検索に当たった項目だけ
          open={query.trim() !== "" || fields.some((f) => detailHits.has(f.key))}
        >
          <summary>
            <span className="config-summary muted" title={tr(MODELS_SUMMARY)}>
              {tr(MODELS_SUMMARY)}
            </span>
            <span className="config-more-label">{tr("詳しく")}</span>
          </summary>
          <dl className="config-detail config-models-detail">
            {fields.map((f) => {
              const detail = detailOf(f);
              return (
                <div key={f.key}>
                  <dt>
                    <span className="config-models-name">{nameOf(f.key)}</span>{" "}
                    <code className="config-key">{f.key}</code>
                  </dt>
                  <dd>
                    {summaryOf(f)}
                    {detail !== null ? <p className="config-detail-text">{detail}</p> : null}
                    <FieldHints field={f} current={undefined} />
                  </dd>
                </div>
              );
            })}
          </dl>
        </details>
        <table className="config-models-table">
          <thead>
            <tr>
              <td />
              {grid.columns.map((c) => (
                <th key={c} scope="col" data-column={c}>
                  {modelColumnLabel(c)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {grid.tiers.map((tier) => {
              const cells = grid.columns.map((c) => grid.cells.get(cellKey(tier, c)));
              const below = cells.flatMap((f) => {
                if (f === undefined) return [];
                const { confirm, openedNode } = partsOf(f);
                const message = messages[f.key];
                return confirm || openedNode || message
                  ? [{ f, confirm, openedNode, message }]
                  : [];
              });
              const common = commonOf(tier);
              const commonText = common
                ? isEmptyValue(common.value)
                  ? common.field.empty !== undefined
                    ? configDescription(common.field.empty)
                    : ""
                  : valueText(common.field, common.value)
                : "";
              return [
                <tr key={tier} data-tier={tier}>
                  <th scope="row">{tier}</th>
                  {grid.columns.map((c, i) => {
                    const f = cells[i];
                    if (f === undefined) return <td key={c} className="config-model-none" />;
                    const parts = partsOf(f);
                    const inherits =
                      c !== COMMON_COLUMN && isEmptyValue(drafts[f.key] ?? parts.source.value);
                    return rowOf(
                      f,
                      "cell",
                      c === COMMON_COLUMN
                        ? { inherits: false }
                        : {
                            inherits,
                            placeholder: commonText
                              ? tr("{0}（共通に従う）", commonText)
                              : tr("共通に従う"),
                          },
                      parts,
                    );
                  })}
                </tr>,
                below.length > 0 ? (
                  <tr key={`${tier}-below`} className="config-model-below">
                    <td colSpan={grid.columns.length + 1}>
                      {below.map(({ f, confirm, openedNode, message }) => (
                        <div key={f.key} className="config-model-below-item" data-below={f.key}>
                          <p className="config-model-below-name">{nameOf(f.key)}</p>
                          {openedNode}
                          {confirm}
                          {message ? <FieldMessageLine message={message} /> : null}
                        </div>
                      ))}
                    </td>
                  </tr>
                ) : null,
              ];
            })}
          </tbody>
        </table>
      </div>
    );
  }

  /**
   * 項目の行。block は説明つきの 1 項目、note は guide.notes.* の表の 1 行（説明は表の上に 1 つだけ出す）、
   * cell は models の表の 1 つの欄（説明は表の上に、確かめと開いた欄は表の行の下に modelsTable が出す）
   */
  function rowOf(
    f: ConfigField,
    layout: "block" | "note" | "cell",
    cell?: CellInfo,
    parts = partsOf(f),
  ) {
    const { source, locked, open, toggleLocked, confirm, openedNode } = parts;
    const { value, modified } = source;
    const own = source.layer === "local";
    // データのリモートが空のときに使う git.remote と、保存済みのデータのリモートが指すものは、効いている値のもの。
    // core は、チームの値のもの（team）と個人を重ねた値のもの（config）を返すので、2 つのリモートの項目のどちらかを
    // 上書きしていれば重ねた値のものを、どちらも上書きしていなければチームの値のもの（チームの値の保存ですぐ新しくなる）を使う
    const overridden = (key: string) => Object.hasOwn(view!.local, key);
    const shown = overridden("git.remote") || overridden("git.data_remote") ? "config" : "team";
    const remote = remoteHintOf(
      f.key,
      drafts[f.key] ?? value,
      overridden("git.remote") ? view!.local["git.remote"] : valueAt(view!.team, "git.remote"),
      view!.remotes,
      { value, hint: view!.data_remotes?.[shown] },
    );
    return (
      <FieldRow
        key={f.key}
        field={f}
        layout={layout}
        detailOpen={detailHits.has(f.key)}
        current={drafts[f.key] ?? value}
        remote={remote}
        marked={own ? "own" : modified ? "modified" : null}
        badges={
          // 表の欄は幅が狭いので「変更あり」の札を置かず、ほかの行と同じ左の線と「既定に戻す」で示す
          modified && layout !== "cell" ? (
            <span className="badge config-modified" title={tr("既定は {0}", defaultText(f))}>
              {tr("変更あり")}
            </span>
          ) : null
        }
        busy={saving.has(f.key)}
        message={messages[f.key]}
        confirm={confirm}
        nameAction={
          modified ? (
            // 名前の横の小さなボタン。押したときの動きは既定の値を選んだときと同じ（確かめる項目は確かめる）。
            // 上書き中の行には出さない（欄は自分の値で、チームの値を既定に戻しても効く値は変わらない）
            <button
              type="button"
              className="config-reset"
              onClick={() => change(f, f.default)}
              disabled={locked || open !== null}
              aria-label={tr("既定に戻す")}
              title={tr("既定の {0} に戻す", defaultText(f))}
            >
              ↺
            </button>
          ) : null
        }
        lead={
          own ? (
            <OwnInfo
              field={f}
              source={source}
              disabled={locked || pending?.key === f.key || open !== null}
              editing={open?.layer === "team"}
              editDisabled={toggleLocked}
              onEditTeam={() => toggleOpened(f.key, "team")}
              onUnset={() => unsetOwn(f)}
            />
          ) : f.scope === "local" ? (
            // 上書きできて上書きしていない行だけ。押しても書かず、チームの値を入れた欄を開く
            <button
              type="button"
              className="config-own-action config-own-start"
              aria-expanded={open?.layer === "local"}
              disabled={toggleLocked}
              onClick={() => toggleOpened(f.key, "local")}
              title={tr("この clone だけの値で上書きする（{0}）", "deguboard-local/config.yaml")}
            >
              {tr("自分だけ変える")}
            </button>
          ) : null
        }
        opened={openedNode}
        inherits={cell?.inherits ?? false}
      >
        <FieldInput
          field={f}
          // 表の欄は名前の label を置かないので、欄に項目の名前を付ける
          label={layout === "cell" ? nameOf(f.key) : undefined}
          placeholder={cell?.placeholder}
          value={value}
          draft={drafts[f.key]}
          disabled={locked || open !== null}
          onDraft={(v) => setDrafts((d) => ({ ...d, [f.key]: v }))}
          onChange={(v) => change(f, v)}
        />
      </FieldRow>
    );
  }
}

/**
 * 設定画面の 1 つの節。見出しを押すと開け閉めし、見出しに節の名前・項目の数（count）・チームが既定から変えた数（changed）・
 * 自分で上書きしている数（own。どちらもないときは null）と、ブランチ戦略の節が閉じている間は読み取ったモード（mode）を出す。開いているか（open）は親が決め（sectionOpen）、
 * 人が見出しを押したときだけ onOpen を呼ぶ（親が open を変えて描き直したときにも toggle は起きるが、そのときは
 * 要素の開け閉めが open と同じなので呼ばない。呼ぶと既定で開いた節まで人が開けたものとして残る）
 */
function ConfigFold({
  id,
  label,
  count,
  changed,
  own,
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
  own?: string | null;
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
          {own ? <span className="badge config-group-own">{own}</span> : null}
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
  lead,
  opened,
  remote,
  inherits,
  children,
}: {
  field: ConfigField;
  /**
   * block は名前と欄の 1 行・要約の 1 行（「詳しく」を兼ねる）の 1 項目、note は guide.notes.* の表の 1 行（説明は表の上の NotesTable が出す）、
   * cell は models の表の 1 つの欄（名前は表の見出しが示し、説明は表の上に、欄の下に出すもの（opened・confirm・message）は表の行の下に modelsTable が出す）
   */
  layout: "block" | "note" | "cell";
  /** 表の欄の値が空で、共通の値に従っている（cell だけ。欄を薄く出す） */
  inherits?: boolean;
  /** 検索が畳んだ文（キー・詳しい説明）にだけ当たったので「詳しく」を開いて出す */
  detailOpen: boolean;
  /** 欄に出している値（入力中の値があればそれ）。選択肢の説明と空のときの 1 行はこの値で決める */
  current: unknown;
  /** 左の線で示す。modified はチームが既定から変えた項目、own は自分で上書きしている項目（線の色を分ける） */
  marked: "modified" | "own" | null;
  badges: ReactNode;
  busy: boolean;
  message: FieldMessage | undefined;
  confirm: ReactNode;
  /** 名前の横に置く小さな操作（「既定に戻す」） */
  nameAction: ReactNode;
  /**
   * 2 段目の先頭に出すもの。上書き中の行は OwnInfo、上書きできて上書きしていない行は「自分だけ変える」、
   * ほかは null（2 段目は要約だけ）
   */
  lead: ReactNode;
  /** 行の下に開いた欄（OpenedField。開いていなければ null） */
  opened: ReactNode;
  /** リモートの欄の下に出す、欄の値が指すリモート（remoteHintOf。リモートの欄でなければ null） */
  remote: RemoteHint | null;
  children: ReactNode;
}) {
  const id = inputId(field.key);
  const className = `config-field${layout === "note" ? " config-note" : ""}${marked ? ` ${marked}` : ""}`;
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
      {opened}
      {confirm}
      {message ? <FieldMessageLine message={message} /> : null}
    </>
  );
  // 行からエージェントに頼む（UI-15）。対象は持たず、項目のキーを渡す（候補と依頼文は core の ask が決める）
  const askSpot = {
    targets: [],
    label: tr("設定の項目 {0}", field.key),
    section: ASK_SECTIONS.configRow,
    item: field.key,
  };
  if (layout === "cell")
    return (
      <td
        className={`config-field config-model-cell${marked ? ` ${marked}` : ""}${inherits ? " config-model-inherit" : ""}`}
        data-key={field.key}
      >
        {/* 頼める場所は欄の上の小さな見出し（既定に戻す・札・保存中）。欄ごとにその項目のキーを渡す */}
        <AskSpotBox className="config-field-head config-model-head" {...askSpot}>
          {nameAction}
          {badges}
          {busy ? <span className="muted">{tr("保存中…")}</span> : null}
        </AskSpotBox>
        {control}
        {lead}
      </td>
    );
  if (layout === "note")
    return (
      <tr className={className} data-key={field.key}>
        <AskSpotBox as="th" scope="row" {...askSpot}>
          {name}
        </AskSpotBox>
        <td>
          {control}
          {lead}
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
      {/* 2 段目：上書き中の行は「自分」の印・チームの値・「チームの値を変える」・「外す」を、上書きできる行は「自分だけ変える」を
          先に置き、その後ろに要約を出す */}
      {lead ? (
        <div className="config-field-second">
          {lead}
          <FieldMore field={field} keyText={field.key} current={current} open={detailOpen} />
        </div>
      ) : (
        <FieldMore field={field} keyText={field.key} current={current} open={detailOpen} />
      )}
      {below}
    </div>
  );
}

/**
 * 上書き中の行の 2 段目の先頭：「自分」の印、チームの値、「チームの値を変える」、「外す」。欄は自分の値を出すので、チームの値をここに並べて
 * 両方が見えるようにする（片方を隠すと、保存が効かなかったように見える）。自分の値がチームの値と同じ行は、同じであることと、
 * チームの値が変わっても追わないこと（上書きは値を持ち続ける）を出す。「チームの値を変える」はチームの値を入れた欄を行の下に開き
 * （editing は開いているか）、「外す」は config.unset --local で上書きを外す
 */
function OwnInfo({
  field,
  source,
  disabled,
  editing,
  editDisabled,
  onEditTeam,
  onUnset,
}: {
  field: ConfigField;
  source: FieldSource;
  disabled: boolean;
  editing: boolean;
  editDisabled: boolean;
  onEditTeam(): void;
  onUnset(): void;
}) {
  return (
    <span className="config-own">
      <span
        className="badge config-own-mark"
        title={tr("自分だけの値で上書きしている（{0}）", "deguboard-local/config.yaml")}
      >
        {tr("自分")}
      </span>
      {source.sameAsTeam ? (
        <span className="config-own-same muted">
          {tr("チームの値と同じ。チームの値が変わっても追わない")}
        </span>
      ) : (
        <span className="config-team-value muted">
          {tr("チーム：{0}", valueText(field, source.team))}
        </span>
      )}
      <button
        type="button"
        className="config-own-action config-team-edit"
        aria-expanded={editing}
        disabled={editDisabled}
        onClick={onEditTeam}
        title={tr("チームの値を直す。自分の値は効いたまま残る")}
      >
        {tr("チームの値を変える")}
      </button>
      <button
        type="button"
        className="config-unset"
        disabled={disabled}
        onClick={onUnset}
        aria-label={tr("{0} の自分の値を外す", nameOf(field.key))}
        title={tr("自分の値を外し、チームの {0} を使う", valueText(field, source.team))}
      >
        {tr("外す")}
      </button>
    </span>
  );
}

/**
 * 行の下に開いた欄（「自分だけ変える」か「チームの値を変える」）。欄（children）はチームの値を入れて開き、先頭の 1 行に書き先
 * （layer。local はこの clone だけの自分の設定、team は全員に効くチームの設定）を出す。値を変えて確定する（選ぶ・Enter・
 * 欄を離れる・リストを足す外す）まで書かない。「閉じる」は書かずに閉じる
 */
function OpenedField({
  layer,
  closeDisabled,
  onClose,
  children,
}: {
  layer: ConfigScope;
  closeDisabled: boolean;
  onClose(): void;
  children: ReactNode;
}) {
  return (
    <div
      className={`config-opened config-opened-${layer}`}
      role="group"
      aria-label={layer === "local" ? tr("自分だけ変える") : tr("チームの値を変える")}
    >
      <p className="config-opened-target">
        {layer === "local"
          ? trNode(
              "書き先：自分の設定（{0}）。この clone だけに効く。値を変えると書く",
              <code>deguboard-local/config.yaml</code>,
            )
          : trNode(
              "書き先：チームの設定（{0}）。全員に効く。自分の値は効いたまま残る",
              <code>config.yaml</code>,
            )}
      </p>
      <div className="config-opened-line">
        <div className="config-control">{children}</div>
        <button type="button" className="config-unset" disabled={closeDisabled} onClick={onClose}>
          {tr("閉じる")}
        </button>
      </div>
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
 * guide.notes.* の表。どの行も同じ説明（core の noteField）なので、要約（「詳しく」を兼ねる）を表の上に 1 つだけ出し、
 * 行は差し込む先の名前と入力欄だけにする（キーは名前のツールチップと「詳しく」の guide.notes.*）。field は説明を引く代表の項目。
 * add は説明の下に置く「差し込み先を足す」（候補がなければ null）。行がなければ表を置かない
 */
function NotesTable({
  field,
  detailOpen,
  add,
  children,
}: {
  field: ConfigField;
  detailOpen: boolean;
  add: ReactNode;
  children: ReactNode[];
}) {
  return (
    <div className="config-notes">
      <FieldMore field={field} keyText={`${NOTE_PREFIX}*`} current={undefined} open={detailOpen} />
      {add}
      {children.length > 0 ? (
        <table className="config-notes-table config-notes-fields">
          <tbody>{children}</tbody>
        </table>
      ) : null}
    </div>
  );
}

/**
 * 「差し込み先を足す」。値のない差し込み先（candidates）を選び、「足す」か選択欄での Enter で確定すると onAdd を呼び、親が
 * その行を出して欄にフォーカスを移す。選んだだけ（change）では足さない（VS Code の Webview では閉じた select で矢印キーを押すと
 * change が起き、候補が足されてフォーカスが欄へ飛ぶため。t1402）。書くのは行の欄で値を確定したときで、足しただけでは書かない
 */
function NoteAdd({
  candidates,
  disabled,
  onAdd,
}: {
  candidates: ConfigField[];
  disabled: boolean;
  onAdd(key: string): void;
}) {
  const [choice, setChoice] = useState("");
  // 選んだ候補が足されて候補から消えたら、選択を空に戻す（次に選び直せるように）
  const chosen = candidates.some((f) => f.key === choice) ? choice : "";
  const add = () => {
    if (chosen === "") return;
    setChoice("");
    onAdd(chosen);
  };
  return (
    <div className="config-notes-add">
      <label htmlFor="config-notes-add">{tr("差し込み先を足す")}</label>
      <select
        id="config-notes-add"
        value={chosen}
        disabled={disabled}
        onChange={(e) => setChoice(e.target.value)}
        onKeyDown={(e) => {
          if (e.key !== "Enter" || chosen === "") return;
          e.preventDefault();
          add();
        }}
      >
        <option value="">{tr("選ぶ（{0} 件）", candidates.length)}</option>
        {candidates.map((f) => (
          <option key={f.key} value={f.key}>
            {noteLabel(f.key)}
          </option>
        ))}
      </select>
      <button type="button" disabled={disabled || chosen === ""} onClick={add}>
        {tr("足す")}
      </button>
    </div>
  );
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

/** 振り返りの節に出す観点 1 つ。指標の open は検索に当たったので定義を開いて出す */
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
 * 振り返りの節に出す観点と指標。検索語が空ならすべてを、定義を閉じて出す。検索語があれば、名前・問いに当たった観点は指標をすべて、
 * 指標の ID・数え方・出どころ・測れないもの・評価の基準（画面に出す文）に当たった観点はその指標だけを出し、当たった指標の定義を開く（大文字小文字は区別しない）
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
 * 「振り返り」の節。読むだけで入力欄は置かない（観点と定義は振り返りの dg retro が検査して書く）。
 * 観点はほかの項目と同じ行（名前・ID・札、その下に問いを 1 行の説明として折り返して出す）にし、その下に指標の ID のチップを並べる。
 * 指標の定義・出どころ・測れないもの・評価の基準（ある指標だけ）は、チップを押したときと検索で当たったときだけ出す（RetroMetrics）。
 * changes は既定と違う観点（retroChanges）で、ほかの項目と同じ左の線と「変更あり」の札を付ける
 */
function RetroSection({
  perspectives,
  query,
  count,
  changes,
  open,
  onOpen,
}: {
  perspectives: RetroMatch[];
  /** 検索語。変わったら、押して開いた指標を忘れて検索に当たった指標を開く（RetroMetrics） */
  query: string;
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
            {metrics.length > 0 ? (
              <RetroMetrics perspective={id} metrics={metrics} query={query} />
            ) : null}
          </div>
        );
      })}
    </ConfigFold>
  );
}

/**
 * 観点の指標。ID のチップ（押すと開け閉めするボタン。aria-expanded で開いているかを伝える）を折り返して並べ、
 * 開いた指標だけ、チップの下に定義（数え方の全文）・出どころ・測れないもの・評価の基準（ある指標だけ）を出す。定義の文は dg retro が照らす正本なので訳さない。
 * 開いているかは、利用者が押したチップはその向き、押していないチップは検索に当たったか（RetroMatch の open）で決め、検索語が変わったら押した分を忘れる
 */
function RetroMetrics({
  perspective,
  metrics,
  query,
}: {
  perspective: string;
  metrics: RetroMatch["metrics"];
  query: string;
}) {
  const [pressed, setPressed] = useState<{ query: string; open: Record<string, boolean> }>({
    query,
    open: {},
  });
  // 検索語が変わったら、押して開け閉めした分を捨てて検索に当たった指標を開く（描画の中で前の検索語と比べて直す）
  if (pressed.query !== query) setPressed({ query, open: {} });
  const isOpen = (m: RetroMatch["metrics"][number]) =>
    pressed.query === query && Object.hasOwn(pressed.open, m.id) ? pressed.open[m.id]! : m.open;
  const baseId = useId();
  const detailId = (mid: string) => `${baseId}-${mid}`;
  return (
    <>
      <div className="chip-row config-retro-chips">
        {metrics.map((m) => {
          const open = isOpen(m);
          return (
            <button
              key={m.id}
              type="button"
              className="chip config-retro-chip"
              data-metric={`${perspective}.${m.id}`}
              aria-expanded={open}
              aria-controls={open ? detailId(m.id) : undefined}
              onClick={() =>
                setPressed((p) => ({ query: p.query, open: { ...p.open, [m.id]: !open } }))
              }
            >
              <code>{m.id}</code>
            </button>
          );
        })}
      </div>
      {metrics
        .filter((m) => isOpen(m))
        .map((m) => (
          <div
            key={m.id}
            id={detailId(m.id)}
            className="config-retro-metric"
            data-metric-detail={`${perspective}.${m.id}`}
          >
            <code className="config-key">{m.id}</code>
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
          </div>
        ))}
    </>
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
 * 「ラベル」の節。読むだけで入力欄は置かない（軸は dg label axis が検査して書く）。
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

/** 項目の下に出す失敗の理由と、括弧で包んだ詳細（なければ空） */
function failureText(error: unknown): [string, string] {
  const f = failureOf(error);
  return [f.message, f.detail ? tr("（{0}）", f.detail) : ""];
}

function inputId(key: string): string {
  return `config-${key.replace(/\./g, "-")}`;
}

/**
 * 項目の型に合う入力欄。id と label は行の下に開いた欄（OpenedField）が渡す：行の欄と id が重ならないようにし、
 * 行の名前の label（行の欄を指す）の代わりに欄の名前を付ける
 */
function FieldInput({
  field,
  id = inputId(field.key),
  label,
  placeholder,
  value,
  draft,
  disabled,
  onDraft,
  onChange,
}: {
  field: ConfigField;
  id?: string;
  label?: string | undefined;
  /** 文字の欄のプレースホルダ。渡さなければ例（exampleText。models の表の agent の列は従う共通の値） */
  placeholder?: string | undefined;
  value: unknown;
  draft: unknown;
  disabled: boolean;
  onDraft(value: unknown): void;
  onChange(value: unknown): void;
}) {
  switch (field.type) {
    case "enum":
      return (
        <select
          id={id}
          aria-label={label}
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
            aria-label={label}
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
          aria-label={label}
          type={field.type === "number" ? "number" : "text"}
          className="config-text"
          placeholder={placeholder ?? exampleText(field)}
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

/**
 * 保存の前に出す枠。保存するまで値は config.yaml（書き先が自分なら deguboard-local/config.yaml）に書かない。
 * 確かめる項目（CONFIRM_KEYS）は変わることを添える。上書きを外すときは、どの項目でも戻るチームの値を出す。
 * 同じ欄の書き先が上書きの有無で変わるので、文の頭に書き先（全員に効くか、この clone だけか）を出す
 */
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
  const confirmEffect = CONFIRM_KEYS.get(field.key);
  const effect = tr(confirmEffect ?? "");
  return (
    <div
      className="config-confirm"
      role="alertdialog"
      aria-label={tr("{0} の保存の確認", field.key)}
    >
      <p>
        {pending.layer === "team"
          ? clearsToDefault(field, pending.value)
            ? // 空にすると core が値を消して既定に戻す（config.set の clears_to_default）。空の値でなく戻る既定の値を出す
              trNode(
                "チームの設定に書き、全員に効く。{0} を空にし、既定の {1} に戻す。{2}。保存する？",
                key,
                <code>{defaultText(field)}</code>,
                effect,
              )
            : trNode(
                "チームの設定に書き、全員に効く。{0} を {1} にする。{2}。保存する？",
                key,
                value,
                effect,
              )
          : pending.unset
            ? confirmEffect !== undefined
              ? trNode(
                  "自分の設定に書き、この clone だけに効く。{0} の自分の値を外し、チームの {1} に戻す。{2}。保存する？",
                  key,
                  value,
                  effect,
                )
              : trNode(
                  "自分の設定に書き、この clone だけに効く。{0} の自分の値を外し、チームの {1} に戻す。外す？",
                  key,
                  value,
                )
            : trNode(
                "自分の設定に書き、この clone だけに効く。{0} を {1} にする。{2}。保存する？",
                key,
                value,
                effect,
              )}
      </p>
      <div className="config-confirm-actions">
        <button type="button" className="primary" onClick={onSave}>
          {pending.unset ? tr("外す") : tr("保存する")}
        </button>
        <button type="button" onClick={onCancel}>
          {tr("やめる")}
        </button>
      </div>
    </div>
  );
}
