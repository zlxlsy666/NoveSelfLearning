#!/usr/bin/env node
/**
 * NovelCraft Studio 本地 Web 工作台服务端（Node 24 原生 TypeScript，零第三方依赖）。
 * 用法: node scripts/ui-server.ts [--port 3737]
 */
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { buildBatchPlan } from "./batch-plan.ts";
import { sanitizeBookTitle } from "./chapter-index.mjs";
import { lintEntry, lintPool } from "./lint-skill-pool.mjs";
import { LlmClient, loadDotEnv, resolveLlmConfig, resolveProviderApiKey } from "./lib/llm-client.ts";
import { LLM_PROVIDERS, getProviderPreset, inferProviderId, isProviderId } from "./lib/providers.ts";
import { parseAndValidateJsonlText } from "./lib/evidence.ts";
import { parseEpubBuffer } from "./lib/epub-parser.ts";
import { auditSkillPool } from "./audit-skill-pool.ts";
import { runPlaygroundCritique, runPlaygroundDraft } from "./craft-playground.ts";
import type { BookClassification, QuantReport, UsageLogEntry } from "./lib/types.ts";

const ROOT_DIR = process.cwd();
const UI_DIR = path.join(ROOT_DIR, "ui");
const INBOX_DIR = path.join(ROOT_DIR, "inbox");
const OUT_DIR = path.join(ROOT_DIR, "拆文库");
const POOL_DIR = path.join(ROOT_DIR, "技法库");
const CANDIDATES_DIR = path.join(ROOT_DIR, "runs", "cross-book-candidates");
const RUNS_DIR = path.join(ROOT_DIR, "runs");
const EXPORTS_DIR = path.join(ROOT_DIR, "exports");

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
};

interface JobState {
  id: string;
  action: string;
  command: string;
  status: "idle" | "running" | "done" | "error" | "stopped";
  started_at: string | null;
  ended_at: string | null;
  exit_code: number | null;
  logs: string[];
}

let activeChild: ChildProcess | null = null;
const sseClients = new Set<http.ServerResponse>();
const jobState: JobState = {
  id: "",
  action: "",
  command: "",
  status: "idle",
  started_at: null,
  ended_at: null,
  exit_code: null,
  logs: [],
};

function broadcastEvent(event: string, payload: unknown): void {
  const data = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const res of sseClients) {
    try {
      res.write(data);
    } catch {
      sseClients.delete(res);
    }
  }
}

function appendJobLog(chunk: string): void {
  const lines = chunk.replace(/\r\n/g, "\n").split("\n");
  for (const line of lines) {
    if (!line) continue;
    jobState.logs.push(line);
    if (jobState.logs.length > 600) jobState.logs.shift();
    broadcastEvent("log", { line });
  }
}

function sendJson(res: http.ServerResponse, status: number, data: unknown): void {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(body);
}

async function readJsonBody(req: http.IncomingMessage, maxBytes = 60 * 1024 * 1024): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error("请求体过大（单文件上限 60MB）"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        const raw = Buffer.concat(chunks).toString("utf8");
        resolve(raw ? (JSON.parse(raw) as Record<string, unknown>) : {});
      } catch (err) {
        reject(new Error("无效 JSON 请求体: " + (err as Error).message));
      }
    });
    req.on("error", reject);
  });
}

function safeBaseName(name: string): string {
  const cleaned = path.basename(name).replace(/[\\/:*?"<>|]/g, "_").trim();
  if (!cleaned || cleaned === "." || cleaned === "..") {
    throw new Error("非法文件名");
  }
  return cleaned;
}

function listInboxBooks(): Array<{ name: string; rel_path: string; size_bytes: number; is_holdout: boolean }> {
  if (!fs.existsSync(INBOX_DIR)) return [];
  const out: Array<{ name: string; rel_path: string; size_bytes: number; is_holdout: boolean }> = [];
  const walk = (dir: string, inHoldout: boolean) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(full, inHoldout || ent.name.toLowerCase() === "holdout");
      } else if (ent.isFile() && /\.(txt|epub)$/i.test(ent.name)) {
        const st = fs.statSync(full);
        out.push({
          name: ent.name,
          rel_path: path.relative(INBOX_DIR, full).replace(/\\/g, "/"),
          size_bytes: st.size,
          is_holdout: inHoldout,
        });
      }
    }
  };
  walk(INBOX_DIR, false);
  return out;
}

function listInboxFoldersAndOrphans() {
  const inboxAbs = path.resolve(INBOX_DIR);
  const folders: Array<{
    rel_path: string;
    name: string;
    depth: number;
    book_files: number;
    total_files: number;
    is_holdout: boolean;
  }> = [];

  const allInboxBookFiles: Array<{ rel: string; abs: string; sanitized: string }> = [];

  const countSubtree = (dir: string): { bookFiles: number; totalFiles: number } => {
    let bookFiles = 0;
    let totalFiles = 0;
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        const sub = countSubtree(full);
        bookFiles += sub.bookFiles;
        totalFiles += sub.totalFiles;
      } else if (ent.isFile()) {
        totalFiles += 1;
        if (/\.(txt|epub)$/i.test(ent.name)) bookFiles += 1;
      }
    }
    return { bookFiles, totalFiles };
  };

  if (fs.existsSync(inboxAbs)) {
    const walk = (dir: string, depth: number, inHoldout: boolean) => {
      for (const ent of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) {
          const rel = path.relative(inboxAbs, full).replace(/\\/g, "/");
          const isHoldout = inHoldout || ent.name.toLowerCase() === "holdout";
          if (depth <= 3) {
            const counts = countSubtree(full);
            folders.push({
              rel_path: rel,
              name: ent.name,
              depth,
              book_files: counts.bookFiles,
              total_files: counts.totalFiles,
              is_holdout: isHoldout,
            });
          }
          walk(full, depth + 1, isHoldout);
        } else if (ent.isFile() && /\.(txt|epub)$/i.test(ent.name)) {
          allInboxBookFiles.push({
            rel: path.relative(ROOT_DIR, full).replace(/\\/g, "/"),
            abs: full,
            sanitized: sanitizeBookTitle(full),
          });
        }
      }
    };
    walk(inboxAbs, 1, false);
  }

  // 检查拆文库中哪些书在 inbox/ 中已不存在（孤儿书）
  const inboxRelSet = new Set(allInboxBookFiles.map((f) => f.rel.toLowerCase()));
  const inboxSanitizedSet = new Set(allInboxBookFiles.map((f) => f.sanitized));

  const planSourceMap = new Map<string, string>();
  const planPath = path.join(OUT_DIR, "_batch_plan.json");
  if (fs.existsSync(planPath)) {
    try {
      const manifest = JSON.parse(fs.readFileSync(planPath, "utf8")) as {
        books?: Array<{ book?: string; source_file?: string }>;
      };
      for (const b of manifest.books || []) {
        if (b.book && b.source_file) planSourceMap.set(b.book, b.source_file.replace(/\\/g, "/"));
      }
    } catch {
      // ignore
    }
  }

  const orphans: Array<{ book: string; has_report: boolean; evidence_count: number; source_file: string }> = [];
  if (fs.existsSync(OUT_DIR)) {
    for (const ent of fs.readdirSync(OUT_DIR, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (!ent.isDirectory() || ent.name.startsWith("_")) continue;
      const book = ent.name;
      const bookDir = path.join(OUT_DIR, book);
      let srcRel = "";
      const metaPath = path.join(bookDir, "source_meta.json");
      if (fs.existsSync(metaPath)) {
        try {
          const m = JSON.parse(fs.readFileSync(metaPath, "utf8")) as { source_file?: string };
          if (m.source_file) srcRel = m.source_file.replace(/\\/g, "/");
        } catch {
          // ignore
        }
      }
      if (!srcRel && planSourceMap.has(book)) srcRel = planSourceMap.get(book)!;

      const existsInInboxByPath = srcRel ? inboxRelSet.has(srcRel.toLowerCase()) : false;
      const existsInInboxByName = inboxSanitizedSet.has(book);
      if (!existsInInboxByPath && !existsInInboxByName) {
        const evDir = path.join(bookDir, "evidence");
        let evCount = 0;
        if (fs.existsSync(evDir)) {
          for (const f of fs.readdirSync(evDir).filter((x) => x.endsWith(".jsonl"))) {
            evCount += fs
              .readFileSync(path.join(evDir, f), "utf8")
              .split(/\r?\n/)
              .filter((l) => l.trim().startsWith("{")).length;
          }
        }
        orphans.push({
          book,
          has_report: fs.existsSync(path.join(bookDir, "拆文报告.md")),
          evidence_count: evCount,
          source_file: srcRel || "（无 inbox 记录）",
        });
      }
    }
  }

  return { folders, orphans };
}

