import fs from "node:fs";
import path from "node:path";
import type { CraftDim, EvidenceBasis, EvidenceItem } from "./types.ts";

export const VALID_DIMS: ReadonlySet<CraftDim> = new Set([
  "info_release",
  "pacing_release",
  "dialogue_pushpull",
  "pov_transition",
  "micro_action_char",
  "chapter_hook",
]);

export const VALID_BASES: ReadonlySet<EvidenceBasis> = new Set([
  "原文锚点",
  "已有资料",
  "样本不足",
]);

export interface JsonlValidationResult {
  valid: boolean;
  items: EvidenceItem[];
  errors: string[];
}

export function validateEvidenceItem(obj: unknown, lineIndex: number): { item?: EvidenceItem; error?: string } {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
    return { error: `line ${lineIndex}: not a JSON object` };
  }
  const rec = obj as Record<string, unknown>;
  if (typeof rec.chapter !== "number" || !Number.isInteger(rec.chapter) || rec.chapter < 1) {
    return { error: `line ${lineIndex}: invalid chapter (${String(rec.chapter)})` };
  }
  if (typeof rec.locator !== "string" || !rec.locator.trim()) {
    return { error: `line ${lineIndex}: missing locator` };
  }
  if (typeof rec.dim !== "string" || !VALID_DIMS.has(rec.dim as CraftDim)) {
    return { error: `line ${lineIndex}: invalid dim (${String(rec.dim)})` };
  }
  if (typeof rec.quote !== "string" || !rec.quote.trim()) {
    return { error: `line ${lineIndex}: missing quote` };
  }
  if (typeof rec.claim !== "string" || !rec.claim.trim()) {
    return { error: `line ${lineIndex}: missing claim` };
  }
  if (typeof rec.basis !== "string" || !VALID_BASES.has(rec.basis as EvidenceBasis)) {
    return { error: `line ${lineIndex}: invalid basis (${String(rec.basis)})` };
  }
  return {
    item: {
      chapter: rec.chapter,
      locator: rec.locator.trim(),
      dim: rec.dim as CraftDim,
      quote: rec.quote.trim(),
      claim: rec.claim.trim(),
      basis: rec.basis as EvidenceBasis,
    },
  };
}

export function parseAndValidateJsonlText(rawText: string): JsonlValidationResult {
  const cleaned = rawText
    .replace(/^\s*```(?:jsonl|json)?\s*/i, "")
    .replace(/\s*```\s*$/i, "")
    .trim();

  if (!cleaned) {
    return { valid: false, items: [], errors: ["empty JSONL output"] };
  }

  const lines = cleaned.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const items: EvidenceItem[] = [];
  const errors: string[] = [];

  for (let i = 0; i < lines.length; i += 1) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(lines[i]);
    } catch (err) {
      errors.push(`line ${i + 1}: JSON parse error (${(err as Error).message})`);
      continue;
    }
    const checked = validateEvidenceItem(parsed, i + 1);
    if (checked.error) {
      errors.push(checked.error);
    } else if (checked.item) {
      items.push(checked.item);
    }
  }

  return {
    valid: errors.length === 0 && items.length > 0,
    items,
    errors,
  };
}

