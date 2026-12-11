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

// 隐性 AI 结构腔规则（编辑一眼识破的句式/结构指纹）
const STRUCTURAL_AI_PATTERNS = [
  {
    id: "ai_antithesis",
    label: "对称解释腔(不是…而是…)",
    severity: "medium",
    regex: /(?:不是|并非)[^，。！？\n]{1,18}[，,]?\s*而是/g,
  },
  {
    id: "ai_ending_moral",
    label: "段尾升华/宿命总结腔",
    severity: "high",
    regex: /他暗暗发誓|他暗下决心|他心中明白|从这一刻起|命运的齿轮|一切才刚刚开始|仅仅只是开始|这一刻[，,]他终于明白|没有人知道[，,]这场/g,
  },
  {
    id: "ai_adverb_dialogue",
    label: "对白后过度情绪副词标签",
    severity: "medium",
    regex: /[”」"]\s*[^，。！？\n]{0,8}(?:冷冷|淡淡|微微|深深|缓缓|轻轻|阴沉|愤怒|激动|得意|不屑|讥讽|戏谑)地?(?:说道|笑道|喝道|问道|冷哼道|低声道|开口道)/g,
  },
  {
    id: "ai_abstract_telling",
    label: "抽象定性贴标签(代替动作展示)",
    severity: "medium",
    regex: /显得格外|气场强大|深不可测|城府极深|杀气腾腾|令人不寒而栗|不怒自威|一时间气氛/g,
  },
];

const ACTION_VERB_RE = /转身|抬头|低头|皱眉|冷笑|点头|摇头|拿起|放下|盯着|起身|坐下|站起|迈步|快步|挥手|伸手|抬手|握紧|攥紧|推开|拉开|拍了|敲了|拔剑|拔刀|抽身|一脚|一拳|瞥了|扫了|瞪大|撇嘴/;

/**
 * 逐段病灶定位仪（0 Token）：
 * 精确指出隐性 AI 结构腔、显性套话、超长段落、连续设定灌水段、纯对话乒乓水文与章尾总结腔，
 * 供作家/Agent 做“微创改稿”，只动病句不伤好段落。
 */
export function diagnoseDraftParagraphs(rawText, { longParaLimit = 80, maxHotspots = 25 } = {}) {
  const lines = rawText.split(/\r?\n/);
  const paragraphs = lines
    .map((l) => l.trim())
    .filter((l) => l && !/^(\.{3,}|…{1,}|—{2,})$/.test(l));

  const hotspots = [];
  const structuralCounts = {};
  let structuralTotal = 0;
  let longParaCount = 0;
  let expositionStreaks = 0;
  let dialogueWalls = 0;

  let curExpoStreak = 0;
  let curExpoStart = 0;
  let curDlgStreak = 0;
  let curDlgStart = 0;

  const pushSpot = (paraIdx, severity, category, detail, text) => {
    hotspots.push({
      para_idx: paraIdx,
      severity,
      category,
      detail,
      snippet: text.length > 68 ? text.slice(0, 68) + "…" : text,
    });
  };

  for (let i = 0; i < paragraphs.length; i += 1) {
    const p = paragraphs[i];
    const pIdx = i + 1;
    const len = [...p.replace(/\s+/g, "")].length;
    const quoteMatches = p.match(/[“「"]([^”」"\n]*)[”」"]/g) || [];
    const qLen = quoteMatches.reduce((acc, m) => acc + [...m.slice(1, -1).replace(/\s+/g, "")].length, 0);
    const isDialogue = /^[“「"]/.test(p) || (len > 0 && qLen > len * 0.45);
    const hasAction = ACTION_VERB_RE.test(p.replace(/[“「"][^”」"\n]*[”」"]/g, ""));

    // 1. 显性 AI 套话与廉价转折词
    const explicitHits = [];
    for (const phrase of AI_SLOP_PHRASES) {
      if (p.includes(phrase)) explicitHits.push(phrase);
    }
    for (const rx of AI_SLOP_REGEXES) {
      const m = p.match(new RegExp(rx.source, "g"));
      if (m) explicitHits.push(...m);
    }
    if (explicitHits.length) {
      pushSpot(pIdx, "high", "explicit_ai_slop", `命中显性AI套话：${[...new Set(explicitHits)].join("、")}`, p);
    }

    const cheapFound = CHEAP_TRANSITIONS.filter((w) => p.includes(w));
    if (cheapFound.length >= 2) {
      pushSpot(pIdx, "medium", "cheap_transition_cluster", `单段密集廉价转折词：${cheapFound.join("、")}`, p);
    }

    // 2. 隐性 AI 结构腔
    for (const pat of STRUCTURAL_AI_PATTERNS) {
      const m = p.match(new RegExp(pat.regex.source, "g"));
      if (m && m.length) {
        structuralCounts[pat.id] = (structuralCounts[pat.id] || 0) + m.length;
        structuralTotal += m.length;
        pushSpot(pIdx, pat.severity, pat.id, `${pat.label}：${[...new Set(m)].slice(0, 2).join(" / ")}`, p);
      }
    }

    // 3. 超长段落（竖屏压迫感）
    if (len > longParaLimit) {
      longParaCount += 1;
      pushSpot(pIdx, len > 130 ? "high" : "medium", "long_paragraph", `超长段（${len}字 > ${longParaLimit}字建议拆行）`, p);
    }

    // 4. 连续无对白无动作说明灌水段
    if (!isDialogue && len >= 55 && !hasAction) {
      if (curExpoStreak === 0) curExpoStart = pIdx;
      curExpoStreak += 1;
    } else {
      if (curExpoStreak >= 3) {
        expositionStreaks += 1;
        pushSpot(curExpoStart, "high", "exposition_streak", `第${curExpoStart}-${pIdx - 1}段连续${curExpoStreak}段长说明无动作/对话（疑似设定灌水）`, paragraphs[curExpoStart - 1]);
      }
      curExpoStreak = 0;
    }

    // 5. 连续纯对话无动作乒乓水文
    if (isDialogue && !hasAction) {
      if (curDlgStreak === 0) curDlgStart = pIdx;
      curDlgStreak += 1;
    } else {
      if (curDlgStreak >= 6) {
        dialogueWalls += 1;
        pushSpot(curDlgStart, "medium", "dialogue_wall", `第${curDlgStart}-${pIdx - 1}段连续${curDlgStreak}句纯对白缺动作/场景穿插`, paragraphs[curDlgStart - 1]);
      }
      curDlgStreak = 0;
    }
  }

  if (curExpoStreak >= 3) {
    expositionStreaks += 1;
    pushSpot(curExpoStart, "high", "exposition_streak", `第${curExpoStart}-${paragraphs.length}段连续${curExpoStreak}段长说明无动作/对话`, paragraphs[curExpoStart - 1]);
  }
  if (curDlgStreak >= 6) {
    dialogueWalls += 1;
    pushSpot(curDlgStart, "medium", "dialogue_wall", `第${curDlgStart}-${paragraphs.length}段连续${curDlgStreak}句纯对白缺动作穿插`, paragraphs[curDlgStart - 1]);
  }

  // 6. 章尾最后 3 段总结腔检查
  const tailStart = Math.max(0, paragraphs.length - 3);
  const tailText = paragraphs.slice(tailStart).join("\n");
  const endingSummaryRe = /暗暗发誓|暗下决心|心中明白|总而言之|综上所述|一切才刚刚开始|仅仅只是开始|从这一刻起|心中感慨|不禁感叹|未来的路还很长/;
  const endingHasSummarySlop = endingSummaryRe.test(tailText);
  if (endingHasSummarySlop) {
    pushSpot(paragraphs.length, "high", "ending_summary_slop", "章尾最后3段出现心理总结/升华腔，削弱翻页钩子", paragraphs[paragraphs.length - 1]);
  }

  // 高优先级病灶排前面，同优先级按段号升序
  hotspots.sort((a, b) => {
    if (a.severity !== b.severity) return a.severity === "high" ? -1 : 1;
    return a.para_idx - b.para_idx;
  });

  const healthFlags = [];
  if (structuralTotal > 0) healthFlags.push(`命中隐性AI结构腔 ${structuralTotal} 处`);
  if (expositionStreaks > 0) healthFlags.push(`存在 ${expositionStreaks} 处连续说明灌水区`);
  if (dialogueWalls > 0) healthFlags.push(`存在 ${dialogueWalls} 处纯对白缺动作区`);
  if (endingHasSummarySlop) healthFlags.push("章尾存在心理总结/升华腔");
  if (longParaCount > Math.max(2, Math.floor(paragraphs.length * 0.12))) {
    healthFlags.push(`超长段偏多（${longParaCount} 段 >${longParaLimit}字）`);
  }

  return {
    total_paragraphs: paragraphs.length,
    structural_ai_total: structuralTotal,
    structural_ai_hits: structuralCounts,
    long_para_count: longParaCount,
    exposition_streaks: expositionStreaks,
    dialogue_walls: dialogueWalls,
    ending_has_summary_slop: endingHasSummarySlop,
    health_flags: healthFlags.length ? healthFlags : ["未发现明显结构性病灶"],
    hotspots: hotspots.slice(0, maxHotspots),
  };
}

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
