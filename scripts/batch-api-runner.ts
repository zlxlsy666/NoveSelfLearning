#!/usr/bin/env node
/**
 * 引擎 A：OpenAI 兼容端点（OpenCode Go / DeepSeek 官方 API）无头批量自动拆书引擎（Node 24 原生 TypeScript）。
 * 支持 --check-models 模型探测、--dry-run 预算预演、并发限流退避、JSONL 自修复、
 * 30 章滚动弧线汇总（防长篇全本爆上下文）、单书聚合报告与断点续跑。
 */
import fs from "node:fs";
import path from "node:path";
import { buildBatchPlan } from "./batch-plan.ts";
import { parseAndValidateJsonlText, renderDashboardMarkdown, verifyQuotesAgainstBatchText } from "./lib/evidence.ts";
import { classifyBookWithLlm } from "./lib/classifier.ts";
import { LlmClient, resolveLlmConfig, type ChatMessage } from "./lib/llm-client.ts";
import type {
  BatchMode,
  BatchPlanManifest,
  BatchTask,
  BookPlan,
  EvidenceItem,
  UsageLogEntry,
} from "./lib/types.ts";

interface RunnerCli {
  help: boolean;
  checkModels: boolean;
  dryRun: boolean;
  skipAggregate: boolean;
  skipClassify: boolean;
  inboxDir: string;
  outRoot: string;
  mode: BatchMode;
  arcChapters: number;
  chapterRange: [number, number] | null;
  maxBatchChars: number;
  maxBatchChapters: number;
  concurrency: number;
  maxTokens: number;
  bookFilter?: string;
  bookLimit?: number;
  rerunDone?: boolean;
}

function parseRunnerArgs(argv: string[]): RunnerCli {
  const getArg = (flag: string): string | null => {
    const i = argv.indexOf(flag);
    return i !== -1 && i + 1 < argv.length ? argv[i + 1] : null;
  };
  const modeRaw = (getArg("--mode") || "auto") as BatchMode;
  if (!["auto", "spotlight", "full", "arc", "sampled", "golden"].includes(modeRaw)) {
    throw new Error(`invalid --mode: ${modeRaw}`);
  }
  let chapterRange: [number, number] | null = null;
  const chArg = getArg("--chapters");
  if (chArg) {
    const m = /^(\d+)-(\d+)$/.exec(chArg.trim());
    if (!m) throw new Error(`invalid --chapters: ${chArg}`);
    chapterRange = [parseInt(m[1], 10), parseInt(m[2], 10)];
  }
  return {
    help: argv.includes("--help") || argv.includes("-h"),
    checkModels: argv.includes("--check-models"),
    dryRun: argv.includes("--dry-run"),
    skipAggregate: argv.includes("--skip-aggregate"),
    skipClassify: argv.includes("--skip-classify"),
    inboxDir: getArg("--inbox") || "inbox",
    outRoot: getArg("--out") || "拆文库",
    mode: modeRaw,
    arcChapters: parseInt(getArg("--arc-chapters") || "60", 10),
    chapterRange,
    maxBatchChars: parseInt(getArg("--max-batch-chars") || "12000", 10),
    maxBatchChapters: parseInt(getArg("--max-batch-chapters") || "5", 10),
    concurrency: Math.max(1, parseInt(getArg("--concurrency") || "3", 10)),
    maxTokens: Math.max(0, parseInt(getArg("--max-tokens") || "0", 10)),
    bookFilter: getArg("--book") || undefined,
    bookLimit: getArg("--limit") ? Math.max(1, parseInt(getArg("--limit")!, 10)) : undefined,
    rerunDone: argv.includes("--rerun-done"),
  };
}

function atomicWriteText(targetPath: string, content: string): void {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const tmp = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, content, "utf8");
  fs.renameSync(tmp, targetPath);
}

function appendUsage(outAbs: string, entry: UsageLogEntry): void {
  fs.appendFileSync(path.join(outAbs, "_usage_log.jsonl"), JSON.stringify(entry) + "\n", "utf8");
}

