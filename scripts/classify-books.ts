#!/usr/bin/env node
/**
 * 单独执行 AI 自动分类与拆解深度规划（只抽读每本前 2 章+中段样本，极低成本）。
 * 用法: node scripts/classify-books.ts [--inbox inbox] [--out 拆文库] [--book 书名] [--force]
 */
import fs from "node:fs";
import path from "node:path";
import { buildBatchPlan } from "./batch-plan.ts";
import { classifyBookWithLlm } from "./lib/classifier.ts";
import { LlmClient, resolveLlmConfig } from "./lib/llm-client.ts";

async function main() {
  const args = process.argv.slice(2);
  if (args.includes("--help") || args.includes("-h")) {
    process.stdout.write(
      "用法: node scripts/classify-books.ts [--inbox inbox] [--out 拆文库] [--book 书名] [--force]\n"
    );
    process.exit(0);
  }
  const getArg = (flag: string): string | null => {
    const i = args.indexOf(flag);
    return i !== -1 && i + 1 < args.length ? args[i + 1] : null;
  };
  const inboxDir = getArg("--inbox") || "inbox";
  const outRoot = getArg("--out") || "拆文库";
  const bookFilter = getArg("--book")?.trim() || "";
  const force = args.includes("--force");

  const rootDir = process.cwd();
  const config = resolveLlmConfig(rootDir);
  const client = new LlmClient(config);

  const initial = buildBatchPlan({
    help: false,
    inboxDir,
    outRoot,
    mode: "auto",
    arcChapters: 60,
    chapterRange: null,
    maxBatchChars: 12000,
    maxBatchChapters: 5,
    allowSingleChapter: false,
  });

  const outAbs = path.resolve(rootDir, outRoot);
  const usageLogPath = path.join(outAbs, "_usage_log.jsonl");
  let classifiedNow = 0;
  let failedNow = 0;
  let totalTokens = 0;

  const bookTokens = bookFilter
    ? bookFilter
        .split(/[,，;；\n]/)
        .map((s) => s.trim())
        .filter(Boolean)
    : [];
  const targetBooks = bookTokens.length
    ? initial.books.filter((b) => bookTokens.some((t) => b.book === t || b.book.includes(t)))
    : initial.books;

  for (const book of targetBooks) {
    if (!force && (book.classification?.classified_by === "llm" || book.classification?.classified_by === "manual")) {
      continue;
    }
    try {
      const res = await classifyBookWithLlm(
        client,
        config.fastModel,
        book.book,
        path.join(outAbs, book.book),
        book.source_sha256
      );
      classifiedNow += 1;
      totalTokens += res.tokensUsed;
      fs.appendFileSync(
        usageLogPath,
        JSON.stringify({
          timestamp: new Date().toISOString(),
          book: book.book,
          stage: "classify",
          model: config.fastModel,
          prompt_tokens: res.promptTokens,
          completion_tokens: res.completionTokens,
          total_tokens: res.tokensUsed,
        }) + "\n",
        "utf8"
      );
      process.stdout.write(
        `[classify] 《${book.book}》 -> ${res.classification.primary_genre}(${res.classification.channel}) | 建议=${res.classification.recommended_mode} | 重点=${res.classification.craft_focus.join("、")}\n`
      );
    } catch (err) {
      failedNow += 1;
      process.stderr.write(`[classify-warn] 《${book.book}》保持预判分类（已跳过继续下一本）: ${(err as Error).message}\n`);
    }
  }

  const finalPlan = buildBatchPlan({
    help: false,
    inboxDir,
    outRoot,
    mode: "auto",
    arcChapters: 60,
    chapterRange: null,
    maxBatchChars: 12000,
    maxBatchChapters: 5,
    allowSingleChapter: false,
  });

  process.stdout.write(
    JSON.stringify(
      {
        ok: true,
        classified_now: classifiedNow,
        failed_now: failedNow,
        tokens_used: totalTokens,
        books_total: finalPlan.books_total,
        batches_pending: finalPlan.batches_pending,
        dashboard: path.join(outRoot, "BATCH_DASHBOARD.md"),
      },
      null,
      2
    ) + "\n"
  );
}

main().catch((err) => {
  process.stderr.write(`FATAL: ${(err as Error).message}\n`);
  process.exit(1);
});