function removeBooksFromPlan(deletedSet: Set<string>): void {
  const planPath = path.join(OUT_DIR, "_batch_plan.json");
  if (!fs.existsSync(planPath) || deletedSet.size === 0) return;
  try {
    const manifestObj = JSON.parse(fs.readFileSync(planPath, "utf8")) as Record<string, unknown>;
    if (!Array.isArray(manifestObj.books)) return;
    const remaining = (manifestObj.books as Array<Record<string, unknown>>).filter(
      (b) => !deletedSet.has(String(b.book))
    );
    manifestObj.books = remaining;
    manifestObj.books_total = remaining.length;
    manifestObj.books_holdout = remaining.filter((b) => Boolean(b.is_holdout)).length;
    manifestObj.batches_total = remaining.reduce((s, b) => s + Number(b.batches_total || 0), 0);
    manifestObj.batches_done = remaining.reduce((s, b) => s + Number(b.batches_done || 0), 0);
    manifestObj.batches_pending = Number(manifestObj.batches_total) - Number(manifestObj.batches_done);
    fs.writeFileSync(planPath, JSON.stringify(manifestObj, null, 2), "utf8");
  } catch {
    // ignore
  }
}

function listLibraryBooks() {
  if (!fs.existsSync(OUT_DIR)) return [];
  const planPath = path.join(OUT_DIR, "_batch_plan.json");
  const planByBook = new Map<string, Record<string, unknown>>();
  if (fs.existsSync(planPath)) {
    try {
      const manifest = JSON.parse(fs.readFileSync(planPath, "utf8")) as { books?: Array<Record<string, unknown>> };
      for (const b of manifest.books || []) {
        planByBook.set(String(b.book), b);
      }
    } catch {
      // ignore corrupted plan
    }
  }

  const books = [];
  for (const ent of fs.readdirSync(OUT_DIR, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!ent.isDirectory() || ent.name.startsWith("_")) continue;
    const bookDir = path.join(OUT_DIR, ent.name);
    const metricsPath = path.join(bookDir, "metrics.json");
    const clsPath = path.join(bookDir, "classification.json");
    const evDir = path.join(bookDir, "evidence");
    const planRec = planByBook.get(ent.name);

    // 优先复用 _batch_plan.json 里的轻量汇总，避免百本书时同步解析几百份大体积 metrics.json
    let metricsOverall: QuantReport["overall"] | null =
      (planRec?.metrics_overall as QuantReport["overall"]) || null;
    let totalChapters = Number(planRec?.total_chapters || 0);
    let totalChars = Number(planRec?.total_chars || 0);
    if (!metricsOverall && fs.existsSync(metricsPath)) {
      try {
        const metrics = JSON.parse(fs.readFileSync(metricsPath, "utf8")) as QuantReport;
        metricsOverall = metrics.overall || null;
        totalChapters = metrics.chapters?.length || totalChapters;
        totalChars = metrics.overall?.chars || totalChars;
      } catch {
        metricsOverall = null;
      }
    }
    let classification: BookClassification | null =
      (planRec?.classification as BookClassification) || null;
    if (!classification && fs.existsSync(clsPath)) {
      try {
        classification = JSON.parse(fs.readFileSync(clsPath, "utf8")) as BookClassification;
      } catch {
        classification = null;
      }
    }
    let evidenceCount = 0;
    if (fs.existsSync(evDir)) {
      for (const f of fs.readdirSync(evDir)) {
        if (!f.endsWith(".jsonl")) continue;
        const raw = fs.readFileSync(path.join(evDir, f), "utf8");
        evidenceCount += raw.split(/\r?\n/).filter((l) => l.trim().startsWith("{")).length;
      }
    }

    books.push({
      book: ent.name,
      is_holdout: Boolean(planRec?.is_holdout),
      total_chapters: totalChapters,
      total_chars: totalChars,
      metrics_overall: metricsOverall,
      classification,
      effective_mode: String(planRec?.effective_mode || classification?.recommended_mode || "auto"),
      batches_total: Number(planRec?.batches_total || 0),
      batches_done: Number(planRec?.batches_done || 0),
      evidence_count: evidenceCount,
      has_report: fs.existsSync(path.join(bookDir, "拆文报告.md")),
      has_dna: fs.existsSync(path.join(bookDir, "文风DNA.md")),
    });
  }
  return books;
}

function getBookDetail(bookName: string) {
  const safe = safeBaseName(bookName);
  const bookDir = path.join(OUT_DIR, safe);
  if (!fs.existsSync(bookDir) || !fs.statSync(bookDir).isDirectory()) {
    return null;
  }
  const readOpt = (p: string) => (fs.existsSync(p) ? fs.readFileSync(p, "utf8") : "");
  const metricsRaw = readOpt(path.join(bookDir, "metrics.json"));
  const clsRaw = readOpt(path.join(bookDir, "classification.json"));

  const evItems: unknown[] = [];
  const evDir = path.join(bookDir, "evidence");
  if (fs.existsSync(evDir)) {
    for (const f of fs.readdirSync(evDir).sort()) {
      if (!f.endsWith(".jsonl")) continue;
      const parsed = parseAndValidateJsonlText(fs.readFileSync(path.join(evDir, f), "utf8"));
      if (parsed.valid) evItems.push(...parsed.items);
    }
  }

  const arcs: Array<{ name: string; content: string }> = [];
  const arcsDir = path.join(bookDir, "arcs");
  if (fs.existsSync(arcsDir)) {
    for (const f of fs.readdirSync(arcsDir).filter((x) => x.endsWith(".md")).sort()) {
      arcs.push({ name: f, content: fs.readFileSync(path.join(arcsDir, f), "utf8") });
    }
  }

  return {
    book: safe,
    classification: clsRaw ? JSON.parse(clsRaw) : null,
    metrics: metricsRaw ? JSON.parse(metricsRaw) : null,
    metrics_summary: readOpt(path.join(bookDir, "metrics-summary.md")),
    report: readOpt(path.join(bookDir, "拆文报告.md")),
    dna: readOpt(path.join(bookDir, "文风DNA.md")),
    evidence: evItems,
    arcs,
  };
}

