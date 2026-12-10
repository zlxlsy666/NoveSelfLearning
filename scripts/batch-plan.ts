#!/usr/bin/env node
/**
 * 0 Token 批量小说摄取、分层选章装箱与全库量化看板生成器（Node 24 原生 TypeScript）。
 * 用法:
 *   node scripts/batch-plan.ts [--inbox inbox] [--out 拆文库] [--mode full|arc|sampled|golden]
 *     [--arc-chapters 60] [--chapters 1-100] [--max-batch-chars 12000] [--max-batch-chapters 5]
 */
import fs from "node:fs";
import path from "node:path";
import {
  buildChapterIndex,
  decodeSource,
  normalizeLf,
  parseCsvIndex,
  physicalLines,
  sanitizeBookTitle,
  sha256,
} from "./chapter-index.mjs";
import { runQuantMetrics } from "./quant-metrics.mjs";
import {
  collectCoveredChaptersFromEvidenceDir,
  isValidEvidenceFile,
  renderDashboardMarkdown,
} from "./lib/evidence.ts";
import { heuristicClassifyBook } from "./lib/classifier.ts";
import { buildSpotlightSelection, loadSavedSpotlightWindows } from "./lib/spotlight.ts";
import { readNormalizedSourceFile } from "./lib/source-reader.ts";
import type {
  BatchMode,
  BatchPlanManifest,
  BatchTask,
  BookClassification,
  BookPlan,
  ChapterRow,
  QuantReport,
} from "./lib/types.ts";

interface CliOptions {
  help: boolean;
  inboxDir: string;
  outRoot: string;
  mode: BatchMode;
  arcChapters: number;
  chapterRange: [number, number] | null;
  maxBatchChars: number;
  maxBatchChapters: number;
  allowSingleChapter: boolean;
}

function parseCliArgs(argv: string[]): CliOptions {
  if (argv.includes("--help") || argv.includes("-h")) {
    return {
      help: true,
      inboxDir: "inbox",
      outRoot: "拆文库",
      mode: "auto",
      arcChapters: 60,
      chapterRange: null,
      maxBatchChars: 12000,
      maxBatchChapters: 5,
      allowSingleChapter: false,
    };
  }
  const getArg = (flag: string): string | null => {
    const idx = argv.indexOf(flag);
    return idx !== -1 && idx + 1 < argv.length ? argv[idx + 1] : null;
  };
  const modeRaw = (getArg("--mode") || "auto") as BatchMode;
  if (!["auto", "spotlight", "full", "arc", "sampled", "golden"].includes(modeRaw)) {
    throw new Error(`invalid --mode: ${modeRaw} (expected auto|spotlight|full|arc|sampled|golden)`);
  }
  let chapterRange: [number, number] | null = null;
  const rangeStr = getArg("--chapters");
  if (rangeStr) {
    const m = /^(\d+)-(\d+)$/.exec(rangeStr.trim());
    if (!m) throw new Error(`invalid --chapters range: ${rangeStr}`);
    chapterRange = [parseInt(m[1], 10), parseInt(m[2], 10)];
  }
  return {
    help: false,
    inboxDir: getArg("--inbox") || "inbox",
    outRoot: getArg("--out") || "拆文库",
    mode: modeRaw,
    arcChapters: parseInt(getArg("--arc-chapters") || "60", 10),
    chapterRange,
    maxBatchChars: parseInt(getArg("--max-batch-chars") || "12000", 10),
    maxBatchChapters: parseInt(getArg("--max-batch-chapters") || "5", 10),
    allowSingleChapter: argv.includes("--allow-single-chapter"),
  };
}

