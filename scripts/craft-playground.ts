#!/usr/bin/env node
/**
 * 原创试写与草稿体检引擎（Node 24 原生 TypeScript）。
 * 严格遵循“只吸取抽象优势、严禁抄袭借鉴原著片段”原则：
 *   - 仅按章纲/草稿需求自动路由 `技法库/` 抽象技法卡（两步路由）
 *   - 可选注入某本拆解书的纯数字节奏目标（来自 metrics.json，绝不带入书名、人名或原文例句）
 *   - 支持两种模式：
 *       1) draft    —— 根据用户原创章纲试写样章，并即时输出 0-token 量化体检报告
 *       2) critique —— 对用户原创草稿进行量化体检 + 对照技法库的逐段可操作修改建议（不代写覆盖作者原声）
 *
 * 用法:
 *   node scripts/craft-playground.ts draft --outline "章纲文本" [--genre 都市重生] [--target-chars 1500] [--rhythm-book 书名]
 *   node scripts/craft-playground.ts critique --draft-file path/to/draft.txt [--genre 都市重生] [--rhythm-book 书名]
 */
import fs from "node:fs";
import path from "node:path";
import { analyzeTextBlock } from "./quant-metrics.mjs";
import { LlmClient, resolveLlmConfig } from "./lib/llm-client.ts";
import type { LlmUsage, QuantMetrics, QuantReport, UsageLogEntry } from "./lib/types.ts";

interface PoolCard {
  rel_path: string;
  folder: string;
  name: string;
  description: string;
  rules: string;
}

export interface PlaygroundDraftOptions {
  outline: string;
  genre?: string;
  targetChars?: number;
  rhythmBook?: string;
  selectedCards?: string[];
  model?: string;
}

export interface PlaygroundDraftResult {
  selected_cards: Array<{ rel_path: string; description: string }>;
  rhythm_targets_used: boolean;
  draft: string;
  metrics: QuantMetrics;
  tokens_used: LlmUsage;
  model: string;
}

export interface PlaygroundCritiqueOptions {
  draft: string;
  genre?: string;
  rhythmBook?: string;
  selectedCards?: string[];
  model?: string;
}

export interface PlaygroundCritiqueResult {
  selected_cards: Array<{ rel_path: string; description: string }>;
  rhythm_targets_used: boolean;
  metrics: QuantMetrics;
  critique: string;
  tokens_used: LlmUsage;
  model: string;
}

