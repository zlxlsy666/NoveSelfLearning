#!/usr/bin/env node
/**
 * NovelCraft 跨 Agent 统一调度 CLI（Node 24 原生 TypeScript，零第三方依赖）。
 *
 * 设计目标：
 *   1. 让 Antigravity、DeepSeek Harness (dsh)、Claude Code、Codex、OpenCode 等任意 Agent
 *      通过极简命令与结构化 JSON 驱动完整五层拆书/提炼/盲测/写作工作流；
 *   2. 支持从任意其他写作目录调用（自动通过脚本路径或 NOVELCRAFT_HOME 定位工作区，
 *      同时把用户传入的 --file / --input / --out 按调用方原始 cwd 解析）；
 *   3. 强制执行反抄袭红线与 0-Token 原文防伪回查（verifyQuotesAgainstBatchText）。
 */
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parseCsvIndex, physicalLines } from "./chapter-index.mjs";
import { analyzeTextBlock, diagnoseDraftParagraphs } from "./quant-metrics.mjs";
import { lintEntry } from "./lint-skill-pool.mjs";
import { buildBatchPlan } from "./batch-plan.ts";
import { collectCrossBookEvidence } from "./cross-book-distill.ts";
import { auditSkillPool } from "./audit-skill-pool.ts";
import {
  collectCoveredChaptersFromEvidenceDir,
  isValidEvidenceFile,
  parseAndValidateJsonlText,
  renderDashboardMarkdown,
  verifyQuotesAgainstBatchText,
} from "./lib/evidence.ts";
import {
  buildSpotlightSelection,
  locateScenesInBook,
  parseWindowSpec,
  saveSpotlightWindows,
  scoutChaptersInBook,
  type ChapterWindow,
} from "./lib/spotlight.ts";
import { readBookNormalizedText, resolveBookSourcePath } from "./lib/source-reader.ts";
import type {
  BatchMode,
  BatchPlanManifest,
  BatchTask,
  BookClassification,
  ChapterRow,
  CraftDim,
  EvidenceItem,
  QuantMetrics,
  QuantReport,
  StoryChannel,
} from "./lib/types.ts";

const CALLER_CWD = process.cwd();
const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = path.resolve(SCRIPT_DIR, "..");

const CARD_FOLDERS = ["00_general_rules", "01_craft_elements", "02_genre_specifics"] as const;
const DIM_TITLES: Record<CraftDim, string> = {
  info_release: "信息释放与悬念跨度 (info_release)",
  pacing_release: "场景压放与反应层级 (pacing_release)",
  dialogue_pushpull: "对白潜台词与推拉 (dialogue_pushpull)",
  pov_transition: "POV 一致性与转场剪辑 (pov_transition)",
  micro_action_char: "微动作与细节立人设 (micro_action_char)",
  chapter_hook: "章末卡点与翻页驱动 (chapter_hook)",
};

interface ParsedArgs {
  command: string;
  flags: Record<string, string | boolean>;
  positionals: string[];
}

function parseArgs(argv: string[]): ParsedArgs {
  const command = argv[0] && !argv[0].startsWith("-") ? argv[0] : "help";
  const rest = argv[0] && !argv[0].startsWith("-") ? argv.slice(1) : argv;
  const flags: Record<string, string | boolean> = {};
  const positionals: string[] = [];

  for (let i = 0; i < rest.length; i += 1) {
    const tok = rest[i];
    if (tok.startsWith("--")) {
      const eq = tok.indexOf("=");
      if (eq !== -1) {
        flags[tok.slice(2, eq)] = tok.slice(eq + 1);
      } else {
        const key = tok.slice(2);
        const next = rest[i + 1];
        if (next !== undefined && !next.startsWith("--")) {
          flags[key] = next;
          i += 1;
        } else {
          flags[key] = true;
        }
      }
    } else if (tok === "-h") {
      flags.help = true;
    } else {
      positionals.push(tok);
    }
  }
  return { command, flags, positionals };
}

function getStr(flags: Record<string, string | boolean>, key: string, fallback = ""): string {
  const v = flags[key];
  return typeof v === "string" ? v : fallback;
}

function getNum(flags: Record<string, string | boolean>, key: string, fallback: number): number {
  const v = flags[key];
  if (typeof v !== "string") return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function getBool(flags: Record<string, string | boolean>, key: string): boolean {
  const v = flags[key];
  return v === true || v === "true" || v === "1";
}

function safeBaseName(name: string): string {
  const cleaned = path.basename(name.trim());
  if (!cleaned || cleaned === "." || cleaned === "..") {
    throw new Error(`非法名称: ${name}`);
  }
  return cleaned;
}

function resolveRoot(flags: Record<string, string | boolean>): string {
  const fromFlag = getStr(flags, "root");
  if (fromFlag) return path.resolve(CALLER_CWD, fromFlag);
  if (process.env.NOVELCRAFT_HOME) return path.resolve(process.env.NOVELCRAFT_HOME);
  return DEFAULT_ROOT;
}

function resolveCallerPath(p: string): string {
  return path.isAbsolute(p) ? p : path.resolve(CALLER_CWD, p);
}

function atomicWriteText(targetPath: string, content: string): void {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const tmp = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, content, "utf8");
  fs.renameSync(tmp, targetPath);
}

function readJsonSafe<T>(filePath: string): T | null {
  if (!fs.existsSync(filePath)) return null;
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8")) as T;
  } catch {
    return null;
  }
}

function loadManifest(outDir: string): BatchPlanManifest | null {
  return readJsonSafe<BatchPlanManifest>(path.join(outDir, "_batch_plan.json"));
}

function saveManifest(outDir: string, manifest: BatchPlanManifest): void {
  manifest.books_total = manifest.books.length;
  manifest.books_holdout = manifest.books.filter((b) => b.is_holdout).length;
  manifest.batches_total = manifest.books.reduce((s, b) => s + b.batches_total, 0);
  manifest.batches_done = manifest.books.reduce((s, b) => s + b.batches_done, 0);
  manifest.batches_pending = manifest.batches_total - manifest.batches_done;
  atomicWriteText(path.join(outDir, "_batch_plan.json"), JSON.stringify(manifest, null, 2));
  atomicWriteText(path.join(outDir, "BATCH_DASHBOARD.md"), renderDashboardMarkdown(manifest));
}

function loadBookEvidenceItems(evidenceDir: string): EvidenceItem[] {
  if (!fs.existsSync(evidenceDir)) return [];
  const items: EvidenceItem[] = [];
  for (const name of fs.readdirSync(evidenceDir).sort()) {
    if (!name.endsWith(".jsonl")) continue;
    const parsed = parseAndValidateJsonlText(fs.readFileSync(path.join(evidenceDir, name), "utf8"));
    if (parsed.valid) items.push(...parsed.items);
  }
  return items.sort((a, b) => a.chapter - b.chapter);
}

function loadPriorThreadsHint(evidenceDir: string, currentChapters: number[]): string {
  if (!currentChapters.length || !fs.existsSync(evidenceDir)) return "";
  const minCh = Math.min(...currentChapters);
  if (minCh <= 1) return "";
  const items = loadBookEvidenceItems(evidenceDir)
    .filter((it) => it.chapter < minCh && (it.dim === "info_release" || it.dim === "chapter_hook"))
    .slice(-5);
  if (!items.length) return "";
  return items.map((it) => `Ch${it.chapter}(${it.dim}): ${it.claim.slice(0, 36)}`).join("；").slice(0, 240);
}

interface BookRowSummary {
  book: string;
  is_holdout: boolean;
  source_file: string;
  genre: string;
  channel: string;
  classified_by: string;
  effective_mode: string;
  total_chapters: number;
  total_chars: number;
  batches_total: number;
  batches_done: number;
  batches_pending: number;
  evidence_count: number;
  has_report: boolean;
  has_dna: boolean;
  status: "holdout" | "done" | "in_progress" | "pending";
}

function scanLibraryBooks(rootDir: string): BookRowSummary[] {
  const outDir = path.join(rootDir, "拆文库");
  if (!fs.existsSync(outDir)) return [];
  const manifest = loadManifest(outDir);
  const planMap = new Map((manifest?.books || []).map((b) => [b.book, b]));
  const rows: BookRowSummary[] = [];

  for (const ent of fs.readdirSync(outDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!ent.isDirectory() || ent.name.startsWith("_")) continue;
    const bookDir = path.join(outDir, ent.name);
    const cls = readJsonSafe<BookClassification>(path.join(bookDir, "classification.json"));
    const metrics = readJsonSafe<QuantReport>(path.join(bookDir, "metrics.json"));
    const sourceMeta = readJsonSafe<{ source_file?: string }>(path.join(bookDir, "source_meta.json"));
    const planRec = planMap.get(ent.name);

    let evidenceCount = 0;
    const evDir = path.join(bookDir, "evidence");
    if (fs.existsSync(evDir)) {
      for (const f of fs.readdirSync(evDir)) {
        if (!f.endsWith(".jsonl")) continue;
        const lines = fs
          .readFileSync(path.join(evDir, f), "utf8")
          .split(/\r?\n/)
          .filter((l) => l.trim().startsWith("{"));
        evidenceCount += lines.length;
      }
    }

    const hasReport = fs.existsSync(path.join(bookDir, "拆文报告.md"));
    const hasDna = fs.existsSync(path.join(bookDir, "文风DNA.md"));
    const isHoldout = Boolean(planRec?.is_holdout);
    const batchesTotal = planRec?.batches_total ?? 0;
    const batchesDone = planRec?.batches_done ?? 0;
    const batchesPending = Math.max(0, batchesTotal - batchesDone);

    let status: BookRowSummary["status"] = "pending";
    if (isHoldout) status = "holdout";
    else if (hasReport && hasDna) status = "done";
    else if (evidenceCount > 0 || batchesDone > 0 || hasReport || hasDna) status = "in_progress";

    rows.push({
      book: ent.name,
      is_holdout: isHoldout,
      source_file: planRec?.source_file || sourceMeta?.source_file || "",
      genre: cls?.primary_genre || "未分类",
      channel: cls?.channel || "双通道",
      classified_by: cls?.classified_by || "none",
      effective_mode: String(planRec?.effective_mode || cls?.recommended_mode || "auto"),
      total_chapters: planRec?.total_chapters || metrics?.chapters?.length || 0,
      total_chars: planRec?.total_chars || metrics?.overall?.chars || 0,
      batches_total: batchesTotal,
      batches_done: batchesDone,
      batches_pending: batchesPending,
      evidence_count: evidenceCount,
      has_report: hasReport,
      has_dna: hasDna,
      status,
    });
  }
  return rows;
}