function parseCardSummary(raw: string): { description: string; rules: string } {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/.exec(raw.trim());
  if (!m) return { description: "", rules: raw.trim() };
  const fm = m[1];
  const body = m[2].replace(/^##\s+Rules\s*\r?\n?/m, "").trim();
  const descMatch = /^description:\s*(.+)$/m.exec(fm);
  return { description: descMatch ? descMatch[1].trim() : "", rules: body };
}

function buildCraftPack(options: {
  cardPaths: string[];
  bookDna?: string;
  format: "prompt" | "skill";
  packName?: string;
}): { filename: string; content: string; cardsUsed: number } {
  const safePaths = options.cardPaths.filter((rel) =>
    /^(00_general_rules|01_craft_elements|02_genre_specifics)\/[a-zA-Z0-9_.-]+\.md$/.test(rel)
  );
  const loaded: Array<{ folder: string; name: string; description: string; rules: string }> = [];
  for (const rel of safePaths) {
    const full = path.join(POOL_DIR, rel);
    if (!fs.existsSync(full)) continue;
    const [folder, name] = rel.split("/");
    const parsed = parseCardSummary(fs.readFileSync(full, "utf8"));
    loaded.push({ folder, name, description: parsed.description, rules: parsed.rules });
  }

  // 严格反抄袭设计：只读取纯数字量化节奏指标（metrics.json），绝不带出任何原书名、角色名、剧情或原文片段
  let rhythmBlock = "";
  if (options.bookDna) {
    const safeBook = safeBaseName(options.bookDna);
    const metricsPath = path.join(OUT_DIR, safeBook, "metrics.json");
    if (fs.existsSync(metricsPath)) {
      const rep = JSON.parse(fs.readFileSync(metricsPath, "utf8")) as QuantReport;
      const o = rep.overall;
      const dLow = Math.max(10, Math.round(o.dialogue_char_pct - 5));
      const dHigh = Math.min(55, Math.round(o.dialogue_char_pct + 5));
      rhythmBlock = [
        "## 四、脱敏量化节奏目标（纯数字参考，不含任何原著内容）",
        "",
        `- **段落颗粒度**：段长中位数控制在 **${Math.round(o.para_len_median)} 字左右**，大于 80 字的长段占比压在 **${Math.min(5, Math.ceil(o.gt80_pct + 1))}% 以内**`,
        `- **断行呼吸感**：单句成段率保持在 **${Math.round(o.single_sentence_para_pct)}% 上下**`,
        `- **对话与叙事配比**：对话字数占比控制在 **${dLow}%–${dHigh}%**`,
        `- **情绪克制度**：感叹号与问号合计密度控制在 **${o.exclam_question_per_1k}/千字 左右**，用动作和情节反差代替标点堆砌`,
        "- **语言纯净度**：高频 AI 套话与廉价转折词目标为 **0 次**",
        "",
      ].join("\n");
    }
  }

  const generalCards = loaded.filter((c) => c.folder === "00_general_rules");
  const craftCards = loaded.filter((c) => c.folder === "01_craft_elements");
  const genreCards = loaded.filter((c) => c.folder === "02_genre_specifics");

  const renderSection = (title: string, items: typeof loaded) => {
    if (!items.length) return "";
    const blocks = items.map(
      (c) => `### ${c.name.replace(/\.md$/, "")}\n- **触发边界**：${c.description}\n\n${c.rules}`
    );
    return `## ${title}\n\n${blocks.join("\n\n")}\n`;
  };

  const parts: string[] = [];
  if (options.format === "skill") {
    const slug = (options.packName || "novel-craft-pack").replace(/[^a-zA-Z0-9_-]/g, "-").toLowerCase() || "novel-craft-pack";
    parts.push(
      "---",
      `name: ${slug}`,
      `description: "原创中文网文写作技法包（含 ${loaded.length} 条抽象技法规则${rhythmBlock ? " + 脱敏量化节奏目标" : ""}）。仅提供结构、节奏与叙事方法论，不含任何既有作品内容。"`,
      "---",
      "",
      `# ${slug}：原创中文网文写作技法规范`,
      ""
    );
  } else {
    parts.push(
      "# 原创中文网文写作技法指令（零原著引用，纯抽象方法论）",
      "",
      "> 原创原则：本指令仅包含从优秀叙事中抽象出的节奏、冲突、对白与视角技法，不含任何既有作品的书名、人物、设定或语句。请完全基于作者自己的原创故事与角色进行独立创作。",
      ""
    );
  }

  const s1 = renderSection("一、全题材通用基础铁律（每章生效）", generalCards);
  const s2 = renderSection("二、跨流派核心写作手艺（命中对应场景时调用）", craftCards);
  const s3 = renderSection("三、特定流派适配技法（仅用于匹配流派）", genreCards);
  if (s1) parts.push(s1);
  if (s2) parts.push(s2);
  if (s3) parts.push(s3);
  if (rhythmBlock) parts.push(rhythmBlock);

  const stamp = new Date().toISOString().slice(0, 10);
  const filename =
    options.format === "skill"
      ? `${(options.packName || "novel-craft-pack").replace(/[^a-zA-Z0-9_-]/g, "-")}-SKILL.md`
      : `original-craft-prompt-${stamp}.md`;

  return {
    filename,
    content: parts.join("\n").trim() + "\n",
    cardsUsed: loaded.length,
  };
}

function listSkillsState() {
  const folders = ["00_general_rules", "01_craft_elements", "02_genre_specifics"];
  const cards: Array<{ folder: string; name: string; rel_path: string; content: string; lint_errors: string[] }> = [];
  for (const folder of folders) {
    const dir = path.join(POOL_DIR, folder);
    if (!fs.existsSync(dir)) continue;
    for (const f of fs.readdirSync(dir).filter((x) => x.endsWith(".md")).sort()) {
      const full = path.join(dir, f);
      cards.push({
        folder,
        name: f,
        rel_path: `${folder}/${f}`,
        content: fs.readFileSync(full, "utf8"),
        lint_errors: lintEntry(full),
      });
    }
  }

  const candidates: Array<{ folder: string; name: string; rel_path: string; content: string; lint_errors: string[] }> = [];
  for (const folder of folders) {
    const dir = path.join(CANDIDATES_DIR, folder);
    if (!fs.existsSync(dir)) continue;
    for (const f of fs.readdirSync(dir).filter((x) => x.endsWith(".md")).sort()) {
      const full = path.join(dir, f);
      candidates.push({
        folder,
        name: f,
        rel_path: `${folder}/${f}`,
        content: fs.readFileSync(full, "utf8"),
        lint_errors: lintEntry(full),
      });
    }
  }

  const poolProblems = fs.existsSync(POOL_DIR) ? lintPool(POOL_DIR) : [];
  let gitLog: string[] = [];
  let gitDirty = false;
  if (fs.existsSync(path.join(POOL_DIR, ".git"))) {
    const logRes = spawnSync("git", ["-C", POOL_DIR, "log", "-n", "12", "--oneline"], { encoding: "utf8" });
    if (logRes.status === 0 && logRes.stdout) {
      gitLog = logRes.stdout.trim().split(/\r?\n/).filter(Boolean);
    }
    const stRes = spawnSync("git", ["-C", POOL_DIR, "status", "--porcelain"], { encoding: "utf8" });
    gitDirty = Boolean(stRes.stdout && stRes.stdout.trim());
  }

  const dossierPath = path.join(OUT_DIR, "cross-book-dossier.md");
  return {
    cards,
    candidates,
    pool_problems: poolProblems,
    git_log: gitLog,
    git_dirty: gitDirty,
    dossier: fs.existsSync(dossierPath) ? fs.readFileSync(dossierPath, "utf8") : "",
  };
}

function summarizeUsageLog() {
  const logPath = path.join(OUT_DIR, "_usage_log.jsonl");
  const totals = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0, calls: 0 };
  const byStage: Record<string, { prompt_tokens: number; completion_tokens: number; total_tokens: number; calls: number }> = {};
  const byBookMap = new Map<string, { book: string; prompt_tokens: number; completion_tokens: number; total_tokens: number; calls: number }>();
  const recent: UsageLogEntry[] = [];

  if (fs.existsSync(logPath)) {
    const lines = fs.readFileSync(logPath, "utf8").split(/\r?\n/).filter((l) => l.trim());
    for (const line of lines) {
      try {
        const entry = JSON.parse(line) as UsageLogEntry;
        const p = Number(entry.prompt_tokens) || 0;
        const c = Number(entry.completion_tokens) || 0;
        const t = Number(entry.total_tokens) || p + c;
        totals.prompt_tokens += p;
        totals.completion_tokens += c;
        totals.total_tokens += t;
        totals.calls += 1;

        const stKey = entry.stage || "unknown";
        if (!byStage[stKey]) {
          byStage[stKey] = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0, calls: 0 };
        }
        byStage[stKey].prompt_tokens += p;
        byStage[stKey].completion_tokens += c;
        byStage[stKey].total_tokens += t;
        byStage[stKey].calls += 1;

        const bkKey = entry.book || "_unknown";
        const bk = byBookMap.get(bkKey) || { book: bkKey, prompt_tokens: 0, completion_tokens: 0, total_tokens: 0, calls: 0 };
        bk.prompt_tokens += p;
        bk.completion_tokens += c;
        bk.total_tokens += t;
        bk.calls += 1;
        byBookMap.set(bkKey, bk);

        recent.push(entry);
      } catch {
        // skip malformed line
      }
    }
  }

  return {
    totals,
    by_stage: byStage,
    by_book: [...byBookMap.values()].sort((a, b) => b.total_tokens - a.total_tokens),
    recent: recent.slice(-20).reverse(),
  };
}