function parseCard(relPath: string, raw: string): PoolCard {
  const [folder, name] = relPath.split("/");
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/.exec(raw.trim());
  if (!m) return { rel_path: relPath, folder, name, description: "", rules: raw.trim() };
  const descMatch = /^description:\s*(.+)$/m.exec(m[1]);
  const rules = m[2].replace(/^##\s+Rules\s*\r?\n?/m, "").trim();
  return {
    rel_path: relPath,
    folder,
    name,
    description: descMatch ? descMatch[1].trim() : "",
    rules,
  };
}

function loadPoolCards(rootDir: string): PoolCard[] {
  const poolDir = path.join(rootDir, "技法库");
  const cards: PoolCard[] = [];
  for (const folder of ["00_general_rules", "01_craft_elements", "02_genre_specifics"]) {
    const dir = path.join(poolDir, folder);
    if (!fs.existsSync(dir)) continue;
    for (const f of fs.readdirSync(dir).filter((x) => x.endsWith(".md")).sort()) {
      const rel = `${folder}/${f}`;
      cards.push(parseCard(rel, fs.readFileSync(path.join(dir, f), "utf8")));
    }
  }
  return cards;
}

/**
 * 仅提取纯数字量化节奏区间，完全匿名化（绝不包含书名、人名或任何原文例句）。
 */
function loadAnonymousRhythmTargets(rootDir: string, rhythmBook?: string): string {
  if (!rhythmBook || !rhythmBook.trim()) return "";
  const safeBook = path.basename(rhythmBook.trim());
  const metricsPath = path.join(rootDir, "拆文库", safeBook, "metrics.json");
  if (!fs.existsSync(metricsPath)) return "";
  try {
    const report = JSON.parse(fs.readFileSync(metricsPath, "utf8")) as QuantReport;
    const o = report.overall;
    return [
      "【纯数字节奏目标（匿名化量化参考，仅作排版与句段节奏校准）】",
      `- 段落长度中位数目标：约 ${o.para_len_median} 字（均值约 ${o.para_len_mean} 字）`,
      `- 短段比例：<=30字段落约 ${o.le30_pct}%，<=50字段落约 ${o.le50_pct}%，>80字长段严格控制在 ${o.gt80_pct}% 以内`,
      `- 单句成段占比：约 ${o.single_sentence_para_pct}%；对话字数占比：约 ${o.dialogue_char_pct}%`,
      `- 情绪标点克制：感叹/问号约 ${o.exclam_question_per_1k} 次/千字；省略号约 ${o.ellipsis_per_1k} 次/千字`,
      `- 禁用词底线：AI 腔高频模板词与廉价过渡词目标为 0 次`,
    ].join("\n");
  } catch {
    return "";
  }
}

function appendUsageLog(rootDir: string, entry: UsageLogEntry): void {
  const outDir = path.join(rootDir, "拆文库");
  fs.mkdirSync(outDir, { recursive: true });
  fs.appendFileSync(path.join(outDir, "_usage_log.jsonl"), JSON.stringify(entry) + "\n", "utf8");
}

function addUsage(a: LlmUsage, b: LlmUsage): LlmUsage {
  return {
    prompt_tokens: a.prompt_tokens + b.prompt_tokens,
    completion_tokens: a.completion_tokens + b.completion_tokens,
    total_tokens: a.total_tokens + b.total_tokens,
  };
}

async function selectCardsForTask(
  client: LlmClient,
  cards: PoolCard[],
  taskText: string,
  genre: string,
  explicitCards?: string[]
): Promise<{ chosen: PoolCard[]; usage: LlmUsage }> {
  const zeroUsage: LlmUsage = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
  if (cards.length === 0) return { chosen: [], usage: zeroUsage };

  if (explicitCards && explicitCards.length > 0) {
    const set = new Set(explicitCards);
    const matched = cards.filter((c) => set.has(c.rel_path));
    if (matched.length > 0) return { chosen: matched, usage: zeroUsage };
  }

  // 卡数 <= 4 时全部可用，仍用模型快速筛出最贴合的 2-4 张（卡数 <= 2 直接全选省一次调用）
  if (cards.length <= 2) {
    return { chosen: cards, usage: zeroUsage };
  }

  const catalog = cards.map((c) => `- ${c.rel_path}: ${c.description}`).join("\n");
  const prompt = [
    "你是网文技法路由员。请根据下方用户的写作题材与任务文本，从候选技法卡目录中选出最相关的 2-4 张卡片路径。",
    "优先保留 00_general_rules/ 下的通用铁律，再结合题材挑选专项技法。",
    '仅输出 JSON 数组，例如 ["00_general_rules/a.md", "02_genre_specifics/b.md"]，不要输出任何解释。',
    "",
    `题材/流派：${genre || "未指定"}`,
    "",
    "【候选技法卡目录】",
    catalog,
    "",
    "【任务文本节选】",
    taskText.slice(0, 1500),
  ].join("\n");

  const res = await client.chatCompletion(
    [
      { role: "system", content: "你只输出合法 JSON 字符串数组。" },
      { role: "user", content: prompt },
    ],
    { temperature: 0.1, maxTokens: 300 }
  );

  const validMap = new Map(cards.map((c) => [c.rel_path, c]));
  const picked: PoolCard[] = [];
  const m = /\[[\s\S]*\]/.exec(res.content);
  if (m) {
    try {
      const arr = JSON.parse(m[0]) as unknown[];
      for (const item of arr) {
        if (typeof item === "string" && validMap.has(item) && !picked.some((p) => p.rel_path === item)) {
          picked.push(validMap.get(item)!);
        }
      }
    } catch {
      // fallback below
    }
  }
  if (picked.length === 0) {
    picked.push(...cards.slice(0, Math.min(4, cards.length)));
  }
  return { chosen: picked.slice(0, 4), usage: res.usage };
}

function formatRulesBlock(cards: PoolCard[]): string {
  if (cards.length === 0) return "（当前技法库为空，仅按通用高可读性中文网文标准执行）";
  return cards.map((c) => `### ${c.rel_path}\n${c.rules}`).join("\n\n");
}

export async function runPlaygroundDraft(
  opts: PlaygroundDraftOptions,
  rootDir = process.cwd()
): Promise<PlaygroundDraftResult> {
  const outline = (opts.outline || "").trim();
  if (!outline) throw new Error("请先输入你的原创章纲或场景设想");

  const targetChars = Math.max(400, Math.min(6000, Number(opts.targetChars) || 1500));
  const genre = (opts.genre || "").trim();
  const cfg = resolveLlmConfig(rootDir);
  const client = new LlmClient(cfg);
  const model = opts.model || cfg.strongModel;

  const allCards = loadPoolCards(rootDir);
  const { chosen, usage: routeUsage } = await selectCardsForTask(client, allCards, outline, genre, opts.selectedCards);
  const rhythmBlock = loadAnonymousRhythmTargets(rootDir, opts.rhythmBook);

  const systemPrompt = [
    "你是一名原创中文网文主笔。你的任务是根据用户提供的原创章纲，运用抽象写作技法写出自然、流畅、100% 原创的小说样章。",
    "硬性原创底线：",
    "1. 绝不套用、化用或引用任何已知商业小说的桥段、金句、人名或特有设定，所有细节必须从用户章纲内生生长。",
    "2. 直接输出小说正文，不要写开场白、说明、字数统计或创作反思。",
    "3. 严禁使用 AI 腔高频词（如“空气仿佛凝固”“嘴角勾起一抹”“眼神骤冷”“一股暖流”“内心翻涌”“不由得”）。",
    "",
    "【本次启用的抽象技法约束】",
    formatRulesBlock(chosen),
    rhythmBlock ? `\n${rhythmBlock}` : "",
  ].join("\n");

  const userPrompt = [
    genre ? `【题材方向】${genre}` : "",
    `【目标字数】约 ${targetChars} 字`,
    "",
    "【用户原创章纲】",
    outline,
    "",
    "请直接写出正文：",
  ]
    .filter(Boolean)
    .join("\n");

  const res = await client.chatCompletion(
    [
      { role: "system", content: systemPrompt },
      { role: "user", content: userPrompt },
    ],
    { model, temperature: 0.72, maxTokens: Math.min(6144, Math.max(2048, Math.round(targetChars * 2.2))) }
  );

  const totalUsage = addUsage(routeUsage, res.usage);
  const draft = res.content.trim();
  const metrics = analyzeTextBlock(draft) as QuantMetrics;

  appendUsageLog(rootDir, {
    timestamp: new Date().toISOString(),
    book: "_playground_draft",
    stage: "playground",
    model: res.model,
    prompt_tokens: totalUsage.prompt_tokens,
    completion_tokens: totalUsage.completion_tokens,
    total_tokens: totalUsage.total_tokens,
  });

  return {
    selected_cards: chosen.map((c) => ({ rel_path: c.rel_path, description: c.description })),
    rhythm_targets_used: Boolean(rhythmBlock),
    draft,
    metrics,
    tokens_used: totalUsage,
    model: res.model,
  };
}

export async function runPlaygroundCritique(
  opts: PlaygroundCritiqueOptions,
  rootDir = process.cwd()
): Promise<PlaygroundCritiqueResult> {
  const draft = (opts.draft || "").trim();
  if (!draft) throw new Error("请先粘贴需要体检的原创草稿");

  const genre = (opts.genre || "").trim();
  const cfg = resolveLlmConfig(rootDir);
  const client = new LlmClient(cfg);
  const model = opts.model || cfg.strongModel;

  const metrics = analyzeTextBlock(draft) as QuantMetrics;
  const allCards = loadPoolCards(rootDir);
  const { chosen, usage: routeUsage } = await selectCardsForTask(client, allCards, draft, genre, opts.selectedCards);
  const rhythmBlock = loadAnonymousRhythmTargets(rootDir, opts.rhythmBook);

  const slopList = Object.entries(metrics.ai_slop_hits || {})
    .map(([k, v]) => `${k}(${v})`)
    .join("、");
  const transList = Object.entries(metrics.cheap_transitions_hits || {})
    .map(([k, v]) => `${k}(${v})`)
    .join("、");

  const quantSummary = [
    `- 总字数：${metrics.chars} 字，共 ${metrics.paragraphs} 段`,
    `- 段落中位数：${metrics.para_len_median} 字，均值：${metrics.para_len_mean} 字`,
    `- <=30字短段占比：${metrics.le30_pct}%；>80字长段占比：${metrics.gt80_pct}%；单句成段：${metrics.single_sentence_para_pct}%`,
    `- 对话占比：${metrics.dialogue_char_pct}%；感叹+问号密度：${metrics.exclam_question_per_1k}/千字；省略号：${metrics.ellipsis_per_1k}/千字`,
    `- AI 腔命中：${metrics.ai_slop_total} 次${slopList ? `（${slopList}）` : ""}`,
    `- 廉价过渡词：${metrics.cheap_transitions_total} 次${transList ? `（${transList}）` : ""}`,
  ].join("\n");

  const systemPrompt = [
    "你是一名严苛但克制的中文网文资深责编，负责对作者的原创草稿做【诊断式审稿】。",
    "硬性准则：",
    "1. 不要通篇重写覆盖作者自己的文风与声音；只指出具体段落的问题、原因，以及可落地的修改方向与局部示范（每次示范不超过 2 句）。",
    "2. 严禁引用或搬运任何外部商业小说片段或书名；所有建议必须纯粹从下方抽象技法原则与量化数据出发。",
    "3. 不要给主观打分（如 8.5/10），用具体的可观察问题与修改清单说话。",
    "",
    "【对照技法库抽象准则】",
    formatRulesBlock(chosen),
    rhythmBlock ? `\n${rhythmBlock}` : "",
  ].join("\n");

  const userPrompt = [
    genre ? `【题材方向】${genre}` : "",
    "【草稿 0-Token 量化体检】",
    quantSummary,
    "",
    "【作者原创草稿】",
    draft,
    "",
    "请按以下结构输出诊断报告（Markdown）：",
    "1. **节奏与排版体检**：对照量化数据指出过长段落、对话/叙述失衡或标点过密的位置。",
    "2. **AI 腔与过渡词清理清单**：逐项点出草稿里生硬、模板化或说教的句子及替换方向。",
    "3. **技法维度逐段诊脉**（对照本次命中的技法卡）：挑出 3-6 处最影响阅读拉力的具体段落，说明“原句摘录（<=20字）→ 病因 → 改法方向”。",
    "4. **下一版修改优先级 Top 3**：作者改稿时最先动手的 3 件事。",
  ]
    .filter(Boolean)
    .join("\n");

  const res = await client.chatCompletion(
    [
      { role: "system", content: systemPrompt },
      { role: "user", content: userPrompt },
    ],
    { model, temperature: 0.25, maxTokens: 3200 }
  );

  const totalUsage = addUsage(routeUsage, res.usage);

  appendUsageLog(rootDir, {
    timestamp: new Date().toISOString(),
    book: "_playground_critique",
    stage: "playground",
    model: res.model,
    prompt_tokens: totalUsage.prompt_tokens,
    completion_tokens: totalUsage.completion_tokens,
    total_tokens: totalUsage.total_tokens,
  });

  return {
    selected_cards: chosen.map((c) => ({ rel_path: c.rel_path, description: c.description })),
    rhythm_targets_used: Boolean(rhythmBlock),
    metrics,
    critique: res.content.trim(),
    tokens_used: totalUsage,
    model: res.model,
  };
}

async function mainCli() {
  const argv = process.argv.slice(2);
  if (argv.length === 0 || argv.includes("--help") || argv.includes("-h")) {
    process.stdout.write(
      [
        "用法:",
        "  node scripts/craft-playground.ts draft --outline <章纲> [--genre <题材>] [--target-chars 1500] [--rhythm-book <书名>]",
        "  node scripts/craft-playground.ts critique --draft-file <草稿路径> [--genre <题材>] [--rhythm-book <书名>]",
      ].join("\n") + "\n"
    );
    return;
  }

  const mode = argv[0];
  const getArg = (flag: string): string => {
    const i = argv.indexOf(flag);
    return i !== -1 && i + 1 < argv.length ? argv[i + 1] : "";
  };

  if (mode === "draft") {
    const outlineFile = getArg("--outline-file");
    const outline = outlineFile ? fs.readFileSync(outlineFile, "utf8") : getArg("--outline");
    const result = await runPlaygroundDraft({
      outline,
      genre: getArg("--genre"),
      targetChars: parseInt(getArg("--target-chars") || "1500", 10),
      rhythmBook: getArg("--rhythm-book"),
    });
    process.stdout.write(JSON.stringify(result, null, 2) + "\n");
    return;
  }

  if (mode === "critique") {
    const draftFile = getArg("--draft-file");
    const draft = draftFile ? fs.readFileSync(draftFile, "utf8") : getArg("--draft");
    const result = await runPlaygroundCritique({
      draft,
      genre: getArg("--genre"),
      rhythmBook: getArg("--rhythm-book"),
    });
    process.stdout.write(JSON.stringify(result, null, 2) + "\n");
    return;
  }

  throw new Error(`未知子命令: ${mode}（仅支持 draft | critique）`);
}

if (
  import.meta.url === `file:///${process.argv[1].replace(/\\/g, "/")}` ||
  process.argv[1]?.endsWith("craft-playground.ts")
) {
  mainCli().catch((err) => {
    process.stderr.write(`craft-playground failed: ${(err as Error).message}\n`);
    process.exit(1);
  });
}
