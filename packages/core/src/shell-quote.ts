// シェルに渡す 1 行の引数を、囲む必要があるときだけ囲む。使うのは、シェルが動かす行（git が sh で動かすマージドライバなど）と、
// 人やエージェントがそのまま流すコマンドの文（エラー・警告・次の手順・guide の案内、チェックリストの dg init、VS Code 拡張がターミナルに
// 入れる 1 行）を組む所。使い手のファイルは shellQuote の import で引く（並べると古くなるので、ここには挙げない）。
// web は core の実行時のコードを取り込めないので、packages/web/src/components/setup-checklist.tsx の initCommandLine の中に写しを置く。
// 変えるときは写しも直す（ずれは setup-checklist.test.tsx が core の initCommandLine と照らして見る）

/**
 * シェルにそのまま渡せない文字を含む値だけを単一引用符で囲む（' は '\'' でつなぐ。sh・bash・zsh・fish で同じに読める）。
 * 先頭の = も囲む：zsh（macOS の既定）の EQUALS が =cmd をコマンドのパスに展開する。空の値は '' にする
 */
export function shellQuote(value: string): string {
  return /^[\w@%+:,./-][\w@%+=:,./-]*$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
}
