// scripts/reverse-engineering/extract-bun-standalone.ts — Bun 1.5.0 独立可执行文件模块提取器
//
// REA 7.2.0 的 Bun 解析器只认 1.3.3 / 1.3.9 两种布局；官方 claude.exe 2.1.353
// 是 Bun 1.5.0 编译的，布局变了（见 docs/reverse-engineering/bun-standalone-1.5.0.md）。
// 用法：
//   bun scripts/reverse-engineering/extract-bun-standalone.ts --exe temp/claude.exe --out temp/bun-modules

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { zstdDecompressSync } from "node:zlib";

export const BUN_TRAILER = Buffer.from("\n---- Bun! ----\n");
export const RECORD_BYTES = 52;
export const NAME_PREFIX = "B:/~BUN/root/";

export class BunFormatError extends Error {}

export interface Trailer {
  trailerPos: number;
  offsetsStart: number;
  payloadStart: number;
  byteCount: number;
  moduleTableOffset: number;
  moduleTableLength: number;
  entryPointId: number;
  argvOffset: number;
  argvLength: number;
  flags: number;
}

export interface Module {
  index: number;
  name: string;
  relPath: string;
  contentsOffset: number;
  contentsLength: number;
  metaHex: string;
}

export function findTrailerCandidates(data: Buffer): Trailer[] {
  if (data.length < BUN_TRAILER.length + 32) {
    throw new BunFormatError("file is too small to contain a Bun trailer");
  }
  const candidates: Trailer[] = [];
  let searchFrom = data.length - BUN_TRAILER.length;
  while (searchFrom >= 0) {
    const trailerPos = data.lastIndexOf(BUN_TRAILER, searchFrom);
    if (trailerPos < 0) break;
    searchFrom = trailerPos - 1;
    const offsetsStart = trailerPos - 32;
    if (offsetsStart < 0) continue;
    const byteCount = Number(data.readBigUInt64LE(offsetsStart));
    // 1.5.0：byte_count 是从 payload 起点到 offsets 块的长度，不含 32 字节
    // offsets 和 16 字节 sentinel；所有指针都相对 payloadStart。
    const payloadStart = offsetsStart - byteCount;
    if (!Number.isSafeInteger(byteCount) || payloadStart < 0) continue;
    candidates.push({
      trailerPos,
      offsetsStart,
      payloadStart,
      byteCount,
      moduleTableOffset: data.readUInt32LE(offsetsStart + 8),
      moduleTableLength: data.readUInt32LE(offsetsStart + 12),
      entryPointId: data.readUInt32LE(offsetsStart + 16),
      argvOffset: data.readUInt32LE(offsetsStart + 20),
      argvLength: data.readUInt32LE(offsetsStart + 24),
      flags: data.readUInt32LE(offsetsStart + 28),
    });
  }
  if (candidates.length === 0) throw new BunFormatError("Bun sentinel not found");
  return candidates;
}

export function parseModules(data: Buffer, trailer: Trailer): Module[] {
  const base = trailer.payloadStart;
  const length = trailer.moduleTableLength;
  if (length === 0 || length % RECORD_BYTES !== 0) {
    throw new BunFormatError(
      `module table length ${length} is not a positive multiple of ${RECORD_BYTES}`,
    );
  }
  const count = length / RECORD_BYTES;
  if (trailer.entryPointId >= count) {
    throw new BunFormatError(
      `entry_point_id ${trailer.entryPointId} is outside the ${count}-module table`,
    );
  }
  const table = base + trailer.moduleTableOffset;
  if (table + length > data.length) {
    throw new BunFormatError("module table exceeds the file");
  }
  const modules: Module[] = [];
  for (let index = 0; index < count; index++) {
    const recordStart = table + index * RECORD_BYTES;
    const record = data.subarray(recordStart, recordStart + RECORD_BYTES);
    if (record.length < RECORD_BYTES) {
      throw new BunFormatError(`record ${index} is truncated`);
    }
    const nameOffset = record.readUInt32LE(0);
    const nameLength = record.readUInt32LE(4);
    const contentsOffset = record.readUInt32LE(8);
    const contentsLength = record.readUInt32LE(12);
    const nameEnd = base + nameOffset + nameLength;
    if (nameEnd >= data.length || data[nameEnd] !== 0) {
      throw new BunFormatError(`record ${index} name is not NUL terminated`);
    }
    const name = data.subarray(base + nameOffset, nameEnd).toString("utf8");
    if (!name.startsWith(NAME_PREFIX)) {
      throw new BunFormatError(
        `record ${index} name ${JSON.stringify(name.slice(0, 32))} is outside ${NAME_PREFIX}`,
      );
    }
    modules.push({
      index,
      name,
      relPath: name.slice(NAME_PREFIX.length),
      contentsOffset,
      contentsLength,
      metaHex: record.subarray(48, 52).toString("hex"),
    });
  }
  return modules;
}

interface CliOptions {
  exe: string;
  out: string;
  decompress: boolean;
}

