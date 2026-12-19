import { describe, expect, it } from "bun:test";
import {
  BUN_TRAILER,
  BunFormatError,
  NAME_PREFIX,
  RECORD_BYTES,
  findTrailerCandidates,
  parseModules,
  safeJoin,
} from "./extract-bun-standalone";

interface SyntheticModule {
  name: string;
  contents: Buffer;
}

/** 按 Bun 1.5.0 布局拼一个最小独立二进制（payload 从 32 字节处开始）。 */
function buildStandalone(mods: SyntheticModule[], extraPayload?: Buffer): Buffer {
  const payloadStart = 32;
  const body = Buffer.concat(mods.map((m) => m.contents));
  const nameBlobs = mods.map((m) => {
    const n = Buffer.from(m.name, "utf8");
    return Buffer.concat([n, Buffer.from([0])]);
  });
  const namesStart = body.length;
  const names = Buffer.concat(nameBlobs);
  const tableStart = namesStart + names.length;
  const table = Buffer.alloc(RECORD_BYTES * mods.length);
  let nameOffset = namesStart;
  let contentsOffset = 0;
  for (let i = 0; i < mods.length; i++) {
    const rec = i * RECORD_BYTES;
    table.writeUInt32LE(nameOffset, rec + 0);
    table.writeUInt32LE(nameBlobs[i].length - 1, rec + 4); // 不含 NUL
    table.writeUInt32LE(contentsOffset, rec + 8);
    table.writeUInt32LE(mods[i].contents.length, rec + 12);
    // meta 4 字节按 exe 里的原样字节写（00 05 00 01），不是 u32 值
    table.set([0x00, 0x05, 0x00, 0x01], rec + 48);
    nameOffset += nameBlobs[i].length;
    contentsOffset += mods[i].contents.length;
  }
  const argv = Buffer.from("--no-warnings");
  const argvStart = tableStart + table.length;
  const payload = Buffer.concat([
    body,
    names,
    table,
    argv,
    ...(extraPayload ? [extraPayload] : []),
  ]);
  const offsetsStart = payloadStart + payload.length;
  const offsets = Buffer.alloc(32);
  offsets.writeBigUInt64LE(BigInt(payload.length), 0);
  offsets.writeUInt32LE(tableStart, 8);
  offsets.writeUInt32LE(table.length, 12);
  offsets.writeUInt32LE(0, 16);
  offsets.writeUInt32LE(argvStart, 20);
  offsets.writeUInt32LE(argv.length, 24);
  offsets.writeUInt32LE(0x417f, 28);
  const prefix = Buffer.alloc(payloadStart, 0xaa);
  return Buffer.concat([prefix, payload, offsets, BUN_TRAILER]);
}

describe("Bun 1.5.0 模块表解析", () => {
  it("解析出模块名、内容偏移与 trailer 字段", () => {
    const data = buildStandalone([
      { name: `${NAME_PREFIX}cli`, contents: Buffer.from("entry") },
      { name: `${NAME_PREFIX}docs/README.md.zst`, contents: Buffer.from("doc") },
    ]);
    const candidates = findTrailerCandidates(data);
    expect(candidates).toHaveLength(1);
    const trailer = candidates[0]!;
    expect(trailer.payloadStart).toBe(32);
    expect(trailer.argvLength).toBe("--no-warnings".length);
    expect(trailer.flags).toBe(0x417f);
    expect(trailer.entryPointId).toBe(0);

    const mods = parseModules(data, trailer);
    expect(mods.map((m) => m.relPath)).toEqual(["cli", "docs/README.md.zst"]);
    expect(mods[0]!.contentsLength).toBe(5);
    expect(mods[1]!.contentsLength).toBe(3);
    expect(mods[0]!.metaHex).toBe("00050001");
    // 指针相对 payloadStart，不是文件绝对偏移
    const content = data.subarray(
      trailer.payloadStart + mods[0]!.contentsOffset,
      trailer.payloadStart + mods[0]!.contentsOffset + 5,
    );
    expect(content.toString()).toBe("entry");
  });

  it("跳过 payload 里的假 sentinel，选真正能解析的 trailer", () => {
    const fake = Buffer.from(`decoy ${BUN_TRAILER.toString()} inside payload`);
    const data = buildStandalone(
      [{ name: `${NAME_PREFIX}cli`, contents: Buffer.from("entry") }],
      fake,
    );
    const candidates = findTrailerCandidates(data);
    expect(candidates.length).toBeGreaterThanOrEqual(2);
    // 按从后往前的顺序，第一候选（文件尾真 trailer）即可解析
    expect(parseModules(data, candidates[0]!).map((m) => m.relPath)).toEqual(["cli"]);
  });

  it("表长不是 52 的倍数时报错", () => {
    const data = buildStandalone([{ name: `${NAME_PREFIX}cli`, contents: Buffer.from("x") }]);
    const trailer = findTrailerCandidates(data)[0]!;
    expect(() => parseModules(data, { ...trailer, moduleTableLength: 53 })).toThrow(
      BunFormatError,
    );
  });

  it("entry_point_id 越界时报错", () => {
    const data = buildStandalone([{ name: `${NAME_PREFIX}cli`, contents: Buffer.from("x") }]);
    const trailer = findTrailerCandidates(data)[0]!;
    expect(() => parseModules(data, { ...trailer, entryPointId: 1 })).toThrow(
      /entry_point_id/,
    );
  });

  it("名字缺少 NUL 终止符时报错", () => {
    const data = buildStandalone([{ name: `${NAME_PREFIX}cli`, contents: Buffer.from("x") }]);
    const trailer = findTrailerCandidates(data)[0]!;
    const table = trailer.payloadStart + trailer.moduleTableOffset;
    const nameOffset = data.readUInt32LE(table);
    const nameLength = data.readUInt32LE(table + 4);
    // 把 nameEnd 处的 NUL 改成非零
    data[trailer.payloadStart + nameOffset + nameLength] = 0x41;
    expect(() => parseModules(data, trailer)).toThrow(/NUL/);
  });

  it("名字不在 B:/~BUN/root/ 前缀下时报错", () => {
    const data = buildStandalone([{ name: "C:/outside/x.txt", contents: Buffer.from("x") }]);
    const trailer = findTrailerCandidates(data)[0]!;
    expect(() => parseModules(data, trailer)).toThrow(/outside/);
  });

  it("safeJoin 拒绝逃出输出目录的相对路径", () => {
    expect(() => safeJoin("out", "../../evil.txt")).toThrow(BunFormatError);
    expect(safeJoin("out", "sub/file.txt").replace(/\\/g, "/")).toBe("out/sub/file.txt");
  });
});