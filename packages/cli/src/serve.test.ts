import { createServer } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { Command } from "commander";
import { init, openContext, runCommand } from "@deguboard/core";
import { createFixture, type Fixture } from "../../core/test/helpers/git-fixture.js";
import { addServeCommands, isLoopbackHost, serveWarnings } from "./serve.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((c) => c()));
});

async function fixture(): Promise<Fixture> {
  const f = await createFixture();
  cleanups.push(f.cleanup);
  return f;
}

describe("外に開く dg serve の警告", () => {
  it.each([
    "127.0.0.1",
    "127.0.1.1",
    "::1",
    "0:0:0:0:0:0:0:1",
    "::ffff:127.0.0.1",
    "localhost",
    "LOCALHOST",
  ])("%s はループバックなので警告しない", (host) => {
    expect(isLoopbackHost(host)).toBe(true);
    expect(serveWarnings(host)).toEqual([]);
  });

  it.each([
    "0.0.0.0",
    "::",
    "",
    "192.168.1.10",
    "::ffff:192.168.1.10",
    "my-host",
    "localhost.example.com",
  ])("%j は外に開くので警告する", (host) => {
    expect(isLoopbackHost(host)).toBe(false);
    expect(serveWarnings(host)).toEqual([
      expect.stringContaining("anyone who can reach it can run any command on this machine"),
    ]);
  });

  // 実際には待ち受けない。起動を差し替え、渡した --host から出力までだけを見る
  async function serve(args: string[]): Promise<{ out: string[]; err: string[] }> {
    const out: string[] = [];
    const err: string[] = [];
    const program = new Command("dg").option("--json").exitOverride();
    addServeCommands(program, {
      streams: { out: (t) => out.push(t), err: (t) => err.push(t) },
      resolveCwd: () => ".",
      startServer: async ({ host = "", port = 0 }) => ({
        server: createServer(),
        host,
        port,
        url: `http://${host}:${port}/`,
        close: async () => {},
      }),
      onListening: async () => {},
    });
    await program.parseAsync(args, { from: "user" });
    return { out, err };
  }

  it("外のアドレスなら標準エラーに、--json では warnings に出す", async () => {
    const human = await serve(["serve", "--host", "0.0.0.0"]);
    expect(human.out).toHaveLength(1);
    expect(human.err.join("\n")).toContain(serveWarnings("0.0.0.0")[0]);

    const json = await serve(["--json", "serve", "--host", "0.0.0.0"]);
    const { data, warnings } = JSON.parse(json.out[0]!);
    expect(data).toEqual({ url: "http://0.0.0.0:7474/", host: "0.0.0.0", port: 7474 });
    expect(warnings).toEqual(serveWarnings("0.0.0.0"));
    // ほかのコマンドと同じく字下げを付ける
    expect(json.out).toEqual([JSON.stringify({ ok: true, data, warnings, write: null }, null, 2)]);
    expect(json.err).toEqual([]);
  });

  it("既定のアドレスなら何も出さない", async () => {
    expect((await serve(["serve"])).err).toEqual([]);
    expect(JSON.parse((await serve(["--json", "serve"])).out[0]!).warnings).toEqual([]);
  });

  it("--help は --host に危険を、説明に共有のマシンでの注意を書く", () => {
    const program = new Command("dg");
    addServeCommands(program, { streams: { out: () => {}, err: () => {} }, resolveCwd: () => "." });
    const command = program.commands.find((c) => c.name() === "serve")!;
    expect(command.options.find((o) => o.long === "--host")!.description).toContain(
      "anyone who can reach it can run any command on this machine",
    );
    expect(command.description()).toContain("On a shared machine");
  });
});

