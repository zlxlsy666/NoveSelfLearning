#!/usr/bin/env node
/**
 * 零 Token 中文网文量化体检与 AI 味指纹脚本（Node.js 零第三方依赖）。
 * 用法:
 *   node scripts/quant-metrics.mjs --source <原文.txt> [--index <chapter_index.csv>] [--out-dir <dir>] [--title <书名>]
 */
import fs from "node:fs";
import path from "node:path";
import { decodeSource, physicalLines, parseCsvIndex } from "./chapter-index.mjs";

const CHEAP_TRANSITIONS = ["顿时", "竟然", "简直", "不由得", "不禁", "骤然", "猛然"];
const AI_SLOP_PHRASES = [
  "眼中闪过一丝",
  "嘴角勾起一抹",
  "总而言之",
  "综上所述",
  "倒吸一口凉气",
  "空气仿佛凝固",
  "心中百感交集",
  "说时迟那时快",
  "难以言喻",
  "不可思议的是",
];
const AI_SLOP_REGEXES = [/仿佛[^，。！？\n]{1,12}一般/g];

function median(nums) {
  if (!nums.length) return 0;
  const s = [...nums].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[m] : Number(((s[m - 1] + s[m]) / 2).toFixed(1));
}

function countOccurrences(text, phrase) {
  let count = 0;
  let idx = 0;
  while ((idx = text.indexOf(phrase, idx)) !== -1) {
    count += 1;
    idx += phrase.length;
  }
  return count;
}