function parseCardSummary(raw: string): { description: string; rules: string; lines: number } {
  const lines = raw.split(/\r?\n/).length;
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/.exec(raw.trim());
  if (!m) return { description: "", rules: raw.trim(), lines };
  const descMatch = /^description:\s*(.+)$/m.exec(m[1]);
  const rules = m[2].replace(/^##\s+Rules\s*\r?\n?/m, "").trim();
  return { description: descMatch ? descMatch[1].trim() : "", rules, lines };
}

function listCardsInDir(baseDir: string, withContent = false) {
  const cards: Array<{
    rel_path: string;
    folder: string;
    name: string;
    description: string;
    lines: number;
    lint_errors: string[];
    rules?: string;
    content?: string;
  }> = [];
  for (const folder of CARD_FOLDERS) {
    const dir = path.join(baseDir, folder);
    if (!fs.existsSync(dir)) continue;
    for (const f of fs.readdirSync(dir).filter((x) => x.endsWith(".md")).sort()) {
      const full = path.join(dir, f);
      const raw = fs.readFileSync(full, "utf8");
      const parsed = parseCardSummary(raw);
      const lintErrors = lintEntry(full) as string[];
      cards.push({
        rel_path: `${folder}/${f}`,
        folder,
        name: f,
        description: parsed.description,
        lines: parsed.lines,
        lint_errors: lintErrors,
        ...(withContent ? { rules: parsed.rules, content: raw } : {}),
      });
    }
  }
  return cards;
}

function validateCardRelPath(rel: string): string {
  const norm = rel.replace(/\\/g, "/").replace(/^\/+/, "");
  if (!/^(00_general_rules|01_craft_elements|02_genre_specifics)\/[a-zA-Z0-9_.-]+\.md$/.test(norm)) {
    throw new Error(`非法卡片相对路径（应为 00_general_rules|01_craft_elements|02_genre_specifics/<name>.md）: ${rel}`);
  }
  return norm;
}

function buildAnonymousRhythmTargets(rootDir: string, rhythmBook?: string): {
  used: boolean;
  text: string;
  targets?: Record<string, number>;
} {
  if (!rhythmBook || !rhythmBook.trim()) return { used: false, text: "" };
  const safeBook = safeBaseName(rhythmBook);
  const metricsPath = path.join(rootDir, "拆文库", safeBook, "metrics.json");
  const report = readJsonSafe<QuantReport>(metricsPath);
  if (!report?.overall) return { used: false, text: "" };
  const o = report.overall;
  const dLow = Math.max(10, Math.round(o.dialogue_char_pct - 5));
  const dHigh = Math.min(55, Math.round(o.dialogue_char_pct + 5));
  const text = [
    "【脱敏纯数字节奏靶点（不含任何原著书名、角色或片段，仅作句段呼吸校准）】",
    `- 段落长度中位数目标：约 ${Math.round(o.para_len_median)} 字（均值约 ${Math.round(o.para_len_mean)} 字）`,
    `- 短段比例：<=30字 约 ${o.le30_pct}%，<=50字 约 ${o.le50_pct}%，>80字长段控制在 ${Math.min(10, Math.ceil(o.gt80_pct + 1))}% 以内`,
    `- 单句成段率：约 ${o.single_sentence_para_pct}%；对话字数占比：${dLow}%–${dHigh}%（参考值 ${o.dialogue_char_pct}%）`,
    `- 情绪标点克制：感叹/问号约 ${o.exclam_question_per_1k}/千字；省略号约 ${o.ellipsis_per_1k}/千字`,
    `- 语言纯净度：AI 腔高频套话与廉价过渡词目标为 0 次`,
  ].join("\n");
  return {
    used: true,
    text,
    targets: {
      para_len_median: o.para_len_median,
      le30_pct: o.le30_pct,
      le50_pct: o.le50_pct,
      gt80_pct: o.gt80_pct,
      single_sentence_para_pct: o.single_sentence_para_pct,
      dialogue_char_pct: o.dialogue_char_pct,
      exclam_question_per_1k: o.exclam_question_per_1k,
      ellipsis_per_1k: o.ellipsis_per_1k,
    },
  };
}

function listInboxFolders(inboxDir: string, maxDepth: number) {
  const results: Array<{ rel_path: string; depth: number; file_count: number; total_mb: number; is_holdout: boolean }> = [];
  if (!fs.existsSync(inboxDir)) return results;

  const countRecursive = (dir: string): { files: number; bytes: number } => {
    let files = 0;
    let bytes = 0;
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        const sub = countRecursive(full);
        files += sub.files;
        bytes += sub.bytes;
      } else if (ent.isFile() && /\.(txt|epub)$/i.test(ent.name)) {
        files += 1;
        bytes += fs.statSync(full).size;
      }
    }
    return { files, bytes };
  };

  const walk = (dir: string, depth: number) => {
    if (depth > maxDepth) return;
    for (const ent of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (!ent.isDirectory()) continue;
      const full = path.join(dir, ent.name);
      const rel = path.relative(inboxDir, full).replace(/\\/g, "/");
      const stats = countRecursive(full);
      results.push({
        rel_path: rel,
        depth,
        file_count: stats.files,
        total_mb: Number((stats.bytes / (1024 * 1024)).toFixed(2)),
        is_holdout: rel === "holdout" || rel.startsWith("holdout/"),
      });
      walk(full, depth + 1);
    }
  };
  walk(inboxDir, 1);
  return results;
}

function purgeBookArtifacts(rootDir: string, bookName: string, deleteInbox: boolean): { book: string; deleted_inbox: boolean } {
  const safe = safeBaseName(bookName);
  const analyzeDir = path.join(rootDir, "拆文库", safe);
  const dataDir = path.join(rootDir, "data", safe);
  let deletedInbox = false;

  if (deleteInbox) {
    const meta = readJsonSafe<{ source_file?: string }>(path.join(analyzeDir, "source_meta.json"));
    if (meta?.source_file) {
      const srcAbs = path.resolve(rootDir, meta.source_file);
      const inboxAbs = path.resolve(rootDir, "inbox");
      if (srcAbs.startsWith(inboxAbs + path.sep) && fs.existsSync(srcAbs) && fs.statSync(srcAbs).isFile()) {
        fs.rmSync(srcAbs, { force: true });
        deletedInbox = true;
      }
    }
  }

  if (fs.existsSync(analyzeDir)) fs.rmSync(analyzeDir, { recursive: true, force: true });
  if (fs.existsSync(dataDir)) fs.rmSync(dataDir, { recursive: true, force: true });
  return { book: safe, deleted_inbox: deletedInbox };
}

