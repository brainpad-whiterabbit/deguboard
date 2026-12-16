// 画面の見た目の状態（表や節の開閉・最後に選んだ Iteration）の置き場。データではないので store には入れない。
// Webview では vscode の getState / setState（ビューを閉じて開いても、VS Code を再起動しても残る）、開発用の dg serve では localStorage

/**
 * 推奨の項目の帯（components/setup-checklist.tsx の SetupBand）を出さないと決めたことを残す鍵。Webview の状態はワークスペース（リポジトリ）ごと
 * なので、このリポジトリでだけ出なくなる。store も読み、出さないと決めた間は推奨の項目を確かめない（store.tsx）。
 * チェックリストの「帯をまた出す」（BandRestore）が鍵ごと消して、帯を出す状態に戻す
 */
export const SETUP_BAND_DISMISSED_KEY = "setup.band.dismissed";

/**
 * 導入のチェックリストの「アンインストール」（components/setup-uninstall.tsx）で、画面から dg uninstall を実行したことを残す鍵。
 * 値は UninstallMarker。外すとボードがなくなって画面が必須を満たさないチェックリストに替わるので、その画面が知らせを出せるように、
 * 部品の中ではなくここに持つ。Webview の状態はワークスペースごとで、フォルダごとではないので、実行したフォルダ（cwd）を値に持ち、
 * ほかのフォルダのチェックリストには知らせを出さない。消すのは、知らせを閉じたとき・節を出し直したとき（入れ直した後を含む）・
 * 実行の後もボードが残っていると分かったとき（dg が断った）
 */
export const SETUP_UNINSTALL_KEY = "setup.uninstall";

/** SETUP_UNINSTALL_KEY の値。cwd は dg uninstall を実行したフォルダ（SetupView の cwd） */
export interface UninstallMarker {
  cwd: string | null;
}

/**
 * 設定画面（pages/config.tsx）の節の開け閉めを残す鍵。値は ConfigSectionsOpen。人が見出しを押して開け閉めした節だけを持ち、
 * 持たない節は既定（既定から変えた項目か上書きのある節と「コミットと push」の節を開く。sectionOpen）で出す。
 * 設定画面を開き直しても、VS Code を再起動しても残る。検索している間の開け閉めは残さない
 */
export const CONFIG_SECTIONS_KEY = "config.sections";

/** CONFIG_SECTIONS_KEY の値。節の ID（config.tsx の GROUPS の id と retro・labels、ブランチ戦略の「マージの設定」の branching-more）から、開いているか */
export type ConfigSectionsOpen = Record<string, boolean>;

export interface UiState {
  get<T>(key: string): T | undefined;
  set(key: string, value: unknown): void;
  /** 鍵ごと消す（使わなくなった鍵を残さないため） */
  remove(key: string): void;
}

/** acquireVsCodeApi() の getState / setState の部分。テストと dg serve では別の実装を渡す */
export interface StateBackend {
  getState(): unknown;
  setState(value: unknown): void;
}

export function createUiState(backend: StateBackend): UiState {
  const read = (): Record<string, unknown> => {
    const v = backend.getState();
    return typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {};
  };
  return {
    get<T>(key: string) {
      return read()[key] as T | undefined;
    },
    set(key, value) {
      backend.setState({ ...read(), [key]: value });
    },
    remove(key) {
      const state = read();
      if (!(key in state)) return;
      const { [key]: _removed, ...rest } = state;
      backend.setState(rest);
    },
  };
}

export function memoryBackend(initial: unknown = {}): StateBackend {
  let state = initial;
  return {
    getState: () => state,
    setState: (v) => {
      state = v;
    },
  };
}

/** dg serve 用。localStorage が使えない（プライベートウィンドウなど）ときはメモリだけ */
export function localStorageBackend(key = "deguboard.ui"): StateBackend {
  const memory = memoryBackend();
  return {
    getState() {
      try {
        const raw = window.localStorage.getItem(key);
        return raw ? (JSON.parse(raw) as unknown) : memory.getState();
      } catch {
        return memory.getState();
      }
    },
    setState(v) {
      memory.setState(v);
      try {
        window.localStorage.setItem(key, JSON.stringify(v));
      } catch {
        // 保存できなくても画面は動く
      }
    },
  };
}
