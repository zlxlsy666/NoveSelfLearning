#!/usr/bin/env node
/**
 * L4 自动化闭卷盲测引擎（Node 24 原生 TypeScript）。
 * 默认对 inbox/holdout 留出书执行双臂盲测（Arm A 空白基线 vs Arm C 当前技法库），
 * 传入 --compare-git <ref>（如 HEAD~1）时自动升级为三臂对照（加跑 Arm B 历史冻结库）。
 *
 * 用法:
 *   node scripts/closed-book-eval.ts --book <书名> [--chapter 1] [--compare-git HEAD~1] [--allow-non-holdout]
 */
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { parseCsvIndex, physicalLines } from "./chapter-index.mjs";
import { analyzeTextBlock } from "./quant-metrics.mjs";
import { LlmClient, resolveLlmConfig } from "./lib/llm-client.ts";
import { readBookNormalizedText, resolveBookSourcePath } from "./lib/source-reader.ts";
import type { BatchPlanManifest, QuantMetrics } from "./lib/types.ts";

export interface EvalOptions {
  book: string;
  chapter: number;
  compareGit: string;
  allowNonHoldout: boolean;
  outRoot: string;
}

export interface PoolCard {
  rel_path: string;
  folder: string;
  name: string;
  description: string;
  rules: string;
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

function loadCurrentPoolCards(poolDir: string): PoolCard[] {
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

function loadGitPoolCards(poolDir: string, gitRef: string): PoolCard[] {
  const lsRes = spawnSync("git", ["-C", poolDir, "ls-tree", "-r", "--name-only", gitRef], { encoding: "utf8" });
  if (lsRes.status !== 0) {
    throw new Error(`无法读取技法库历史版本 ${gitRef}: ${(lsRes.stderr || "").trim()}`);
  }
  const files = (lsRes.stdout || "")
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter((f) => /^(00_general_rules|01_craft_elements|02_genre_specifics)\/[^/]+\.md$/.test(f))
    .sort();

  const cards: PoolCard[] = [];
  for (const rel of files) {
    const showRes = spawnSync("git", ["-C", poolDir, "show", `${gitRef}:${rel}`], { encoding: "utf8" });
    if (showRes.status === 0 && showRes.stdout) {
      cards.push(parseCard(rel, showRes.stdout));
    }
  }
  return cards;
}

function checkHoldoutBook(rootDir: string, outRoot: string, book: string): boolean {
  const planPath = path.resolve(rootDir, outRoot, "_batch_plan.json");
  if (fs.existsSync(planPath)) {
    const manifest = JSON.parse(fs.readFileSync(planPath, "utf8")) as BatchPlanManifest;
    const rec = manifest.books.find((b) => b.book === book);
    if (rec) return Boolean(rec.is_holdout);
  }
  const holdoutDir = path.join(rootDir, "inbox", "holdout");
  if (fs.existsSync(holdoutDir)) {
    return fs.readdirSync(holdoutDir).some((f) => f.includes(book));
  }
  return false;
}

function loadHumanChapter(rootDir: string, outRoot: string, book: string, chapter: number): string {
  const chPad = String(chapter).padStart(2, "0");
  const humanFile = path.join(rootDir, "data", book, "human", `ch${chPad}.txt`);
  if (fs.existsSync(humanFile)) {
    return fs.readFileSync(humanFile, "utf8");
  }
  const analyzeDir = path.resolve(rootDir, outRoot, book);
  const idxPath = path.join(analyzeDir, "chapter_index.csv");
  if (!resolveBookSourcePath(analyzeDir, rootDir) || !fs.existsSync(idxPath)) {
    throw new Error(`找不到《${book}》第 ${chapter} 章原文切片或索引`);
  }
  const rows = parseCsvIndex(idxPath) as Array<Record<string, string>>;
  const row = rows.find((r) => parseInt(r.chapter, 10) === chapter);
  if (!row) throw new Error(`《${book}》不存在第 ${chapter} 章`);
  const lines = physicalLines(readBookNormalizedText(analyzeDir, rootDir));
  const text = lines.slice(parseInt(row.start_line, 10) - 1, parseInt(row.end_line, 10)).join("\n") + "\n";
  fs.mkdirSync(path.dirname(humanFile), { recursive: true });
  fs.writeFileSync(humanFile, text, "utf8");
  return text;
}

async function routeCardsForSkeleton(
  client: LlmClient,
  fastModel: string,
  cards: PoolCard[],
  skeleton: string
): Promise<{ selected: PoolCard[]; reasons: Record<string, string>; tokens: number }> {
  if (!cards.length) return { selected: [], reasons: {}, tokens: 0 };

  // 00_general_rules 默认常驻必读，01/02 按 description 路由精选 1-3 张
  const general = cards.filter((c) => c.folder === "00_general_rules");
  const routable = cards.filter((c) => c.folder !== "00_general_rules");
  if (!routable.length) {
    const reasons: Record<string, string> = {};
    general.forEach((c) => (reasons[c.rel_path] = "全题材必守通用铁律"));
    return { selected: general, reasons, tokens: 0 };
  }

  const catalog = routable.map((c) => `- ${c.rel_path}: ${c.description}`).join("\n");
  const prompt = [
    "你是闭卷写作路由器。仅根据下面的故事骨架和卡片 description（适用与不适用边界），选出 1-3 张最契合本章的卡片。",
    '请严格只输出一个 JSON 对象（不要围栏）：{"selected":[{"path":"01_craft_elements/xxx.md","reason":"一句话理由"}]}',
    "",
    "## 可选卡片目录",
    catalog,
    "",
    "## 本章事件骨架",
    skeleton,
  ].join("\n");

  const res = await client.chatCompletion([{ role: "user", content: prompt }], {
    model: fastModel,
    temperature: 0.1,
    maxTokens: 500,
  });

  const reasons: Record<string, string> = {};
  general.forEach((c) => (reasons[c.rel_path] = "全题材必守通用铁律"));
  const chosen: PoolCard[] = [...general];
  const byPath = new Map(routable.map((c) => [c.rel_path, c]));

  try {
    const cleaned = res.content.replace(/^\s*```(?:json)?\s*/i, "").replace(/\s*```\s*$/i, "").trim();
    const parsed = JSON.parse(cleaned) as { selected?: Array<{ path?: string; reason?: string }> };
    for (const s of parsed.selected || []) {
      const card = s.path ? byPath.get(s.path.trim()) : undefined;
      if (card && !chosen.includes(card)) {
        chosen.push(card);
        reasons[card.rel_path] = String(s.reason || "匹配本章场景");
      }
    }
  } catch {
    // 若路由 JSON 解析失败，回退携带全部通用卡 + 前 2 张
    for (const c of routable.slice(0, 2)) {
      chosen.push(c);
      reasons[c.rel_path] = "路由回退默认选取";
    }
  }

  return { selected: chosen, reasons, tokens: res.usage.total_tokens };
}

async function runReconstructArm(
  client: LlmClient,
  strongModel: string,
  skeleton: string,
  selectedCards: PoolCard[],
  targetChars: number
): Promise<{ text: string; tokens: number }> {
  const rulesSection = selectedCards.length
    ? [
        "## 本轮必须严格执行的技法规则",
        ...selectedCards.map((c) => `### ${c.rel_path}\n${c.rules}`),
      ].join("\n\n")
    : "（本轮为空白基线对照组，不附加任何技法库规则，按你自然习惯自由发挥写作。）";

  const prompt = [
    "你是一名中文网络小说作家。现在请严格根据下面的「事件骨架」，独立写出完整的一章中文网文正文。",
    `目标字数：约 ${Math.max(1200, Math.min(3500, targetChars))} 字。直接输出正文，不要写任何元解释。`,
    "",
    rulesSection,
    "",
    "## 事件骨架",
    skeleton,
  ].join("\n");

  const res = await client.chatCompletion([{ role: "user", content: prompt }], {
    model: strongModel,
    temperature: 0.45,
    maxTokens: 4000,
  });

  return { text: res.content.trim(), tokens: res.usage.total_tokens };
}

function formatMetricsSummaryLine(label: string, m: QuantMetrics): string {
  return `| ${label} | ${m.chars} | ${m.para_len_median}字 | ${m.single_sentence_para_pct}% | ${m.dialogue_char_pct}% | ${m.exclam_question_per_1k} | ${m.cheap_transitions_total} | ${m.ai_slop_total} |`;
}

export async function runClosedBookEval(opts: EvalOptions, rootDir = process.cwd()) {
  const isHoldout = checkHoldoutBook(rootDir, opts.outRoot, opts.book);
  if (!isHoldout && !opts.allowNonHoldout) {
    throw new Error(
      `评测防污染保护：《${opts.book}》不在 inbox/holdout/ 留出集中。请把盲测新书放入 inbox/holdout/，或显式传 --allow-non-holdout 确认做训练集自测。`
    );
  }

  const config = resolveLlmConfig(rootDir);
  const client = new LlmClient(config);
  const poolDir = path.join(rootDir, "技法库");
  const humanText = loadHumanChapter(rootDir, opts.outRoot, opts.book, opts.chapter);
  const humanMetrics = analyzeTextBlock(humanText, { skipFirstHeadingLine: true }) as QuantMetrics;
  let totalTokens = 0;

  // 1. 腐蚀成纯事件骨架（已存在则复用）
  const chPad = String(opts.chapter).padStart(2, "0");
  const skeletonPath = path.join(rootDir, "data", opts.book, "skeleton", `ch${chPad}.md`);
  let skeleton = "";
  if (fs.existsSync(skeletonPath)) {
    skeleton = fs.readFileSync(skeletonPath, "utf8").trim();
  } else {
    const corruptTpl = fs.readFileSync(path.join(rootDir, "prompts", "01-corrupt-novel.md"), "utf8");
    const corruptPrompt = corruptTpl
      .replaceAll("{{ITEM_NUMBER}}", `ch${chPad}`)
      .replaceAll("{{SOURCE}}", humanText);
    const cRes = await client.chatCompletion([{ role: "user", content: corruptPrompt }], {
      model: config.fastModel,
      temperature: 0.1,
      maxTokens: 1500,
    });
    totalTokens += cRes.usage.total_tokens;
    skeleton = cRes.content.trim();
    fs.mkdirSync(path.dirname(skeletonPath), { recursive: true });
    fs.writeFileSync(skeletonPath, skeleton + "\n", "utf8");
  }

  const runId = `eval-${opts.book}-ch${chPad}-${Date.now()}`;
  const runDir = path.join(rootDir, "runs", runId);
  fs.mkdirSync(runDir, { recursive: true });

  // 2. Arm A：空白基线
  const armA = await runReconstructArm(client, config.strongModel, skeleton, [], humanMetrics.chars);
  totalTokens += armA.tokens;
  fs.writeFileSync(path.join(runDir, "rebuild-armA-baseline.md"), armA.text + "\n", "utf8");
  const metricsA = analyzeTextBlock(armA.text) as QuantMetrics;

  // 3. Arm B（可选）：历史冻结版本技法库
  let armBResult: { gitRef: string; text: string; metrics: QuantMetrics; reads: string[] } | null = null;
  if (opts.compareGit) {
    const oldCards = loadGitPoolCards(poolDir, opts.compareGit);
    const routedB = await routeCardsForSkeleton(client, config.fastModel, oldCards, skeleton);
    totalTokens += routedB.tokens;
    const readsB = [
      `RUN_ID: ${runId}`,
      `ARM: B (git ${opts.compareGit})`,
      "CARDS_READ:",
      ...routedB.selected.map((c) => `- ${c.rel_path} (${routedB.reasons[c.rel_path] || ""})`),
    ].join("\n");
    fs.writeFileSync(path.join(runDir, "reads-armB.txt"), readsB + "\n", "utf8");

    const armB = await runReconstructArm(client, config.strongModel, skeleton, routedB.selected, humanMetrics.chars);
    totalTokens += armB.tokens;
    fs.writeFileSync(path.join(runDir, "rebuild-armB-frozen.md"), armB.text + "\n", "utf8");
    armBResult = {
      gitRef: opts.compareGit,
      text: armB.text,
      metrics: analyzeTextBlock(armB.text) as QuantMetrics,
      reads: routedB.selected.map((c) => c.rel_path),
    };
  }

  // 4. Arm C：当前最新技法库
  const currentCards = loadCurrentPoolCards(poolDir);
  const routedC = await routeCardsForSkeleton(client, config.fastModel, currentCards, skeleton);
  totalTokens += routedC.tokens;
  const readsC = [
    `RUN_ID: ${runId}`,
    "ARM: C (current 技法库)",
    "CARDS_READ:",
    ...routedC.selected.map((c) => `- ${c.rel_path} (${routedC.reasons[c.rel_path] || ""})`),
  ].join("\n");
  fs.writeFileSync(path.join(runDir, "reads-armC.txt"), readsC + "\n", "utf8");

  const armC = await runReconstructArm(client, config.strongModel, skeleton, routedC.selected, humanMetrics.chars);
  totalTokens += armC.tokens;
  fs.writeFileSync(path.join(runDir, "rebuild-armC-current.md"), armC.text + "\n", "utf8");
  const metricsC = analyzeTextBlock(armC.text) as QuantMetrics;

  // 5. 生成客观量化表 + 非打分多臂 Loss 诊断报告
  const quantTable = [
    "| 对照组 | 字数 | 段长中位 | 单句成段率 | 对话占比 | `！+？`/千字 | 套路转折词 | AI套话 |",
    "|---|---:|---:|---:|---:|---:|---:|---:|",
    formatMetricsSummaryLine("人类原作（参照）", humanMetrics),
    formatMetricsSummaryLine("Arm A · 空白基线", metricsA),
    ...(armBResult ? [formatMetricsSummaryLine(`Arm B · 历史库(${armBResult.gitRef})`, armBResult.metrics)] : []),
    formatMetricsSummaryLine(`Arm C · 当前技法库(${routedC.selected.length}张卡)`, metricsC),
  ].join("\n");

  const lossPrompt = [
    "你是严谨的小说手艺诊断师。下面有同一事件骨架对应的「人类原作」与多个闭卷重写版本（Arm A 空白基线" +
      (armBResult ? `、Arm B 历史冻结库 ${armBResult.gitRef}` : "") +
      "、Arm C 当前技法库）。",
    "硬性要求：**绝对禁止打分**！先客观描述各版本在以下维度的真实做法，引短句对比，最后回答两个核心问题：",
    "1) 对比 Arm A" + (armBResult ? " 与 Arm B" : "") + "，Arm C（当前技法库）具体改善了哪些短板？哪些改善来自所读卡片？",
    "2) Arm C 距离人类原作仍残留哪 2-3 条最具体的手艺差距（归类为：缺的惯例 / 缺的节奏直觉 / AI坏习惯），下一轮建议改哪张卡？",
    "",
    "## 客观量化实测对比",
    quantTable,
    "",
    `## Arm C 本轮选读的技法卡\n${routedC.selected.map((c) => `- ${c.rel_path}`).join("\n") || "（无）"}`,
    "",
    `## 人类原作\n${humanText.slice(0, 4500)}`,
    "",
    `## Arm A（空白基线）\n${armA.text.slice(0, 4500)}`,
    ...(armBResult ? ["", `## Arm B（历史冻结库 ${armBResult.gitRef}）\n${armBResult.text.slice(0, 4500)}`] : []),
    "",
    `## Arm C（当前技法库）\n${armC.text.slice(0, 4500)}`,
  ].join("\n");

  const lossRes = await client.chatCompletion([{ role: "user", content: lossPrompt }], {
    model: config.strongModel,
    temperature: 0.2,
    maxTokens: 3200,
  });
  totalTokens += lossRes.usage.total_tokens;

  const fullReport = [
    `# 闭卷盲测对比报告：${opts.book} 第${opts.chapter}章`,
    "",
    `> 运行 ID：\`${runId}\` ｜ 留出集校验：${isHoldout ? "✅ holdout 盲测" : "⚠️ 训练集自测"} ｜ 总消耗：${totalTokens} tokens`,
    "",
    "## 量化节奏偏离对比",
    "",
    quantTable,
    "",
    "## 多臂手艺差距诊断（非打分）",
    "",
    lossRes.content.trim(),
    "",
  ].join("\n");

  fs.writeFileSync(path.join(runDir, "eval-report.md"), fullReport, "utf8");

  const resultJson = {
    ok: true,
    run_id: runId,
    book: opts.book,
    chapter: opts.chapter,
    is_holdout: isHoldout,
    compare_git: opts.compareGit || null,
    created_at: new Date().toISOString(),
    tokens_used: totalTokens,
    arm_c_reads: routedC.selected.map((c) => ({ path: c.rel_path, reason: routedC.reasons[c.rel_path] || "" })),
    arm_b_reads: armBResult ? armBResult.reads : null,
    metrics: {
      human: humanMetrics,
      armA: metricsA,
      armB: armBResult ? armBResult.metrics : null,
      armC: metricsC,
    },
    report_path: path.relative(rootDir, path.join(runDir, "eval-report.md")).replace(/\\/g, "/"),
  };
  fs.writeFileSync(path.join(runDir, "eval-result.json"), JSON.stringify(resultJson, null, 2), "utf8");
  return resultJson;
}

if (import.meta.url === `file:///${process.argv[1].replace(/\\/g, "/")}` || process.argv[1]?.endsWith("closed-book-eval.ts")) {
  const args = process.argv.slice(2);
  if (args.includes("--help") || args.includes("-h")) {
    process.stdout.write(
      "用法: node scripts/closed-book-eval.ts --book <书名> [--chapter 1] [--compare-git HEAD~1] [--allow-non-holdout]\n"
    );
    process.exit(0);
  }
  const getArg = (f: string) => {
    const i = args.indexOf(f);
    return i !== -1 && i + 1 < args.length ? args[i + 1] : null;
  };
  const book = getArg("--book");
  if (!book) {
    process.stderr.write("缺少必填参数 --book <书名>\n");
    process.exit(2);
  }
  runClosedBookEval({
    book,
    chapter: Math.max(1, parseInt(getArg("--chapter") || "1", 10)),
    compareGit: getArg("--compare-git") || "",
    allowNonHoldout: args.includes("--allow-non-holdout"),
    outRoot: getArg("--out") || "拆文库",
  })
    .then((res) => process.stdout.write(JSON.stringify(res, null, 2) + "\n"))
    .catch((err) => {
      process.stderr.write(`FATAL: ${(err as Error).message}\n`);
      process.exit(1);
    });
}