function listClosedBookEvals() {
  if (!fs.existsSync(RUNS_DIR)) return [];
  const evals: Array<{
    run_id: string;
    result: Record<string, unknown> | null;
    report: string;
  }> = [];
  const dirs = fs
    .readdirSync(RUNS_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory() && d.name.startsWith("eval-"))
    .map((d) => d.name)
    .sort((a, b) => b.localeCompare(a));

  for (const name of dirs) {
    const dir = path.join(RUNS_DIR, name);
    const resPath = path.join(dir, "eval-result.json");
    const repPath = path.join(dir, "eval-report.md");
    let result: Record<string, unknown> | null = null;
    if (fs.existsSync(resPath)) {
      try {
        result = JSON.parse(fs.readFileSync(resPath, "utf8")) as Record<string, unknown>;
      } catch {
        result = null;
      }
    }
    const report = fs.existsSync(repPath) ? fs.readFileSync(repPath, "utf8") : "";
    if (result || report) {
      evals.push({ run_id: name, result, report });
    }
  }
  return evals;
}

function rebuildDefaultBatchPlan() {
  return buildBatchPlan({
    help: false,
    inboxDir: "inbox",
    outRoot: "拆文库",
    mode: "auto",
    arcChapters: 60,
    chapterRange: null,
    maxBatchChars: 12000,
    maxBatchChapters: 5,
    allowSingleChapter: true,
  });
}

function maskApiKey(rawKey: string): string {
  const key = rawKey || "";
  if (key.length > 8) return `${key.slice(0, 4)}****${key.slice(-4)}`;
  return key ? "****" : "";
}

function getMaskedSettings() {
  const cfg = resolveLlmConfig(ROOT_DIR);
  const fileEnv = loadDotEnv(ROOT_DIR);
  const providers = LLM_PROVIDERS.map((preset) => {
    const key = (process.env[preset.keyEnv] || fileEnv[preset.keyEnv] || "").trim();
    return {
      id: preset.id,
      label: preset.label,
      baseUrl: preset.baseUrl,
      fastModel: preset.fastModel,
      strongModel: preset.strongModel,
      keyEnv: preset.keyEnv,
      keyHint: preset.keyHint,
      hasApiKey: Boolean(key),
      apiKeyMasked: maskApiKey(key),
    };
  });
  const active = providers.find((p) => p.id === cfg.provider) || providers[0];
  const genericKey = (process.env.LLM_API_KEY || fileEnv.LLM_API_KEY || "").trim();
  return {
    provider: active.id,
    providers,
    baseUrl: cfg.baseUrl,
    hasApiKey: Boolean(cfg.apiKey),
    apiKeyMasked: maskApiKey(cfg.apiKey),
    // provider：当前供应商有专属 Key；generic：用 LLM_API_KEY 兜底；none：都没配
    keySource: active.hasApiKey ? "provider" : genericKey ? "generic" : "none",
    hasGenericKey: Boolean(genericKey),
    fastModel: cfg.fastModel,
    strongModel: cfg.strongModel,
    timeoutMs: cfg.timeoutMs,
    proxyUrl: cfg.proxyUrl || "",
  };
}

function saveDotEnvSettings(input: Record<string, unknown>) {
  const existing = loadDotEnv(ROOT_DIR);
  const requestedProvider = String(input.provider || existing.LLM_PROVIDER || "").trim();
  const requestedBase = String(input.baseUrl || "").trim();
  const providerId = isProviderId(requestedProvider)
    ? requestedProvider
    : inferProviderId(requestedBase || existing.LLM_BASE_URL || "");
  const preset = getProviderPreset(providerId);

  const rawInputKey = typeof input.apiKey === "string" ? input.apiKey.trim() : "";
  const nextBase = (requestedBase || String(existing.LLM_BASE_URL || "").trim() || preset.baseUrl).trim();
  const nextFast = String(input.fastModel || existing.LLM_FAST_MODEL || preset.fastModel).trim();
  const nextStrong = String(input.strongModel || existing.LLM_STRONG_MODEL || preset.strongModel).trim();
  const nextTimeout = String(input.timeoutMs || existing.LLM_TIMEOUT_MS || "120000").trim();
  const nextProxy = typeof input.proxyUrl === "string" ? input.proxyUrl.trim() : existing.LLM_PROXY_URL || "";

  const env: Record<string, string> = { ...existing };
  env.LLM_PROVIDER = preset.id;
  env.LLM_BASE_URL = nextBase;
  if (rawInputKey && !rawInputKey.includes("****")) {
    // Key 按供应商分别落盘：切换供应商时互不覆盖
    env[preset.keyEnv] = rawInputKey;
  }
  env.LLM_FAST_MODEL = nextFast;
  env.LLM_STRONG_MODEL = nextStrong;
  env.LLM_TIMEOUT_MS = nextTimeout;
  env.LLM_PROXY_URL = nextProxy;

  // 已知键固定顺序在前，其余自定义键原样保留，避免覆盖用户的额外配置
  const orderedKeys = [
    "LLM_PROVIDER",
    "LLM_BASE_URL",
    "LLM_API_KEY",
    "OPENCODE_API_KEY",
    "DEEPSEEK_API_KEY",
    "LLM_FAST_MODEL",
    "LLM_STRONG_MODEL",
    "LLM_TIMEOUT_MS",
    "LLM_PROXY_URL",
  ];
  const lines = ["# 由 NovelCraft Studio 界面自动保存（已加入 .gitignore）"];
  const written = new Set<string>();
  for (const key of orderedKeys) {
    if (env[key] !== undefined) {
      lines.push(`${key}=${env[key]}`);
      written.add(key);
    }
  }
  for (const [key, value] of Object.entries(env)) {
    if (!written.has(key)) lines.push(`${key}=${value}`);
  }
  lines.push("");

  fs.writeFileSync(path.join(ROOT_DIR, ".env"), lines.join("\n"), "utf8");
  return getMaskedSettings();
}

