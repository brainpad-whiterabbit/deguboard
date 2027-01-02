// 文書の文中のコードとコードブロックから dg の例を取り出し、コマンド・下位コマンド・オプションの名前が実在するかを照らす（t1618）。
// git もファイルも読まない。読んで結果を写すのは scripts/check-doc-commands.mjs、振る舞いは test/scripts/doc-commands.test.ts が確かめる。
//
// 見るのは名前だけで、値・位置引数の数・省略できるかは見ない（位置引数で場面を選ぶ形も、値なので見ない）。
// 読めない所は次のように扱う。
//   <id>・…・{{…}}・$VAR    何が入るかわからない。コマンドの名前の位置にあれば、その例の残りは見ない
//   a|b・a/b                 どれも実在すること。続くオプションは、どれかにあればよい
//   |・&&・;・# ・>・( など  その例の終わり（後ろに dg があれば、別の例として見る）
// ```markdown のブロックは文書の例なので、ブロックの全部ではなく、その中の文中のコードとコードブロックを見る。
// なくなったコマンドを説明する所は、RETIRED_MARK を、その行の中か、かたまり（表・段落・コードブロック）のすぐ上の行に書いて外す

/** なくなったコマンドを説明する記述を、検査から外す印 */
export const RETIRED_MARK = "<!-- dg-commands: retired -->";

/** commander の木を、照らすのに要る名前だけの木にする。ヘルプに出さないオプション（やめた入力）は、もうないものとして入れない */
export function commandSpec(command, inherited = new Map()) {
  const options = new Map(inherited);
  for (const option of command.createHelp().visibleOptions(command)) {
    const takesValue = Boolean(option.required || option.optional);
    for (const flag of [option.short, option.long]) if (flag) options.set(flag, takesValue);
  }
  const subcommands = new Map();
  for (const sub of command.commands) {
    const spec = commandSpec(sub, options);
    for (const name of [sub.name(), ...sub.aliases()]) subcommands.set(name, spec);
  }
  return { options, subcommands, takesArguments: command.registeredArguments.length > 0 };
}

/** 文書 1 本の dg の例を照らす。examples は見た例の数、findings は実在しない名前と行 */
export function checkDocCommands(text, root) {
  const findings = [];
  let examples = 0;
  for (const code of codeOf(text)) {
    for (const start of code.text.matchAll(/(?<![\w./@-])dg(?=\s)/g)) {
      if (code.fenced && inComment(code.text, start.index)) continue;
      examples++;
      const quote = /["']/.exec(code.text[start.index - 1] ?? "")?.[0];
      const words = wordsFrom(code.text, start.index + "dg".length, quote);
      for (const { index, message } of checkWords(words, root)) {
        const line = code.line + code.text.slice(0, index).split("\n").length - 1;
        findings.push({ line, message });
      }
    }
  }
  return { examples, findings };
}

/** 文中のコード（1 行ずつ）とコードブロック（1 つずつ）を、始まる行とともに返す。RETIRED_MARK で外した所は返さない */
function codeOf(text) {
  const found = [];
  let fence = null;
  // 印だけの行の後ろは、かたまりが始まるまで（waiting）と、そのかたまりが空行で終わるまで（skipping）外す
  let retired = "none";
  const closeFence = () => {
    const { lines, line: first, markdown } = fence;
    if (fence.retired) {
      // 印で外したブロック
    } else if (markdown) {
      for (const c of codeOf(lines.join("\n"))) found.push({ ...c, line: first + c.line - 1 });
    } else found.push({ text: lines.join("\n"), line: first, fenced: true });
    fence = null;
  };
  for (const [i, line] of text.split("\n").entries()) {
    if (fence) {
      const quote = fence.quote.exec(line)?.[0];
      if (quote !== undefined) {
        const body = line.slice(quote.length);
        if (fence.end.test(body)) closeFence();
        else fence.lines.push(body);
        continue;
      }
      // 引用が終わればブロックも終わる。この行はブロックの外の行として、下で見る
      closeFence();
    }
    const opening = /^(\s*(?:>\s*|[-*]\s+|\d+\.\s+)*)(`{3,}|~{3,})\s*([^`\s]*)[^`]*$/.exec(line);
    if (line.trim() === RETIRED_MARK) {
      retired = "waiting";
      continue;
    }
    if (line.trim() === "") {
      if (retired === "skipping") retired = "none";
      continue;
    }
    if (retired === "waiting") retired = "skipping";
    if (opening) {
      const [, prefix, mark, lang] = opening;
      fence = {
        // 引用の中で開いたブロックの行に付く > （引用の外なら空に当たる）
        quote: new RegExp(`^(?:\\s*>){${prefix.split(">").length - 1}}`),
        end: new RegExp(`^\\s*${mark[0]}{${mark.length},}\\s*$`),
        markdown: /^(?:markdown|md)$/.test(lang),
        line: i + 2,
        lines: [],
        retired: retired === "skipping",
      };
      // コードブロックは 1 つのかたまりなので、閉じたあとの行には印を及ぼさない
      retired = "none";
      continue;
    }
    if (retired === "skipping" || line.includes(RETIRED_MARK)) continue;
    for (const m of line.matchAll(/(?<!`)(`+)(?!`)(.+?)(?<!`)\1(?!`)/g)) {
      found.push({ text: m[2], line: i + 1, fenced: false });
    }
  }
  // 閉じ忘れたブロックは、文書の終わりまでをブロックとして見る
  if (fence) closeFence();
  return found;
}

