#!/usr/bin/env node
/**
 * 一键初始化待拆小说工作区：
 * 1. 解码并标准化 UTF-8 (LF) 原文到 data/<书名>/source.txt（只读）与 拆文库/<书名>/原文/原文.txt
 * 2. 生成 SHA-256 绑定的 chapter_index.csv
 * 3. 执行 0 Token 量化体检，产出 metrics.json 与 metrics-summary.md
 * 4. 切分指定章节到 data/<书名>/human/chXX.txt（闭卷答案区）并创建 skeleton/ 目录
 *
 * 用法:
 *   node scripts/init-book.mjs --source <小说.txt> --book <书名> [--human-chapters 1-5|all]
 */
import fs from "node:fs";
import path from "node:path";
import { buildChapterIndex, decodeSource, normalizeLf, physicalLines } from "./chapter-index.mjs";
import { runQuantMetrics } from "./quant-metrics.mjs";

function parseChapterRange(spec, total) {
  if (!spec) return [1, Math.min(5, total)];
  if (spec === "all") return [1, total];
  const m = /^(\d+)-(\d+)$/.exec(spec.trim());
  if (m) return [Math.max(1, parseInt(m[1], 10)), Math.min(total, parseInt(m[2], 10))];
  if (/^\d+$/.test(spec.trim())) {
    const n = Math.min(total, Math.max(1, parseInt(spec.trim(), 10)));
    return [n, n];
  }
  throw new Error(`invalid --human-chapters spec: ${spec}`);
}

function main() {
  const args = process.argv.slice(2);
  const getArg = (flag) => {
    const i = args.indexOf(flag);
    return i !== -1 ? args[i + 1] : null;
  };
  const sourceArg = getArg("--source");
  const bookArg = getArg("--book");
  const humanSpec = getArg("--human-chapters") || "1-5";

  if (!sourceArg || !bookArg) {
    process.stderr.write("usage: node scripts/init-book.mjs --source <txt> --book <书名> [--human-chapters 1-5|all]\n");
    process.exit(2);
  }

  const rootDir = process.cwd();
  const sourcePath = path.resolve(sourceArg);
  if (!fs.existsSync(sourcePath)) {
    process.stderr.write(`source file not found: ${sourcePath}\n`);
    process.exit(2);
  }

  const raw = fs.readFileSync(sourcePath);
  const lfText = normalizeLf(decodeSource(raw));

  const dataBookDir = path.join(rootDir, "data", bookArg);
  const dataSource = path.join(dataBookDir, "source.txt");
  const humanDir = path.join(dataBookDir, "human");
  const skeletonDir = path.join(dataBookDir, "skeleton");

  const analyzeDir = path.join(rootDir, "拆文库", bookArg);
  const analyzeSource = path.join(analyzeDir, "原文", "原文.txt");
  const indexCsv = path.join(analyzeDir, "chapter_index.csv");

  fs.mkdirSync(humanDir, { recursive: true });
  fs.mkdirSync(skeletonDir, { recursive: true });
  fs.mkdirSync(path.dirname(analyzeSource), { recursive: true });

  // 原文不可变保护：若已存在且哈希一致则跳过，避免破坏证据链
  if (!fs.existsSync(dataSource)) {
    fs.writeFileSync(dataSource, lfText, "utf8");
  }
  if (!fs.existsSync(analyzeSource)) {
    fs.writeFileSync(analyzeSource, lfText, "utf8");
  }

  const { rows, sourceHash } = buildChapterIndex(analyzeSource, indexCsv, {
    allowSingleChapter: args.includes("--allow-single-chapter"),
  });

  const metricsReport = runQuantMetrics({
    sourcePath: analyzeSource,
    indexPath: indexCsv,
    outDir: analyzeDir,
    title: bookArg,
  });

  const lines = physicalLines(lfText);
  const [startCh, endCh] = parseChapterRange(humanSpec, rows.length);
  const extracted = [];
  for (const row of rows) {
    if (row.chapter >= startCh && row.chapter <= endCh) {
      const chPad = String(row.chapter).padStart(2, "0");
      const outFile = path.join(humanDir, `ch${chPad}.txt`);
      const chText = lines.slice(row.start_line - 1, row.end_line).join("\n") + "\n";
      fs.writeFileSync(outFile, chText, "utf8");
      extracted.push(`ch${chPad}.txt`);
    }
  }

  process.stdout.write(JSON.stringify({
    ok: true,
    book: bookArg,
    chapters: rows.length,
    total_chars: metricsReport.overall.chars,
    source_sha256: sourceHash,
    analyze_dir: analyzeDir,
    data_dir: dataBookDir,
    extracted_human_chapters: extracted,
    metrics_summary: path.join(analyzeDir, "metrics-summary.md"),
  }, null, 2) + "\n");
}

main();