function normalizeForMatch(text: string): string {
  return text
    .replace(/^L\d+:\s*/gm, "")
    .replace(/[\s　“”"‘’'《》「」『』【】（）()、，。！？!?,.:：;；\-—…·]/g, "");
}

/**
 * 0 Token 原文回查核验（Quote Grounding Verifier）：
 * 校验每条证据的 chapter 是否属于当前批次，且 quote 拆片后至少 75% 的汉字片段真实存在于本批原文中，
 * 防止 LLM 脑补改写引文或张冠李戴。
 */
export function verifyQuotesAgainstBatchText(
  items: EvidenceItem[],
  batchText: string,
  allowedChapters: number[]
): { valid: boolean; errors: string[]; groundedCount: number } {
  const allowedSet = new Set(allowedChapters);
  const normalizedBatch = normalizeForMatch(batchText);
  const errors: string[] = [];
  let groundedCount = 0;

  for (let i = 0; i < items.length; i += 1) {
    const it = items[i];
    if (allowedSet.size > 0 && !allowedSet.has(it.chapter)) {
      errors.push(`line ${i + 1}: chapter=${it.chapter} 不在当前批次章号 [${allowedChapters.join(",")}] 内`);
      continue;
    }

    // 按省略号或标点切成有意义的连续片段（>=4 字），兼容跨句省略锚点
    const rawSegs = it.quote
      .split(/……|\.{2,}|[，。！？；：\n]/)
      .map((s) => normalizeForMatch(s))
      .filter((s) => s.length >= 4);

    if (!rawSegs.length) {
      const whole = normalizeForMatch(it.quote);
      if (whole.length >= 3 && normalizedBatch.includes(whole)) {
        groundedCount += 1;
      } else {
        errors.push(`line ${i + 1}: quote「${it.quote.slice(0, 20)}」过短或未在原文中命中`);
      }
      continue;
    }

    let matched = 0;
    for (const seg of rawSegs) {
      if (normalizedBatch.includes(seg)) {
        matched += 1;
      } else if (seg.length >= 8) {
        // 容忍极少量OCR/标点滑移：检查首尾或中段 6 字子串
        const head = seg.slice(0, 6);
        const tail = seg.slice(-6);
        if (normalizedBatch.includes(head) || normalizedBatch.includes(tail)) {
          matched += 0.75;
        }
      }
    }

    const ratio = matched / rawSegs.length;
    if (ratio >= 0.75) {
      groundedCount += 1;
    } else {
      errors.push(
        `line ${i + 1}: quote「${it.quote.slice(0, 24)}」原文回查未命中(${Math.round(ratio * 100)}%)，请直接摘取原文连续片段，严禁改写`
      );
    }
  }

  return { valid: errors.length === 0, errors, groundedCount };
}

export function collectCoveredChaptersFromEvidenceDir(evidenceDir: string): Set<number> {
  const covered = new Set<number>();
  if (!fs.existsSync(evidenceDir)) return covered;
  for (const name of fs.readdirSync(evidenceDir)) {
    if (!name.endsWith(".jsonl")) continue;
    const raw = fs.readFileSync(path.join(evidenceDir, name), "utf8");
    const res = parseAndValidateJsonlText(raw);
    if (res.valid) {
      for (const item of res.items) {
        covered.add(item.chapter);
      }
    }
  }
  return covered;
}

export function isValidEvidenceFile(filePath: string): boolean {
  if (!fs.existsSync(filePath)) return false;
  const raw = fs.readFileSync(filePath, "utf8");
  return parseAndValidateJsonlText(raw).valid;
}

export function renderDashboardMarkdown(manifest: {
  generated_at: string;
  mode: string;
  books_total: number;
  books_holdout: number;
  batches_total: number;
  batches_done: number;
  batches_pending: number;
  estimated_input_tokens: number;
  estimated_output_tokens: number;
  books: Array<{
    book: string;
    is_holdout: boolean;
    total_chapters: number;
    total_chars: number;
    effective_mode?: string;
    classification?: {
      primary_genre: string;
      channel: string;
      classified_by: string;
      recommended_mode: string;
      craft_focus: string[];
    };
    batches_total: number;
    batches_done: number;
    has_report: boolean;
    has_dna: boolean;
    metrics_overall: {
      para_len_median: number;
      single_sentence_para_pct: number;
      dialogue_char_pct: number;
      exclam_question_per_1k: number;
      ai_slop_total: number;
    };
  }>;
}): string {
  const lines: string[] = [
    "# 批量拆书全库看板（BATCH_DASHBOARD）",
    "",
    `> 更新时间：${manifest.generated_at} ｜ 调度模式：\`${manifest.mode}\` ｜ 训练书：**${manifest.books_total - manifest.books_holdout}** 本 ｜ 留出盲测书：**${manifest.books_holdout}** 本`,
    `> 批次总进度：**${manifest.batches_done} / ${manifest.batches_total}** 已完成（待跑 **${manifest.batches_pending}** 批，预计输入约 **${manifest.estimated_input_tokens.toLocaleString()}** tokens / 输出约 **${manifest.estimated_output_tokens.toLocaleString()}** tokens）`,
    "",
    "| 书名 | 用途 | AI流派分类(频道) | 拆解深度 | 重点偷师方向 | 总章数 | 段长/单句成段 | 对话/`！+？`/AI套话 | 批次 | 报告/DNA |",
    "|---|---|---|---|---|---:|---|---|---:|---|",
  ];

  for (const b of manifest.books) {
    const m = b.metrics_overall;
    const role = b.is_holdout ? "留出盲测" : "训练拆解";
    const cls = b.classification;
    const genreCell = cls
      ? `${cls.primary_genre}(${cls.channel}) ${cls.classified_by === "llm" ? "🤖" : "⚡"}`
      : "未分类";
    const modeCell = b.is_holdout ? "隔离" : `\`${b.effective_mode || cls?.recommended_mode || manifest.mode}\``;
    const focusCell = cls?.craft_focus?.slice(0, 2).join("；") || "—";
    const batchCell = b.is_holdout ? "—" : `${b.batches_done}/${b.batches_total}`;
    const aggCell = b.is_holdout ? "—" : `${b.has_report ? "✅" : "⏳"} / ${b.has_dna ? "✅" : "⏳"}`;
    lines.push(
      `| ${b.book} | ${role} | ${genreCell} | ${modeCell} | ${focusCell} | ${b.total_chapters} | ${m.para_len_median}字 / ${m.single_sentence_para_pct}% | ${m.dialogue_char_pct}% / ${m.exclam_question_per_1k} / ${m.ai_slop_total} | ${batchCell} | ${aggCell} |`
    );
  }
  lines.push("");
  return lines.join("\n");
}