export function analyzeTextBlock(rawText, { skipFirstHeadingLine = false } = {}) {
  const lines = rawText.split(/\r?\n/);
  const bodyLines = skipFirstHeadingLine ? lines.slice(1) : lines;
  const paragraphs = bodyLines.map((l) => l.trim()).filter((l) => l && !/^(\.{3,}|…{1,}|—{2,})$/.test(l));

  const paraLengths = [];
  let singleSentenceParas = 0;
  let dialogueParas = 0;
  let dialogueChars = 0;
  let totalNonWsChars = 0;

  for (const p of paragraphs) {
    const len = [...p.replace(/\s+/g, "")].length;
    if (!len) continue;
    paraLengths.push(len);
    totalNonWsChars += len;

    // 统计中文/英文引号内的对白字符数
    const quoteMatches = p.match(/[“「"]([^”」"\n]*)[”」"]/g) || [];
    const qLen = quoteMatches.reduce((acc, m) => acc + [...m.slice(1, -1).replace(/\s+/g, "")].length, 0);
    dialogueChars += qLen;
    if (/^[“「"]/.test(p) || qLen > len * 0.4) {
      dialogueParas += 1;
    }

    // 单句成段率：段落中句末标点（。！？）仅在末尾出现或出现 <= 1 次
    const sentenceEnds = (p.match(/[。！？]/g) || []).length;
    if (sentenceEnds <= 1) {
      singleSentenceParas += 1;
    }
  }

  const joined = paragraphs.join("\n");
  const exclamCount = (joined.match(/[！!]/g) || []).length;
  const questionCount = (joined.match(/[？?]/g) || []).length;
  const ellipsisCount = (joined.match(/……|\.{3,}/g) || []).length;

  const cheapHits = {};
  let cheapTotal = 0;
  for (const word of CHEAP_TRANSITIONS) {
    const c = countOccurrences(joined, word);
    if (c > 0) cheapHits[word] = c;
    cheapTotal += c;
  }

  const slopHits = {};
  let slopTotal = 0;
  for (const phrase of AI_SLOP_PHRASES) {
    const c = countOccurrences(joined, phrase);
    if (c > 0) slopHits[phrase] = c;
    slopTotal += c;
  }
  for (const rx of AI_SLOP_REGEXES) {
    const m = joined.match(rx) || [];
    if (m.length) {
      slopHits[rx.source] = m.length;
      slopTotal += m.length;
    }
  }

  const pCount = paraLengths.length || 1;
  const charDenom = totalNonWsChars || 1;
  const le30 = paraLengths.filter((x) => x <= 30).length;
  const le50 = paraLengths.filter((x) => x <= 50).length;
  const gt80 = paraLengths.filter((x) => x > 80).length;

  return {
    chars: totalNonWsChars,
    paragraphs: paraLengths.length,
    para_len_median: median(paraLengths),
    para_len_mean: Number((totalNonWsChars / pCount).toFixed(1)),
    le30_pct: Number(((le30 / pCount) * 100).toFixed(1)),
    le50_pct: Number(((le50 / pCount) * 100).toFixed(1)),
    gt80_pct: Number(((gt80 / pCount) * 100).toFixed(1)),
    single_sentence_para_pct: Number(((singleSentenceParas / pCount) * 100).toFixed(1)),
    dialogue_char_pct: Number(((dialogueChars / charDenom) * 100).toFixed(1)),
    dialogue_para_pct: Number(((dialogueParas / pCount) * 100).toFixed(1)),
    exclam_per_1k: Number(((exclamCount / charDenom) * 1000).toFixed(2)),
    question_per_1k: Number(((questionCount / charDenom) * 1000).toFixed(2)),
    exclam_question_per_1k: Number((((exclamCount + questionCount) / charDenom) * 1000).toFixed(2)),
    ellipsis_per_1k: Number(((ellipsisCount / charDenom) * 1000).toFixed(2)),
    cheap_transitions_total: cheapTotal,
    cheap_transitions_per_10k: Number(((cheapTotal / charDenom) * 10000).toFixed(2)),
    cheap_transitions_hits: cheapHits,
    ai_slop_total: slopTotal,
    ai_slop_per_10k: Number(((slopTotal / charDenom) * 10000).toFixed(2)),
    ai_slop_hits: slopHits,
  };
}

export function renderMarkdownSummary(report) {
  const o = report.overall;
  const lines = [
    `# 量化文风体检：${report.title}`,
    "",
    `> 统计口径：纯规则统计（0 Token 消耗），总有效字符 **${o.chars.toLocaleString()}** 字，共 **${report.chapters.length || 1}** 章 / **${o.paragraphs}** 段。`,
    "",
    "## 整体文风与网感指纹（对照快节奏长篇参考区间）",
    "",
    "| 指标 | 本书实测 | 长篇网文常见参照 | 解读提示 |",
    "|---|---:|---|---|",
    `| 段长中位数 | ${o.para_len_median} 字 | 20–30 字（均值 ${o.para_len_mean} 字） | 越短越贴近竖屏快读 |`,
    `| ≤30 字短段占比 | ${o.le30_pct}% | 60%–70% | 控制阅读压迫感 |`,
    `| ≤50 字 / >80 字占比 | ${o.le50_pct}% / ${o.gt80_pct}% | ≥90% / 尽量归零 | >80字占比高偏实体/叙事流 |`,
    `| 单句成段率 | ${o.single_sentence_para_pct}% | 80%–95% | 反映呼吸感与断行节奏 |`,
    `| 对话字数占比 | ${o.dialogue_char_pct}% | 18%–35%（段落占比 ${o.dialogue_para_pct}%） | 过高偏对话体，过低偏说明书 |`,
    `| \`！+？\` 情绪密度 | ${o.exclam_question_per_1k} / 千字 | 7–16 / 千字（\`！\`${o.exclam_per_1k} / \`？\`${o.question_per_1k}） | 反映情绪外放 vs 克制冷峻 |`,
    `| 省略号密度 | ${o.ellipsis_per_1k} / 千字 | < 2 / 千字 | 过高易显犹豫拖沓 |`,
    `| 高频套路转折词 | ${o.cheap_transitions_per_10k} / 万字（${o.cheap_transitions_total} 次） | 越低越自然 | ${Object.entries(o.cheap_transitions_hits).map(([k, v]) => `${k}:${v}`).join("、") || "无"} |`,
    `| AI 味套话指纹 | ${o.ai_slop_per_10k} / 万字（${o.ai_slop_total} 次） | 尽量归零 | ${Object.entries(o.ai_slop_hits).map(([k, v]) => `${k}:${v}`).join("、") || "无"} |`,
    "",
  ];

  if (report.chapters.length) {
    lines.push(
      "## 分章节奏与密度明细",
      "",
      "| 章号 | 标题 | 字数 | 段数 | 段长中位 | 对话占比 | `！+？`/千字 | 转折词 | AI套话 |",
      "|---:|---|---:|---:|---:|---:|---:|---:|---:|"
    );
    for (const ch of report.chapters) {
      const m = ch.metrics;
      lines.push(
        `| ${ch.chapter} | ${ch.title} | ${m.chars} | ${m.paragraphs} | ${m.para_len_median} | ${m.dialogue_char_pct}% | ${m.exclam_question_per_1k} | ${m.cheap_transitions_total} | ${m.ai_slop_total} |`
      );
    }
    lines.push("");
  }
  return lines.join("\n");
}

export function runQuantMetrics({ sourcePath, indexPath = null, outDir = null, title = null }) {
  const raw = fs.readFileSync(sourcePath);
  const lines = physicalLines(decodeSource(raw));
  const bookTitle = title || path.basename(sourcePath, path.extname(sourcePath));

  let chapterRows = [];
  if (indexPath && fs.existsSync(indexPath)) {
    chapterRows = parseCsvIndex(indexPath);
  }

  let overall;
  const chapters = [];
  if (chapterRows.length) {
    const bodyTextParts = [];
    for (const row of chapterRows) {
      const s = parseInt(row.start_line, 10);
      const e = parseInt(row.end_line, 10);
      const slice = lines.slice(s - 1, e).join("\n");
      const metrics = analyzeTextBlock(slice, { skipFirstHeadingLine: true });
      chapters.push({
        chapter: parseInt(row.chapter, 10),
        title: row.title,
        locator: row.source_locator,
        metrics,
      });
      bodyTextParts.push(lines.slice(s, e).join("\n"));
    }
    overall = analyzeTextBlock(bodyTextParts.join("\n"));
  } else {
    overall = analyzeTextBlock(lines.join("\n"));
  }

  const report = {
    title: bookTitle,
    generated_at: new Date().toISOString(),
    overall,
    chapters,
  };

  if (outDir) {
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(outDir, "metrics.json"), JSON.stringify(report, null, 2), "utf8");
    fs.writeFileSync(path.join(outDir, "metrics-summary.md"), renderMarkdownSummary(report), "utf8");
  }
  return report;
}

if (import.meta.url === `file:///${process.argv[1].replace(/\\/g, "/")}` || process.argv[1]?.endsWith("quant-metrics.mjs")) {
  const args = process.argv.slice(2);
  const getArg = (flag) => {
    const i = args.indexOf(flag);
    return i !== -1 ? args[i + 1] : null;
  };
  const sourcePath = getArg("--source");
  if (!sourcePath) {
    process.stderr.write("usage: node scripts/quant-metrics.mjs --source <txt> [--index <chapter_index.csv>] [--out-dir <dir>] [--title <name>]\n");
    process.exit(2);
  }
  const report = runQuantMetrics({
    sourcePath,
    indexPath: getArg("--index"),
    outDir: getArg("--out-dir"),
    title: getArg("--title"),
  });
  process.stdout.write(JSON.stringify({
    ok: true,
    title: report.title,
    chars: report.overall.chars,
    chapters: report.chapters.length,
    para_len_median: report.overall.para_len_median,
    dialogue_char_pct: report.overall.dialogue_char_pct,
    ai_slop_total: report.overall.ai_slop_total,
  }) + "\n");
}
