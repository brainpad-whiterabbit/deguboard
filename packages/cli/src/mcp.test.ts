import { once } from "node:events";
import { rm } from "node:fs/promises";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  adopt,
  commands,
  commit,
  defineCommand,
  emptyUsage,
  init,
  ok,
  openContext,
  runCommand,
  ticketCreate,
} from "@deguboard/core";
import { openForInit } from "../../core/test/helpers/commands-context.js";
import { cliEnv } from "../../core/test/helpers/env.js";
import { createFixtureFrom, type Fixture } from "../../core/test/helpers/git-fixture.js";
import { toTools } from "./mcp.js";
import { run } from "./program.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((c) => c()));
});

/** init 済みの雛形から写す（init はテストファイルで 1 度だけ） */
async function initializedFixture(): Promise<Fixture> {
  const f = await createFixtureFrom("mcp-init", async (l) => {
    await runCommand(init, await openForInit({ cwd: l.cloneA }), {});
  });
  cleanups.push(f.cleanup);
  return f;
}

/** テスト用に足すコマンド。定義を足すだけでツールが増えることを確かめる */
const echo = defineCommand({
  name: "demo.echo",
  group: "demo",
  summary: "受け取った文字列を返す",
  input: z.object({ text: z.string().describe("返す文字列") }),
  write: false,
  needs: "store",
  run: async (_ctx, input) => ok({ echoed: input.text }),
});

interface RpcResponse {
  id: number;
  result?: any;
  error?: { code: number; message: string };
}

/**
 * dg mcp を標準入出力（改行区切りの JSON-RPC）で動かす。
 * 要求を 1 つずつ送って応答を待ち、最後に標準入力を閉じて終了コードを返す
 */
async function session(
  argv: string[],
  requests: Array<{ method: string; params?: unknown }>,
  env: NodeJS.ProcessEnv = cliEnv(),
) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const err: string[] = [];
  const responses: RpcResponse[] = [];
  let buffer = "";
  let waiting: ((r: RpcResponse) => void) | undefined;
  stdout.on("data", (chunk: Buffer) => {
    buffer += chunk.toString("utf8");
    let nl: number;
    while ((nl = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, nl);
      buffer = buffer.slice(nl + 1);
      const message = JSON.parse(line) as RpcResponse;
      responses.push(message);
      waiting?.(message);
    }
  });
  const exit = run([...argv, "mcp"], {
    env,
    stdio: { stdin, stdout },
    streams: { out: () => {}, err: (t) => err.push(t) },
    commands: [...commands, echo],
  });
  const send = (message: object) => stdin.write(`${JSON.stringify(message)}\n`);
  const request = (id: number, method: string, params?: unknown) =>
    new Promise<RpcResponse>((resolve) => {
      waiting = resolve;
      send({ jsonrpc: "2.0", id, method, params });
    });

  await request(0, "initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "test", version: "0" },
  });
  send({ jsonrpc: "2.0", method: "notifications/initialized" });
  const results: RpcResponse[] = [];
  for (const [i, r] of requests.entries()) results.push(await request(i + 1, r.method, r.params));
  stdin.end();
  return { code: await exit, results, responses, err };
}

/** tools/call の結果から、CLI の --json と同じ形の本文を取り出す */
function body(response: RpcResponse): any {
  return JSON.parse(response.result.content[0].text as string);
}