function walkBookFiles(dir: string): Array<{ filePath: string; isHoldout: boolean; ext: ".txt" | ".epub" }> {
  if (!fs.existsSync(dir)) return [];
  const results: Array<{ filePath: string; isHoldout: boolean; ext: ".txt" | ".epub" }> = [];
  const walk = (cur: string, inHoldout: boolean) => {
    const entries = fs.readdirSync(cur, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) {
        walk(full, inHoldout || ent.name.toLowerCase() === "holdout");
      } else if (ent.isFile()) {
        const ext = path.extname(ent.name).toLowerCase();
        if (ext === ".txt" || ext === ".epub") {
          results.push({ filePath: full, isHoldout: inHoldout, ext });
        }
      }
    }
  };
  walk(dir, false);
  return results;
}

function selectChaptersForBook(
  rows: ChapterRow[],
  metrics: QuantReport,
  mode: Exclude<BatchMode, "auto">,
  arcChapters: number,
  explicitRange: [number, number] | null,
  analyzeDir: string
): { selected: number[]; reasonMap: Map<number, string> } {
  const reasonMap = new Map<number, string>();
  const total = rows.length;
  if (explicitRange) {
    const [s, e] = explicitRange;
    const selected = rows.filter((r) => r.chapter >= s && r.chapter <= e).map((r) => r.chapter);
    selected.forEach((c) => reasonMap.set(c, `指定区间 ${s}-${e}`));
    return { selected, reasonMap };
  }
  if (mode === "spotlight") {
    const sp = buildSpotlightSelection(rows, metrics, analyzeDir);
    return { selected: sp.selected, reasonMap: sp.reasonMap };
  }
  if (mode === "full") {
    const selected = rows.map((r) => r.chapter);
    selected.forEach((c) => reasonMap.set(c, "全本深拆"));
    return { selected, reasonMap };
  }
  if (mode === "golden") {
    const limit = Math.min(20, total);
    const selected = rows.slice(0, limit).map((r) => r.chapter);
    selected.forEach((c) => reasonMap.set(c, "开篇黄金章"));
    return { selected, reasonMap };
  }

  const headCount = mode === "arc" ? Math.min(arcChapters, total) : Math.min(15, total);
  const chosen = new Set<number>();
  for (let i = 0; i < headCount; i += 1) {
    const ch = rows[i].chapter;
    chosen.add(ch);
    reasonMap.set(ch, mode === "arc" ? `首卷主干(前${headCount}章)` : `开篇(前${headCount}章)`);
  }

  // 从中后段按「情绪密度 + 对话密度」挑出 Top 15 高峰章
  const tailStart = headCount;
  if (tailStart < total) {
    const scored = metrics.chapters
      .filter((c) => c.chapter > headCount)
      .map((c) => ({
        chapter: c.chapter,
        score: c.metrics.exclam_question_per_1k * 0.65 + c.metrics.dialogue_char_pct * 0.35,
      }))
      .sort((a, b) => b.score - a.score)
      .slice(0, 15);
    for (const s of scored) {
      chosen.add(s.chapter);
      reasonMap.set(s.chapter, "中后段情绪/对话峰值抽样");
    }
    if (mode === "arc") {
      const endStart = Math.max(headCount + 1, total - 4);
      for (let ch = endStart; ch <= total; ch += 1) {
        if (!chosen.has(ch)) {
          chosen.add(ch);
          reasonMap.set(ch, "结尾收束段");
        }
      }
    }
  }

  return { selected: [...chosen].sort((a, b) => a - b), reasonMap };
}

function formatBatchId(chapters: number[]): string {
  const first = String(chapters[0]).padStart(4, "0");
  const last = String(chapters[chapters.length - 1]).padStart(4, "0");
  return first === last ? `batch-c${first}` : `batch-c${first}-${last}`;
}