function loadPriorThreadsHint(evidenceDir: string, currentChapters: number[]): string {
  if (!currentChapters.length || !fs.existsSync(evidenceDir)) return "";
  const minCh = Math.min(...currentChapters);
  if (minCh <= 1) return "";
  const items = loadBookEvidenceItems(evidenceDir)
    .filter((it) => it.chapter < minCh && (it.dim === "info_release" || it.dim === "chapter_hook"))
    .slice(-5);
  if (!items.length) return "";
  const summary = items.map((it) => `Ch${it.chapter}(${it.dim}): ${it.claim.slice(0, 36)}`).join("；");
  return summary.slice(0, 220);
}

function buildExtractMessages(
  promptTemplate: string,
  task: BatchTask,
  batchText: string,
  priorThreadsHint: string
): ChatMessage[] {
  const system =
    "你是严谨的中文网络小说结构与技法取证分析师。只输出合法 JSONL（每行一个 JSON 对象），不要输出 Markdown 代码块围栏、序号或任何解释文字。";
  const focusNote = task.craft_focus?.length
    ? `\n- **AI 预判本书重点偷师方向**：${task.craft_focus.join("、")}（优先捕捉这些方面的实操手法，其他维度有亮点照常提取）。`
    : "";
  const priorNote = priorThreadsHint
    ? `\n- **前文已埋设待观察悬念/伏笔参考**（若本批出现回收或呼应，优先用 info_release 记录）：${priorThreadsHint}`
    : "";
  const user = [
    promptTemplate
      .replaceAll("{{BOOK}}", task.book)
      .replaceAll("{{CHAPTER_RANGE}}", task.chapter_range)
      .replaceAll("{{BATCH_ID}}", task.batch_id),
    "",
    "## 输出硬性校验要求",
    '- 每行必须是合法 JSON，必须包含：`chapter` (必须属于本批章号列表), `locator` (如 "第2章｜行110-115"), `dim` (仅限 info_release | pacing_release | dialogue_pushpull | pov_transition | micro_action_char | chapter_hook), `quote` (直接从原文复制的 10-45 字锚点，严禁改写), `claim` (具体技法动作+效果), `basis` ("原文锚点")。',
    `- 每章提取 1-3 条最有含金量的技法证据即可，不要凑数，不写空话。${focusNote}${priorNote}`,
    "",
    "## 待取证原文批次",
    batchText,
  ].join("\n");
  return [
    { role: "system", content: system },
    { role: "user", content: user },
  ];
}

