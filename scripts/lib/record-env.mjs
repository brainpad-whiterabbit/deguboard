// mise run gifs（scripts/record-gifs.mjs）が録画を始める前に決めることを、コマンドもファイルも読まない関数に置く（t1296）。
// - 日本語のフォントの有無：t1281 で日本語のフォントのない機械で録り、日本語が豆腐（□）になった retro.ja.gif を入れてしまったため、
//   fc-list :lang=ja の出力から判定し、ないと分かったら .ja.gif を撮らずに止める
// - 一時リポジトリの dg に渡す環境：エージェントの環境の DEGUBOARD_ACTOR=agent を引き継ぐと、台本が人として流す操作が
//   TRANSITION_REJECTED で拒まれたため、親の DEGUBOARD_ACTOR を外す
// 振る舞いは test/scripts/record-env.test.ts が確かめる。

/** 日本語のフォントを入れる案内（録画を止めるときに出す） */
export const CJK_FONT_HINT =
  "Install a Japanese font, such as Noto Sans CJK JP (apt install fonts-noto-cjk) or Noto Sans JP in ~/.local/share/fonts, then run fc-cache -f";

/**
 * fc-list :lang=ja family の出力から、日本語のフォントの有無を決める。
 * output が null なのは fc-list が動かなかったとき（入っていないなど）で、そのときは分からない（unknown）とする。
 * 空白だけの出力は、日本語を描けるフォントが 1 つもない（missing）
 * @param {string | null} output
 * @returns {"present" | "missing" | "unknown"}
 */
export function judgeCjkFont(output) {
  if (output === null) return "unknown";
  return output.trim() === "" ? "missing" : "present";
}

/**
 * 録る GIF の名前とフォントの判定から、録画を止める理由を返す。止めないときは null。
 * 日本語のフォントがないと分かったときだけ、.ja.gif を録るなら止める（分からないときは止めない）
 * @param {readonly string[]} names
 * @param {"present" | "missing" | "unknown"} font
 * @returns {string | null}
 */
export function cjkFontError(names, font) {
  const ja = names.filter((name) => name.endsWith(".ja.gif"));
  if (font !== "missing" || ja.length === 0) return null;
  return `No Japanese font is installed (fc-list :lang=ja found none), so ${ja.join(", ")} would show boxes instead of Japanese. ${CJK_FONT_HINT}. To record only the English GIFs, pass their names (such as mise run gifs -- import.gif).`;
}

/**
 * 一時リポジトリの git と dg に渡す環境。開発者のグローバル設定（hooksPath・gpgsign など）に影響されないようにし、
 * 親の DEGUBOARD_ACTOR を外す（台本の操作は人として流す。dg の主体は --actor がなければ human）
 * @param {Record<string, string | undefined>} env
 * @returns {Record<string, string | undefined>}
 */
export function recordEnv(env) {
  const { DEGUBOARD_ACTOR: _actor, ...rest } = env;
  return { ...rest, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
}
