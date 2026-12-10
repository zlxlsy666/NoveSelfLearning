#!/usr/bin/env node
/**
 * 跨书与跨流派技法分流聚合器（Node 24 原生 TypeScript）。
 * 读取每本书的 classification.json 与 evidence/*.jsonl（自动排除 holdout 留出集），
 * 自动区分：
 *   1) 跨流派通用技法（>=2 个不同流派均出现 -> 进 00_general_rules / 01_craft_elements）
 *   2) 同流派专属技法（同一流派 >=2 本书出现 -> 进 02_genre_specifics）
 *   3) 单书待观察技法（仅 1 本书出现 -> 暂不升格）
 */
import fs from "node:fs";
import path from "node:path";
import { parseAndValidateJsonlText } from "./lib/evidence.ts";
import { LlmClient, resolveLlmConfig } from "./lib/llm-client.ts";
import { lintEntry } from "./lint-skill-pool.mjs";
import type { BatchPlanManifest, BookClassification, CraftDim, EvidenceItem } from "./lib/types.ts";

const DIM_TITLES: Record<CraftDim, string> = {
  info_release: "信息释放与悬念跨度 (info_release)",
  pacing_release: "场景压放与反应层级 (pacing_release)",
  dialogue_pushpull: "对白潜台词与推拉 (dialogue_pushpull)",
  pov_transition: "POV 一致性与转场剪辑 (pov_transition)",
  micro_action_char: "微动作与细节立人设 (micro_action_char)",
  chapter_hook: "章末卡点与翻页驱动 (chapter_hook)",
};

interface ClassifiedEvidenceEntry {
  book: string;
  genre: string;
  channel: string;
  item: EvidenceItem;
}

function loadHoldoutSet(outAbs: string): Set<string> {
  const planPath = path.join(outAbs, "_batch_plan.json");
  const holdout = new Set<string>();
  if (!fs.existsSync(planPath)) return holdout;
  const manifest = JSON.parse(fs.readFileSync(planPath, "utf8")) as BatchPlanManifest;
  for (const b of manifest.books) {
    if (b.is_holdout) holdout.add(b.book);
  }
  return holdout;
}

function loadBookGenreInfo(bookDir: string): { genre: string; channel: string } {
  const clsPath = path.join(bookDir, "classification.json");
  if (!fs.existsSync(clsPath)) return { genre: "未分类", channel: "双通道" };
  const cls = JSON.parse(fs.readFileSync(clsPath, "utf8")) as BookClassification;
  return { genre: cls.primary_genre || "未分类", channel: cls.channel || "双通道" };
}

export function collectCrossBookEvidence(outAbs: string): {
  books: Array<{ book: string; genre: string; channel: string }>;
  byDim: Map<CraftDim, ClassifiedEvidenceEntry[]>;
  byGenre: Map<string, ClassifiedEvidenceEntry[]>;
  totalItems: number;
} {
  const holdouts = loadHoldoutSet(outAbs);
  const byDim = new Map<CraftDim, ClassifiedEvidenceEntry[]>();
  const byGenre = new Map<string, ClassifiedEvidenceEntry[]>();
  const activeBooks: Array<{ book: string; genre: string; channel: string }> = [];
  let totalItems = 0;

  if (!fs.existsSync(outAbs)) return { books: [], byDim, byGenre, totalItems: 0 };

  for (const ent of fs.readdirSync(outAbs, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!ent.isDirectory() || ent.name.startsWith("_")) continue;
    if (holdouts.has(ent.name)) continue;

    const bookDir = path.join(outAbs, ent.name);
    const evDir = path.join(bookDir, "evidence");
    if (!fs.existsSync(evDir)) continue;

    const { genre, channel } = loadBookGenreInfo(bookDir);
    const seenKeys = new Set<string>();
    let bookHasItems = false;

    for (const file of fs.readdirSync(evDir).sort()) {
      if (!file.endsWith(".jsonl")) continue;
      const parsed = parseAndValidateJsonlText(fs.readFileSync(path.join(evDir, file), "utf8"));
      if (!parsed.valid) continue;
      for (const item of parsed.items) {
        const key = `${item.chapter}|${item.dim}|${item.quote.slice(0, 20)}`;
        if (seenKeys.has(key)) continue;
        seenKeys.add(key);
        bookHasItems = true;
        totalItems += 1;

        const entry: ClassifiedEvidenceEntry = { book: ent.name, genre, channel, item };
        const dimArr = byDim.get(item.dim) || [];
        dimArr.push(entry);
        byDim.set(item.dim, dimArr);

        const gArr = byGenre.get(genre) || [];
        gArr.push(entry);
        byGenre.set(genre, gArr);
      }
    }

    if (bookHasItems) {
      activeBooks.push({ book: ent.name, genre, channel });
    }
  }

  return { books: activeBooks, byDim, byGenre, totalItems };
}