async function extractBatchWithRepair(
  client: LlmClient,
  fastModel: string,
  promptTemplate: string,
  task: BatchTask,
  rootDir: string,
  outAbs: string
): Promise<{ ok: boolean; tokensUsed: number; rateLimited: boolean; itemsCount: number; error?: string }> {
  const batchAbs = path.resolve(rootDir, task.batch_file);
  const evidenceAbs = path.resolve(rootDir, task.evidence_file);
  const batchText = fs.readFileSync(batchAbs, "utf8");
  const priorHint = loadPriorThreadsHint(path.dirname(evidenceAbs), task.chapters);
  const messages = buildExtractMessages(promptTemplate, task, batchText, priorHint);

  let tokensUsed = 0;
  let rateLimited = false;

  for (let repairAttempt = 0; repairAttempt <= 2; repairAttempt += 1) {
    // 推理型快模型会先消耗思考链 token，上限给足 12288 以免首次调用被思考链吃空后白跑一轮重试
    const res = await client.chatCompletion(messages, { model: fastModel, temperature: 0.15, maxTokens: 12288 });
    tokensUsed += res.usage.total_tokens;
    if (res.rateLimited) rateLimited = true;

    appendUsage(outAbs, {
      timestamp: new Date().toISOString(),
      book: task.book,
      stage: "extract",
      model: res.model,
      batch_id: task.batch_id,
      prompt_tokens: res.usage.prompt_tokens,
      completion_tokens: res.usage.completion_tokens,
      total_tokens: res.usage.total_tokens,
    });

    const check = parseAndValidateJsonlText(res.content);
    const ground = check.valid
      ? verifyQuotesAgainstBatchText(check.items, batchText, task.chapters)
      : { valid: false, errors: [], groundedCount: 0 };

    if (check.valid && ground.valid) {
      const canonical = check.items.map((it) => JSON.stringify(it)).join("\n") + "\n";
      atomicWriteText(evidenceAbs, canonical);
      return { ok: true, tokensUsed, rateLimited, itemsCount: check.items.length };
    }

    const allErrors = [...check.errors, ...ground.errors];
    if (repairAttempt < 2) {
      messages.push({ role: "assistant", content: res.content });
      messages.push({
        role: "user",
        content: `你的 JSONL 输出未通过格式或原文回查校验：\n${allErrors.slice(0, 8).join("\n")}\n\n请修正上述问题，确保 quote 直接复制自本批原文、chapter 属于本批章号，并只输出修正后的纯 JSONL。`,
      });
    } else {
      return { ok: false, tokensUsed, rateLimited, itemsCount: 0, error: allErrors.join("; ") };
    }
  }

  return { ok: false, tokensUsed, rateLimited, itemsCount: 0, error: "repair exhausted" };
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

async function aggregateBookArtifacts(
  client: LlmClient,
  fastModel: string,
  strongModel: string,
  bookPlan: BookPlan,
  outAbs: string,
  budgetTracker: { used: number; max: number },
  forceRebuild = false
): Promise<void> {
  const analyzeDir = path.join(outAbs, bookPlan.book);
  const evidenceDir = path.join(analyzeDir, "evidence");
  const items = loadBookEvidenceItems(evidenceDir);
  if (!items.length) return;

  const rawMetricsSummary = fs.readFileSync(path.join(analyzeDir, "metrics-summary.md"), "utf8");
  // 千章长篇的 metrics-summary.md 可达 80KB+，聚合提示词仅保留全书总览与开篇分章摘要（≤2200字），防止塞爆输入 token
  const metricsSummary = rawMetricsSummary.split(/\r?\n/).slice(0, 32).join("\n").slice(0, 2200);
  const arcsDir = path.join(analyzeDir, "arcs");

  // 若章节跨度 > 30，先每 30 章做一次滚动弧线压缩，避免聚合撑爆上下文
  const maxCh = Math.max(...items.map((i) => i.chapter));
  let evidenceFeed = "";
  if (maxCh > 30) {
    fs.mkdirSync(arcsDir, { recursive: true });
    const arcFiles: string[] = [];
    for (let start = 1; start <= maxCh; start += 30) {
      const end = start + 29;
      const chunk = items.filter((i) => i.chapter >= start && i.chapter <= end);
      if (!chunk.length) continue;
      const arcIdx = String(Math.ceil(start / 30)).padStart(2, "0");
      const arcPath = path.join(arcsDir, `arc-${arcIdx}.md`);
      if (forceRebuild || !fs.existsSync(arcPath)) {
        if (budgetTracker.max > 0 && budgetTracker.used >= budgetTracker.max) return;
        const arcPrompt = [
          `请将《${bookPlan.book}》第 ${start}-${end} 章的技法取证 JSONL 压缩成一份 ≤1200 字的阶段弧线汇总：`,
          "1. 主线推进与人设/关系变化；2. 高潮爽点与压放节奏；3. 伏笔提出与回收清单；4. 最突出的 3 条可复用写作技法（附章节与定位）。",
          "",
          chunk.map((x) => JSON.stringify(x)).join("\n"),
        ].join("\n");
        const res = await client.chatCompletion([{ role: "user", content: arcPrompt }], {
          model: fastModel,
          temperature: 0.2,
          // 推理型快模型先吃思考链，给足上限避免首次调用空返回
          maxTokens: 8192,
        });
        budgetTracker.used += res.usage.total_tokens;
        appendUsage(outAbs, {
          timestamp: new Date().toISOString(),
          book: bookPlan.book,
          stage: "arc",
          model: res.model,
          batch_id: `arc-${arcIdx}`,
          prompt_tokens: res.usage.prompt_tokens,
          completion_tokens: res.usage.completion_tokens,
          total_tokens: res.usage.total_tokens,
        });
        atomicWriteText(arcPath, res.content);
      }
      arcFiles.push(`## 阶段弧线 第${start}-${end}章\n` + fs.readFileSync(arcPath, "utf8"));
    }
    evidenceFeed = arcFiles.join("\n\n");
  } else {
    evidenceFeed = items.map((x) => JSON.stringify(x)).join("\n");
  }

  const reportPath = path.join(analyzeDir, "拆文报告.md");
  if (forceRebuild || !fs.existsSync(reportPath)) {
    if (budgetTracker.max > 0 && budgetTracker.used >= budgetTracker.max) return;
    const prompt = [
      `你是资深网文主编，请仅根据以下「量化体检 + 场景取证/阶段弧线」（不要编造未出现的事实），为《${bookPlan.book}》写出深度拆书报告（Markdown，全文控制在 1200-1800 字以内，言简意赅、直击干货）：`,
      "必须包含：1. 这本书最核心的 3 个爆款机制；2. 黄金开篇与长线节奏推进脉络；3. 最值得吸取的 5 条可落地写作技法（每条附出处章节与定位）；4. 不建议盲目模仿的风险点。",
      "",
      metricsSummary,
      "",
      "## 证据与弧线资料",
      evidenceFeed,
    ].join("\n");
    const res = await client.chatCompletion([{ role: "user", content: prompt }], {
      model: strongModel,
      temperature: 0.25,
      maxTokens: 12288,
    });
    budgetTracker.used += res.usage.total_tokens;
    appendUsage(outAbs, {
      timestamp: new Date().toISOString(),
      book: bookPlan.book,
      stage: "report",
      model: res.model,
      prompt_tokens: res.usage.prompt_tokens,
      completion_tokens: res.usage.completion_tokens,
      total_tokens: res.usage.total_tokens,
    });
    atomicWriteText(reportPath, res.content);
    bookPlan.has_report = true;
  }

  const dnaPath = path.join(analyzeDir, "文风DNA.md");
  if (forceRebuild || !fs.existsSync(dnaPath)) {
    if (budgetTracker.max > 0 && budgetTracker.used >= budgetTracker.max) return;
    const prompt = [
      `请根据以下量化指纹与抽象技法证据，提炼《${bookPlan.book}》的「写作优势与节奏 DNA 档案」（Markdown，全文控制在 1000-1500 字以内，精炼可执行）：`,
      "硬性反抄袭要求：严禁抄录大段原文，只提炼可独立迁移的抽象写作优势、节奏机制与底层手法。",
      "必须包含：1. 量化节奏指纹解读（段长/断行/对话/情绪密度）；2. 核心叙事优势拆解（为什么好看的底层机制）；3. 人物声线区分方法论（不复刻原著台词）；4. 分层吸收建议（基础层/进阶层/不建议照搬的适配边界）。",
      "",
      metricsSummary,
      "",
      "## 抽象技法取证参考",
      evidenceFeed.slice(0, 12000),
    ].join("\n");
    const res = await client.chatCompletion([{ role: "user", content: prompt }], {
      model: strongModel,
      temperature: 0.25,
      maxTokens: 10240,
    });
    budgetTracker.used += res.usage.total_tokens;
    appendUsage(outAbs, {
      timestamp: new Date().toISOString(),
      book: bookPlan.book,
      stage: "dna",
      model: res.model,
      prompt_tokens: res.usage.prompt_tokens,
      completion_tokens: res.usage.completion_tokens,
      total_tokens: res.usage.total_tokens,
    });
    atomicWriteText(dnaPath, res.content);
    bookPlan.has_dna = true;
  }
}

async function runPool<T>(
  items: T[],
  getConcurrency: () => number,
  worker: (item: T) => Promise<void>
): Promise<void> {
  let index = 0;
  let active = 0;
  await new Promise<void>((resolve, reject) => {
    const next = () => {
      if (index >= items.length && active === 0) {
        resolve();
        return;
      }
      while (active < getConcurrency() && index < items.length) {
        const cur = items[index];
        index += 1;
        active += 1;
        worker(cur)
          .then(() => {
            active -= 1;
            next();
          })
          .catch((err) => {
            active -= 1;
            reject(err);
          });
      }
    };
    next();
  });
}

export async function runBatchApi(opts: RunnerCli, rootDir = process.cwd()) {
  const config = resolveLlmConfig(rootDir);
  const client = new LlmClient(config);

  if (opts.checkModels) {
    const models = await client.listModels();
    return { kind: "models" as const, provider: config.provider, base_url: config.baseUrl, models };
  }

  const manifest: BatchPlanManifest = buildBatchPlan({
    help: false,
    inboxDir: opts.inboxDir,
    outRoot: opts.outRoot,
    mode: opts.mode,
    arcChapters: opts.arcChapters,
    chapterRange: opts.chapterRange,
    maxBatchChars: opts.maxBatchChars,
    maxBatchChapters: opts.maxBatchChapters,
    allowSingleChapter: false,
  });

  const filterBooks = (all: BookPlan[]): BookPlan[] => {
    let list = all;
    if (opts.bookFilter) {
      const tokens = opts.bookFilter
        .split(/[,，;；\n]/)
        .map((s) => s.trim())
        .filter(Boolean);
      if (tokens.length === 1) {
        const q = tokens[0];
        list = list.filter((b) => b.book === q || b.book.includes(q));
      } else if (tokens.length > 1) {
        const exactSet = new Set(tokens);
        list = list.filter((b) => exactSet.has(b.book) || tokens.some((t) => b.book.includes(t)));
      }
    }
    if (opts.bookLimit && opts.bookLimit > 0) {
      list = list.slice(0, opts.bookLimit);
    }
    return list;
  };

  const isBookCompleted = (b: BookPlan): boolean => Boolean(b.has_report && b.has_dna);

  const selectedInitial = filterBooks(manifest.books);
  const isSingleBookExplicit = Boolean(opts.bookFilter) && selectedInitial.length === 1;
  const allowRerunCompleted = Boolean(opts.rerunDone && isSingleBookExplicit);

  if (opts.dryRun) {
    const skippedDone = !isSingleBookExplicit
      ? selectedInitial.filter((b) => !b.is_holdout && isBookCompleted(b))
      : [];
    const activeBooks = !isSingleBookExplicit
      ? selectedInitial.filter((b) => b.is_holdout || !isBookCompleted(b))
      : selectedInitial;
    const bTotal = activeBooks.reduce((s, b) => s + b.batches_total, 0);
    const bDone = allowRerunCompleted ? 0 : activeBooks.reduce((s, b) => s + b.batches_done, 0);
    const bPending = bTotal - bDone;
    const pendingChars = activeBooks.reduce(
      (s, b) =>
        s +
        b.batches
          .filter((x) => allowRerunCompleted || x.status === "pending")
          .reduce((a, x) => a + x.chars, 0),
      0
    );
    return {
      kind: "dry_run" as const,
      dry_run: true,
      provider: config.provider,
      base_url: config.baseUrl,
      fast_model: config.fastModel,
      strong_model: config.strongModel,
      mode: manifest.mode,
      books_selected: activeBooks.map((b) => b.book),
      books_skipped_done: skippedDone.map((b) => b.book),
      single_book_rerun: allowRerunCompleted,
      books_total: activeBooks.length,
      books_holdout: activeBooks.filter((b) => b.is_holdout).length,
      batches_total: bTotal,
      batches_done: bDone,
      batches_pending: bPending,
      estimated_input_tokens: Math.round(pendingChars * 1.35 + bPending * 900),
      estimated_output_tokens: bPending * 950,
    };
  }

  const outAbs = path.resolve(rootDir, opts.outRoot);
  const budgetTracker = { used: 0, max: opts.maxTokens };

  // 先让 AI 自动为尚未 LLM 分类的书籍完成题材归类、拆解深度决策与重点偷师方向判定
  let activeManifest = manifest;

  if (!opts.skipClassify) {
    let reclassified = false;
    for (const book of selectedInitial) {
      if (budgetTracker.max > 0 && budgetTracker.used >= budgetTracker.max) break;
      if (!isSingleBookExplicit && isBookCompleted(book)) continue;
      if (
        !allowRerunCompleted &&
        (book.classification?.classified_by === "llm" || book.classification?.classified_by === "manual")
      ) {
        continue;
      }
      try {
        const analyzeDir = path.join(outAbs, book.book);
        const clsRes = await classifyBookWithLlm(client, config.fastModel, book.book, analyzeDir, book.source_sha256);
        budgetTracker.used += clsRes.tokensUsed;
        appendUsage(outAbs, {
          timestamp: new Date().toISOString(),
          book: book.book,
          stage: "classify",
          model: config.fastModel,
          prompt_tokens: clsRes.promptTokens,
          completion_tokens: clsRes.completionTokens,
          total_tokens: clsRes.tokensUsed,
        });
        reclassified = true;
        process.stdout.write(
          `[classify] 《${book.book}》 -> ${clsRes.classification.primary_genre}(${clsRes.classification.channel}) | 建议=${clsRes.classification.recommended_mode}\n`
        );
      } catch (err) {
        process.stderr.write(`[classify-warn] 《${book.book}》保持预判分类: ${(err as Error).message}\n`);
      }
    }
    if (reclassified) {
      activeManifest = buildBatchPlan({
        help: false,
        inboxDir: opts.inboxDir,
        outRoot: opts.outRoot,
        mode: opts.mode,
        arcChapters: opts.arcChapters,
        chapterRange: opts.chapterRange,
        maxBatchChars: opts.maxBatchChars,
        maxBatchChapters: opts.maxBatchChapters,
        allowSingleChapter: false,
      });
    }
  }

  const targetBooks = filterBooks(activeManifest.books);
  const skippedCompletedBooks: string[] = [];
  const promptTemplate = fs.readFileSync(path.join(rootDir, "prompts", "00-scene-evidence-extract.md"), "utf8");
  const pendingTasks: BatchTask[] = [];
  for (const b of targetBooks) {
    if (b.is_holdout) continue;
    if (!isSingleBookExplicit && isBookCompleted(b)) {
      skippedCompletedBooks.push(b.book);
      process.stdout.write(
        `[skip-done] 《${b.book}》已完整走过拆书流程（已有拆文报告与文风DNA），批量模式下自动跳过（如需重跑请单独选中本书）\n`
      );
      continue;
    }
    for (const t of b.batches) {
      if (allowRerunCompleted || t.status === "pending") {
        pendingTasks.push(t);
      }
    }
  }

  let dynamicConcurrency = opts.concurrency;
  let completedNow = 0;
  let failedNow = 0;
  let budgetStopped = false;

  await runPool(
    pendingTasks,
    () => (budgetStopped ? 0 : dynamicConcurrency),
    async (task) => {
      if (budgetTracker.max > 0 && budgetTracker.used >= budgetTracker.max) {
        budgetStopped = true;
        return;
      }
      try {
        const res = await extractBatchWithRepair(client, config.fastModel, promptTemplate, task, rootDir, outAbs);
        budgetTracker.used += res.tokensUsed;
        if (res.rateLimited && dynamicConcurrency > 1) {
          dynamicConcurrency = 1;
          process.stderr.write("[rate-limit] 检测到 429，自动将并发降至 1\n");
        }
        if (res.ok) {
          task.status = "done";
          completedNow += 1;
          process.stdout.write(`[ok] ${task.book} ${task.batch_id} (${res.itemsCount} items, ${res.tokensUsed} tokens)\n`);
        } else {
          failedNow += 1;
          process.stderr.write(`[fail] ${task.book} ${task.batch_id}: ${res.error}\n`);
        }
      } catch (err) {
        failedNow += 1;
        process.stderr.write(`[error] ${task.book} ${task.batch_id}: ${(err as Error).message}\n`);
      }
      if (budgetTracker.max > 0 && budgetTracker.used >= budgetTracker.max) {
        budgetStopped = true;
      }
    }
  );

  for (const book of targetBooks) {
    if (book.is_holdout) continue;
    if (!isSingleBookExplicit && isBookCompleted(book)) continue;
    book.batches_done = book.batches.filter((b) => b.status === "done").length;
    book.batches_pending = book.batches_total - book.batches_done;
    const forceRebuildArtifacts = allowRerunCompleted || (isSingleBookExplicit && completedNow > 0);
    if (!opts.skipAggregate && !budgetStopped && book.batches_total > 0 && book.batches_pending === 0) {
      await aggregateBookArtifacts(
        client,
        config.fastModel,
        config.strongModel,
        book,
        outAbs,
        budgetTracker,
        forceRebuildArtifacts
      );
    }
  }

  activeManifest.batches_done = activeManifest.books.reduce((s, b) => s + b.batches_done, 0);
  activeManifest.batches_pending = activeManifest.batches_total - activeManifest.batches_done;
  atomicWriteText(path.join(outAbs, "_batch_plan.json"), JSON.stringify(activeManifest, null, 2));
  atomicWriteText(path.join(outAbs, "BATCH_DASHBOARD.md"), renderDashboardMarkdown(activeManifest));

  return {
    kind: "run" as const,
    ok: failedNow === 0 && !budgetStopped,
    completed_batches: completedNow,
    failed_batches: failedNow,
    skipped_completed_books: skippedCompletedBooks,
    single_book_rerun: allowRerunCompleted,
    budget_stopped: budgetStopped,
    tokens_used: budgetTracker.used,
    batches_done_total: activeManifest.batches_done,
    batches_pending_total: activeManifest.batches_pending,
  };
}

async function main() {
  const opts = parseRunnerArgs(process.argv.slice(2));
  if (opts.help) {
    process.stdout.write(
      [
        "用法: node scripts/batch-api-runner.ts [options]",
        "  --check-models           探测当前供应商 / 端点可用模型列表",
        "  --dry-run                只规划并预估 Token 成本，不发起 API 请求",
        "  --inbox <dir>            待拆书目录（默认 inbox）",
        "  --mode <mode>            auto(默认，由AI自动定每本深度) | full | arc | sampled | golden",
        "  --arc-chapters <N>       arc 模式首卷章数（默认 60）",
        "  --chapters <A-B>         覆盖指定章范围",
        "  --concurrency <N>        最大并发请求数（默认 3，遇 429 自动降为 1）",
        "  --max-tokens <N>         硬预算熔断上限（0 表示不限）",
        "  --book <书名>            仅处理指定书名（支持逗号分隔多本，单本可配 --rerun-done）",
        "  --limit <N>              本次最多处理前 N 本书",
        "  --rerun-done             仅在单独选中 1 本书时生效：重新执行已跑过的分类/取证/报告流程",
        "  --skip-classify          跳过 LLM 自动分类，沿用本地预判",
        "  --skip-aggregate         只做逐批 JSONL 取证，暂不聚合报告",
      ].join("\n") + "\n"
    );
    process.exit(0);
  }

  const result = await runBatchApi(opts, process.cwd());
  process.stdout.write(JSON.stringify(result, null, 2) + "\n");
  if (result.kind === "run" && result.failed_batches > 0) {
    process.exitCode = 1;
  }
}

if (import.meta.url === `file:///${process.argv[1].replace(/\\/g, "/")}` || process.argv[1]?.endsWith("batch-api-runner.ts")) {
  main().catch((err) => {
    process.stderr.write(`FATAL: ${(err as Error).message}\n`);
    process.exit(1);
  });
}