describe("dg serve / dg open", () => {
  it("serve と open の --help は開発用と書く（画面は VS Code 拡張で開く。UI-12）", () => {
    const program = new Command("dg");
    addServeCommands(program, { streams: { out: () => {}, err: () => {} }, resolveCwd: () => "." });
    for (const name of ["serve", "open"]) {
      const command = program.commands.find((c) => c.name() === name)!;
      expect(command.helpInformation(), name).toContain("For development");
      expect(command.description(), name).toContain("VS Code extension");
    }
  });

  it("serve は 127.0.0.1 で API を配信し、--open でブラウザを開く", async () => {
    const f = await fixture();
    await runCommand(init, await openContext({ cwd: f.cloneA, initialize: {} }), {});
    const out: string[] = [];
    const opened: string[] = [];
    let seen: unknown;
    const program = new Command("dg").option("--json").exitOverride();
    addServeCommands(program, {
      streams: { out: (t) => out.push(t), err: () => {} },
      resolveCwd: () => f.cloneA,
      openUrl: async (url) => {
        opened.push(url);
      },
      onListening: async (url) => {
        expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/$/);
        seen = await (await fetch(`${url}api/commands`)).json();
      },
    });
    await program.parseAsync(["serve", "--port", "0", "--open"], { from: "user" });
    expect(out[0]).toContain("deguboard server: http://127.0.0.1:");
    expect(opened).toHaveLength(1);
    expect(seen).toMatchObject({ ok: true });
  });

  it.each([{ json: true }, { json: false }])(
    "serve --open でブラウザを開けないとき、結果は 1 つだけで、理由と URL を標準エラーに警告し、サーバーを続ける（json: $json）",
    async ({ json }) => {
      const f = await fixture();
      await runCommand(init, await openContext({ cwd: f.cloneA, initialize: {} }), {});
      const before = process.exitCode;
      const out: string[] = [];
      const err: string[] = [];
      let url = "";
      let seen: unknown;
      const program = new Command("dg").option("--json").exitOverride();
      addServeCommands(program, {
        streams: { out: (t) => out.push(t), err: (t) => err.push(t) },
        resolveCwd: () => f.cloneA,
        openUrl: async () => {
          // 結果は開く前に出ている
          expect(out).toHaveLength(1);
          throw new Error("Cannot open the browser with xdg-open: spawn xdg-open ENOENT\n");
        },
        onListening: async (u) => {
          url = u;
          seen = await (await fetch(`${u}api/commands`)).json();
        },
      });
      try {
        await program.parseAsync([...(json ? ["--json"] : []), "serve", "--port", "0", "--open"], {
          from: "user",
        });
        expect(process.exitCode).toBe(0);
      } finally {
        process.exitCode = before;
      }
      expect(seen).toMatchObject({ ok: true });
      expect(out).toHaveLength(1);
      if (json)
        expect(JSON.parse(out[0]!)).toMatchObject({ ok: true, data: { url }, warnings: [] });
      else expect(out[0]).toContain(url);
      expect(err).toEqual([
        `Warning: The server is running at ${url}, but the browser did not open. Cannot open the browser with xdg-open: spawn xdg-open ENOENT`,
      ]);
    },
  );

  it("serve は差し替えた env の DEGUBOARD_USER を読み、whoami の user_source が env になる", async () => {
    const f = await fixture();
    await runCommand(init, await openContext({ cwd: f.cloneA, initialize: {} }), {});
    let seen: any;
    const program = new Command("dg").option("--json").option("--user <name>").exitOverride();
    addServeCommands(program, {
      streams: { out: () => {}, err: () => {} },
      resolveCwd: () => f.cloneA,
      env: { DEGUBOARD_USER: "eiki" },
      onListening: async (url) => {
        const res = await fetch(`${url}api/commands/whoami`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ input: {} }),
        });
        seen = await res.json();
      },
    });
    await program.parseAsync(["serve", "--port", "0"], { from: "user" });
    expect(seen.data).toMatchObject({ id: "eiki", user: "eiki", user_source: "env" });
  });

  it("open は既定の URL をブラウザで開く", async () => {
    const opened: string[] = [];
    const out: string[] = [];
    const program = new Command("dg").exitOverride();
    addServeCommands(program, {
      streams: { out: (t) => out.push(t), err: () => {} },
      resolveCwd: () => ".",
      openUrl: async (u) => void opened.push(u),
    });
    await program.parseAsync(["open", "--port", "7575"], { from: "user" });
    expect(opened).toEqual(["http://127.0.0.1:7575/"]);
    expect(out).toEqual(["http://127.0.0.1:7575/"]);
    const jsonProgram = new Command("dg").option("--json").exitOverride();
    const jsonOut: string[] = [];
    addServeCommands(jsonProgram, {
      streams: { out: (t) => jsonOut.push(t), err: () => {} },
      resolveCwd: () => ".",
      openUrl: async () => {},
    });
    await jsonProgram.parseAsync(["--json", "open"], { from: "user" });
    const expected = {
      ok: true,
      data: { url: "http://127.0.0.1:7474/" },
      warnings: [],
      write: null,
    };
    expect(jsonOut).toEqual([JSON.stringify(expected, null, 2)]);
  });
});