function parseArgs(argv: string[]): CliOptions {
  const options: CliOptions = {
    exe: "",
    out: join(process.cwd(), "temp", "bun-modules"),
    decompress: true,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--exe") options.exe = argv[++i] ?? "";
    else if (arg === "--out") options.out = argv[++i] ?? "";
    else if (arg === "--no-decompress") options.decompress = false;
    else if (arg === "--help" || arg === "-h") {
      console.log(
        "usage: bun scripts/reverse-engineering/extract-bun-standalone.ts --exe <bun-1.5.0-exe> [--out temp/bun-modules] [--no-decompress]",
      );
      process.exit(0);
    } else {
      throw new BunFormatError(`unknown argument: ${arg}`);
    }
  }
  if (!options.exe) throw new BunFormatError("--exe is required");
  if (!existsSync(options.exe)) {
    throw new BunFormatError(`exe not found: ${options.exe}`);
  }
  return options;
}

export function safeJoin(root: string, relPath: string): string {
  const target = join(root, relPath);
  const back = relative(root, target);
  if (back.startsWith("..") || back.includes(":")) {
    throw new BunFormatError(`unsafe module path: ${relPath}`);
  }
  return target;
}

function main(): number {
  const options = parseArgs(process.argv.slice(2));
  const data = readFileSync(options.exe);
  // 文件里可能有假 sentinel（字符串常量、AOT 元数据），逐个候选试到能解析出
  // 合法模块表为止。
  let trailer: Trailer | undefined;
  let modules: Module[] | undefined;
  let lastError: unknown;
  for (const candidate of findTrailerCandidates(data)) {
    try {
      modules = parseModules(data, candidate);
      trailer = candidate;
      break;
    } catch (error) {
      lastError = error;
    }
  }
  if (!trailer || !modules) {
    throw lastError instanceof BunFormatError
      ? lastError
      : new BunFormatError("no valid Bun module table found");
  }
  const base = trailer.payloadStart;

  const rawDir = join(options.out, "raw");
  const decodedDir = join(options.out, "decoded");
  if (existsSync(options.out)) rmSync(options.out, { recursive: true, force: true });
  mkdirSync(rawDir, { recursive: true });
  if (options.decompress) mkdirSync(decodedDir, { recursive: true });

  const seen = new Set<string>();
  let decodedOk = 0;
  let decodeFailures = 0;
  const manifestModules: Array<Record<string, unknown>> = [];

  for (const m of modules) {
    if (seen.has(m.relPath)) {
      throw new BunFormatError(`duplicate module path ${m.relPath}`);
    }
    seen.add(m.relPath);
    const start = base + m.contentsOffset;
    const end = start + m.contentsLength;
    if (end > data.length) {
      throw new BunFormatError(`module ${m.relPath} contents exceed the file`);
    }
    const blob = data.subarray(start, end);
    const rawTarget = safeJoin(rawDir, m.relPath);
    mkdirSync(dirname(rawTarget), { recursive: true });
    writeFileSync(rawTarget, blob);

    let decodedPath: string | undefined;
    if (options.decompress && m.relPath.endsWith(".zst") && blob.length > 0) {
      const out = zstdDecompressSync(blob);
      decodedPath = safeJoin(decodedDir, m.relPath.slice(0, -4));
      mkdirSync(dirname(decodedPath), { recursive: true });
      writeFileSync(decodedPath, out);
      decodedOk++;
    } else if (options.decompress && m.relPath.endsWith(".zst") && blob.length === 0) {
      decodeFailures++;
    }

    manifestModules.push({
      index: m.index,
      name: m.name,
      relPath: m.relPath,
      contentsOffset: m.contentsOffset,
      contentsLength: m.contentsLength,
      metaHex: m.metaHex,
      rawPath: rawTarget,
      ...(decodedPath ? { decodedPath } : {}),
    });
  }

  const argvStart = base + trailer.argvOffset;
  const argv = data
    .subarray(argvStart, argvStart + trailer.argvLength)
    .toString("utf8");
  const manifest = {
    tool: "extract-bun-standalone.ts",
    format: "bun-standalone-1.5.0",
    exe: options.exe,
    exeBytes: data.length,
    trailer,
    moduleCount: modules.length,
    decodedZst: decodedOk,
    decodeFailures,
    compileExecArgvPreview: argv.slice(0, 200),
    modules: manifestModules,
  };
  writeFileSync(
    join(options.out, "manifest.json"),
    JSON.stringify(manifest, null, 2),
    "utf8",
  );
  console.log(
    `modules: ${modules.length}  zst decoded: ${decodedOk}  failures: ${decodeFailures}`,
  );
  console.log(`manifest: ${join(options.out, "manifest.json")}`);
  return decodeFailures === 0 ? 0 : 1;
}

if (import.meta.main) {
  try {
    process.exitCode = main();
  } catch (error) {
    console.error(
      `error: ${error instanceof BunFormatError ? error.message : error}`,
    );
    process.exitCode = 1;
  }
}