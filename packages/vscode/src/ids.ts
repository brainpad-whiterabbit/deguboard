// コード中の ID（t12・s3・e2・p7）へのホバーとリンク（UI-12）。VS Code の API に触れない部分で、extension.ts から呼ぶ。
// 存在する ID の索引（ticket.list などの行から作る）とその状態（読み込みの相乗り・読み直し・失敗の記憶）、ホバーの文言、開くルートを決める。
// 文章から ID を拾う規則は core の findIdsInText、種類と開くルートは core の idKindOf・detailRouteOf で決める

import { detailRouteOf, findIdsInText, type FoundId, type IdKind } from "@deguboard/core";
import { t } from "./l10n.js";

/** 種類の表示名（ホバーと「チケットへ移動」で使う）。Iteration・Epic・Plan は用語なので訳さない */
export function kindLabel(kind: IdKind): string {
  return { ticket: t("Ticket"), iteration: "Iteration", epic: "Epic", plan: "Plan" }[kind];
}

/** 索引に載せる項目。ホバーに出す文言の材料だけを持つ */
export interface IdEntry {
  id: string;
  kind: IdKind;
  /** 見出し（チケット・Epic の title、Iteration の name。Plan にはない） */
  title: string;
  status: string;
  /** 補足の行（担当・進捗・チケット数など） */
  details: string[];
}

/** 一覧の行の一部。ticket.list・iteration.list・epic.list・plan.list の応答のうち、索引に使う項目 */
export interface IdSources {
  tickets: { id: string; title: string; status: string; assignee?: string | null }[];
  iterations: { id: string; name: string; status: string; goal?: string | null }[];
  epics: {
    id: string;
    title: string;
    status: string;
    progress?: { total: number; done: number } | undefined;
  }[];
  plans: { id: string; status: string; tickets: string[] }[];
}

/** 存在する ID の索引 */
export type IdIndex = ReadonlyMap<string, IdEntry>;

/** 一覧の行から索引を作る。ここに載った ID だけにホバーとリンクを付ける（存在しない ID には付けない） */
export function buildIdIndex(src: IdSources): IdIndex {
  const index = new Map<string, IdEntry>();
  for (const ticket of src.tickets) {
    index.set(ticket.id, {
      id: ticket.id,
      kind: "ticket",
      title: ticket.title,
      status: ticket.status,
      details: [ticket.assignee ? t("Assignee: {0}", ticket.assignee) : t("Assignee: none")],
    });
  }
  for (const i of src.iterations) {
    index.set(i.id, {
      id: i.id,
      kind: "iteration",
      title: i.name,
      status: i.status,
      details: i.goal ? [t("Goal: {0}", i.goal)] : [],
    });
  }
  for (const e of src.epics) {
    index.set(e.id, {
      id: e.id,
      kind: "epic",
      title: e.title,
      status: e.status,
      details: e.progress ? [t("Progress: {0}/{1}", e.progress.done, e.progress.total)] : [],
    });
  }
  for (const p of src.plans) {
    index.set(p.id, {
      id: p.id,
      kind: "plan",
      title: "",
      status: p.status,
      details: [t("Tickets: {0}", p.tickets.join(" "))],
    });
  }
  return index;
}

/** 読めなかったことを覚えておく時間。ターミナルの dg init などで後からデータができても、これを過ぎれば拾う */
export const ID_INDEX_RETRY_MS = 30_000;

/** 索引を読む関数。読めないとき（データのないリポジトリなど）は undefined を返し、投げない */
export type IdIndexReader = () => Promise<IdIndex | undefined>;

/** フォルダ（key）ごとの索引の状態。extension.ts が、一覧を読む関数を渡して使う */
export interface IdIndexStore {
  /**
   * 索引を返す。まだなければ 1 回だけ読む（読み込み中ならそれを待つだけで、読み直しの印は立てない）。
   * 読めなかったことは retryMs の間覚え、その間は読まずに undefined を返す（データのないリポジトリで要求のたびに dg を呼ばない）。
   * retry（利用者が自分で起動したとき）は、覚えた失敗があっても読み直す
   */
  get(
    key: string,
    read: IdIndexReader,
    options?: { retry?: boolean },
  ): Promise<IdIndex | undefined>;
  /**
   * 索引を作り直す。読み込み中なら重ねて読まず、その読み込みに相乗りする。changed（データの変化からの呼び出し）が
   * 読み込み中に来たら、終わったあとで 1 回だけ読み直す（変化を取りこぼさない）。
   * 読み直しが失敗しても前の索引があれば残し、失敗の時刻は索引がないときだけ覚える
   */
  load(
    key: string,
    read: IdIndexReader,
    options?: { changed?: boolean },
  ): Promise<IdIndex | undefined>;
  /** 覚えた「読めなかった」を忘れ、次の get で読み直させる */
  forgetFailure(key: string): void;
  /**
   * フォルダを外したときに、その状態をすべて捨てる。読み込み中の読み込みも無効にし、終わっても索引を書かせない
   * （書かせると、外したフォルダの索引が戻り、足し直したときに古い索引を使う）。待っていた呼び出しには undefined が返る
   */
  forget(key: string): void;
  /** すべてのフォルダの状態を捨てる（forget と同じく、読み込み中のものも無効にする） */
  clear(): void;
}