function startBackgroundJob(action: string, nodeArgs: string[]) {
  if (activeChild) {
    throw new Error("当前已有任务正在运行，请等待完成或先点击停止任务");
  }
  jobState.id = String(Date.now());
  jobState.action = action;
  jobState.command = `node ${nodeArgs.join(" ")}`;
  jobState.status = "running";
  jobState.started_at = new Date().toISOString();
  jobState.ended_at = null;
  jobState.exit_code = null;
  jobState.logs = [`> ${jobState.command}`];

  broadcastEvent("status", jobState);

  const cfg = resolveLlmConfig(ROOT_DIR);
  const childEnv: NodeJS.ProcessEnv = { ...process.env };
  if (cfg.proxyUrl) {
    childEnv.NODE_USE_ENV_PROXY = "1";
    childEnv.HTTPS_PROXY = cfg.proxyUrl;
    childEnv.HTTP_PROXY = cfg.proxyUrl;
  }

  const child = spawn("node", nodeArgs, { cwd: ROOT_DIR, env: childEnv });
  activeChild = child;

  child.stdout.on("data", (d: Buffer) => appendJobLog(d.toString("utf8")));
  child.stderr.on("data", (d: Buffer) => appendJobLog(d.toString("utf8")));
  child.on("close", (code) => {
    activeChild = null;
    if (jobState.status === "running") {
      jobState.status = code === 0 ? "done" : "error";
    }
    jobState.exit_code = code ?? -1;
    jobState.ended_at = new Date().toISOString();
    appendJobLog(`[完成] 退出码=${jobState.exit_code}`);
    broadcastEvent("status", jobState);
  });
  child.on("error", (err) => {
    activeChild = null;
    jobState.status = "error";
    jobState.ended_at = new Date().toISOString();
    appendJobLog(`[启动失败] ${err.message}`);
    broadcastEvent("status", jobState);
  });

  return jobState;
}