/** コードブロックの中の位置が、# のコメントの中か */
function inComment(text, index) {
  const line = text.slice(text.lastIndexOf("\n", index - 1) + 1, index);
  return /(?:^|\s)#/.test(line.replace(/"[^"]*"|'[^']*'/g, ""));
}

/** index からコマンドの終わりまでを、空白で切った語にする。quote は dg の前の引用符（閉じる所で終わる） */
function wordsFrom(text, index, quote) {
  const words = [];
  let i = index;
  while (i < text.length) {
    const gap = /^(?:[ \t]|\\\n)+/.exec(text.slice(i));
    if (gap) {
      i += gap[0].length;
      continue;
    }
    if (/^(?:[\n|;&()#\\]|\d?>)/.test(text.slice(i)) || text[i] === quote) break;
    const start = i;
    while (i < text.length && !/[\s;&)]/.test(text[i]) && text[i] !== quote) {
      const whole = /^(?:"[^"]*"|'[^']*'|<[^<>\n]+>|\{\{.*?\}\}|\$\([^)]*\))/.exec(text.slice(i));
      i += whole ? whole[0].length : 1;
    }
    words.push({ text: text.slice(start, i), index: start });
  }
  return words;
}

function checkWords(words, root) {
  const findings = [];
  let specs = [root];
  let path = "dg";
  let inArguments = false;
  for (let i = 0; i < words.length; i++) {
    const { index } = words[i];
    const word = words[i].text.replace(/^[[(]+/, "").replace(/[\]),.:]+$/, "");
    if (word.startsWith("-")) {
      const next = words[i + 1]?.text;
      let takesValue = false;
      for (const flag of word.replace(/=.*$/s, "").split(/[|/]/)) {
        if (!/^--?[A-Za-z][\w-]*$/.test(flag)) continue;
        const spec = specs.find((s) => s.options.has(flag));
        if (spec) takesValue ||= spec.options.get(flag);
        else {
          findings.push({ index, message: `${path} に ${flag} がない` });
          // 値を取ったかわからないので、次の語は下位コマンドでなければ値とみなし、二重に責めない
          takesValue ||= !specs.some((s) => s.subcommands.has(next));
        }
      }
      if (takesValue && !word.includes("=") && next !== undefined && !/^\[?-/.test(next)) i++;
      continue;
    }
    if (inArguments || word === "") continue;
    const names = word.split(/[|/]/);
    const found = names.map((n) => specs.map((s) => s.subcommands.get(n)).find(Boolean));
    if (found.every(Boolean)) {
      specs = found;
      path += ` ${word}`;
    } else if (specs.some((s) => s.takesArguments)) {
      inArguments = true;
    } else if (word === "help" && specs.some((s) => s.subcommands.size > 0)) {
      continue; // dg help ticket は、help の後ろを同じ群の名前として見る
    } else {
      // 名前の形をしていない語（<id>・… など）は何を指すかわからないので、責めずにやめる
      const missing = names.filter((n, k) => !found[k] && /^[A-Za-z][\w-]*$/.test(n));
      for (const name of missing) findings.push({ index, message: `${path} に ${name} がない` });
      break;
    }
  }
  return findings;
}