export function buildBatchPlan(options: CliOptions): BatchPlanManifest {
  const rootDir = process.cwd();
  const inboxAbs = path.resolve(rootDir, options.inboxDir);
  const outAbs = path.resolve(rootDir, options.outRoot);
  fs.mkdirSync(outAbs, { recursive: true });

  const discovered = walkBookFiles(inboxAbs);
  const usedBookNames = new Set<string>();
  const bookPlans: BookPlan[] = [];
  const skippedFiles: Array<{ source_file: string; reason: string }> = [];
  const totalFiles = discovered.length;

  for (let idx = 0; idx < totalFiles; idx += 1) {
    const item = discovered[idx];
    const relSrc = path.relative(rootDir, item.filePath);
    try {
      let fallbackName = sanitizeBookTitle(item.filePath);
      if (!fallbackName) fallbackName = path.basename(item.filePath, item.ext);

      let bookName = fallbackName;
      if (usedBookNames.has(bookName)) {
        let suffix = 2;
        while (usedBookNames.has(`${bookName}_${suffix}`)) suffix += 1;
        bookName = `${bookName}_${suffix}`;
      }
      usedBookNames.add(bookName);

      const dataBookDir = path.join(rootDir, "data", bookName);
      const analyzeDir = path.join(outAbs, bookName);
      const indexCsv = path.join(analyzeDir, "chapter_index.csv");
      const metricsJsonPath = path.join(analyzeDir, "metrics.json");
      const metaPath = path.join(analyzeDir, "source_meta.json");

      const stat = fs.statSync(item.filePath);
      let existingSame = false;
      let sourceHash = "";
      let lfText: string | null = null;

      // 快速增量缓存：原文件大小与修改时间未变且索引/指标齐全时，直接复用（零重复原文拷贝）
      if (fs.existsSync(metaPath) && fs.existsSync(indexCsv) && fs.existsSync(metricsJsonPath)) {
        try {
          const meta = JSON.parse(fs.readFileSync(metaPath, "utf8")) as {
            size?: number;
            mtimeMs?: number;
            source_sha256?: string;
            source_file?: string;
          };
          if (meta.size === stat.size && meta.mtimeMs === stat.mtimeMs && meta.source_sha256) {
            existingSame = true;
            sourceHash = meta.source_sha256;
            if (meta.source_file !== relSrc) {
              fs.writeFileSync(
                metaPath,
                JSON.stringify({ source_file: relSrc, size: stat.size, mtimeMs: stat.mtimeMs, source_sha256: sourceHash }),
                "utf8"
              );
            }
          }
        } catch {
          // ignore broken meta
        }
      }

      if (!existingSame) {
        lfText = readNormalizedSourceFile(item.filePath);
        sourceHash = sha256(Buffer.from(lfText, "utf8"));

        // 若旧版已生成过 index/metrics 且哈希一致，直接补写 source_meta.json 即可
        if (fs.existsSync(indexCsv) && fs.existsSync(metricsJsonPath)) {
          try {
            const firstRows = parseCsvIndex(indexCsv) as Array<Record<string, string>>;
            if (firstRows[0]?.source_sha256 === sourceHash) existingSame = true;
          } catch {
            // rebuild below
          }
        }

        if (!existingSame) {
          fs.mkdirSync(analyzeDir, { recursive: true });
          let workSourcePath = item.filePath;
          let tmpEpubTxt = "";
          if (item.ext === ".epub") {
            tmpEpubTxt = path.join(analyzeDir, `.tmp-epub-${process.pid}.txt`);
            fs.writeFileSync(tmpEpubTxt, lfText, "utf8");
            workSourcePath = tmpEpubTxt;
          }
          try {
            try {
              buildChapterIndex(workSourcePath, indexCsv, { allowSingleChapter: options.allowSingleChapter });
            } catch (idxErr) {
              const msg = (idxErr as Error).message || String(idxErr);
              if (msg === "chapter_heading_not_found" && lfText.length <= 80000) {
                buildChapterIndex(workSourcePath, indexCsv, { allowSingleChapter: true });
              } else {
                throw idxErr;
              }
            }
            runQuantMetrics({ sourcePath: workSourcePath, indexPath: indexCsv, outDir: analyzeDir, title: bookName });
          } finally {
            if (tmpEpubTxt && fs.existsSync(tmpEpubTxt)) {
              fs.unlinkSync(tmpEpubTxt);
            }
          }
        }

        fs.mkdirSync(analyzeDir, { recursive: true });
        fs.writeFileSync(
          metaPath,
          JSON.stringify({ source_file: relSrc, size: stat.size, mtimeMs: stat.mtimeMs, source_sha256: sourceHash }),
          "utf8"
        );
      }

      const csvRaw = parseCsvIndex(indexCsv) as Array<Record<string, string>>;
      const rows: ChapterRow[] = csvRaw.map((r) => ({
        chapter: parseInt(r.chapter, 10),
        source_chapter: r.source_chapter,
        volume: r.volume,
        title: r.title,
        start_line: parseInt(r.start_line, 10),
        end_line: parseInt(r.end_line, 10),
        char_count: parseInt(r.char_count, 10),
        source_locator: r.source_locator,
        status: r.status,
        chapter_sha256: r.chapter_sha256,
        source_sha256: r.source_sha256,
        parser_version: r.parser_version,
      }));
      const metricsReport = JSON.parse(fs.readFileSync(metricsJsonPath, "utf8")) as QuantReport;
      const getLines = () => {
        if (lfText === null) {
          lfText = readNormalizedSourceFile(item.filePath);
        }
        return physicalLines(lfText);
      };

      // 加载或生成预分类档案（若已有同哈希 LLM 或手工分类则复用）
      const clsPath = path.join(analyzeDir, "classification.json");
      let classification: BookClassification | undefined;
      if (fs.existsSync(clsPath)) {
        const existingCls = JSON.parse(fs.readFileSync(clsPath, "utf8")) as BookClassification;
        if (existingCls.source_sha256 === sourceHash || existingCls.classified_by === "manual") {
          classification = existingCls;
        }
      }
      if (!classification) {
        if (lfText === null) lfText = readNormalizedSourceFile(item.filePath);
        classification = heuristicClassifyBook(bookName, lfText, metricsReport, sourceHash);
        fs.writeFileSync(clsPath, JSON.stringify(classification, null, 2), "utf8");
      }

      // 留出盲测集只切样本到 data/<书名>/human/，绝不进入 AI 拆解与提炼
      if (item.isHoldout) {
        const humanDir = path.join(dataBookDir, "human");
        fs.mkdirSync(humanDir, { recursive: true });
        fs.mkdirSync(path.join(dataBookDir, "skeleton"), { recursive: true });
        const needSlice = rows.slice(0, 5).some((r) => !fs.existsSync(path.join(humanDir, `ch${String(r.chapter).padStart(2, "0")}.txt`)));
        if (needSlice) {
          const lines = getLines();
          for (const r of rows.slice(0, 5)) {
            const chPad = String(r.chapter).padStart(2, "0");
            fs.writeFileSync(
              path.join(humanDir, `ch${chPad}.txt`),
              lines.slice(r.start_line - 1, r.end_line).join("\n") + "\n",
              "utf8"
            );
          }
        }
        bookPlans.push({
          book: bookName,
          source_file: relSrc,
          is_holdout: true,
          total_chapters: rows.length,
          total_chars: metricsReport.overall.chars,
          source_sha256: sourceHash,
          classification,
          effective_mode: classification.recommended_mode,
          selected_chapters: [],
          batches_total: 0,
          batches_done: 0,
          batches_pending: 0,
          arcs_required: 0,
          has_report: false,
          has_dna: false,
          metrics_overall: metricsReport.overall,
          batches: [],
        });
        continue;
      }

      // 若本书已保存手工/Agent 精选的高光窗口，auto 模式下优先沿用 spotlight
      const hasSavedSpotlight = Boolean(loadSavedSpotlightWindows(analyzeDir));
      const effectiveMode: Exclude<BatchMode, "auto"> =
        options.mode === "auto"
          ? hasSavedSpotlight
            ? "spotlight"
            : classification.recommended_mode
          : options.mode;

      const { selected, reasonMap } = selectChaptersForBook(
        rows,
        metricsReport,
        effectiveMode,
        options.arcChapters,
        options.chapterRange,
        analyzeDir
      );

      const rowByCh = new Map(rows.map((r) => [r.chapter, r]));
      const evidenceDir = path.join(analyzeDir, "evidence");
      const batchesDir = path.join(analyzeDir, "_batches");
      fs.mkdirSync(evidenceDir, { recursive: true });
      fs.mkdirSync(batchesDir, { recursive: true });

      const coveredChapters = collectCoveredChaptersFromEvidenceDir(evidenceDir);

      // 动态装箱：优先保证连续章节成批，单批 <= maxBatchChapters 且 <= maxBatchChars
      const groups: number[][] = [];
      let current: number[] = [];
      let currentChars = 0;

      for (const ch of selected) {
        const row = rowByCh.get(ch);
        if (!row || row.status === "empty") continue;
        const chChars = row.char_count;
        const isContiguous = current.length === 0 || ch === current[current.length - 1] + 1;
        const exceeds =
          current.length >= options.maxBatchChapters ||
          (current.length > 0 && currentChars + chChars > options.maxBatchChars) ||
          !isContiguous;

        if (exceeds) {
          groups.push(current);
          current = [ch];
          currentChars = chChars;
        } else {
          current.push(ch);
          currentChars += chChars;
        }
      }
      if (current.length) groups.push(current);

      let cachedLines: string[] | null = null;
      const batches: BatchTask[] = [];
      for (const chList of groups) {
        const batchId = formatBatchId(chList);
        const batchFile = path.join(batchesDir, `${batchId}.txt`);
        const evidenceFile = path.join(evidenceDir, `${batchId}.jsonl`);

        let batchChars = 0;
        for (const ch of chList) {
          batchChars += rowByCh.get(ch)!.char_count;
        }

        if (!fs.existsSync(batchFile)) {
          if (!cachedLines) cachedLines = getLines();
          const chunkParts: string[] = [];
          for (const ch of chList) {
            const r = rowByCh.get(ch)!;
            const header = `=== 第${r.chapter}章 ${r.title}（物理行 L${r.start_line}-L${r.end_line}，共${r.char_count}字） ===`;
            const numberedLines = cachedLines
              .slice(r.start_line - 1, r.end_line)
              .map((txt, lineIdx) => `L${r.start_line + lineIdx}: ${txt}`);
            chunkParts.push(header + "\n" + numberedLines.join("\n"));
          }
          fs.writeFileSync(batchFile, chunkParts.join("\n\n") + "\n", "utf8");
        }

        const alreadyDone =
          isValidEvidenceFile(evidenceFile) || chList.every((c) => coveredChapters.has(c));

        const rangeLabel =
          chList.length === 1 ? `第${chList[0]}章` : `第${chList[0]}-${chList[chList.length - 1]}章`;
        const reasons = [...new Set(chList.map((c) => reasonMap.get(c) || "").filter(Boolean))].join("+");

        batches.push({
          batch_id: batchId,
          book: bookName,
          chapters: chList,
          chapter_range: rangeLabel,
          chars: batchChars,
          batch_file: path.relative(rootDir, batchFile),
          evidence_file: path.relative(rootDir, evidenceFile),
          status: alreadyDone ? "done" : "pending",
          selection_reason: reasons,
          craft_focus: classification.craft_focus,
        });
      }

      const doneCount = batches.filter((b) => b.status === "done").length;
      bookPlans.push({
        book: bookName,
        source_file: relSrc,
        is_holdout: false,
        total_chapters: rows.length,
        total_chars: metricsReport.overall.chars,
        source_sha256: sourceHash,
        classification,
        effective_mode: effectiveMode,
        selected_chapters: selected,
        batches_total: batches.length,
        batches_done: doneCount,
        batches_pending: batches.length - doneCount,
        arcs_required: selected.length > 30 ? Math.ceil(selected.length / 30) : 0,
        has_report: fs.existsSync(path.join(analyzeDir, "拆文报告.md")),
        has_dna: fs.existsSync(path.join(analyzeDir, "文风DNA.md")),
        metrics_overall: metricsReport.overall,
        batches,
      });

      if (totalFiles >= 20 && ((idx + 1) % 25 === 0 || idx + 1 === totalFiles)) {
        process.stderr.write(`[plan] 进度 ${idx + 1}/${totalFiles}（已入库 ${bookPlans.length}，跳过 ${skippedFiles.length}）\n`);
      }
    } catch (err) {
      const reason = (err as Error).message || String(err);
      skippedFiles.push({ source_file: relSrc, reason });
      process.stderr.write(`[skip] ${relSrc}: ${reason}\n`);
    }
  }

  const batchesTotal = bookPlans.reduce((s, b) => s + b.batches_total, 0);
  const batchesDone = bookPlans.reduce((s, b) => s + b.batches_done, 0);
  const batchesPending = batchesTotal - batchesDone;
  const pendingChars = bookPlans.reduce(
    (s, b) => s + b.batches.filter((x) => x.status === "pending").reduce((a, x) => a + x.chars, 0),
    0
  );
  // 中文约 1.15 token/字，加上每批约 900 token 提示词与行号前缀开销
  const estimatedInputTokens = Math.round(pendingChars * 1.35 + batchesPending * 900);
  const estimatedOutputTokens = batchesPending * 950;

  const manifest: BatchPlanManifest = {
    generated_at: new Date().toISOString(),
    inbox_dir: options.inboxDir,
    mode: options.mode,
    max_batch_chars: options.maxBatchChars,
    max_batch_chapters: options.maxBatchChapters,
    books_total: bookPlans.length,
    books_holdout: bookPlans.filter((b) => b.is_holdout).length,
    batches_total: batchesTotal,
    batches_done: batchesDone,
    batches_pending: batchesPending,
    estimated_input_tokens: estimatedInputTokens,
    estimated_output_tokens: estimatedOutputTokens,
    skipped_files: skippedFiles,
    books: bookPlans,
  };

  fs.writeFileSync(path.join(outAbs, "_batch_plan.json"), JSON.stringify(manifest, null, 2), "utf8");
  fs.writeFileSync(path.join(outAbs, "BATCH_DASHBOARD.md"), renderDashboardMarkdown(manifest), "utf8");
  return manifest;
}

if (import.meta.url === `file:///${process.argv[1].replace(/\\/g, "/")}` || process.argv[1]?.endsWith("batch-plan.ts")) {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.help) {
    process.stdout.write(
      "用法: node scripts/batch-plan.ts [--inbox inbox] [--out 拆文库] [--mode auto|spotlight|full|arc|sampled|golden] [--arc-chapters 60] [--chapters 1-100] [--max-batch-chars 12000] [--max-batch-chapters 5]\n"
    );
    process.exit(0);
  }
  const manifest = buildBatchPlan(opts);
  process.stdout.write(
    JSON.stringify(
      {
        ok: true,
        mode: manifest.mode,
        books_total: manifest.books_total,
        books_holdout: manifest.books_holdout,
        batches_total: manifest.batches_total,
        batches_done: manifest.batches_done,
        batches_pending: manifest.batches_pending,
        estimated_input_tokens: manifest.estimated_input_tokens,
        estimated_output_tokens: manifest.estimated_output_tokens,
        dashboard: path.join(opts.outRoot, "BATCH_DASHBOARD.md"),
      },
      null,
      2
    ) + "\n"
  );
}