export function createUiServer() {
  return http.createServer(async (req, res) => {
    try {
      const urlObj = new URL(req.url || "/", "http://127.0.0.1");
      const pathname = decodeURIComponent(urlObj.pathname);

      // SSE 实时日志流
      if (req.method === "GET" && pathname === "/api/jobs/stream") {
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        });
        res.write(`event: status\ndata: ${JSON.stringify(jobState)}\n\n`);
        sseClients.add(res);
        req.on("close", () => sseClients.delete(res));
        return;
      }

      if (req.method === "GET" && pathname === "/api/overview") {
        const inbox = listInboxBooks();
        const books = listLibraryBooks();
        const skills = listSkillsState();
        sendJson(res, 200, {
          inbox,
          books,
          skills_count: skills.cards.length,
          candidates_count: skills.candidates.length,
          pool_valid: skills.pool_problems.length === 0,
          settings: getMaskedSettings(),
          job: jobState,
        });
        return;
      }

      if (req.method === "POST" && pathname === "/api/upload") {
        const body = await readJsonBody(req);
        const rawFilename = safeBaseName(String(body.filename || ""));
        const lower = rawFilename.toLowerCase();
        if (!lower.endsWith(".txt") && !lower.endsWith(".epub")) {
          sendJson(res, 400, { error: "目前仅支持上传 .txt 或 .epub 小说文件" });
          return;
        }
        const holdout = Boolean(body.holdout);
        const targetDir = holdout ? path.join(INBOX_DIR, "holdout") : INBOX_DIR;
        fs.mkdirSync(targetDir, { recursive: true });

        let savedName = rawFilename;
        let epubInfo: { spineCount: number; title: string } | null = null;
        if (lower.endsWith(".epub")) {
          const b64 = typeof body.epubBase64 === "string" ? body.epubBase64 : "";
          if (!b64) {
            sendJson(res, 400, { error: "EPUB 上传缺少 epubBase64 二进制内容" });
            return;
          }
          const parsed = parseEpubBuffer(Buffer.from(b64, "base64"));
          const stem = rawFilename.replace(/\.epub$/i, "") || parsed.title || "epub_book";
          savedName = safeBaseName(`${stem}.txt`);
          fs.writeFileSync(path.join(targetDir, savedName), parsed.text, "utf8");
          epubInfo = { spineCount: parsed.spineCount, title: parsed.title };
        } else {
          const content = typeof body.content === "string" ? body.content : "";
          if (!content.trim()) {
            sendJson(res, 400, { error: "文件内容为空" });
            return;
          }
          fs.writeFileSync(path.join(targetDir, savedName), content, "utf8");
        }

        const manifest = rebuildDefaultBatchPlan();
        sendJson(res, 200, {
          ok: true,
          filename: savedName,
          holdout,
          books_total: manifest.books_total,
          epub: epubInfo,
        });
        return;
      }

      if (req.method === "GET" && pathname === "/api/usage") {
        sendJson(res, 200, summarizeUsageLog());
        return;
      }

      if (req.method === "GET" && pathname === "/api/evals") {
        sendJson(res, 200, { evals: listClosedBookEvals() });
        return;
      }

      if (req.method === "GET" && pathname === "/api/skills/audit") {
        sendJson(res, 200, auditSkillPool(ROOT_DIR));
        return;
      }

      if (req.method === "POST" && pathname === "/api/book/classification") {
        const body = await readJsonBody(req);
        const book = safeBaseName(String(body.book || ""));
        const bookDir = path.join(OUT_DIR, book);
        if (!fs.existsSync(bookDir) || !fs.statSync(bookDir).isDirectory()) {
          sendJson(res, 404, { error: `找不到书籍《${book}》` });
          return;
        }
        const clsPath = path.join(bookDir, "classification.json");
        const existing: Partial<BookClassification> = fs.existsSync(clsPath)
          ? (JSON.parse(fs.readFileSync(clsPath, "utf8")) as BookClassification)
          : {};
        const modeVal = String(body.recommended_mode || existing.recommended_mode || "arc");
        if (!["full", "arc", "sampled", "golden"].includes(modeVal)) {
          sendJson(res, 400, { error: `不支持的拆解深度：${modeVal}` });
          return;
        }
        const channelVal = String(body.channel || existing.channel || "男频");
        if (!["男频", "女频", "双通道"].includes(channelVal)) {
          sendJson(res, 400, { error: `不支持的频道：${channelVal}` });
          return;
        }
        const rawFocus = Array.isArray(body.craft_focus)
          ? body.craft_focus.map((x) => String(x).trim()).filter(Boolean)
          : typeof body.craft_focus === "string"
            ? body.craft_focus
                .split(/[;；,，\n]/)
                .map((x) => x.trim())
                .filter(Boolean)
            : existing.craft_focus || [];
        const updated: BookClassification = {
          book,
          source_sha256: existing.source_sha256 || "",
          classified_by: "manual",
          primary_genre: String(body.primary_genre || existing.primary_genre || "未分类").trim(),
          sub_tags: Array.isArray(body.sub_tags)
            ? body.sub_tags.map(String)
            : existing.sub_tags || [],
          channel: channelVal as BookClassification["channel"],
          recommended_mode: modeVal as BookClassification["recommended_mode"],
          craft_focus: rawFocus,
          target_scope: String(body.target_scope || existing.target_scope || "02_genre_specifics/"),
          rationale: String(body.rationale || existing.rationale || "用户手工校准分类"),
        };
        fs.writeFileSync(clsPath, JSON.stringify(updated, null, 2), "utf8");
        rebuildDefaultBatchPlan();
        sendJson(res, 200, { ok: true, classification: updated });
        return;
      }

      if (req.method === "POST" && pathname === "/api/book/reset") {
        const body = await readJsonBody(req);
        const book = safeBaseName(String(body.book || ""));
        const mode = String(body.mode || "reanalyze");
        if (mode !== "reanalyze" && mode !== "delete") {
          sendJson(res, 400, { error: "mode 仅支持 reanalyze 或 delete" });
          return;
        }
        const bookDir = path.join(OUT_DIR, book);
        if (!fs.existsSync(bookDir) || !fs.statSync(bookDir).isDirectory()) {
          sendJson(res, 404, { error: `找不到书籍《${book}》` });
          return;
        }
        if (mode === "reanalyze") {
          for (const rel of ["evidence", "arcs", "_batches", "拆文报告.md", "文风DNA.md"]) {
            const p = path.join(bookDir, rel);
            if (fs.existsSync(p)) fs.rmSync(p, { recursive: true, force: true });
          }
        } else {
          fs.rmSync(bookDir, { recursive: true, force: true });
          const dataDir = path.join(ROOT_DIR, "data", book);
          if (fs.existsSync(dataDir)) fs.rmSync(dataDir, { recursive: true, force: true });
          if (body.deleteInbox && fs.existsSync(INBOX_DIR)) {
            for (const f of listInboxBooks()) {
              const stem = path.basename(f.name, path.extname(f.name));
              if (stem === book || stem.includes(book)) {
                const full = path.join(INBOX_DIR, f.rel_path);
                if (fs.existsSync(full)) fs.unlinkSync(full);
              }
            }
          }
        }
        rebuildDefaultBatchPlan();
        sendJson(res, 200, { ok: true, book, mode });
        return;
      }

      if (req.method === "POST" && pathname === "/api/books/batch-delete") {
        const body = await readJsonBody(req);
        const rawList = Array.isArray(body.books) ? body.books.map((x) => String(x || "").trim()).filter(Boolean) : [];
        if (!rawList.length) {
          sendJson(res, 400, { error: "请先勾选至少 1 本要删除的书" });
          return;
        }
        const deleteInbox = body.deleteInbox !== false;
        const planPath = path.join(OUT_DIR, "_batch_plan.json");
        const sourceByBook = new Map<string, string>();
        let manifestObj: Record<string, unknown> | null = null;
        if (fs.existsSync(planPath)) {
          try {
            manifestObj = JSON.parse(fs.readFileSync(planPath, "utf8")) as Record<string, unknown>;
            const booksArr = Array.isArray(manifestObj.books)
              ? (manifestObj.books as Array<Record<string, unknown>>)
              : [];
            for (const b of booksArr) {
              if (b.book && b.source_file) sourceByBook.set(String(b.book), String(b.source_file));
            }
          } catch {
            manifestObj = null;
          }
        }

        const deletedSet = new Set<string>();
        let deletedInboxFiles = 0;
        const inboxAbs = path.resolve(INBOX_DIR);

        for (const rawName of rawList) {
          let book: string;
          try {
            book = safeBaseName(rawName);
          } catch {
            continue;
          }
          const bookDir = path.join(OUT_DIR, book);
          // 优先从 source_meta.json 或 _batch_plan.json 拿到精确的原始文件路径
          let exactSourceRel = sourceByBook.get(book) || "";
          const metaPath = path.join(bookDir, "source_meta.json");
          if (!exactSourceRel && fs.existsSync(metaPath)) {
            try {
              const meta = JSON.parse(fs.readFileSync(metaPath, "utf8")) as { source_file?: string };
              if (meta.source_file) exactSourceRel = meta.source_file;
            } catch {
              // ignore
            }
          }

          if (fs.existsSync(bookDir)) {
            fs.rmSync(bookDir, { recursive: true, force: true });
            deletedSet.add(book);
          }
          const dataDir = path.join(ROOT_DIR, "data", book);
          if (fs.existsSync(dataDir)) {
            fs.rmSync(dataDir, { recursive: true, force: true });
          }

          if (deleteInbox && fs.existsSync(INBOX_DIR)) {
            let unlinked = false;
            if (exactSourceRel) {
              const absCandidate = path.resolve(ROOT_DIR, exactSourceRel);
              if (absCandidate.startsWith(inboxAbs) && fs.existsSync(absCandidate) && fs.statSync(absCandidate).isFile()) {
                fs.unlinkSync(absCandidate);
                deletedInboxFiles += 1;
                unlinked = true;
              }
            }
            if (!unlinked) {
              for (const f of listInboxBooks()) {
                const stem = path.basename(f.name, path.extname(f.name));
                if (stem === book || stem.includes(`《${book}》`)) {
                  const full = path.join(INBOX_DIR, f.rel_path);
                  if (fs.existsSync(full)) {
                    fs.unlinkSync(full);
                    deletedInboxFiles += 1;
                  }
                }
              }
            }
          }
        }

        // 原地更新 _batch_plan.json（几百本书时毫秒级完成，无需重扫全盘）
        if (manifestObj && Array.isArray(manifestObj.books)) {
          const remaining = (manifestObj.books as Array<Record<string, unknown>>).filter(
            (b) => !deletedSet.has(String(b.book))
          );
          manifestObj.books = remaining;
          manifestObj.books_total = remaining.length;
          manifestObj.books_holdout = remaining.filter((b) => Boolean(b.is_holdout)).length;
          manifestObj.batches_total = remaining.reduce((s, b) => s + Number(b.batches_total || 0), 0);
          manifestObj.batches_done = remaining.reduce((s, b) => s + Number(b.batches_done || 0), 0);
          manifestObj.batches_pending = Number(manifestObj.batches_total) - Number(manifestObj.batches_done);
          fs.writeFileSync(planPath, JSON.stringify(manifestObj, null, 2), "utf8");
        }

        sendJson(res, 200, {
          ok: true,
          deleted_books: deletedSet.size,
          deleted_inbox_files: deletedInboxFiles,
        });
        return;
      }

      if (req.method === "GET" && pathname === "/api/inbox/folders") {
        sendJson(res, 200, listInboxFoldersAndOrphans());
        return;
      }

      if (req.method === "POST" && pathname === "/api/inbox/delete-folder") {
        const body = await readJsonBody(req);
        const rel = String(body.rel_path || "").replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
        if (!rel || rel.includes("..")) {
          sendJson(res, 400, { error: "非法的目录路径" });
          return;
        }
        const inboxAbs = path.resolve(INBOX_DIR);
        const targetAbs = path.resolve(inboxAbs, rel);
        if (
          targetAbs === inboxAbs ||
          !targetAbs.startsWith(inboxAbs + path.sep) ||
          !fs.existsSync(targetAbs) ||
          !fs.statSync(targetAbs).isDirectory()
        ) {
          sendJson(res, 404, { error: `找不到 inbox 目录：${rel}` });
          return;
        }

        const deleteLibrary = body.deleteLibrary !== false;
        const folderRelPrefix = `inbox/${rel}/`.toLowerCase();
        const folderBookNames = new Set<string>();

        const collectFiles = (dir: string) => {
          for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
            const full = path.join(dir, ent.name);
            if (ent.isDirectory()) collectFiles(full);
            else if (ent.isFile() && /\.(txt|epub)$/i.test(ent.name)) {
              folderBookNames.add(sanitizeBookTitle(full));
            }
          }
        };
        collectFiles(targetAbs);

        // 先删除 inbox 目录
        fs.rmSync(targetAbs, { recursive: true, force: true });

        // 同步删除该目录下对应书籍的拆文库与 data 缓存
        const deletedBooks = new Set<string>();
        if (deleteLibrary && fs.existsSync(OUT_DIR)) {
          for (const ent of fs.readdirSync(OUT_DIR, { withFileTypes: true })) {
            if (!ent.isDirectory() || ent.name.startsWith("_")) continue;
            const book = ent.name;
            const bookDir = path.join(OUT_DIR, book);
            let matched = folderBookNames.has(book);
            if (!matched) {
              const metaPath = path.join(bookDir, "source_meta.json");
              if (fs.existsSync(metaPath)) {
                try {
                  const m = JSON.parse(fs.readFileSync(metaPath, "utf8")) as { source_file?: string };
                  const s = (m.source_file || "").replace(/\\/g, "/").toLowerCase();
                  if (s.startsWith(folderRelPrefix)) matched = true;
                } catch {
                  // ignore
                }
              }
            }
            if (matched) {
              fs.rmSync(bookDir, { recursive: true, force: true });
              const dataDir = path.join(ROOT_DIR, "data", book);
              if (fs.existsSync(dataDir)) fs.rmSync(dataDir, { recursive: true, force: true });
              deletedBooks.add(book);
            }
          }
          removeBooksFromPlan(deletedBooks);
        }

        sendJson(res, 200, {
          ok: true,
          rel_path: rel,
          deleted_books: deletedBooks.size,
        });
        return;
      }

      if (req.method === "POST" && pathname === "/api/books/prune-orphans") {
        const body = await readJsonBody(req);
        const keepReported = Boolean(body.keepReported);
        const { orphans } = listInboxFoldersAndOrphans();
        const explicitSet = Array.isArray(body.books)
          ? new Set(body.books.map((x) => String(x || "").trim()).filter(Boolean))
          : null;

        const targets = orphans.filter((o) => {
          if (keepReported && (o.has_report || o.evidence_count > 0)) return false;
          if (explicitSet && !explicitSet.has(o.book)) return false;
          return true;
        });

        const deletedSet = new Set<string>();
        for (const o of targets) {
          const book = safeBaseName(o.book);
          const bookDir = path.join(OUT_DIR, book);
          if (fs.existsSync(bookDir)) {
            fs.rmSync(bookDir, { recursive: true, force: true });
            deletedSet.add(book);
          }
          const dataDir = path.join(ROOT_DIR, "data", book);
          if (fs.existsSync(dataDir)) fs.rmSync(dataDir, { recursive: true, force: true });
        }
        removeBooksFromPlan(deletedSet);

        sendJson(res, 200, {
          ok: true,
          deleted_books: deletedSet.size,
          books: [...deletedSet],
        });
        return;
      }

      if (req.method === "POST" && pathname === "/api/playground/draft") {
        const body = await readJsonBody(req);
        const result = await runPlaygroundDraft(
          {
            outline: String(body.outline || ""),
            genre: typeof body.genre === "string" ? body.genre : "",
            targetChars: Number(body.targetChars || 1500),
            rhythmBook: typeof body.rhythmBook === "string" ? body.rhythmBook : "",
            selectedCards: Array.isArray(body.selectedCards) ? body.selectedCards.map(String) : undefined,
          },
          ROOT_DIR
        );
        sendJson(res, 200, { ok: true, ...result });
        return;
      }

      if (req.method === "POST" && pathname === "/api/playground/critique") {
        const body = await readJsonBody(req);
        const result = await runPlaygroundCritique(
          {
            draft: String(body.draft || ""),
            genre: typeof body.genre === "string" ? body.genre : "",
            rhythmBook: typeof body.rhythmBook === "string" ? body.rhythmBook : "",
            selectedCards: Array.isArray(body.selectedCards) ? body.selectedCards.map(String) : undefined,
          },
          ROOT_DIR
        );
        sendJson(res, 200, { ok: true, ...result });
        return;
      }

      if (req.method === "POST" && pathname === "/api/inbox/delete") {
        const body = await readJsonBody(req);
        const rel = String(body.rel_path || "").replace(/\\/g, "/");
        if (!rel || rel.includes("..")) {
          sendJson(res, 400, { error: "非法路径" });
          return;
        }
        const full = path.resolve(INBOX_DIR, rel);
        if (!full.startsWith(path.resolve(INBOX_DIR)) || !fs.existsSync(full)) {
          sendJson(res, 404, { error: "文件不存在" });
          return;
        }
        fs.unlinkSync(full);
        sendJson(res, 200, { ok: true });
        return;
      }

      if (req.method === "GET" && pathname.startsWith("/api/book/")) {
        const bookName = pathname.slice("/api/book/".length);
        const detail = getBookDetail(bookName);
        if (!detail) {
          sendJson(res, 404, { error: "找不到该书拆解记录" });
          return;
        }
        sendJson(res, 200, detail);
        return;
      }

      if (req.method === "GET" && pathname === "/api/skills") {
        sendJson(res, 200, listSkillsState());
        return;
      }

      if (req.method === "POST" && pathname === "/api/skills/save") {
        const body = await readJsonBody(req);
        const folder = String(body.folder || "");
        if (!["00_general_rules", "01_craft_elements", "02_genre_specifics"].includes(folder)) {
          sendJson(res, 400, { error: "非法技法库目录" });
          return;
        }
        const name = safeBaseName(String(body.name || ""));
        if (!name.endsWith(".md")) {
          sendJson(res, 400, { error: "卡片文件名必须以 .md 结尾" });
          return;
        }
        const content = String(body.content || "");
        const target = path.join(POOL_DIR, folder, name);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, content.endsWith("\n") ? content : content + "\n", "utf8");
        const errors = lintEntry(target);
        sendJson(res, 200, { ok: errors.length === 0, rel_path: `${folder}/${name}`, lint_errors: errors });
        return;
      }

      if (req.method === "POST" && pathname === "/api/skills/promote") {
        const body = await readJsonBody(req);
        const rel = String(body.rel_path || "").replace(/\\/g, "/");
        if (!/^(00_general_rules|01_craft_elements|02_genre_specifics)\/[a-zA-Z0-9_.-]+\.md$/.test(rel)) {
          sendJson(res, 400, { error: "非法候选卡路径" });
          return;
        }
        const src = path.join(CANDIDATES_DIR, rel);
        if (!fs.existsSync(src)) {
          sendJson(res, 404, { error: "候选卡不存在" });
          return;
        }
        const dst = path.join(POOL_DIR, rel);
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        fs.copyFileSync(src, dst);
        fs.unlinkSync(src);
        sendJson(res, 200, { ok: true, rel_path: rel, lint_errors: lintEntry(dst) });
        return;
      }

      if (req.method === "POST" && pathname === "/api/skills/commit") {
        const body = await readJsonBody(req);
        const message = String(body.message || "").trim();
        if (!message) {
          sendJson(res, 400, { error: "请填写提交说明（例如：craft(urban): 新增对白推拉规则）" });
          return;
        }
        const resCmd = spawnSync("node", ["scripts/commit-skill-pool.mjs", "-m", message], {
          cwd: ROOT_DIR,
          encoding: "utf8",
        });
        sendJson(res, resCmd.status === 0 ? 200 : 400, {
          ok: resCmd.status === 0,
          stdout: resCmd.stdout || "",
          stderr: resCmd.stderr || "",
        });
        return;
      }

      if (req.method === "POST" && pathname === "/api/skills/export-pack") {
        const body = await readJsonBody(req);
        const cardPaths = Array.isArray(body.cardPaths) ? body.cardPaths.map(String) : [];
        const format = body.format === "skill" ? "skill" : "prompt";
        const bookDna = typeof body.bookDna === "string" ? body.bookDna : "";
        const packName = typeof body.packName === "string" ? body.packName : "";
        const saveToDisk = Boolean(body.saveToDisk);

        if (!cardPaths.length && !bookDna) {
          sendJson(res, 400, { error: "请至少勾选 1 张技法卡或选择 1 本对标书的文风 DNA" });
          return;
        }
        const pack = buildCraftPack({ cardPaths, bookDna, format, packName });
        let savedPath = "";
        if (saveToDisk) {
          fs.mkdirSync(EXPORTS_DIR, { recursive: true });
          const target = path.join(EXPORTS_DIR, safeBaseName(pack.filename));
          fs.writeFileSync(target, pack.content, "utf8");
          savedPath = path.relative(ROOT_DIR, target).replace(/\\/g, "/");
        }
        sendJson(res, 200, { ok: true, ...pack, savedPath });
        return;
      }

      if (req.method === "GET" && pathname === "/api/settings") {
        sendJson(res, 200, getMaskedSettings());
        return;
      }

      if (req.method === "POST" && pathname === "/api/settings") {
        const body = await readJsonBody(req);
        sendJson(res, 200, saveDotEnvSettings(body));
        return;
      }

      if (req.method === "POST" && pathname === "/api/check-models") {
        const body = await readJsonBody(req).catch(() => ({} as Record<string, unknown>));
        const cfg = resolveLlmConfig(ROOT_DIR);
        const requestedProvider = String(body.provider || "").trim();
        const providerId = isProviderId(requestedProvider) ? requestedProvider : cfg.provider;
        const preset = getProviderPreset(providerId);
        const rawKey = typeof body.apiKey === "string" ? body.apiKey.trim() : "";
        const draftKey = rawKey && !rawKey.includes("****") ? rawKey : "";
        const formBase = typeof body.baseUrl === "string" ? body.baseUrl.trim() : "";
        // 优先用界面上尚未保存的值试连，省得「先保存才敢检测」
        const baseUrl = (formBase || (providerId === cfg.provider ? cfg.baseUrl : preset.baseUrl)).replace(/\/+$/, "");
        const apiKey = draftKey || resolveProviderApiKey(preset.id, ROOT_DIR);
        const client = new LlmClient({ ...cfg, provider: preset.id, baseUrl, apiKey });
        const models = await client.listModels();
        sendJson(res, 200, { ok: true, provider: preset.id, baseUrl, models });
        return;
      }

      if (req.method === "POST" && pathname === "/api/jobs/start") {
        const body = await readJsonBody(req);
        const action = String(body.action || "");
        const mode = String(body.mode || "auto");
        const concurrency = Math.max(1, Math.min(8, Number(body.concurrency || 3)));
        const maxTokens = Math.max(0, Number(body.maxTokens || 0));
        const arcChapters = Math.max(10, Number(body.arcChapters || 60));
        const bookFilter = typeof body.bookFilter === "string" ? body.bookFilter.trim() : "";
        const bookTokens = bookFilter
          ? bookFilter
              .split(/[,，;；\n]/)
              .map((s) => s.trim())
              .filter(Boolean)
          : [];
        const singleRerun = Boolean(body.rerunSingle) && bookTokens.length === 1;

        let args: string[] = [];
        if (action === "plan") {
          args = ["scripts/batch-plan.ts", "--inbox", "inbox", "--mode", mode, "--arc-chapters", String(arcChapters)];
        } else if (action === "classify") {
          args = ["scripts/classify-books.ts", "--inbox", "inbox"];
          if (bookFilter) args.push("--book", bookFilter);
          if (singleRerun) args.push("--force");
        } else if (action === "dry-run") {
          args = ["scripts/batch-api-runner.ts", "--inbox", "inbox", "--mode", mode, "--arc-chapters", String(arcChapters), "--dry-run"];
          if (bookFilter) args.push("--book", bookFilter);
          if (singleRerun) args.push("--rerun-done");
        } else if (action === "run") {
          args = [
            "scripts/batch-api-runner.ts",
            "--inbox",
            "inbox",
            "--mode",
            mode,
            "--arc-chapters",
            String(arcChapters),
            "--concurrency",
            String(concurrency),
          ];
          if (maxTokens > 0) args.push("--max-tokens", String(maxTokens));
          if (bookFilter) args.push("--book", bookFilter);
          if (singleRerun) args.push("--rerun-done");
        } else if (action === "distill") {
          args = ["scripts/cross-book-distill.ts", "--min-books", String(Number(body.minBooks || 2))];
          if (body.autoApi) args.push("--auto-api");
        } else if (action === "eval") {
          const book = safeBaseName(String(body.book || ""));
          const chapter = Math.max(1, Number(body.chapter || 1));
          args = ["scripts/closed-book-eval.ts", "--book", book, "--chapter", String(chapter)];
          const compareGit = String(body.compareGit || "").trim();
          if (compareGit) {
            if (!/^[a-zA-Z0-9._/~^-]+$/.test(compareGit)) {
              sendJson(res, 400, { error: "无效的 Git 版本号" });
              return;
            }
            args.push("--compare-git", compareGit);
          }
          if (body.allowNonHoldout) args.push("--allow-non-holdout");
        } else {
          sendJson(res, 400, { error: `未知任务类型: ${action}` });
          return;
        }

        const state = startBackgroundJob(action, args);
        sendJson(res, 200, { ok: true, job: state });
        return;
      }

      if (req.method === "POST" && pathname === "/api/jobs/stop") {
        if (!activeChild) {
          sendJson(res, 200, { ok: true, message: "当前无运行中任务" });
          return;
        }
        jobState.status = "stopped";
        activeChild.kill();
        appendJobLog("[手动停止] 已发送停止信号，已完成批次的断点结果已安全保留。");
        broadcastEvent("status", jobState);
        sendJson(res, 200, { ok: true });
        return;
      }

      // 静态前端资源
      const relStatic = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
      const staticPath = path.resolve(UI_DIR, relStatic);
      if (staticPath.startsWith(path.resolve(UI_DIR)) && fs.existsSync(staticPath) && fs.statSync(staticPath).isFile()) {
        const ext = path.extname(staticPath).toLowerCase();
        res.writeHead(200, { "Content-Type": MIME_TYPES[ext] || "application/octet-stream" });
        fs.createReadStream(staticPath).pipe(res);
        return;
      }

      sendJson(res, 404, { error: "Not Found" });
    } catch (err) {
      sendJson(res, 500, { error: (err as Error).message || String(err) });
    }
  });
}

if (import.meta.url === `file:///${process.argv[1].replace(/\\/g, "/")}` || process.argv[1]?.endsWith("ui-server.ts")) {
  const args = process.argv.slice(2);
  const pIdx = args.indexOf("--port");
  const port = pIdx !== -1 && args[pIdx + 1] ? parseInt(args[pIdx + 1], 10) : 3737;
  const server = createUiServer();
  server.listen(port, "127.0.0.1", () => {
    process.stdout.write(`NovelCraft Studio 已启动：http://127.0.0.1:${port}\n`);
  });
}
