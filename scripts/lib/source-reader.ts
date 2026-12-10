/**
 * 单份原文读取助手：
 * 优先按 `拆文库/<书名>/source_meta.json` 直接读取 `inbox/` 中的原始 .txt / .epub，
 * 仅在独立单书（无 inbox 原文件）时回退读取 `拆文库/<书名>/原文/原文.txt`，避免重复拷贝数 GB 原文。
 */
import fs from "node:fs";
import path from "node:path";
import { decodeSource, normalizeLf } from "../chapter-index.mjs";
import { parseEpubBuffer } from "./epub-parser.ts";

export function readNormalizedSourceFile(filePath: string): string {
  const rawBytes = fs.readFileSync(filePath);
  if (path.extname(filePath).toLowerCase() === ".epub") {
    return normalizeLf(parseEpubBuffer(rawBytes).text);
  }
  return normalizeLf(decodeSource(rawBytes));
}

export function resolveBookSourcePath(analyzeDir: string, rootDir = process.cwd()): string | null {
  const metaPath = path.join(analyzeDir, "source_meta.json");
  if (fs.existsSync(metaPath)) {
    try {
      const meta = JSON.parse(fs.readFileSync(metaPath, "utf8")) as { source_file?: string };
      if (meta.source_file) {
        const candidate = path.resolve(rootDir, meta.source_file);
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
          return candidate;
        }
      }
    } catch {
      // ignore broken meta
    }
  }
  const legacyPath = path.join(analyzeDir, "原文", "原文.txt");
  if (fs.existsSync(legacyPath) && fs.statSync(legacyPath).isFile()) {
    return legacyPath;
  }
  return null;
}

export function readBookNormalizedText(analyzeDir: string, rootDir = process.cwd()): string {
  const srcPath = resolveBookSourcePath(analyzeDir, rootDir);
  if (!srcPath) {
    throw new Error(`找不到书籍原文件（请检查 inbox/ 或 ${analyzeDir}）`);
  }
  return readNormalizedSourceFile(srcPath);
}