function renderDossierMarkdown(
  books: Array<{ book: string; genre: string; channel: string }>,
  byDim: Map<CraftDim, Array<{ book: string; genre: string; channel: string; item: EvidenceItem }>>,
  byGenre: Map<string, Array<{ book: string; genre: string; channel: string; item: EvidenceItem }>>,
  totalItems: number,
  minBooks: number
): string {
  const distinctAllGenres = new Set(books.map((b) => b.genre));
  const lines: string[] = [
    "# 跨书与跨流派技法分流素材包（Cross-Book Dossier）",
    "",
    `> 统计时间：${new Date().toISOString()} ｜ 纳入训练书：**${books.length}** 本（覆盖 **${distinctAllGenres.size}** 个流派）｜ 有效取证：**${totalItems}** 条 ｜ 升格阈值：**≥ ${minBooks} 本**`,
    "",
    "## 一、书籍流派分布",
    "",
    "| 书名 | AI 判定流派 | 频道 |",
    "|---|---|---|",
  ];
  for (const b of books) lines.push(`| 《${b.book}》 | ${b.genre} | ${b.channel} |`);
  lines.push(
    "",
    "## 二、路由覆盖度统计（跨流派 vs 同流派）",
    "",
    "| 技法维度 | 证据数 | 覆盖书数 | 覆盖流派数 | 建议归属目录 |",
    "|---|---:|---:|---:|---|"
  );
  for (const [dim, label] of Object.entries(DIM_TITLES) as Array<[CraftDim, string]>) {
    const entries = byDim.get(dim) || [];
    const distinctBooks = new Set(entries.map((e) => e.book));
    const distinctGenres = new Set(entries.map((e) => e.genre));
    let route = "单书观察（暂不升格）";
    if (distinctGenres.size >= 2 && distinctBooks.size >= minBooks) {
      route = "跨流派通用（01_craft_elements/ 或 00_general_rules/）";
    } else if (distinctBooks.size >= minBooks) {
      route = `${[...distinctGenres][0] || "同流派"} 专属（02_genre_specifics/）`;
    }
    lines.push(`| ${label} | ${entries.length} | ${distinctBooks.size} | ${distinctGenres.size} | ${route} |`);
  }
  lines.push("", "## 三、按流派聚类的技法证据明细", "");
  for (const [genre, entries] of [...byGenre.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const genreBooks = new Set(entries.map((e) => e.book));
    lines.push(`### 流派：${genre}（${genreBooks.size} 本书，${entries.length} 条证据）`, "");
    for (const { book, item } of entries) {
      lines.push(`- [${item.dim}] **《${book}》${item.locator}**：${item.claim}（锚点：「${item.quote}」）`);
    }
    lines.push("");
  }
  return lines.join("\n") + "\n";
}

function cmdHelp(): void {
  const help = {
    usage: "node scripts/agent-cli.ts <command> [options]",
    commands: {
      "书库与分类": [
        "status",
        "list [--genre 关键词] [--status done|in_progress|pending|holdout|unclassified] [--query 关键词] [--folder 目录] [--limit 30] [--offset 0]",
        "folders [--depth 3]",
        "delete-books --books \"书1,书2\" [--delete-inbox]",
        "delete-folder --folder \"子目录相对路径\" [--purge-library]",
        "prune-orphans [--dry-run]",
        "classify-slice --book \"书名\" [--chapters 3] [--max-chars 6000]",
        "set-classification --book \"书名\" --genre \"流派\" [--channel 男频|女频|双通道] [--mode spotlight|full|arc|sampled|golden] [--focus \"点1,点2\"]",
      ],
      "L1/L2 拆书取证（高光窗口优先）": [
        "locate-scenes --book \"书名\" --keywords \"名场面1,名场面2\" [--before 2] [--after 2] [--opening 8]",
        "scout-chapters --book \"书名\" [--count 6] [--strategy mixed|anomaly|random] [--before 2] [--after 2]",
        "plan-windows --book \"书名\" [--windows \"1-8,124-128,310-314\" | --auto]",
        "plan [--mode auto|spotlight|full|arc|sampled|golden] [--chapters 1-10] [--arc-chapters 60]",
        "book-status --book \"书名\"",
        "next-batch --book \"书名\" [--batch-id ID] [--all] [--include-text] [--allow-rerun]",
        "save-batch --book \"书名\" --batch-id ID --input <jsonl文件或->",
        "aggregate-prep --book \"书名\" [--arc-index 1]",
      ],
      "L3 跨书提炼与技法库": [
        "distill-prep [--min-books 2]",
        "pool-list [--with-content]",
        "pool-audit",
        "candidates",
        "adopt-card --candidate \"01_craft_elements/x.md\" [--target \"...\"] [--commit] [--message \"...\"]",
        "reject-card --candidate \"01_craft_elements/x.md\"",
        "retire-card --card \"02_genre_specifics/x.md\" [--commit] [--message \"...\"]",
        "export-pack --format skill|prompt [--cards \"a,b\"] [--rhythm-book \"书名\"] [--name slug] [--out path]",
      ],
      "L4 闭卷盲测": [
        "set-holdout --book \"未拆书名\" (将未拆书籍安全移入 inbox/holdout 留出盲测池)",
        "eval-prep --book \"留出书名\" [--chapter 1] [--allow-non-holdout]",
        "eval-metrics --human <file> --arm-a <file> --arm-c <file> [--arm-b <file>]",
      ],
      "L5 原创试写与诊稿": [
        "golden-three [--book \"书名\" | --file <草稿前3章路径>]",
        "write-context [--genre \"流派\"] [--rhythm-book \"书名\"] [--cards \"a,b\"]",
        "check-draft --file <path> [--rhythm-book \"书名\"] [--long-limit 80]",
      ],
    },
  };
  process.stdout.write(JSON.stringify(help, null, 2) + "\n");
}

function main(): void {
  const { command, flags } = parseArgs(process.argv.slice(2));
  if (command === "help" || getBool(flags, "help")) {
    cmdHelp();
    return;
  }

  const rootDir = resolveRoot(flags);
  const outDir = path.join(rootDir, "拆文库");
  const inboxDir = path.join(rootDir, "inbox");
  const poolDir = path.join(rootDir, "技法库");
  const runsDir = path.join(rootDir, "runs");
  const candidatesDir = path.join(runsDir, "cross-book-candidates");
  const exportsDir = path.join(rootDir, "exports");

  const emit = (payload: unknown, exitCode = 0) => {
    process.stdout.write(JSON.stringify(payload, null, 2) + "\n");
    if (exitCode !== 0) process.exit(exitCode);
  };

  switch (command) {
    case "status": {
      const books = scanLibraryBooks(rootDir);
      const poolCards = listCardsInDir(poolDir, false);
      const candidates = listCardsInDir(candidatesDir, false);
      const audit = auditSkillPool(rootDir);
      const evalRuns = fs.existsSync(runsDir)
        ? fs
            .readdirSync(runsDir, { withFileTypes: true })
            .filter((e) => e.isDirectory() && e.name.startsWith("eval-"))
            .map((e) => e.name)
            .sort()
            .slice(-5)
        : [];
      emit({
        ok: true,
        novelcraft_home: rootDir,
        library: {
          books_total: books.length,
          holdout: books.filter((b) => b.is_holdout).length,
          done: books.filter((b) => b.status === "done").length,
          in_progress: books.filter((b) => b.status === "in_progress").length,
          pending: books.filter((b) => b.status === "pending").length,
          classified_llm_or_manual: books.filter((b) => b.classified_by === "llm" || b.classified_by === "manual").length,
          done_books: books.filter((b) => b.status === "done").map((b) => ({ book: b.book, genre: b.genre, evidence_count: b.evidence_count })),
        },
        skill_pool: {
          total_cards: poolCards.length,
          lint_failed_cards: poolCards.filter((c) => c.lint_errors.length > 0).map((c) => c.rel_path),
          duplicate_warnings: audit.duplicate_warnings.length,
          dead_cards: audit.dead_cards,
          total_read_traces: audit.total_read_traces,
        },
        pending_candidates: candidates.map((c) => ({
          rel_path: c.rel_path,
          lines: c.lines,
          lint_ok: c.lint_errors.length === 0,
          description: c.description,
        })),
        recent_eval_runs: evalRuns,
      });
      return;
    }

    case "list": {
      let books = scanLibraryBooks(rootDir);
      const genre = getStr(flags, "genre").trim().toLowerCase();
      const status = getStr(flags, "status").trim().toLowerCase();
      const query = getStr(flags, "query").trim().toLowerCase();
      const folder = getStr(flags, "folder").trim().replace(/\\/g, "/").toLowerCase();
      const limit = Math.max(1, Math.min(200, getNum(flags, "limit", 30)));
      const offset = Math.max(0, getNum(flags, "offset", 0));

      if (genre) books = books.filter((b) => b.genre.toLowerCase().includes(genre));
      if (query) books = books.filter((b) => b.book.toLowerCase().includes(query) || b.source_file.toLowerCase().includes(query));
      if (folder) books = books.filter((b) => b.source_file.replace(/\\/g, "/").toLowerCase().includes(folder));
      if (status) {
        if (status === "unclassified") {
          books = books.filter((b) => b.classified_by !== "llm" && b.classified_by !== "manual");
        } else {
          books = books.filter((b) => b.status === status);
        }
      }

      const totalMatched = books.length;
      const items = books.slice(offset, offset + limit);
      emit({
        ok: true,
        total_matched: totalMatched,
        offset,
        limit,
        returned: items.length,
        books: items,
      });
      return;
    }

    case "folders": {
      const depth = Math.max(1, Math.min(5, getNum(flags, "depth", 3)));
      const folders = listInboxFolders(inboxDir, depth);
      emit({ ok: true, inbox_dir: inboxDir, max_depth: depth, count: folders.length, folders });
      return;
    }

    case "delete-books": {
      const rawBooks = getStr(flags, "books");
      if (!rawBooks.trim()) throw new Error("必须提供 --books \"书1,书2\"");
      const deleteInbox = getBool(flags, "delete-inbox");
      const names = rawBooks
        .split(/[,，\n]/)
        .map((s) => s.trim())
        .filter(Boolean);
      const removed = names.map((n) => purgeBookArtifacts(rootDir, n, deleteInbox));
      const removedSet = new Set(removed.map((r) => r.book));
      const manifest = loadManifest(outDir);
      if (manifest) {
        manifest.books = manifest.books.filter((b) => !removedSet.has(b.book));
        saveManifest(outDir, manifest);
      }
      emit({ ok: true, removed_count: removed.length, removed });
      return;
    }

    case "delete-folder": {
      const rel = getStr(flags, "folder").trim().replace(/\\/g, "/").replace(/^\/+/, "");
      if (!rel || rel === "." || rel.includes("..")) throw new Error(`非法目录路径: ${rel}`);
      const targetAbs = path.resolve(inboxDir, rel);
      const inboxAbs = path.resolve(inboxDir);
      if (!targetAbs.startsWith(inboxAbs + path.sep) || !fs.existsSync(targetAbs) || !fs.statSync(targetAbs).isDirectory()) {
        throw new Error(`inbox 下不存在该目录: ${rel}`);
      }
      const purgeLibrary = getBool(flags, "purge-library");
      fs.rmSync(targetAbs, { recursive: true, force: true });

      const purgedBooks: string[] = [];
      if (purgeLibrary) {
        const prefix = `inbox/${rel}/`.toLowerCase();
        const books = scanLibraryBooks(rootDir);
        for (const b of books) {
          const srcNorm = b.source_file.replace(/\\/g, "/").toLowerCase();
          if (srcNorm.startsWith(prefix)) {
            purgeBookArtifacts(rootDir, b.book, false);
            purgedBooks.push(b.book);
          }
        }
        const manifest = loadManifest(outDir);
        if (manifest && purgedBooks.length) {
          const pSet = new Set(purgedBooks);
          manifest.books = manifest.books.filter((b) => !pSet.has(b.book));
          saveManifest(outDir, manifest);
        }
      }
      emit({ ok: true, deleted_folder: rel, purged_library_books: purgedBooks.length, books: purgedBooks });
      return;
    }

    case "prune-orphans": {
      const dryRun = getBool(flags, "dry-run");
      const orphans: Array<{ book: string; missing_source: string }> = [];
      if (fs.existsSync(outDir)) {
        for (const ent of fs.readdirSync(outDir, { withFileTypes: true })) {
          if (!ent.isDirectory() || ent.name.startsWith("_")) continue;
          const bookDir = path.join(outDir, ent.name);
          const meta = readJsonSafe<{ source_file?: string }>(path.join(bookDir, "source_meta.json"));
          const legacyTxt = path.join(bookDir, "原文", "原文.txt");
          if (meta?.source_file) {
            const srcAbs = path.resolve(rootDir, meta.source_file);
            if (!fs.existsSync(srcAbs) && !fs.existsSync(legacyTxt)) {
              orphans.push({ book: ent.name, missing_source: meta.source_file });
            }
          }
        }
      }
      if (!dryRun && orphans.length) {
        const oSet = new Set<string>();
        for (const o of orphans) {
          purgeBookArtifacts(rootDir, o.book, false);
          oSet.add(o.book);
        }
        const manifest = loadManifest(outDir);
        if (manifest) {
          manifest.books = manifest.books.filter((b) => !oSet.has(b.book));
          saveManifest(outDir, manifest);
        }
      }
      emit({ ok: true, dry_run: dryRun, orphan_count: orphans.length, orphans });
      return;
    }

    case "plan": {
      const modeRaw = (getStr(flags, "mode", "auto") as BatchMode);
      if (!["auto", "spotlight", "full", "arc", "sampled", "golden"].includes(modeRaw)) {
        throw new Error(`非法 --mode: ${modeRaw}`);
      }
      let chapterRange: [number, number] | null = null;
      const chArg = getStr(flags, "chapters");
      if (chArg) {
        const m = /^(\d+)-(\d+)$/.exec(chArg.trim());
        if (!m) throw new Error(`非法 --chapters: ${chArg}`);
        chapterRange = [parseInt(m[1], 10), parseInt(m[2], 10)];
      }
      const prevCwd = process.cwd();
      try {
        process.chdir(rootDir);
        const manifest = buildBatchPlan({
          inboxDir: getStr(flags, "inbox", "inbox"),
          outRoot: getStr(flags, "out", "拆文库"),
          mode: modeRaw,
          arcChapters: getNum(flags, "arc-chapters", 60),
          chapterRange,
          maxBatchChars: getNum(flags, "max-batch-chars", 12000),
          maxBatchChapters: getNum(flags, "max-batch-chapters", 5),
          allowSingleChapter: getBool(flags, "allow-single-chapter"),
        });
        emit({
          ok: true,
          mode: manifest.mode,
          books_total: manifest.books_total,
          books_holdout: manifest.books_holdout,
          batches_total: manifest.batches_total,
          batches_done: manifest.batches_done,
          batches_pending: manifest.batches_pending,
          skipped_files: manifest.skipped_files?.length || 0,
          estimated_input_tokens: manifest.estimated_input_tokens,
          dashboard: path.join(outDir, "BATCH_DASHBOARD.md"),
        });
      } finally {
        process.chdir(prevCwd);
      }
      return;
    }

    case "locate-scenes": {
      const book = safeBaseName(getStr(flags, "book"));
      const rawKw = getStr(flags, "keywords").trim();
      if (!rawKw) throw new Error("必须提供 --keywords \"名场面1,名场面2,...\"");
      const bookDir = path.join(outDir, book);
      if (!fs.existsSync(bookDir)) throw new Error(`拆文库中不存在《${book}》，请先运行 plan`);
      const keywords = rawKw
        .split(/[,，;\n]+/)
        .map((s) => s.trim())
        .filter(Boolean);
      const res = locateScenesInBook(bookDir, rootDir, keywords, {
        before: getNum(flags, "before", 2),
        after: getNum(flags, "after", 2),
        topPerKeyword: getNum(flags, "top", 1),
        openingChapters: getNum(flags, "opening", 8),
      });
      emit({ ok: true, book, ...res });
      return;
    }

    case "scout-chapters": {
      const book = safeBaseName(getStr(flags, "book"));
      const bookDir = path.join(outDir, book);
      if (!fs.existsSync(bookDir)) throw new Error(`拆文库中不存在《${book}》，请先运行 plan`);
      const stratRaw = getStr(flags, "strategy", "mixed");
      const strategy = stratRaw === "anomaly" || stratRaw === "random" ? stratRaw : "mixed";
      const seedRaw = getStr(flags, "seed");
      const res = scoutChaptersInBook(bookDir, rootDir, {
        count: getNum(flags, "count", 6),
        strategy,
        skipHead: getNum(flags, "skip-head", 10),
        seed: seedRaw ? parseInt(seedRaw, 10) : undefined,
        previewChars: getNum(flags, "preview-chars", 900),
        before: getNum(flags, "before", 2),
        after: getNum(flags, "after", 2),
      });
      emit({ ok: true, book, ...res });
      return;
    }

    case "plan-windows": {
      const book = safeBaseName(getStr(flags, "book"));
      const bookDir = path.join(outDir, book);
      const idxPath = path.join(bookDir, "chapter_index.csv");
      const metricsPath = path.join(bookDir, "metrics.json");
      if (!fs.existsSync(idxPath) || !fs.existsSync(metricsPath)) {
        throw new Error(`未找到《${book}》的索引或量化文件，请先运行 plan`);
      }

      const manifest = loadManifest(outDir);
      const existingPlan = manifest?.books.find((b) => b.book === book);
      if (existingPlan?.is_holdout) {
        throw new Error(`《${book}》在 inbox/holdout 留出盲测集中，严禁规划拆书批次`);
      }

      const csvRaw = parseCsvIndex(idxPath) as Array<Record<string, string>>;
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
      const metricsReport = JSON.parse(fs.readFileSync(metricsPath, "utf8")) as QuantReport;
      const cls = readJsonSafe<BookClassification>(path.join(bookDir, "classification.json"));

      const windowsArg = getStr(flags, "windows").trim();
      const autoMode = getBool(flags, "auto") || !windowsArg;
      const defaultReason = getStr(flags, "reason", "高光窗口精拆");
      let windows: ChapterWindow[];
      let selected: number[];
      let reasonMap = new Map<number, string>();

      if (autoMode) {
        // --auto 时若不想受旧 spotlight_windows.json 影响，忽略已存文件直接按 0-Token 规则重算
        const savedPath = path.join(bookDir, "spotlight_windows.json");
        if (getBool(flags, "auto") && fs.existsSync(savedPath)) fs.rmSync(savedPath, { force: true });
        const sp = buildSpotlightSelection(rows, metricsReport, bookDir);
        windows = sp.windows;
        selected = sp.selected;
        reasonMap = sp.reasonMap;
      } else {
        windows = parseWindowSpec(windowsArg, rows.length, defaultReason);
        selected = [];
        for (const w of windows) {
          for (let ch = w.start; ch <= w.end; ch += 1) {
            selected.push(ch);
            reasonMap.set(ch, w.reason);
          }
        }
      }

      const savedFile = saveSpotlightWindows(bookDir, book, windows);
      const maxBatchChars = Math.max(2000, getNum(flags, "max-batch-chars", manifest?.max_batch_chars || 12000));
      const maxBatchChapters = Math.max(1, getNum(flags, "max-batch-chapters", manifest?.max_batch_chapters || 5));

      const rowByCh = new Map(rows.map((r) => [r.chapter, r]));
      const evidenceDir = path.join(bookDir, "evidence");
      const batchesDir = path.join(bookDir, "_batches");
      fs.mkdirSync(evidenceDir, { recursive: true });
      fs.mkdirSync(batchesDir, { recursive: true });

      const coveredChapters = collectCoveredChaptersFromEvidenceDir(evidenceDir);
      const groups: number[][] = [];
      let current: number[] = [];
      let currentChars = 0;

      for (const ch of selected) {
        const row = rowByCh.get(ch);
        if (!row || row.status === "empty") continue;
        const chChars = row.char_count;
        const isContiguous = current.length === 0 || ch === current[current.length - 1] + 1;
        const exceeds =
          current.length >= maxBatchChapters ||
          (current.length > 0 && currentChars + chChars > maxBatchChars) ||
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
        const first = String(chList[0]).padStart(4, "0");
        const last = String(chList[chList.length - 1]).padStart(4, "0");
        const batchId = first === last ? `batch-c${first}` : `batch-c${first}-${last}`;
        const batchFile = path.join(batchesDir, `${batchId}.txt`);
        const evidenceFile = path.join(evidenceDir, `${batchId}.jsonl`);

        let batchChars = 0;
        for (const ch of chList) batchChars += rowByCh.get(ch)!.char_count;

        if (!fs.existsSync(batchFile)) {
          if (!cachedLines) cachedLines = physicalLines(readBookNormalizedText(bookDir, rootDir));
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

        const alreadyDone = isValidEvidenceFile(evidenceFile) || chList.every((c) => coveredChapters.has(c));
        const rangeLabel = chList.length === 1 ? `第${chList[0]}章` : `第${chList[0]}-${chList[chList.length - 1]}章`;
        const reasons = [...new Set(chList.map((c) => reasonMap.get(c) || "").filter(Boolean))].join("+");

        batches.push({
          batch_id: batchId,
          book,
          chapters: chList,
          chapter_range: rangeLabel,
          chars: batchChars,
          batch_file: path.relative(rootDir, batchFile),
          evidence_file: path.relative(rootDir, evidenceFile),
          status: alreadyDone ? "done" : "pending",
          selection_reason: reasons,
          craft_focus: cls?.craft_focus,
        });
      }

      const doneCount = batches.filter((b) => b.status === "done").length;
      const pendingCount = batches.length - doneCount;
      const pendingChars = batches.filter((b) => b.status === "pending").reduce((s, b) => s + b.chars, 0);
      const estimatedInputTokens = Math.round(pendingChars * 1.35 + pendingCount * 900);

      if (manifest && existingPlan) {
        existingPlan.effective_mode = "spotlight";
        existingPlan.selected_chapters = selected;
        existingPlan.batches = batches;
        existingPlan.batches_total = batches.length;
        existingPlan.batches_done = doneCount;
        existingPlan.batches_pending = pendingCount;
        existingPlan.arcs_required = selected.length > 30 ? Math.ceil(selected.length / 30) : 0;
        saveManifest(outDir, manifest);
      }

      emit({
        ok: true,
        book,
        effective_mode: "spotlight",
        spotlight_file: savedFile,
        total_chapters: rows.length,
        selected_chapters_count: selected.length,
        windows,
        batches_total: batches.length,
        batches_done: doneCount,
        batches_pending: pendingCount,
        estimated_input_tokens: estimatedInputTokens,
        batches: batches.map((b) => ({
          batch_id: b.batch_id,
          chapter_range: b.chapter_range,
          chars: b.chars,
          status: b.status,
          selection_reason: b.selection_reason,
        })),
      });
      return;
    }

    case "classify-slice": {
      const book = safeBaseName(getStr(flags, "book"));
      const bookDir = path.join(outDir, book);
      const idxPath = path.join(bookDir, "chapter_index.csv");
      if (!fs.existsSync(idxPath)) throw new Error(`未找到《${book}》的章节索引，请先运行 plan`);
      const maxChapters = Math.max(1, getNum(flags, "chapters", 3));
      const maxChars = Math.max(1000, getNum(flags, "max-chars", 6000));

      const rows = parseCsvIndex(idxPath) as Array<Record<string, string>>;
      const lines = physicalLines(readBookNormalizedText(bookDir, rootDir));
      const chunks: string[] = [];
      let usedChars = 0;
      for (const r of rows.slice(0, maxChapters)) {
        const s = parseInt(r.start_line, 10);
        const e = parseInt(r.end_line, 10);
        const chText = lines.slice(s - 1, e).join("\n");
        const remaining = maxChars - usedChars;
        if (remaining <= 0) break;
        const part = chText.slice(0, remaining);
        chunks.push(`### 第${r.chapter}章 ${r.title || ""}\n${part}`);
        usedChars += part.length;
      }
      const metrics = readJsonSafe<QuantReport>(path.join(bookDir, "metrics.json"));
      const currentCls = readJsonSafe<BookClassification>(path.join(bookDir, "classification.json"));
      emit({
        ok: true,
        book,
        total_chapters: rows.length,
        metrics_overall: metrics?.overall || null,
        current_classification: currentCls,
        opening_slice: chunks.join("\n\n"),
      });
      return;
    }

    case "set-classification": {
      const book = safeBaseName(getStr(flags, "book"));
      const genre = getStr(flags, "genre").trim();
      if (!genre) throw new Error("必须提供 --genre \"流派名\"");
      const bookDir = path.join(outDir, book);
      if (!fs.existsSync(bookDir)) throw new Error(`拆文库中不存在《${book}》`);

      const clsPath = path.join(bookDir, "classification.json");
      const existing = readJsonSafe<BookClassification>(clsPath);
      const channelRaw = getStr(flags, "channel", existing?.channel || "男频") as StoryChannel;
      const modeRaw = getStr(flags, "mode", existing?.recommended_mode || "sampled") as Exclude<BatchMode, "auto">;
      const focusRaw = getStr(flags, "focus");
      const subTagsRaw = getStr(flags, "sub-tags");
      const byRaw = getStr(flags, "by", "llm") === "manual" ? "manual" : "llm";

      const updated: BookClassification = {
        book,
        source_sha256: existing?.source_sha256 || "",
        classified_by: byRaw,
        primary_genre: genre,
        sub_tags: subTagsRaw
          ? subTagsRaw.split(/[,，]/).map((s) => s.trim()).filter(Boolean)
          : existing?.sub_tags || [],
        channel: ["男频", "女频", "双通道"].includes(channelRaw) ? channelRaw : "男频",
        recommended_mode: ["spotlight", "full", "arc", "sampled", "golden"].includes(modeRaw) ? modeRaw : "spotlight",
        craft_focus: focusRaw
          ? focusRaw.split(/[,，]/).map((s) => s.trim()).filter(Boolean)
          : existing?.craft_focus || ["开篇钩子", "信息释放与悬念", "对白推拉"],
        target_scope: getStr(flags, "target-scope", existing?.target_scope || "按题材推荐深度取证"),
        rationale: getStr(flags, "rationale", existing?.rationale || "由 Agent 原生判定"),
      };
      atomicWriteText(clsPath, JSON.stringify(updated, null, 2));

      const manifest = loadManifest(outDir);
      if (manifest) {
        const rec = manifest.books.find((b) => b.book === book);
        if (rec) {
          rec.classification = updated;
          saveManifest(outDir, manifest);
        }
      }
      emit({ ok: true, book, classification: updated });
      return;
    }

    case "book-status": {
      const book = safeBaseName(getStr(flags, "book"));
      const bookDir = path.join(outDir, book);
      if (!fs.existsSync(bookDir)) throw new Error(`拆文库中不存在《${book}》`);
      const manifest = loadManifest(outDir);
      const planRec = manifest?.books.find((b) => b.book === book);
      const cls = readJsonSafe<BookClassification>(path.join(bookDir, "classification.json"));
      const metrics = readJsonSafe<QuantReport>(path.join(bookDir, "metrics.json"));
      const evItems = loadBookEvidenceItems(path.join(bookDir, "evidence"));
      const arcsDir = path.join(bookDir, "arcs");
      const arcFiles = fs.existsSync(arcsDir) ? fs.readdirSync(arcsDir).filter((f) => f.endsWith(".md")).sort() : [];
      emit({
        ok: true,
        book,
        is_holdout: Boolean(planRec?.is_holdout),
        source_path: resolveBookSourcePath(bookDir, rootDir),
        classification: cls,
        total_chapters: planRec?.total_chapters || metrics?.chapters?.length || 0,
        total_chars: planRec?.total_chars || metrics?.overall?.chars || 0,
        metrics_overall: metrics?.overall || null,
        batches_total: planRec?.batches_total || 0,
        batches_done: planRec?.batches_done || 0,
        batches_pending: planRec?.batches_pending || 0,
        evidence_count: evItems.length,
        arcs_count: arcFiles.length,
        has_report: fs.existsSync(path.join(bookDir, "拆文报告.md")),
        has_dna: fs.existsSync(path.join(bookDir, "文风DNA.md")),
        paths: {
          book_dir: bookDir,
          report: path.join(bookDir, "拆文报告.md"),
          dna: path.join(bookDir, "文风DNA.md"),
          metrics_summary: path.join(bookDir, "metrics-summary.md"),
          evidence_dir: path.join(bookDir, "evidence"),
          arcs_dir: arcsDir,
        },
        batches: (planRec?.batches || []).map((b) => ({
          batch_id: b.batch_id,
          chapter_range: b.chapter_range,
          chapters: b.chapters,
          chars: b.chars,
          status: b.status,
        })),
      });
      return;
    }

    case "next-batch": {
      const book = safeBaseName(getStr(flags, "book"));
      const manifest = loadManifest(outDir);
      if (!manifest) throw new Error("尚未生成 拆文库/_batch_plan.json，请先运行 plan");
      const bookPlan = manifest.books.find((b) => b.book === book);
      if (!bookPlan) throw new Error(`_batch_plan.json 中不存在《${book}》`);
      if (bookPlan.is_holdout) throw new Error(`《${book}》在 inbox/holdout 留出盲测集中，严禁进入拆书取证`);

      const batchId = getStr(flags, "batch-id");
      const includeText = getBool(flags, "include-text");
      const allowRerun = getBool(flags, "allow-rerun");
      const returnAll = getBool(flags, "all");
      const evidenceDir = path.join(outDir, book, "evidence");

      if (returnAll) {
        const list = bookPlan.batches
          .filter((b) => allowRerun || b.status === "pending")
          .map((b) => ({
            batch_id: b.batch_id,
            chapter_range: b.chapter_range,
            chapters: b.chapters,
            chars: b.chars,
            status: b.status,
            batch_file: path.resolve(rootDir, b.batch_file),
            evidence_file: path.resolve(rootDir, b.evidence_file),
            craft_focus: b.craft_focus || bookPlan.classification?.craft_focus || [],
          }));
        emit({ ok: true, book, count: list.length, batches: list });
        return;
      }

      let task: BatchTask | undefined;
      if (batchId) {
        task = bookPlan.batches.find((b) => b.batch_id === batchId);
        if (!task) throw new Error(`《${book}》中不存在批次 ${batchId}`);
        if (task.status === "done" && !allowRerun) {
          emit({
            ok: true,
            book,
            already_done: true,
            batch_id: task.batch_id,
            message: "该批次已完成；如需重拆请加 --allow-rerun",
          });
          return;
        }
      } else {
        task = bookPlan.batches.find((b) => b.status === "pending");
      }

      if (!task) {
        emit({
          ok: true,
          book,
          done: true,
          message: "本书全部批次均已完成取证，可进入 aggregate-prep 聚合报告与文风DNA",
          batches_total: bookPlan.batches_total,
          batches_done: bookPlan.batches_done,
        });
        return;
      }

      const batchAbs = path.resolve(rootDir, task.batch_file);
      const evidenceAbs = path.resolve(rootDir, task.evidence_file);
      const priorHint = loadPriorThreadsHint(evidenceDir, task.chapters);
      emit({
        ok: true,
        book,
        done: false,
        batch_id: task.batch_id,
        chapter_range: task.chapter_range,
        chapters: task.chapters,
        chars: task.chars,
        craft_focus: task.craft_focus || bookPlan.classification?.craft_focus || [],
        prior_threads_hint: priorHint,
        batch_file: batchAbs,
        evidence_file: evidenceAbs,
        prompt_template: path.join(rootDir, "prompts", "00-scene-evidence-extract.md"),
        ...(includeText ? { batch_text: fs.readFileSync(batchAbs, "utf8") } : {}),
      });
      return;
    }

    case "save-batch": {
      const book = safeBaseName(getStr(flags, "book"));
      const batchId = getStr(flags, "batch-id").trim();
      const inputArg = getStr(flags, "input").trim();
      if (!batchId || !inputArg) throw new Error("必须提供 --book、--batch-id 和 --input <jsonl文件或->");

      const manifest = loadManifest(outDir);
      if (!manifest) throw new Error("尚未生成 拆文库/_batch_plan.json");
      const bookPlan = manifest.books.find((b) => b.book === book);
      if (!bookPlan) throw new Error(`_batch_plan.json 中不存在《${book}》`);
      if (bookPlan.is_holdout) throw new Error(`《${book}》为留出盲测书，禁止写入取证`);
      const task = bookPlan.batches.find((b) => b.batch_id === batchId);
      if (!task) throw new Error(`《${book}》中不存在批次 ${batchId}`);

      const rawJsonl = inputArg === "-" ? fs.readFileSync(0, "utf8") : fs.readFileSync(resolveCallerPath(inputArg), "utf8");
      const batchAbs = path.resolve(rootDir, task.batch_file);
      const batchText = fs.readFileSync(batchAbs, "utf8");

      const parsed = parseAndValidateJsonlText(rawJsonl);
      if (!parsed.valid) {
        emit({ ok: false, stage: "schema_validation", errors: parsed.errors }, 1);
        return;
      }
      const grounded = verifyQuotesAgainstBatchText(parsed.items, batchText, task.chapters);
      if (!grounded.valid) {
        emit({ ok: false, stage: "quote_grounding", errors: grounded.errors, grounded_count: grounded.groundedCount }, 1);
        return;
      }

      const evidenceAbs = path.resolve(rootDir, task.evidence_file);
      const canonical = parsed.items.map((it) => JSON.stringify(it)).join("\n") + "\n";
      atomicWriteText(evidenceAbs, canonical);

      if (task.status !== "done") {
        task.status = "done";
        bookPlan.batches_done = bookPlan.batches.filter((b) => b.status === "done").length;
        bookPlan.batches_pending = bookPlan.batches_total - bookPlan.batches_done;
        saveManifest(outDir, manifest);
      }

      emit({
        ok: true,
        book,
        batch_id: batchId,
        items_count: parsed.items.length,
        grounded_count: grounded.groundedCount,
        evidence_file: evidenceAbs,
        batches_done: bookPlan.batches_done,
        batches_pending: bookPlan.batches_pending,
      });
      return;
    }

    case "aggregate-prep": {
      const book = safeBaseName(getStr(flags, "book"));
      const bookDir = path.join(outDir, book);
      if (!fs.existsSync(bookDir)) throw new Error(`拆文库中不存在《${book}》`);
      const evDir = path.join(bookDir, "evidence");
      const items = loadBookEvidenceItems(evDir);
      if (!items.length) throw new Error(`《${book}》尚无任何已落盘取证（evidence/*.jsonl）`);

      const maxCh = Math.max(...items.map((i) => i.chapter));
      const arcsDir = path.join(bookDir, "arcs");
      const arcChunks: Array<{ arc_index: number; chapter_range: string; items_count: number; arc_file: string; exists: boolean }> = [];
      if (maxCh > 30) {
        for (let start = 1; start <= maxCh; start += 30) {
          const end = start + 29;
          const chunk = items.filter((i) => i.chapter >= start && i.chapter <= end);
          if (!chunk.length) continue;
          const arcIndex = Math.ceil(start / 30);
          const arcFile = path.join(arcsDir, `arc-${String(arcIndex).padStart(2, "0")}.md`);
          arcChunks.push({
            arc_index: arcIndex,
            chapter_range: `${start}-${end}`,
            items_count: chunk.length,
            arc_file: arcFile,
            exists: fs.existsSync(arcFile),
          });
        }
      }

      const requestedArc = getNum(flags, "arc-index", 0);
      if (requestedArc > 0) {
        const start = (requestedArc - 1) * 30 + 1;
        const end = start + 29;
        const chunk = items.filter((i) => i.chapter >= start && i.chapter <= end);
        emit({
          ok: true,
          book,
          arc_index: requestedArc,
          chapter_range: `${start}-${end}`,
          arc_file: path.join(arcsDir, `arc-${String(requestedArc).padStart(2, "0")}.md`),
          items_count: chunk.length,
          evidence_jsonl: chunk.map((x) => JSON.stringify(x)).join("\n"),
        });
        return;
      }

      const rawMetrics = fs.existsSync(path.join(bookDir, "metrics-summary.md"))
        ? fs.readFileSync(path.join(bookDir, "metrics-summary.md"), "utf8")
        : "";
      const metricsSummaryCompact = rawMetrics.split(/\r?\n/).slice(0, 32).join("\n").slice(0, 2200);
      const cls = readJsonSafe<BookClassification>(path.join(bookDir, "classification.json"));

      emit({
        ok: true,
        book,
        classification: cls,
        evidence_count: items.length,
        max_chapter: maxCh,
        needs_arcs: maxCh > 30,
        arcs: arcChunks,
        metrics_summary_compact: metricsSummaryCompact,
        evidence_preview_if_short: maxCh <= 30 ? items.map((x) => JSON.stringify(x)).join("\n") : undefined,
        targets: {
          report_file: path.join(bookDir, "拆文报告.md"),
          dna_file: path.join(bookDir, "文风DNA.md"),
          arcs_dir: arcsDir,
        },
      });
      return;
    }

    case "distill-prep": {
      const minBooks = Math.max(1, getNum(flags, "min-books", 2));
      const { books, byDim, byGenre, totalItems } = collectCrossBookEvidence(outDir);
      const dossierMd = renderDossierMarkdown(books, byDim, byGenre, totalItems, minBooks);
      const dossierFile = path.join(outDir, "cross-book-dossier.md");
      atomicWriteText(dossierFile, dossierMd);

      const dimsSummary = (Object.entries(DIM_TITLES) as Array<[CraftDim, string]>).map(([dim, label]) => {
        const entries = byDim.get(dim) || [];
        const distinctBooks = [...new Set(entries.map((e) => e.book))];
        const distinctGenres = [...new Set(entries.map((e) => e.genre))];
        let suggestedFolder = "observe_only";
        if (distinctGenres.length >= 2 && distinctBooks.length >= minBooks) suggestedFolder = "01_craft_elements";
        else if (distinctBooks.length >= minBooks) suggestedFolder = "02_genre_specifics";
        return {
          dim,
          label,
          evidence_count: entries.length,
          books_count: distinctBooks.length,
          genres_count: distinctGenres.length,
          genres: distinctGenres,
          suggested_folder: suggestedFolder,
        };
      });

      emit({
        ok: true,
        min_books: minBooks,
        books_count: books.length,
        genres_count: new Set(books.map((b) => b.genre)).size,
        total_evidence_items: totalItems,
        books,
        dims_summary: dimsSummary,
        dossier_file: dossierFile,
        candidates_dir: candidatesDir,
        policy_file: path.join(rootDir, "prompts", "05-memory-policy-novel.md"),
        active_pool_cards: listCardsInDir(poolDir, false).map((c) => ({ rel_path: c.rel_path, description: c.description })),
        pending_candidates: listCardsInDir(candidatesDir, false).map((c) => ({
          rel_path: c.rel_path,
          lines: c.lines,
          lint_ok: c.lint_errors.length === 0,
          description: c.description,
        })),
      });
      return;
    }

    case "pool-list": {
      const withContent = getBool(flags, "with-content");
      const cards = listCardsInDir(poolDir, withContent);
      emit({ ok: true, pool_dir: poolDir, count: cards.length, cards });
      return;
    }

    case "pool-audit": {
      const report = auditSkillPool(rootDir);
      emit({ ok: true, ...report });
      return;
    }

    case "candidates": {
      const cards = listCardsInDir(candidatesDir, true);
      emit({ ok: true, candidates_dir: candidatesDir, count: cards.length, candidates: cards });
      return;
    }

    case "adopt-card": {
      const candRel = validateCardRelPath(getStr(flags, "candidate"));
      const targetRel = validateCardRelPath(getStr(flags, "target") || candRel);
      const srcAbs = path.join(candidatesDir, candRel);
      if (!fs.existsSync(srcAbs)) throw new Error(`候选卡不存在: ${candRel}`);

      const lintErrors = lintEntry(srcAbs) as string[];
      if (lintErrors.length > 0) {
        emit({ ok: false, candidate: candRel, lint_errors: lintErrors }, 1);
        return;
      }

      const dstAbs = path.join(poolDir, targetRel);
      fs.mkdirSync(path.dirname(dstAbs), { recursive: true });
      fs.copyFileSync(srcAbs, dstAbs);
      fs.rmSync(srcAbs, { force: true });

      let commitOut: { committed: boolean; stdout?: string; stderr?: string } = { committed: false };
      if (getBool(flags, "commit")) {
        const msg = getStr(flags, "message") || `craft(adopt): add ${targetRel}`;
        const res = spawnSync(process.execPath, [path.join(rootDir, "scripts", "commit-skill-pool.mjs"), "-m", msg], {
          cwd: rootDir,
          encoding: "utf8",
        });
        commitOut = { committed: res.status === 0, stdout: (res.stdout || "").trim(), stderr: (res.stderr || "").trim() };
        if (res.status !== 0) {
          emit({ ok: false, adopted: targetRel, commit: commitOut }, 1);
          return;
        }
      }
      emit({ ok: true, adopted: targetRel, dest_file: dstAbs, commit: commitOut });
      return;
    }

    case "reject-card": {
      const candRel = validateCardRelPath(getStr(flags, "candidate"));
      const srcAbs = path.join(candidatesDir, candRel);
      if (!fs.existsSync(srcAbs)) throw new Error(`候选卡不存在: ${candRel}`);
      fs.rmSync(srcAbs, { force: true });
      emit({ ok: true, rejected: candRel });
      return;
    }

    case "retire-card": {
      const cardRel = validateCardRelPath(getStr(flags, "card"));
      const targetAbs = path.join(poolDir, cardRel);
      if (!fs.existsSync(targetAbs)) throw new Error(`技法库中不存在卡片: ${cardRel}`);
      fs.rmSync(targetAbs, { force: true });

      let commitOut: { committed: boolean; stdout?: string; stderr?: string } = { committed: false };
      if (getBool(flags, "commit")) {
        const msg = getStr(flags, "message") || `craft(retire): remove ${cardRel}`;
        const res = spawnSync(process.execPath, [path.join(rootDir, "scripts", "commit-skill-pool.mjs"), "-m", msg], {
          cwd: rootDir,
          encoding: "utf8",
        });
        commitOut = { committed: res.status === 0, stdout: (res.stdout || "").trim(), stderr: (res.stderr || "").trim() };
      }
      emit({ ok: true, retired: cardRel, commit: commitOut });
      return;
    }

    case "export-pack": {
      const format = getStr(flags, "format", "skill") === "prompt" ? "prompt" : "skill";
      const allCards = listCardsInDir(poolDir, true);
      const cardsArg = getStr(flags, "cards");
      let selected = allCards;
      if (cardsArg) {
        const set = new Set(cardsArg.split(/[,，]/).map((s) => s.trim()).filter(Boolean));
        selected = allCards.filter((c) => set.has(c.rel_path));
      }
      if (!selected.length) throw new Error("没有可导出的技法卡");

      const rhythm = buildAnonymousRhythmTargets(rootDir, getStr(flags, "rhythm-book"));
      const slug = (getStr(flags, "name") || "novel-craft-pack").replace(/[^a-zA-Z0-9_-]/g, "-").toLowerCase();
      const renderSection = (title: string, items: typeof selected) => {
        if (!items.length) return "";
        return `## ${title}\n\n${items.map((c) => `### ${c.name.replace(/\.md$/, "")}\n- **触发边界**：${c.description}\n\n${c.rules || ""}`).join("\n\n")}\n`;
      };

      const parts: string[] = [];
      if (format === "skill") {
        parts.push(
          "---",
          `name: ${slug}`,
          `description: "原创中文网文写作技法包（含 ${selected.length} 条抽象技法规则${rhythm.used ? " + 脱敏纯数字节奏目标" : ""}）。仅含叙事手艺方法论，绝不含任何既有作品内容。"`,
          "---",
          "",
          `# ${slug}：原创中文网文写作技法规范`,
          ""
        );
      } else {
        parts.push(
          "# 原创中文网文写作技法指令（零原著引用，纯抽象方法论）",
          "",
          "> 原创原则：仅包含抽象节奏、冲突、对白与视角技法，不含任何既有作品的书名、角色、剧情或语句。",
          ""
        );
      }

      const s1 = renderSection("一、全题材通用基础铁律", selected.filter((c) => c.folder === "00_general_rules"));
      const s2 = renderSection("二、跨流派核心写作手艺", selected.filter((c) => c.folder === "01_craft_elements"));
      const s3 = renderSection("三、特定流派适配技法", selected.filter((c) => c.folder === "02_genre_specifics"));
      if (s1) parts.push(s1);
      if (s2) parts.push(s2);
      if (s3) parts.push(s3);
      if (rhythm.used) parts.push("## 四、脱敏量化节奏目标（纯数字）\n\n" + rhythm.text + "\n");

      const stamp = new Date().toISOString().slice(0, 10);
      const defaultFile = path.join(exportsDir, format === "skill" ? `${slug}-SKILL.md` : `original-craft-prompt-${stamp}.md`);
      const outPath = getStr(flags, "out") ? resolveCallerPath(getStr(flags, "out")) : defaultFile;
      atomicWriteText(outPath, parts.join("\n").trim() + "\n");
      emit({ ok: true, format, cards_used: selected.length, rhythm_targets_used: rhythm.used, out_file: outPath });
      return;
    }

    case "eval-prep": {
      const book = safeBaseName(getStr(flags, "book"));
      const chapter = Math.max(1, getNum(flags, "chapter", 1));
      const allowNonHoldout = getBool(flags, "allow-non-holdout");

      const manifest = loadManifest(outDir);
      const rec = manifest?.books.find((b) => b.book === book);
      const isHoldout = Boolean(rec?.is_holdout) || (fs.existsSync(path.join(inboxDir, "holdout")) && fs.readdirSync(path.join(inboxDir, "holdout")).some((f) => f.includes(book)));
      if (!isHoldout && !allowNonHoldout) {
        throw new Error(`《${book}》不在 inbox/holdout 留出盲测池中；为防止闭卷泄题，请选用 holdout 书或显式加 --allow-non-holdout`);
      }

      const chPad = String(chapter).padStart(2, "0");
      const humanFile = path.join(rootDir, "data", book, "human", `ch${chPad}.txt`);
      if (!fs.existsSync(humanFile)) {
        const bookDir = path.join(outDir, book);
        const idxPath = path.join(bookDir, "chapter_index.csv");
        if (!fs.existsSync(idxPath)) throw new Error(`找不到《${book}》的 chapter_index.csv`);
        const rows = parseCsvIndex(idxPath) as Array<Record<string, string>>;
        const row = rows.find((r) => parseInt(r.chapter, 10) === chapter);
        if (!row) throw new Error(`《${book}》不存在第 ${chapter} 章`);
        const lines = physicalLines(readBookNormalizedText(bookDir, rootDir));
        const text = lines.slice(parseInt(row.start_line, 10) - 1, parseInt(row.end_line, 10)).join("\n") + "\n";
        atomicWriteText(humanFile, text);
      }

      const skeletonFile = path.join(rootDir, "data", book, "skeleton", `ch${chPad}.md`);
      const runDir = path.join(runsDir, `eval-${book}-ch${chPad}-${Date.now()}`);
      fs.mkdirSync(runDir, { recursive: true });
      const cards = listCardsInDir(poolDir, false);

      emit({
        ok: true,
        book,
        chapter,
        is_holdout: isHoldout,
        run_dir: runDir,
        human_file: humanFile,
        skeleton_file: skeletonFile,
        skeleton_exists: fs.existsSync(skeletonFile),
        output_files: {
          arm_a: path.join(runDir, "armA-baseline.md"),
          arm_c: path.join(runDir, "armC-current.md"),
          reads_arm_c: path.join(runDir, "reads-armC.txt"),
          eval_report: path.join(runDir, "eval-report.md"),
        },
        prompts: {
          corrupt: path.join(rootDir, "prompts", "01-corrupt-novel.md"),
          reconstruct: path.join(rootDir, "prompts", "02-reconstruct-novel.md"),
          loss: path.join(rootDir, "prompts", "03-loss-novel.md"),
          update: path.join(rootDir, "prompts", "04-update-novel.md"),
        },
        pool_cards_catalog: cards.map((c) => ({ rel_path: c.rel_path, description: c.description })),
      });
      return;
    }

    case "eval-metrics": {
      const humanPath = getStr(flags, "human");
      const armAPath = getStr(flags, "arm-a");
      const armCPath = getStr(flags, "arm-c");
      const armBPath = getStr(flags, "arm-b");
      if (!humanPath || !armAPath || !armCPath) {
        throw new Error("必须提供 --human、--arm-a 和 --arm-c 文件路径");
      }
      const measure = (p: string): QuantMetrics => analyzeTextBlock(fs.readFileSync(resolveCallerPath(p), "utf8")) as QuantMetrics;
      const mH = measure(humanPath);
      const mA = measure(armAPath);
      const mC = measure(armCPath);
      const mB = armBPath ? measure(armBPath) : null;

      const rows: Array<[string, keyof QuantMetrics]> = [
        ["总字数", "chars"],
        ["段长中位数", "para_len_median"],
        ["<=30字短段%", "le30_pct"],
        [">80字长段%", "gt80_pct"],
        ["单句成段%", "single_sentence_para_pct"],
        ["对话字数%", "dialogue_char_pct"],
        ["感叹+问号/千字", "exclam_question_per_1k"],
        ["廉价过渡词总数", "cheap_transitions_total"],
        ["AI套话总数", "ai_slop_total"],
      ];
      const header = mB ? "| 指标 | 人类原章 | Arm A (无卡) | Arm B (历史) | Arm C (当前) |" : "| 指标 | 人类原章 | Arm A (无卡) | Arm C (当前) |";
      const sep = mB ? "|---|---:|---:|---:|---:|" : "|---|---:|---:|---:|";
      const mdLines = [header, sep];
      for (const [label, key] of rows) {
        if (mB) mdLines.push(`| ${label} | ${mH[key]} | ${mA[key]} | ${mB[key]} | ${mC[key]} |`);
        else mdLines.push(`| ${label} | ${mH[key]} | ${mA[key]} | ${mC[key]} |`);
      }
      emit({
        ok: true,
        metrics: { human: mH, arm_a: mA, ...(mB ? { arm_b: mB } : {}), arm_c: mC },
        markdown_table: mdLines.join("\n"),
      });
      return;
    }

    case "write-context": {
      const genre = getStr(flags, "genre").trim().toLowerCase();
      const cardsArg = getStr(flags, "cards");
      const allCards = listCardsInDir(poolDir, true);
      let chosen = allCards;
      if (cardsArg) {
        const set = new Set(cardsArg.split(/[,，]/).map((s) => s.trim()).filter(Boolean));
        chosen = allCards.filter((c) => set.has(c.rel_path));
      } else if (genre) {
        chosen = allCards.filter(
          (c) =>
            c.folder === "00_general_rules" ||
            c.folder === "01_craft_elements" ||
            c.description.toLowerCase().includes(genre) ||
            (c.rules || "").toLowerCase().includes(genre)
        );
      }

      const rhythm = buildAnonymousRhythmTargets(rootDir, getStr(flags, "rhythm-book"));
      emit({
        ok: true,
        anti_plagiarism_notice: "仅提供抽象写作技法规则与可选脱敏纯数字节奏靶点，严禁带入或模仿任何既有作品的书名、人物、设定或桥段。",
        cards_count: chosen.length,
        rhythm_targets_used: rhythm.used,
        rhythm_targets_text: rhythm.text,
        rhythm_targets: rhythm.targets || null,
        cards: chosen.map((c) => ({
          rel_path: c.rel_path,
          folder: c.folder,
          description: c.description,
          rules: c.rules || "",
        })),
      });
      return;
    }

    case "set-holdout": {
      const book = safeBaseName(getStr(flags, "book"));
      const bookDir = path.join(outDir, book);
      if (!fs.existsSync(bookDir)) throw new Error(`拆文库中不存在《${book}》`);
      const evItems = loadBookEvidenceItems(path.join(bookDir, "evidence"));
      const hasReport = fs.existsSync(path.join(bookDir, "拆文报告.md"));
      const hasDna = fs.existsSync(path.join(bookDir, "文风DNA.md"));
      if (evItems.length > 0 || hasReport || hasDna) {
        throw new Error(`《${book}》已有拆书取证或报告（evidence=${evItems.length}），为防闭卷泄题严禁划入 holdout，请挑一本完全未拆的新书`);
      }

      const srcAbs = resolveBookSourcePath(bookDir, rootDir);
      const inboxAbs = path.resolve(inboxDir);
      if (!srcAbs || !srcAbs.startsWith(inboxAbs + path.sep)) {
        throw new Error(`《${book}》的原文件不在 inbox/ 中，无法自动移入 inbox/holdout/`);
      }
      const holdoutDir = path.join(inboxDir, "holdout");
      fs.mkdirSync(holdoutDir, { recursive: true });
      const destAbs = path.join(holdoutDir, path.basename(srcAbs));
      if (srcAbs.toLowerCase() !== destAbs.toLowerCase()) {
        fs.renameSync(srcAbs, destAbs);
      }

      // 清理旧训练期拆文缓存并重建最小 source_meta.json 指向 holdout
      const relNew = path.relative(rootDir, destAbs);
      const oldMeta = readJsonSafe<Record<string, unknown>>(path.join(bookDir, "source_meta.json")) || {};
      oldMeta.source_file = relNew;
      atomicWriteText(path.join(bookDir, "source_meta.json"), JSON.stringify(oldMeta, null, 2));
      const batchesDir = path.join(bookDir, "_batches");
      if (fs.existsSync(batchesDir)) fs.rmSync(batchesDir, { recursive: true, force: true });

      const manifest = loadManifest(outDir);
      if (manifest) {
        const rec = manifest.books.find((b) => b.book === book);
        if (rec) {
          rec.is_holdout = true;
          rec.source_file = relNew;
          rec.selected_chapters = [];
          rec.batches = [];
          rec.batches_total = 0;
          rec.batches_done = 0;
          rec.batches_pending = 0;
          saveManifest(outDir, manifest);
        }
      }
      emit({ ok: true, book, is_holdout: true, moved_to: relNew });
      return;
    }

    case "golden-three": {
      const bookArg = getStr(flags, "book").trim();
      const fileArg = getStr(flags, "file").trim();
      if (!bookArg && !fileArg) throw new Error("必须提供 --book \"书名\" 或 --file <草稿路径>");

      const chapterInputs: Array<{ chapter: number; title: string; text: string }> = [];
      let label = "";

      if (bookArg) {
        const book = safeBaseName(bookArg);
        label = book;
        const bookDir = path.join(outDir, book);
        const idxPath = path.join(bookDir, "chapter_index.csv");
        if (!fs.existsSync(idxPath)) throw new Error(`未找到《${book}》的 chapter_index.csv`);
        const rows = parseCsvIndex(idxPath) as Array<Record<string, string>>;
        const lines = physicalLines(readBookNormalizedText(bookDir, rootDir));
        for (const r of rows.slice(0, 3)) {
          const s = parseInt(r.start_line, 10);
          const e = parseInt(r.end_line, 10);
          chapterInputs.push({
            chapter: parseInt(r.chapter, 10),
            title: r.title || `第${r.chapter}章`,
            text: lines.slice(s - 1, e).join("\n"),
          });
        }
      } else {
        const absFile = resolveCallerPath(fileArg);
        label = path.basename(absFile);
        const raw = fs.readFileSync(absFile, "utf8");
        const headingRe = /^(?:第[0-9一二三四五六七八九十百千万]+[章回节话][^\n]*|#{1,3}\s*第?[0-9一二三四五六七八九十]+[章回]?[^\n]*)$/gm;
        const matches = [...raw.matchAll(headingRe)];
        if (matches.length >= 2) {
          for (let i = 0; i < Math.min(3, matches.length); i += 1) {
            const start = matches[i].index!;
            const end = i + 1 < matches.length ? matches[i + 1].index! : raw.length;
            chapterInputs.push({
              chapter: i + 1,
              title: matches[i][0].trim(),
              text: raw.slice(start, end).trim(),
            });
          }
        } else {
          chapterInputs.push({ chapter: 1, title: label, text: raw });
        }
      }

      if (!chapterInputs.length) throw new Error("未提取到有效开篇章节内容");

      // 开篇 500 字抓人度检查（签约编辑前 30 秒必看指标）
      const ch1Text = chapterInputs[0].text;
      const ch1Paras = ch1Text
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l && !/^第[0-9一二三四五六七八九十百千万]+[章回节话]/.test(l) && !/^#/.test(l));
      let acc500 = "";
      let maxParaIn500 = 0;
      for (const p of ch1Paras) {
        if (acc500.length >= 500) break;
        const pLen = [...p.replace(/\s+/g, "")].length;
        if (pLen > maxParaIn500) maxParaIn500 = pLen;
        acc500 += (acc500 ? "\n" : "") + p;
      }
      const slice500 = acc500.slice(0, 500);
      const firstQuoteIdx = slice500.search(/[“「"]/);
      const exq500 = (slice500.match(/[！？!?]/g) || []).length;
      const infoDumpRisk =
        maxParaIn500 > 100 || (firstQuoteIdx === -1 && exq500 === 0) || (firstQuoteIdx > 260 && maxParaIn500 >= 75);

      const editorialFlags: string[] = [];
      if (maxParaIn500 > 120) editorialFlags.push(`劝退预警：开篇前500字出现 ${maxParaIn500} 字超长段，疑似世界观说明书`);
      if (firstQuoteIdx === -1) editorialFlags.push("节奏提醒：开篇前500字无人物对白，建议确认是否有足够强的动作/危机钩子");

      const chapterAudits = chapterInputs.map((ch) => {
        const m = analyzeTextBlock(ch.text, { skipFirstHeadingLine: true }) as QuantMetrics;
        const d = diagnoseDraftParagraphs(ch.text);
        const ps = ch.text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
        const endingPreview = ps.slice(-2).join(" / ").slice(0, 140);
        if (d.ending_has_summary_slop) editorialFlags.push(`第${ch.chapter}章章尾踩中总结/升华腔，削弱翻页钩子`);
        if (d.exposition_streaks > 0) editorialFlags.push(`第${ch.chapter}章存在 ${d.exposition_streaks} 处连续说明灌水区`);
        if (m.ai_slop_total + d.structural_ai_total >= 3) {
          editorialFlags.push(`第${ch.chapter}章 AI 味偏重（显性${m.ai_slop_total} + 隐性结构腔${d.structural_ai_total}）`);
        }
        return {
          chapter: ch.chapter,
          title: ch.title,
          chars: m.chars,
          para_len_median: m.para_len_median,
          gt80_pct: m.gt80_pct,
          dialogue_char_pct: m.dialogue_char_pct,
          exclam_question_per_1k: m.exclam_question_per_1k,
          ai_slop_total: m.ai_slop_total,
          structural_ai_total: d.structural_ai_total,
          exposition_streaks: d.exposition_streaks,
          ending_has_summary_slop: d.ending_has_summary_slop,
          ending_preview: endingPreview,
        };
      });

      emit({
        ok: true,
        target: label,
        chapters_checked: chapterAudits.length,
        opening_500_audit: {
          chars_checked: [...slice500.replace(/\s+/g, "")].length,
          first_dialogue_char: firstQuoteIdx === -1 ? null : firstQuoteIdx,
          first_500_exclam_question: exq500,
          max_para_len_in_500: maxParaIn500,
          info_dump_risk: infoDumpRisk,
        },
        chapters: chapterAudits,
        editorial_flags: editorialFlags.length ? editorialFlags : ["黄金三章基础量化与开篇抓人度无明显劝退红灯"],
      });
      return;
    }

    case "check-draft": {
      const fileArg = getStr(flags, "file");
      const textArg = getStr(flags, "text");
      if (!fileArg && !textArg) throw new Error("必须提供 --file <草稿路径> 或 --text \"草稿文本\"");
      const text = fileArg ? fs.readFileSync(resolveCallerPath(fileArg), "utf8") : textArg;
      const longLimit = Math.max(40, getNum(flags, "long-limit", 80));
      const metrics = analyzeTextBlock(text) as QuantMetrics;
      const diagnosis = diagnoseDraftParagraphs(text, { longParaLimit: longLimit });
      const rhythm = buildAnonymousRhythmTargets(rootDir, getStr(flags, "rhythm-book"));
      const deltas: Record<string, number> = {};
      if (rhythm.targets) {
        for (const [k, targetVal] of Object.entries(rhythm.targets)) {
          const cur = Number((metrics as unknown as Record<string, unknown>)[k]);
          if (Number.isFinite(cur)) deltas[k] = Number((cur - targetVal).toFixed(2));
        }
      }
      emit({
        ok: true,
        metrics,
        diagnosis,
        rhythm_targets_used: rhythm.used,
        rhythm_targets: rhythm.targets || null,
        rhythm_deltas: rhythm.used ? deltas : null,
      });
      return;
    }

    default:
      emit({ ok: false, error: `未知子命令: ${command}`, hint: "运行 node scripts/agent-cli.ts help 查看全部命令" }, 1);
  }
}

try {
  main();
} catch (err) {
  process.stdout.write(JSON.stringify({ ok: false, error: (err as Error).message || String(err) }, null, 2) + "\n");
  process.exit(1);
}
