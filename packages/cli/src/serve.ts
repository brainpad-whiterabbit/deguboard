// dg serve / dg open：開発用の HTTP サーバーの起動と、ブラウザで画面を開く（UI-8・ADR-027）。中身は @deguboard/server

import { execFile } from "node:child_process";
import { BlockList, isIP } from "node:net";
import { pickUser } from "@deguboard/core";
import type { startServer as StartServer } from "@deguboard/server";
// サーバーの本体は dg serve を実行するときだけ読む（ほかのコマンド、とくにツールのたびに呼ばれる dg hook の起動を遅くしない。t554）
import { DEFAULT_HOST, DEFAULT_PORT } from "@deguboard/server/defaults";
import type { Command } from "commander";
import { toErrorView } from "./errors.js";
import { printWarnings } from "./hook-print.js";
import { printError, printJsonError, type Streams } from "./output.js";

export interface ServeDeps {
  streams: Streams;
  resolveCwd: (c: string | undefined) => string;
  /** web のビルド結果。既定は呼び出し側（program.ts の webDist）が入れ、なければ API だけ */
  staticDir?: string | undefined;
  /** マージドライバとして登録する、dg を呼ぶ argv の前置 */
  mergeDriver?: readonly string[] | undefined;
  /** DEGUBOARD_USER を読む環境変数。省けば process.env（program.ts の options.env と同じ） */
  env?: NodeJS.ProcessEnv | undefined;
  /** テスト用：ブラウザを開く代わりに呼ぶ */
  openUrl?: ((url: string) => Promise<void>) | undefined;
  /** テスト用：起動後に呼ばれ、戻ったらサーバーを閉じる */
  onListening?: ((url: string) => Promise<void>) | undefined;
  /** テスト用：サーバーの起動の代わりに呼ぶ（外に開く --host を、実際に待ち受けずに確かめる） */
  startServer?: typeof StartServer | undefined;
}

/**
 * 待ち受けるアドレスがこのマシンの中だけに閉じるか。
 * 名前は解決せず、localhost のほかはすべて外とみなす（空文字は Node がすべてのアドレスで待ち受ける）
 */
export function isLoopbackHost(host: string): boolean {
  const family = isIP(host);
  if (family === 0) return host.toLowerCase() === "localhost";
  const loopback = new BlockList();
  loopback.addSubnet("127.0.0.0", 8, "ipv4");
  loopback.addAddress("::1", "ipv6");
  return loopback.check(host, family === 6 ? "ipv6" : "ipv4");
}

/** 認証がなく、config.set で書いた worktree.setup を ticket.claim が実行するので、届く人は任意のコマンドを動かせる（t1501） */
export function serveWarnings(host: string): string[] {
  if (isLoopbackHost(host)) return [];
  return [
    `dg serve is listening on ${JSON.stringify(host)}, which is not a loopback address, and has no authentication: anyone who can reach it can run any command on this machine as you. Stop it unless you trust everyone who can reach this address; without --host it listens only on ${DEFAULT_HOST}`,
  ];
}

/** OS の既定のブラウザで開く。Linux は xdg-open、macOS は open */
export async function openInBrowser(url: string): Promise<void> {
  const cmd = process.platform === "darwin" ? "open" : "xdg-open";
  await new Promise<void>((resolve, reject) => {
    execFile(cmd, [url], (error) =>
      error
        ? reject(new Error(`Cannot open the browser with ${cmd}: ${error.message}`))
        : resolve(),
    );
  });
}

function toPort(raw: string): number {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0 || n > 65535)
    throw new Error("The port must be an integer from 0 to 65535");
  return n;
}

export function addServeCommands(program: Command, deps: ServeDeps): void {
  program
    .command("serve")
    .description(
      `For development: starts the HTTP server that serves the screen and the API (used to check the layout of the left panel and panels, and for screenshots. The screen opens in the VS Code extension). Binds to ${DEFAULT_HOST}:${DEFAULT_PORT} by default. It has no authentication: anyone who can reach the server can run any command on this machine as you. On a shared machine, that includes its other users even at the default address, so do not run it there unless you trust them. Refuses requests from another origin (Origin: null included) and for other host names (accepted: localhost, an IP address, or the --host name; the port is not compared, so forwarded ports work) with 403, and POSTs that are not application/json with 415, each answered by JSON with an error code. The screen can be framed only by pages of the same origin. Choose the layout with ?surface=sidebar (default) or ?surface=panel`,
    )
    .option(
      "--host <host>",
      "Address to bind to. With an address other than loopback, anyone who can reach it can run any command on this machine as you (dg warns at start). A host name given here is also accepted as the Host of requests",
      DEFAULT_HOST,
    )
    .option("--port <port>", "Port. 0 picks a free port", toPort, DEFAULT_PORT)
    .option("--open", "Open the browser after starting")
    .action(async (opts: { host: string; port: number; open?: boolean }) => {
      const global = program.opts<{ json?: boolean; C?: string; user?: string }>();
      try {
        const startServer = deps.startServer ?? (await import("@deguboard/server")).startServer;
        const running = await startServer({
          cwd: deps.resolveCwd(global.C),
          ...pickUser(global.user, (deps.env ?? process.env)["DEGUBOARD_USER"]),
          host: opts.host,
          port: opts.port,
          staticDir: deps.staticDir,
          mergeDriver: deps.mergeDriver,
        });
        const warnings = serveWarnings(running.host);
        if (global.json)
          deps.streams.out(
            JSON.stringify({
              ok: true,
              data: { url: running.url, host: running.host, port: running.port },
              warnings,
              write: null,
            }),
          );
        else {
          deps.streams.out(`deguboard server: ${running.url} (stop with Ctrl+C)`);
          printWarnings(deps.streams, warnings);
        }
        if (opts.open) await (deps.openUrl ?? openInBrowser)(running.url);
        if (deps.onListening) {
          await deps.onListening(running.url);
          await running.close();
          return;
        }
        await new Promise<void>((resolve) => {
          const stop = () => {
            running.close().finally(resolve);
          };
          process.once("SIGINT", stop);
          process.once("SIGTERM", stop);
        });
      } catch (error) {
        const view = toErrorView(error);
        if (global.json) printJsonError(deps.streams, view);
        else printError(deps.streams, view);
        process.exitCode = view.exitCode;
      }
    });

  program
    .command("open")
    .description(
      "For development: opens the screen of the running dg serve in the browser (the screen opens in the VS Code extension)",
    )
    .option("--host <host>", "Server address", DEFAULT_HOST)
    .option("--port <port>", "Server port", toPort, DEFAULT_PORT)
    .action(async (opts: { host: string; port: number }) => {
      const global = program.opts<{ json?: boolean }>();
      const url = `http://${opts.host}:${opts.port}/`;
      try {
        await (deps.openUrl ?? openInBrowser)(url);
        if (global.json)
          deps.streams.out(JSON.stringify({ ok: true, data: { url }, warnings: [], write: null }));
        else deps.streams.out(url);
      } catch (error) {
        const view = toErrorView(error);
        if (global.json) printJsonError(deps.streams, view);
        else printError(deps.streams, view);
        process.exitCode = 1;
      }
    });
}