function renderDossier(
  books: Array<{ book: string; genre: string; channel: string }>,
  byDim: Map<CraftDim, ClassifiedEvidenceEntry[]>,
  byGenre: Map<string, ClassifiedEvidenceEntry[]>,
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

  for (const b of books) {
    lines.push(`| 《${b.book}》 | ${b.genre} | ${b.channel} |`);
  }

  lines.push(
    "",
    "## 二、AI 路由决策建议（按维度统计跨流派 vs 同流派覆盖度）",
    "",
    "| 技法维度 | 证据数 | 覆盖书数 | 覆盖流派数 | 建议归属目录 |",
    "|---|---:|---:|---:|---|"
  );

  for (const [dim, label] of Object.entries(DIM_TITLES) as Array<[CraftDim, string]>) {
    const entries = byDim.get(dim) || [];
    const distinctBooks = new Set(entries.map((e) => e.book));
    const distinctGenres = new Set(entries.map((e) => e.genre));
    let route = "⏳ 单书观察（暂不升格）";
    if (distinctGenres.size >= 2 && distinctBooks.size >= minBooks) {
      route = "✅ 跨流派通用（`01_craft_elements/` 或 `00_general_rules/`）";
    } else if (distinctBooks.size >= minBooks) {
      const onlyGenre = [...distinctGenres][0] || "同流派";
      route = `🎯 ${onlyGenre} 专属通用（\`02_genre_specifics/\`）`;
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

  return lines.join("\n");
}

function readExistingPoolCards(poolDir: string): string {
  const summaries: string[] = [];
  for (const folder of ["00_general_rules", "01_craft_elements", "02_genre_specifics"]) {
    const dir = path.join(poolDir, folder);
    if (!fs.existsSync(dir)) continue;
    for (const f of fs.readdirSync(dir).filter((x) => x.endsWith(".md")).sort()) {
      const content = fs.readFileSync(path.join(dir, f), "utf8");
      summaries.push(`### ${folder}/${f}\n${content.trim()}`);
    }
  }
  return summaries.join("\n\n");
}

async function compressByGenreMapReduce(
  client: LlmClient,
  fastModel: string,
  byGenre: Map<string, ClassifiedEvidenceEntry[]>,
  outAbs: string
): Promise<{ compressedFeed: string; mapStagesRun: number }> {
  const chunks: string[] = [];
  let mapStagesRun = 0;

  for (const [genre, entries] of [...byGenre.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const genreBooks = [...new Set(entries.map((e) => e.book))];
    // 单流派按维度切分，每组超出 2800 字符时走 Map 压缩，绝不截断丢书
    const byDimLocal = new Map<CraftDim, ClassifiedEvidenceEntry[]>();
    for (const e of entries) {
      const arr = byDimLocal.get(e.item.dim) || [];
      arr.push(e);
      byDimLocal.set(e.item.dim, arr);
    }

    const genreSummaryParts: string[] = [];
    for (const [dim, dimEntries] of byDimLocal.entries()) {
      const rawBlock = dimEntries
        .map((e) => `- 《${e.book}》${e.item.locator}: ${e.item.claim}`)
        .join("\n");
      if (rawBlock.length <= 2800) {
        genreSummaryParts.push(`#### ${dim}（覆盖 ${new Set(dimEntries.map((x) => x.book)).size} 本）\n${rawBlock}`);
      } else {
        // 超大桶再按 6000 字切片压缩，确保百本书也能无损覆盖
        const subSlices: string[] = [];
        let buf = "";
        for (const line of rawBlock.split("\n")) {
          if (buf.length + line.length > 5500 && buf) {
            subSlices.push(buf);
            buf = line;
          } else {
            buf = buf ? `${buf}\n${line}` : line;
          }
        }
        if (buf) subSlices.push(buf);

        const sliceSummaries: string[] = [];
        for (const sl of subSlices) {
          mapStagesRun += 1;
          const mapPrompt = [
            `请将以下「${genre}」流派在「${dim}」维度的多书技法证据去重合并成 4-8 条高频抽象机制（严禁丢弃独立书目计数，每条注明出现了几本书及书名列表，不要抄录原句）：`,
            "",
            sl,
          ].join("\n");
          const res = await client.chatCompletion([{ role: "user", content: mapPrompt }], {
            model: fastModel,
            temperature: 0.15,
            maxTokens: 1200,
          });
          fs.appendFileSync(
            path.join(outAbs, "_usage_log.jsonl"),
            JSON.stringify({
              timestamp: new Date().toISOString(),
              book: `MAP:${genre}/${dim}`,
              stage: "distill",
              model: res.model,
              prompt_tokens: res.usage.prompt_tokens,
              completion_tokens: res.usage.completion_tokens,
              total_tokens: res.usage.total_tokens,
            }) + "\n",
            "utf8"
          );
          sliceSummaries.push(res.content.trim());
        }
        genreSummaryParts.push(`#### ${dim}（Map 聚合自 ${new Set(dimEntries.map((x) => x.book)).size} 本）\n${sliceSummaries.join("\n")}`);
      }
    }
    chunks.push(`### 流派：${genre}（共 ${genreBooks.length} 本书：${genreBooks.join("、")}）\n${genreSummaryParts.join("\n\n")}`);
  }

  return { compressedFeed: chunks.join("\n\n"), mapStagesRun };
}

async function generateCandidateCardsWithApi(
  rootDir: string,
  outAbs: string,
  dossierText: string,
  byGenre: Map<string, ClassifiedEvidenceEntry[]>,
  minBooks: number
): Promise<{ generatedFiles: string[]; lintProblems: string[]; routingNotes: string[]; mapStagesRun: number }> {
  const config = resolveLlmConfig(rootDir);
  const client = new LlmClient(config);
  const policy = fs.readFileSync(path.join(rootDir, "prompts", "05-memory-policy-novel.md"), "utf8");
  const existingCards = readExistingPoolCards(path.join(rootDir, "技法库"));

  let reduceInput = dossierText;
  let mapStagesRun = 0;
  if (dossierText.length > 18000) {
    const mapped = await compressByGenreMapReduce(client, config.fastModel, byGenre, outAbs);
    reduceInput = mapped.compressedFeed;
    mapStagesRun = mapped.mapStagesRun;
  }

  const prompt = [
    "你是一名精通多流派网文的技法架构师。请阅读下方的「跨书与跨流派技法分流素材包」与现有卡片库，自主决定每条高价值机制应该沉淀到哪个层级的技法库：",
    "",
    "### 自主分层归类铁律",
    `1. **跨流派通用技法（在 ≥2 个不同流派中均被验证）**：放入 \`00_general_rules/\`（放全题材铁律）或 \`01_craft_elements/\`（放具体场次手艺，如对白推拉/钩子卡点/微动作人设），\`description\` 中写明适用一切叙事类网文（及不适用的例外）。`,
    `2. **特定流派通用技法（仅在同 1 个流派内 ≥${minBooks} 本书出现，或明显强依赖该流派前提）**：放入 \`02_genre_specifics/\`，文件名前缀带流派英文/拼音标识（如 \`urban-reborn-...\`, \`xianxia-...\`, \`mystery-...\`），\`description\` 第一句必须写清「适用于 XX 流派，不适用于 XX 流派」。`,
    "3. **升格检查**：如果某张已有 `02_genre_specifics/` 卡的机制现在也在另一个流派出现了，可直接输出它的跨流派升级版到 `01_craft_elements/`，并在卡片前用 `NOTE:` 标明建议删除或替代的原流派卡。",
    `4. **防孤证**：只出现在 1 本书里的孤立做法不得放进 \`00_general_rules/\` 或 \`01_craft_elements/\`。`,
    "5. **严禁抄袭与污染**：卡片中绝对不能出现具体书名《...》、角色名、章号，也不得摘抄超过 15 字的原文句子。",
    "",
    "### 卡片硬性格式契约（禁章号、禁书名、禁复盘腔、<=50行、仅 description 与 ## Rules）",
    policy,
    "",
    "## 现有卡片库",
    existingCards || "（空）",
    "",
    "## 跨书素材包（全量无截断）",
    reduceInput,
    "",
    "## 输出格式（严格使用分隔标记输出 1-4 张高价值卡片）",
    "=== CARD: 01_craft_elements/example-rule.md ===",
    "---",
    "description: ...",
    "---",
    "",
    "## Rules",
    "...",
  ].join("\n");

  const res = await client.chatCompletion([{ role: "user", content: prompt }], {
    model: config.strongModel,
    temperature: 0.2,
    maxTokens: 3800,
  });

  fs.appendFileSync(
    path.join(outAbs, "_usage_log.jsonl"),
    JSON.stringify({
      timestamp: new Date().toISOString(),
      book: "REDUCE:cross-book",
      stage: "distill",
      model: res.model,
      prompt_tokens: res.usage.prompt_tokens,
      completion_tokens: res.usage.completion_tokens,
      total_tokens: res.usage.total_tokens,
    }) + "\n",
    "utf8"
  );

  const candRoot = path.join(rootDir, "runs", "cross-book-candidates");
  fs.mkdirSync(candRoot, { recursive: true });
  const routingNotes = res.content
    .split(/\r?\n/)
    .filter((l) => l.trim().startsWith("NOTE:"))
    .map((l) => l.trim());

  const sections = res.content.split(/^=== CARD:\s*(.+?)\s*===$/gm);
  const generatedFiles: string[] = [];
  const lintProblems: string[] = [];

  for (let i = 1; i + 1 < sections.length; i += 2) {
    const rel = sections[i].replace(/\\/g, "/").replace(/^\/+/, "");
    const cleanBody = sections[i + 1]
      .replace(/\nNOTE:.*$/gm, "")
      .trim() + "\n";
    if (!/^(00_general_rules|01_craft_elements|02_genre_specifics)\/[a-zA-Z0-9_-]+\.md$/.test(rel)) {
      continue;
    }
    const target = path.join(candRoot, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, cleanBody, "utf8");
    generatedFiles.push(path.relative(rootDir, target));
    lintProblems.push(...lintEntry(target));
  }

  return { generatedFiles, lintProblems, routingNotes, mapStagesRun };
}

export async function runCrossBookDistill(
  options: { outRoot?: string; minBooks?: number; autoApi?: boolean } = {},
  rootDir = process.cwd()
) {
  const outRoot = options.outRoot || "拆文库";
  const outAbs = path.resolve(rootDir, outRoot);
  const minBooks = Math.max(1, options.minBooks ?? 2);

  const { books, byDim, byGenre, totalItems } = collectCrossBookEvidence(outAbs);
  const dossier = renderDossier(books, byDim, byGenre, totalItems, minBooks);
  const dossierPath = path.join(outAbs, "cross-book-dossier.md");
  fs.mkdirSync(outAbs, { recursive: true });
  fs.writeFileSync(dossierPath, dossier, "utf8");

  let candidateResult: {
    generatedFiles: string[];
    lintProblems: string[];
    routingNotes: string[];
    mapStagesRun: number;
  } | null = null;
  if (options.autoApi && totalItems > 0) {
    candidateResult = await generateCandidateCardsWithApi(rootDir, outAbs, dossier, byGenre, minBooks);
  }

  return {
    ok: true,
    books_count: books.length,
    genres_count: new Set(books.map((b) => b.genre)).size,
    total_evidence_items: totalItems,
    dossier_path: path.relative(rootDir, dossierPath),
    candidates: candidateResult,
  };
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes("--help") || args.includes("-h")) {
    process.stdout.write(
      "用法: node scripts/cross-book-distill.ts [--out 拆文库] [--min-books 2] [--auto-api]\n"
    );
    process.exit(0);
  }
  const getArg = (flag: string): string | null => {
    const i = args.indexOf(flag);
    return i !== -1 && i + 1 < args.length ? args[i + 1] : null;
  };
  const result = await runCrossBookDistill({
    outRoot: getArg("--out") || "拆文库",
    minBooks: Math.max(1, parseInt(getArg("--min-books") || "2", 10)),
    autoApi: args.includes("--auto-api"),
  });
  process.stdout.write(JSON.stringify(result, null, 2) + "\n");
}

if (import.meta.url === `file:///${process.argv[1].replace(/\\/g, "/")}` || process.argv[1]?.endsWith("cross-book-distill.ts")) {
  main().catch((err) => {
    process.stderr.write(`FATAL: ${(err as Error).message}\n`);
    process.exit(1);
  });
}
