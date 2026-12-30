import type { FileHandle } from "node:fs/promises";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { writeFileAtomic } from "./atomic.js";

type FsPromises = typeof import("node:fs/promises");
type Step = "write" | "sync" | "close" | "rename" | "unlink";

/** 失敗させる処理。権限に頼ると root で動くテストでは失敗しないので、fs の呼び出しを失敗させる */
const failing = vi.hoisted(() => new Set<string>());

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<FsPromises>();
  const fail = (step: Step) => {
    if (failing.has(step)) throw new Error(`${step} の失敗`);
  };
  const open: FsPromises["open"] = async (...args) => {
    const handle = await actual.open(...args);
    const wrapped: Pick<FileHandle, "writeFile" | "sync" | "close"> = {
      writeFile: async (data, options) => {
        // 容量の不足のように、途中まで書いてから失敗する
        if (failing.has("write")) await handle.writeFile("途中", "utf8");
        fail("write");
        await handle.writeFile(data, options);
      },
      sync: async () => {
        fail("sync");
        await handle.sync();
      },
      close: async () => {
        await handle.close();
        fail("close");
      },
    };
    return wrapped as FileHandle;
  };
  const rename: FsPromises["rename"] = async (...args) => {
    fail("rename");
    await actual.rename(...args);
  };
  const unlink: FsPromises["unlink"] = async (...args) => {
    fail("unlink");
    await actual.unlink(...args);
  };
  return { ...actual, open, rename, unlink };
});

let dir: string;
let file: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "deguboard-atomic-"));
  file = path.join(dir, "t1.md");
  await writeFile(file, "前の中身");
});
afterEach(async () => {
  failing.clear();
  await rm(dir, { recursive: true, force: true });
});

describe("writeFileAtomic", () => {
  it("書けたら中身を置き換え、一時ファイルを残さない", async () => {
    await writeFileAtomic(file, "新しい中身");
    expect(await readFile(file, "utf8")).toBe("新しい中身");
    expect(await readdir(dir)).toEqual(["t1.md"]);
  });

  it.each<Step>(["write", "sync", "close", "rename"])(
    "%s が失敗したら、一時ファイルを残さず、前の中身を保ち、その失敗を投げる",
    async (step) => {
      failing.add(step);
      await expect(writeFileAtomic(file, "新しい中身")).rejects.toThrow(`${step} の失敗`);
      expect(await readdir(dir)).toEqual(["t1.md"]);
      expect(await readFile(file, "utf8")).toBe("前の中身");
    },
  );

  it("書き込みの後の close と一時ファイルの削除も失敗したときは、元の書き込みの失敗を投げる", async () => {
    for (const step of ["write", "close", "unlink"]) failing.add(step);
    await expect(writeFileAtomic(file, "新しい中身")).rejects.toThrow("write の失敗");
    expect(await readFile(file, "utf8")).toBe("前の中身");
  });
});