describe("dg mcp", () => {
  it("ツールの一覧と入力スキーマはコマンド定義から生成し、init は出さず、足したコマンドもそのまま出る", () => {
    const tools = toTools([...commands, echo]);
    const names = tools.map((t) => t.name);
    const expected = commands.filter((c) => c.needs === "store").map((c) => c.name);
    expect(names).toEqual([...expected, "demo.echo"].map((n) => n.replaceAll(".", "_")));
    expect(names).not.toContain("init");
    for (const t of tools) expect(t.name).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);
    expect(tools.find((t) => t.name === "demo_echo")).toMatchObject({
      description: "受け取った文字列を返す",
      inputSchema: {
        type: "object",
        properties: { text: { type: "string", description: "返す文字列" } },
        required: ["text"],
      },
      annotations: { readOnlyHint: true },
    });
    expect(tools.find((t) => t.name === "ticket_create")?.annotations?.readOnlyHint).toBe(false);
    // Git に書かなくても、このマシンのファイルを消すコマンドは読むだけのツールに見せない
    expect(tools.find((t) => t.name === "run_prune-transcripts")?.annotations?.readOnlyHint).toBe(
      false,
    );
    // Project はやめたので、Project のツールも、Project で絞る・指定する入力もない
    expect(names.filter((n) => n.startsWith("project"))).toEqual([]);
    const shipped = toTools([...commands]);
    expect(
      shipped
        .filter((t) => "project" in ((t.inputSchema.properties ?? {}) as object))
        .map((t) => t.name),
    ).toEqual([]);
    expect(JSON.stringify(shipped)).not.toMatch(/\bProjects?\b/);
  });

  it("stdio で起動してツールを呼び、結果は CLI の --json と同じ形で、書き込みの主体は <ユーザ>/agent", async () => {
    const f = await initializedFixture();
    const { code, results, err } = await session(
      ["-C", f.cloneA, "--user", "eiki"],
      [
        { method: "tools/list" },
        {
          method: "tools/call",
          params: {
            name: "ticket_create",
            arguments: { title: "MCP から", approved_by: "human" },
          },
        },
        {
          method: "tools/call",
          params: { name: "ticket_claim", arguments: { ticket: "t1", approved_by: "human" } },
        },
        { method: "tools/call", params: { name: "ticket_show", arguments: { ticket: "t9" } } },
        { method: "tools/call", params: { name: "ticket_create", arguments: {} } },
        { method: "tools/call", params: { name: "demo_echo", arguments: { text: "やあ" } } },
      ],
    );
    expect(err).toEqual([]);
    expect(code).toBe(0);
    const [list, created, claimed, missing, invalid, echoed] = results as [
      RpcResponse,
      RpcResponse,
      RpcResponse,
      RpcResponse,
      RpcResponse,
      RpcResponse,
    ];
    expect(list.result.tools.map((t: { name: string }) => t.name)).toContain("ticket_create");

    const createdBody = body(created);
    expect(Object.keys(createdBody).sort()).toEqual(["data", "ok", "warnings", "write"]);
    expect(createdBody).toMatchObject({
      ok: true,
      data: { id: "t1", created_by: "eiki/agent" },
      write: { committed: true, pushed: true },
    });
    expect(body(claimed).data).toMatchObject({ status: "in_progress", assignee: "eiki/agent" });

    // 失敗は { ok: false, error: { code, message } } で、isError が付く
    expect(missing.result.isError).toBe(true);
    expect(body(missing)).toMatchObject({ ok: false, error: { code: "NOT_FOUND" } });
    expect(body(invalid)).toMatchObject({ ok: false, error: { code: "INVALID_INPUT" } });
    expect(body(echoed)).toEqual({ ok: true, data: { echoed: "やあ" }, warnings: [], write: null });

    // 同じチケットを CLI の --json で読んだ結果と、MCP の結果が一致する
    const out: string[] = [];
    await run(["-C", f.cloneA, "--json", "ticket", "show", "t1"], {
      env: cliEnv(),
      streams: { out: (t) => out.push(t), err: () => {} },
    });
    const viaMcp = await session(
      ["-C", f.cloneA],
      [{ method: "tools/call", params: { name: "ticket_show", arguments: { ticket: "t1" } } }],
    );
    expect(body(viaMcp.results[0]!)).toEqual(JSON.parse(out.join("\n")));
  });

  it.each<{
    how: string;
    /** 要求を渡して、標準入力を終える。started は呼び出しの処理が始まると解決する */
    finish: (stdin: PassThrough, requests: string, started: Promise<void>) => Promise<unknown>;
  }>([
    {
      how: "要求をまとめて受け取った直後に標準入力が終わっても",
      finish: async (stdin, requests) => {
        const ended = once(stdin, "end");
        stdin.end(requests);
        await ended;
      },
    },
    {
      how: "標準入力の読み取りが失敗しても",
      finish: async (stdin, requests, started) => {
        stdin.write(requests);
        await started;
        // events の once は error でも失敗するので使わない
        const closed = new Promise<void>((resolve) => stdin.once("close", resolve));
        stdin.destroy(new Error("読み取りの失敗"));
        await closed;
      },
    },
    {
      how: "標準入力が終わりも失敗も知らせずに閉じても",
      finish: async (stdin, requests, started) => {
        stdin.write(requests);
        await started;
        const closed = once(stdin, "close");
        stdin.destroy();
        await closed;
      },
    },
  ])("$how、処理中の呼び出しの応答をすべて返してから終わる", async ({ finish }) => {
    const f = await initializedFixture();
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    let start!: () => void;
    const started = new Promise<void>((resolve) => (start = resolve));
    const finished: string[] = [];
    // 標準入力が閉じた後まで終わらないコマンド
    const slow = defineCommand({
      name: "demo.slow",
      group: "demo",
      summary: "合図まで待って返す",
      input: z.object({ text: z.string() }),
      write: false,
      needs: "store",
      run: async (_ctx, input) => {
        start();
        await released;
        finished.push(input.text);
        return ok({ echoed: input.text });
      },
    });
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const out: Buffer[] = [];
    stdout.on("data", (chunk: Buffer) => out.push(chunk));
    const responses = () =>
      Buffer.concat(out)
        .toString("utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as RpcResponse);
    const err: string[] = [];
    const exit = run(["-C", f.cloneA, "mcp"], {
      env: cliEnv(),
      stdio: { stdin, stdout },
      streams: { out: () => {}, err: (t) => err.push(t) },
      commands: [...commands, slow],
    });
    const call = (id: number, text: string) => ({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name: "demo_slow", arguments: { text } },
    });
    await finish(
      stdin,
      [
        {
          jsonrpc: "2.0",
          id: 0,
          method: "initialize",
          params: {
            protocolVersion: "2025-06-18",
            capabilities: {},
            clientInfo: { name: "test", version: "0" },
          },
        },
        { jsonrpc: "2.0", method: "notifications/initialized" },
        call(1, "一"),
        call(2, "二"),
      ]
        .map((m) => `${JSON.stringify(m)}\n`)
        .join(""),
      started,
    );
    // 閉じた合図が行き渡っても、呼び出しは終わっておらず、応答も出ていない
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(finished).toEqual([]);
    expect(responses().map((r) => r.id)).toEqual([0]);
    release();
    expect(await exit).toBe(0);
    expect(err).toEqual([]);
    const byId = new Map(responses().map((r) => [r.id, r]));
    expect([...byId.keys()].sort()).toEqual([0, 1, 2]);
    expect(body(byId.get(1)!).data).toEqual({ echoed: "一" });
    expect(body(byId.get(2)!).data).toEqual({ echoed: "二" });
  });

  it("前からある版のクライアントは、名乗った版のまま initialize でつながる。新しい版の server/discover には、initialize に戻れるように「メソッドがない」と答える", async () => {
    const f = await initializedFixture();
    const connect = (protocolVersion: string) => ({
      method: "initialize",
      params: { protocolVersion, capabilities: {}, clientInfo: { name: "test", version: "0" } },
    });
    const versions = ["2024-10-07", "2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"];
    for (const version of versions) {
      const { code, results } = await session(
        ["-C", f.cloneA],
        [
          connect(version),
          { method: "tools/call", params: { name: "demo_echo", arguments: { text: version } } },
        ],
      );
      expect(code, version).toBe(0);
      expect(results[0]!.result, version).toMatchObject({
        protocolVersion: version,
        capabilities: { tools: {} },
        serverInfo: { name: "deguboard" },
      });
      expect(body(results[1]!).data, version).toEqual({ echoed: version });
    }
    const probe = await session(["-C", f.cloneA], [{ method: "server/discover", params: {} }]);
    expect(probe.results[0]!.error?.code).toBe(-32601);
  });

  it("環境変数 DEGUBOARD_USER で主体名を渡すと、whoami の user_source が env になる", async () => {
    const f = await initializedFixture();
    const { code, results, err } = await session(
      ["-C", f.cloneA],
      [{ method: "tools/call", params: { name: "whoami", arguments: {} } }],
      { ...cliEnv(), DEGUBOARD_USER: "eiki" },
    );
    expect(err).toEqual([]);
    expect(code).toBe(0);
    expect(body(results[0]!).data).toMatchObject({
      id: "eiki/agent",
      user: "eiki",
      user_source: "env",
      kind: "agent",
    });
  });

  it("metrics show は CLI の --json と MCP で同じ集計を返し、--help に出る", async () => {
    const f = await initializedFixture();
    const ctx = await openContext({ cwd: f.cloneA });
    await runCommand(ticketCreate, ctx, { title: "集計の対象" });
    await ctx.store.create("run", {
      id: "r20261031-040000-0001",
      ticket: "t1",
      step: "implement",
      agent: "claude-code",
      model: null,
      started_at: "2026-10-31T04:00:00Z",
      finished_at: "2026-10-31T04:01:00Z",
      result: "success",
      error: null,
      retries: 0,
      usage: { ...emptyUsage(), input: 10 },
    });
    // ストアに直に置いた Run を取り込む（dg の外の変更の検査。SY-8）
    await runCommand(adopt, ctx, {});
    await runCommand(commit, ctx, {});

    const out: string[] = [];
    const code = await run(["-C", f.cloneA, "--json", "metrics", "show", "--by", "agent"], {
      env: cliEnv(),
      streams: { out: (t) => out.push(t), err: () => {} },
    });
    expect(code).toBe(0);
    const viaCli = JSON.parse(out.join("\n"));
    expect(viaCli).toMatchObject({
      ok: true,
      data: { by: "agent", total: { runs: 1, input: 10, output: null, missing: { output: 1 } } },
      write: null,
    });
    const viaMcp = await session(
      ["-C", f.cloneA],
      [{ method: "tools/call", params: { name: "metrics_show", arguments: { by: "agent" } } }],
    );
    expect(body(viaMcp.results[0]!)).toEqual(viaCli);

    // step での絞り込みと集計も CLI と MCP で同じ
    const stepOut: string[] = [];
    await run(
      ["-C", f.cloneA, "--json", "metrics", "show", "--step", "implement", "--by", "step"],
      { env: cliEnv(), streams: { out: (t) => stepOut.push(t), err: () => {} } },
    );
    const stepCli = JSON.parse(stepOut.join("\n"));
    expect(stepCli.data).toMatchObject({
      filter: { step: "implement" },
      by: "step",
      groups: [{ key: "implement", runs: 1 }],
    });
    const stepMcp = await session(
      ["-C", f.cloneA],
      [
        {
          method: "tools/call",
          params: { name: "metrics_show", arguments: { step: "implement", by: "step" } },
        },
      ],
    );
    expect(body(stepMcp.results[0]!)).toEqual(stepCli);

    const help: string[] = [];
    await run(["--help"], { env: cliEnv(), streams: { out: (t) => help.push(t), err: () => {} } });
    expect(help.join("\n")).toContain("metrics");
  });

  it("run_start・run_list・run_finish で CLI と同じく Run を記録できる", async () => {
    const f = await initializedFixture();
    await run(["-C", f.cloneA, "ticket", "create", "A"], {
      env: cliEnv(),
      streams: { out: () => {}, err: () => {} },
    });
    const call = (name: string, args: object) => ({
      method: "tools/call",
      params: { name, arguments: args },
    });
    const first = await session(
      ["-C", f.cloneA],
      [
        call("run_start", { ticket: "t1", step: "review", agent: "codex" }),
        call("run_start", { ticket: "t1", step: "review", agent: "codex" }),
      ],
    );
    const started = body(first.results[0]!);
    expect(started).toMatchObject({ ok: true, data: { ticket: "t1", step: "review" } });
    expect(body(first.results[1]!)).toMatchObject({
      ok: false,
      error: { code: "ALREADY_EXISTS" },
    });
    const second = await session(
      ["-C", f.cloneA],
      [
        call("run_list", { running: true }),
        call("run_finish", { run: started.data.id, result: "success" }),
        call("run_list", {}),
      ],
    );
    const [listed, finished, all] = second.results.map(body);
    expect(listed.data.map((r: { id: string }) => r.id)).toEqual([started.data.id]);
    expect(listed.data[0].duration_seconds).toBeNull();
    expect(finished).toMatchObject({ ok: true, data: { result: "success" } });
    expect(all.data).toMatchObject([{ id: started.data.id, running: false }]);
    expect(typeof all.data[0].duration_seconds).toBe("number");

    // チケットと Iteration の絞り込みは CLI と MCP で同じ結果を返す
    const cli = async (argv: string[]) => {
      const out: string[] = [];
      await run(["-C", f.cloneA, "--json", ...argv], {
        env: cliEnv(),
        streams: { out: (t) => out.push(t), err: () => {} },
      });
      return JSON.parse(out.join(""));
    };
    expect((await cli(["run", "list", "--ticket", "t1"])).data).toEqual(all.data);
    expect((await cli(["run", "list", "--iteration", "s9"])).data).toEqual([]);
    const third = await session(
      ["-C", f.cloneA],
      [call("run_list", { ticket: "t1" }), call("run_list", { iteration: "s9" })],
    );
    const [mine, others] = third.results.map(body);
    expect(mine.data).toEqual(all.data);
    expect(others.data).toEqual([]);
  });

  it("flow_next は CLI の dg flow next --json と同じ結果を返し、--no-assign を受け取る。checkpoint で通した関所を、どちらの入口も同じに数える", async () => {
    const f = await initializedFixture();
    const cli = async (argv: string[]) => {
      const out: string[] = [];
      await run(["-C", f.cloneA, "--json", ...argv], {
        env: cliEnv(),
        streams: { out: (t) => out.push(t), err: () => {} },
      });
      return JSON.parse(out.join(""));
    };
    await cli(["iteration", "create", "S1"]);
    await cli(["ticket", "create", "A"]);
    await cli(["ticket", "create", "B"]);
    await cli(["iteration", "add", "s1", "t1"]);
    // 同じ呼び出しを 2 つの入口で比べるので、止まる判定が覚えた前の段階（deguboard-local/flow/）を呼び出しの間で消す
    // （消さなければ、2 回目は同じ段階が続いたとして止まる手になる）
    // 割り当ての候補を持つのはチケットの指定だけなので、Iteration にない t2 を含むチケットの指定で比べる
    const forget = () =>
      rm(path.join(f.cloneA, ".git", "deguboard-local", "flow", "t1-t2.json"), { force: true });
    const viaMcp = async () => {
      await forget();
      const s = await session(
        ["-C", f.cloneA],
        [
          {
            method: "tools/call",
            params: { name: "flow_next", arguments: { targets: ["t1", "t2"] } },
          },
        ],
      );
      await forget();
      return body(s.results[0]!);
    };
    const first = await cli(["flow", "next", "t1", "t2"]);
    expect(first.data.stage).toMatchObject({ name: "assign", rule: 1, tickets: ["t2"] });
    expect(await viaMcp()).toEqual(first);
    expect((await cli(["flow", "next", "t1", "t2", "--no-assign"])).data.stage.name).toBe(
      "inspect",
    );
    // 割り当ての関所を通すと、どちらの入口も点検を返す
    await cli(["checkpoint", "assign", "t1", "t2"]);
    const inspected = await cli(["flow", "next", "t1", "t2"]);
    expect(inspected.data.stage.name).toBe("inspect");
    expect(await viaMcp()).toEqual(inspected);
  });

  it("ask は設定の項目（--key）で CLI の --json と MCP が同じ依頼文を返し、スキーマにない項目はどちらも使い方の誤りになる", async () => {
    const f = await initializedFixture();
    const cli = async (argv: string[]) => {
      const out: string[] = [];
      const code = await run(["-C", f.cloneA, "--json", ...argv], {
        env: cliEnv(),
        streams: { out: (t) => out.push(t), err: () => {} },
      });
      return { code, json: JSON.parse(out.join("")) };
    };
    const field = await cli([
      "ask",
      "--action",
      "config",
      "--key",
      "commit.mode",
      "--format",
      "skill",
    ]);
    expect(field.code).toBe(0);
    expect(field.json.data).toMatchObject({
      action: "config",
      key: "commit.mode",
      text: "/dgconfig commit.mode",
    });
    const perspective = await cli(["ask", "--key", "retro.perspectives.spec", "--format", "skill"]);
    expect(perspective.json.data).toMatchObject({
      action: "retro",
      text: "/dgretro\n観点 spec だけで振り返って",
    });
    const unknown = await cli(["ask", "--action", "config", "--key", "commit.nothing"]);
    expect(unknown.code).toBe(2);
    expect(unknown.json).toMatchObject({ ok: false, error: { code: "INVALID_INPUT" } });

    const call = (args: Record<string, unknown>) => ({
      method: "tools/call",
      params: { name: "ask", arguments: args },
    });
    const viaMcp = await session(
      ["-C", f.cloneA],
      [
        call({ action: "config", key: "commit.mode", format: "skill" }),
        call({ key: "retro.perspectives.spec", format: "skill" }),
        call({ action: "config", key: "commit.nothing" }),
      ],
    );
    expect(body(viaMcp.results[0]!)).toEqual(field.json);
    expect(body(viaMcp.results[1]!)).toEqual(perspective.json);
    expect(body(viaMcp.results[2]!)).toEqual(unknown.json);
  });

  it("next と brief は CLI の --json と MCP で同じ文を返し、役ごとの文に節の本文が入る（t593）", async () => {
    const f = await initializedFixture();
    const cli = async (argv: string[]) => {
      const out: string[] = [];
      await run(["-C", f.cloneA, "--json", ...argv], {
        env: cliEnv(),
        streams: { out: (t) => out.push(t), err: () => {} },
      });
      return JSON.parse(out.join(""));
    };
    await cli(["ticket", "create", "A"]);
    // 役ごとの文。fix は直す指摘を渡す
    const roles = ["implement", "review", "fix"] as const;
    const findings = "1. 直す指摘";
    const cliBriefs: any[] = [];
    for (const role of roles)
      cliBriefs.push(
        await cli([
          "brief",
          "t1",
          "--role",
          role,
          ...(role === "fix" ? ["--findings", findings] : []),
        ]),
      );
    const cliNext = await cli(["next", "t1"]);
    expect(cliNext.data.brief).toBe(cliBriefs[0].data.text);
    const viaMcp = await session(
      ["-C", f.cloneA],
      [
        { method: "tools/call", params: { name: "next", arguments: { ticket: "t1" } } },
        ...roles.map((role) => ({
          method: "tools/call",
          params: {
            name: "brief",
            arguments: { ticket: "t1", role, ...(role === "fix" ? { findings } : {}) },
          },
        })),
      ],
    );
    expect(body(viaMcp.results[0]!)).toEqual(cliNext);
    roles.forEach((role, i) => {
      expect(body(viaMcp.results[i + 1]!), role).toEqual(cliBriefs[i]);
      expect(cliBriefs[i].data.text, role).toContain("--- Steps: ");
    });
  });
});