/** 索引の状態を作る。now は今の時刻（ミリ秒）で、テストが差し替える */
export function createIdIndexStore(
  options: { now?: () => number; retryMs?: number } = {},
): IdIndexStore {
  const now = options.now ?? Date.now;
  const retryMs = options.retryMs ?? ID_INDEX_RETRY_MS;
  const indexes = new Map<string, IdIndex>();
  const failedAt = new Map<string, number>();
  // 読み込み中の読み込みと、その印。forget・clear で外れた読み込みは、印が自分のものと一致しなくなるので、結果を書かない
  const loading = new Map<string, Promise<IdIndex | undefined>>();
  const tokens = new Map<string, object>();
  const dirty = new Set<string>();

  function load(
    key: string,
    read: IdIndexReader,
    { changed = false }: { changed?: boolean } = {},
  ): Promise<IdIndex | undefined> {
    const running = loading.get(key);
    if (running) {
      if (changed) dirty.add(key);
      return running;
    }
    const token = {};
    tokens.set(key, token);
    const current = (async () => {
      // loading に入れてから読み始める（read がその場で投げても、finally が loading から消せる）
      await Promise.resolve();
      try {
        for (;;) {
          dirty.delete(key);
          const index = await read();
          // 読んでいる間に外された。索引も失敗の時刻も書かない
          if (tokens.get(key) !== token) return undefined;
          if (dirty.has(key)) continue;
          if (index) {
            indexes.set(key, index);
            failedAt.delete(key);
            return index;
          }
          const previous = indexes.get(key);
          if (!previous) failedAt.set(key, now());
          return previous;
        }
      } finally {
        // 外された後に同じ key で始まった次の読み込みを消さない
        if (tokens.get(key) === token) {
          tokens.delete(key);
          loading.delete(key);
        }
      }
    })();
    loading.set(key, current);
    return current;
  }

  return {
    async get(key, read, { retry = false } = {}) {
      if (retry) failedAt.delete(key);
      const index = indexes.get(key);
      if (index) return index;
      const failed = failedAt.get(key);
      if (failed !== undefined && now() - failed < retryMs) return undefined;
      return load(key, read);
    },
    load,
    forgetFailure(key) {
      failedAt.delete(key);
    },
    forget(key) {
      indexes.delete(key);
      failedAt.delete(key);
      loading.delete(key);
      tokens.delete(key);
      dirty.delete(key);
    },
    clear() {
      indexes.clear();
      failedAt.clear();
      loading.clear();
      tokens.clear();
      dirty.clear();
    },
  };
}

/** ホバーに出す Markdown。1 行目に ID・Status と見出し、続けて補足。タイトルは Markdown として解釈させない */
export function hoverMarkdown(entry: IdEntry): string {
  const head = `${t("**{0}** ({1} · {2})", entry.id, kindLabel(entry.kind), entry.status)}${entry.title ? ` ${escapeMarkdown(entry.title)}` : ""}`;
  return [head, ...entry.details.map(escapeMarkdown)].join("\n\n");
}

/** Markdown の記号を文字として出す */
function escapeMarkdown(text: string): string {
  return text.replace(/[\\`*_{}[\]()#+\-.!|<>~]/g, "\\$&");
}

/**
 * リンクを押したときのコマンド（extension.ts が登録する）。command: の query の JSON が配列だと、VS Code は要素をばらして
 * executeCommand(id, ...args) で渡す。ハンドラの引数は (ID, フォルダの URI) の 2 つになる（openIdArgs が配列のままの呼び出しも受ける）
 */
export const OPEN_ID_COMMAND = "deguboard.openId";

/** DocumentLink の target にする command: の URI。引数は [ID, フォルダの URI] の JSON 配列を URI エンコードして渡す（VS Code が配列をばらして渡す） */
export function openIdCommandUri(id: string, folder: string): string {
  return `command:${OPEN_ID_COMMAND}?${encodeURIComponent(JSON.stringify([id, folder]))}`;
}

/** コマンドの引数から ID とフォルダの URI を取る。ばらされた (id, folder) と、配列のままの [id, folder] の両方を受ける。形が違えば undefined */
export function openIdArgs(a0: unknown, a1?: unknown): { id: string; folder?: string } | undefined {
  const [id, folder] = Array.isArray(a0) ? (a0 as unknown[]) : [a0, a1];
  if (typeof id !== "string") return undefined;
  return typeof folder === "string" ? { id, folder } : { id };
}

/**
 * 1 行の中でリンクを付ける ID。索引にある（存在する）もので、詳細のパネルがある種類に絞る。
 * Ctrl/⌘+クリックで開くのは core の detailRouteOf のルート（チケット・Iteration・Epic・Plan の詳細）
 */
export function linksOf(line: string, index: IdIndex): FoundId[] {
  return findIdsInText(line).filter((f) => index.has(f.id) && detailRouteOf(f.id) !== undefined);
}

/**
 * Provider を付ける文書。コミットメッセージの入力欄は scheme が vscode-scm の文書なので、languages だけの selector では漏れる。scheme で指定する。
 * vscode-scm は公開の API には出ていない。VS Code のソースの src/vs/base/common/network.ts が
 * `Schemas.vscodeSourceControl = 'vscode-scm'` を定め、mainThreadSCM.ts が言語 scminput のモデルをこの scheme で作って拡張ホストに同期する。
 * 将来変わりうるので、実機で確かめる。通常のファイルは file、保存前の文書は untitled
 */
export const ID_DOCUMENT_SELECTOR = [
  { scheme: "file" },
  { scheme: "untitled" },
  { scheme: "vscode-scm" },
] as const;
