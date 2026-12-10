/**
 * 0-Token 高光窗口猎手（Spotlight Window Sampling）：
 *   1. locateScenesInBook：把全网搜到的名场面/高潮关键词，0-Token 锚定到本地 TXT 精确章号并扩窗 [c-before, c+after]
 *   2. scoutChaptersInBook：全书分层 + 局部 Z-score 突变检测 + 真随机探针，输出极简速览切片供 Agent 低成本判别后再扩窗
 *   3. buildSpotlightSelection：0-Token 自动高光窗口规划（若存在 spotlight_windows.json 则优先复用）
 */
import fs from "node:fs";
import path from "node:path";
import { parseCsvIndex, physicalLines } from "../chapter-index.mjs";
import { readBookNormalizedText } from "./source-reader.ts";
import type { ChapterRow, QuantReport } from "./types.ts";

export interface ChapterWindow {
  start: number;
  end: number;
  reason: string;
  anchor_chapter?: number;
}

export interface SavedSpotlightWindows {
  book: string;
  updated_at: string;
  windows: ChapterWindow[];
}

export interface LocatedScene {
  keyword: string;
  found: boolean;
  best_chapter?: number;
  title?: string;
  score?: number;
  hit_count?: number;
  window?: [number, number];
  preview?: string;
}

export interface ScoutProbe {
  chapter: number;
  title: string;
  chars: number;
  stratum: string;
  probe_type: "anomaly" | "random";
  anomaly_score: number;
  reasons: string[];
  suggested_window: [number, number];
  preview: string;
}

export const TITLE_ENERGY_RE =
  /决战|大战|死战|激战|血战|突破|晋级|晋升|进阶|筑基|结丹|结婴|元婴|化神|飞升|渡劫|成圣|成帝|反杀|绝杀|斩杀|击杀|诛杀|覆灭|灭门|曝光|真相|揭晓|揭穿|摊牌|退婚|大典|大比|拍卖|秘境|禁地|试炼|夺宝|夺舍|入局|破局|破阵|翻盘|绝境|陨落|苏醒|觉醒|归来|惊变|变故|围杀|偷袭|暗算|打脸|碾压|震动|轰动|封神|登顶|清算|对决|生死|危机|终战|大结局/;

export function parseWindowSpec(spec: string, totalChapters: number, defaultReason = "高光窗口"): ChapterWindow[] {
  const parts = spec
    .split(/[,，;\s]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const raw: ChapterWindow[] = [];
  for (const part of parts) {
    const mRange = /^(\d+)\s*[-–~]\s*(\d+)$/.exec(part);
    if (mRange) {
      const a = Math.max(1, Math.min(totalChapters, parseInt(mRange[1], 10)));
      const b = Math.max(1, Math.min(totalChapters, parseInt(mRange[2], 10)));
      raw.push({ start: Math.min(a, b), end: Math.max(a, b), reason: defaultReason });
      continue;
    }
    const mSingle = /^(\d+)$/.exec(part);
    if (mSingle) {
      const c = Math.max(1, Math.min(totalChapters, parseInt(mSingle[1], 10)));
      raw.push({ start: c, end: c, reason: defaultReason, anchor_chapter: c });
      continue;
    }
    throw new Error(`非法窗口格式: "${part}"（示例: "1-8,124-128,310-314"）`);
  }
  return mergeChapterWindows(raw, totalChapters);
}

export function mergeChapterWindows(windows: ChapterWindow[], totalChapters: number): ChapterWindow[] {
  if (!windows.length || totalChapters <= 0) return [];
  const clamped = windows
    .map((w) => ({
      start: Math.max(1, Math.min(totalChapters, Math.min(w.start, w.end))),
      end: Math.max(1, Math.min(totalChapters, Math.max(w.start, w.end))),
      reason: w.reason,
      anchor_chapter: w.anchor_chapter,
    }))
    .sort((a, b) => a.start - b.start || a.end - b.end);

  const merged: ChapterWindow[] = [];
  for (const cur of clamped) {
    const prev = merged[merged.length - 1];
    if (prev && cur.start <= prev.end + 1) {
      prev.end = Math.max(prev.end, cur.end);
      const reasons = new Set([...prev.reason.split("+"), ...cur.reason.split("+")].filter(Boolean));
      prev.reason = [...reasons].join("+");
    } else {
      merged.push({ ...cur });
    }
  }
  return merged;
}

export function loadSavedSpotlightWindows(analyzeDir: string): SavedSpotlightWindows | null {
  const p = path.join(analyzeDir, "spotlight_windows.json");
  if (!fs.existsSync(p)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(p, "utf8")) as SavedSpotlightWindows;
    if (Array.isArray(parsed?.windows) && parsed.windows.length > 0) return parsed;
  } catch {
    // ignore broken file
  }
  return null;
}

export function saveSpotlightWindows(analyzeDir: string, book: string, windows: ChapterWindow[]): string {
  const p = path.join(analyzeDir, "spotlight_windows.json");
  const payload: SavedSpotlightWindows = {
    book,
    updated_at: new Date().toISOString(),
    windows,
  };
  fs.mkdirSync(analyzeDir, { recursive: true });
  fs.writeFileSync(p, JSON.stringify(payload, null, 2), "utf8");
  return p;
}

function loadRows(analyzeDir: string): ChapterRow[] {
  const idxPath = path.join(analyzeDir, "chapter_index.csv");
  if (!fs.existsSync(idxPath)) {
    throw new Error(`找不到章节索引: ${idxPath}`);
  }
  const csvRaw = parseCsvIndex(idxPath) as Array<Record<string, string>>;
  return csvRaw.map((r) => ({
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
}

function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  let count = 0;
  let pos = 0;
  while (true) {
    const idx = haystack.indexOf(needle, pos);
    if (idx === -1) break;
    count += 1;
    pos = idx + needle.length;
  }
  return count;
}

function extractHitSnippet(text: string, terms: string[], maxLen = 140): string {
  for (const t of terms) {
    const idx = text.indexOf(t);
    if (idx !== -1) {
      const start = Math.max(0, idx - 35);
      const end = Math.min(text.length, idx + maxLen - 35);
      return text.slice(start, end).replace(/\s+/g, " ").trim();
    }
  }
  return text.slice(0, maxLen).replace(/\s+/g, " ").trim();
}

export function locateScenesInBook(
  analyzeDir: string,
  rootDir: string,
  keywords: string[],
  options: { before?: number; after?: number; topPerKeyword?: number; openingChapters?: number } = {}
): {
  total_chapters: number;
  scenes: LocatedScene[];
  scene_windows: ChapterWindow[];
  recommended_with_opening: ChapterWindow[];
  recommended_spec: string;
} {
  const before = Math.max(0, options.before ?? 2);
  const after = Math.max(0, options.after ?? 2);
  const topPerKeyword = Math.max(1, Math.min(3, options.topPerKeyword ?? 1));
  const openingChapters = Math.max(0, options.openingChapters ?? 8);

  const rows = loadRows(analyzeDir);
  const lines = physicalLines(readBookNormalizedText(analyzeDir, rootDir));
  const total = rows.length;

  const chEntries = rows.map((r) => ({
    chapter: r.chapter,
    title: r.title || "",
    text: lines.slice(r.start_line - 1, r.end_line).join("\n"),
  }));

  const scenes: LocatedScene[] = [];
  const rawWindows: ChapterWindow[] = [];

  for (const rawKw of keywords) {
    const kw = rawKw.trim();
    if (!kw) continue;
    const terms = kw
      .split(/[\s+＋]+/)
      .map((s) => s.trim())
      .filter((s) => s.length >= 2);
    if (!terms.length) continue;

    // 1) 计算每章单章原始命中分
    const rawScores = new Float64Array(total);
    const hitCounts = new Int32Array(total);

    for (let i = 0; i < total; i += 1) {
      const e = chEntries[i];
      let matchedTerms = 0;
      let score = 0;
      let hits = 0;
      for (const term of terms) {
        const titleHit = e.title.includes(term) ? 1 : 0;
        const bodyHit = countOccurrences(e.text, term);
        if (titleHit > 0 || bodyHit > 0) {
          matchedTerms += 1;
          hits += titleHit + bodyHit;
          score += titleHit * 16 + Math.min(12, bodyHit) * 1.6;
        }
      }
      if (matchedTerms > 0) {
        // 多词查询（如 "墨大夫 夺舍"）若同章共现全部关键词，给予强共现加权
        if (terms.length > 1 && matchedTerms === terms.length) {
          score *= 3.0;
        } else if (terms.length > 1) {
          score *= matchedTerms / terms.length;
        }
        rawScores[i] = score;
        hitCounts[i] = hits;
      }
    }

    // 2) 加局部滑窗集群分（连续数章密集出现 > 单章偶发提及）
    const ranked: Array<{ idx: number; score: number; hits: number }> = [];
    for (let i = 0; i < total; i += 1) {
      if (rawScores[i] <= 0) continue;
      const prev = i > 0 ? rawScores[i - 1] : 0;
      const next = i + 1 < total ? rawScores[i + 1] : 0;
      const clusterScore = rawScores[i] + 0.35 * (prev + next);
      ranked.push({ idx: i, score: Number(clusterScore.toFixed(2)), hits: hitCounts[i] });
    }
    ranked.sort((a, b) => b.score - a.score);

    if (!ranked.length) {
      scenes.push({ keyword: kw, found: false });
      continue;
    }

    const minSpacing = before + after + 2;
    const picked: typeof ranked = [];
    for (const cand of ranked) {
      if (picked.length >= topPerKeyword) break;
      const ch = chEntries[cand.idx].chapter;
      if (picked.some((p) => Math.abs(chEntries[p.idx].chapter - ch) < minSpacing)) continue;
      picked.push(cand);
    }

    for (const p of picked) {
      const e = chEntries[p.idx];
      const wStart = Math.max(1, e.chapter - before);
      const wEnd = Math.min(total, e.chapter + after);
      scenes.push({
        keyword: kw,
        found: true,
        best_chapter: e.chapter,
        title: e.title,
        score: p.score,
        hit_count: p.hits,
        window: [wStart, wEnd],
        preview: extractHitSnippet(e.text, terms, 140),
      });
      rawWindows.push({
        start: wStart,
        end: wEnd,
        anchor_chapter: e.chapter,
        reason: `名场面(${kw})`,
      });
    }
  }

  const sceneWindows = mergeChapterWindows(rawWindows, total);
  const withOpening = mergeChapterWindows(
    [
      ...(openingChapters > 0
        ? [{ start: 1, end: Math.min(openingChapters, total), reason: `黄金开篇(前${Math.min(openingChapters, total)}章)` }]
        : []),
      ...sceneWindows,
    ],
    total
  );

  return {
    total_chapters: total,
    scenes,
    scene_windows: sceneWindows,
    recommended_with_opening: withOpening,
    recommended_spec: withOpening.map((w) => (w.start === w.end ? `${w.start}` : `${w.start}-${w.end}`)).join(","),
  };
}

interface ScoredAnomaly {
  chapter: number;
  title: string;
  chars: number;
  score: number;
  reasons: string[];
}

export function computeLocalAnomalies(rows: ChapterRow[], metrics: QuantReport, skipHead: number): ScoredAnomaly[] {
  const byCh = new Map(metrics.chapters.map((c) => [c.chapter, c]));
  const entries = rows
    .map((r) => {
      const m = byCh.get(r.chapter);
      return {
        chapter: r.chapter,
        title: r.title || "",
        chars: m?.metrics.chars ?? r.char_count,
        exclam: m?.metrics.exclam_question_per_1k ?? 0,
        shortPct: m?.metrics.le30_pct ?? 0,
        dialoguePct: m?.metrics.dialogue_char_pct ?? 0,
      };
    })
    .filter((e) => e.chars >= 50);

  const n = entries.length;
  const radius = 10;
  const out: ScoredAnomaly[] = [];

  const meanStd = (vals: number[]): { mean: number; std: number } => {
    if (!vals.length) return { mean: 0, std: 1 };
    const mean = vals.reduce((a, b) => a + b, 0) / vals.length;
    const variance = vals.reduce((a, b) => a + (b - mean) ** 2, 0) / vals.length;
    return { mean, std: Math.max(0.5, Math.sqrt(variance)) };
  };

  for (let i = 0; i < n; i += 1) {
    const cur = entries[i];
    if (cur.chapter <= skipHead) continue;

    const neighbors = [];
    for (let j = Math.max(0, i - radius); j <= Math.min(n - 1, i + radius); j += 1) {
      if (j !== i) neighbors.push(entries[j]);
    }
    if (neighbors.length < 3) continue;

    const exStat = meanStd(neighbors.map((x) => x.exclam));
    const shStat = meanStd(neighbors.map((x) => x.shortPct));
    const dlStat = meanStd(neighbors.map((x) => x.dialoguePct));
    const avgChars = neighbors.reduce((a, x) => a + x.chars, 0) / neighbors.length;

    const zEx = (cur.exclam - exStat.mean) / exStat.std;
    const zSh = (cur.shortPct - shStat.mean) / shStat.std;
    const zDl = (cur.dialoguePct - dlStat.mean) / dlStat.std;
    const lenRatio = avgChars > 0 ? cur.chars / avgChars : 1;
    const titleHit = TITLE_ENERGY_RE.test(cur.title);

    let score = 0;
    const reasons: string[] = [];
    if (titleHit) {
      score += 2.2;
      reasons.push("标题高能词");
    }
    if (zEx > 0.8) {
      score += zEx * 1.2;
      reasons.push(`情绪密度局部突变(Z=+${zEx.toFixed(1)})`);
    }
    if (zSh > 0.8) {
      score += zSh * 1.0;
      reasons.push(`短段提速(Z=+${zSh.toFixed(1)})`);
    }
    if (Math.abs(zDl) > 1.0) {
      score += Math.abs(zDl) * 0.7;
      reasons.push(zDl > 0 ? `强对白交锋(Z=+${zDl.toFixed(1)})` : `强动作叙事段(Z=${zDl.toFixed(1)})`);
    }
    if (lenRatio >= 1.2) {
      score += Math.min(3.5, (lenRatio - 1.15) * 4.5);
      reasons.push(`加更/长章(+${Math.round((lenRatio - 1) * 100)}%)`);
    }

    out.push({
      chapter: cur.chapter,
      title: cur.title,
      chars: cur.chars,
      score: Number(score.toFixed(2)),
      reasons,
    });
  }

  return out;
}

function makeSeededRng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

function buildThreePartPreview(text: string, maxChars: number): string {
  const clean = text.replace(/\n{3,}/g, "\n\n").trim();
  if (clean.length <= maxChars) return clean;
  const part = Math.max(120, Math.floor((maxChars - 24) / 3));
  const midStart = Math.max(part, Math.floor((clean.length - part) / 2));
  const head = clean.slice(0, part).trim();
  const mid = clean.slice(midStart, midStart + part).trim();
  const tail = clean.slice(clean.length - part).trim();
  return `${head}\n……[中段]……\n${mid}\n……[章尾]……\n${tail}`;
}

export function scoutChaptersInBook(
  analyzeDir: string,
  rootDir: string,
  options: {
    count?: number;
    strategy?: "mixed" | "anomaly" | "random";
    skipHead?: number;
    seed?: number;
    previewChars?: number;
    before?: number;
    after?: number;
  } = {}
): {
  total_chapters: number;
  strategy: "mixed" | "anomaly" | "random";
  seed: number;
  probes: ScoutProbe[];
} {
  const rows = loadRows(analyzeDir);
  const metricsPath = path.join(analyzeDir, "metrics.json");
  if (!fs.existsSync(metricsPath)) throw new Error(`找不到量化体检文件: ${metricsPath}`);
  const metrics = JSON.parse(fs.readFileSync(metricsPath, "utf8")) as QuantReport;
  const lines = physicalLines(readBookNormalizedText(analyzeDir, rootDir));

  const total = rows.length;
  const count = Math.max(1, Math.min(12, options.count ?? 6));
  const strategy = options.strategy ?? "mixed";
  const skipHead = total <= 15 ? Math.min(3, Math.floor(total / 3)) : (options.skipHead ?? 10);
  const seed = options.seed ?? (Date.now() & 0xfffffff);
  const previewChars = Math.max(300, Math.min(2000, options.previewChars ?? 900));
  const before = Math.max(0, options.before ?? 2);
  const after = Math.max(0, options.after ?? 2);

  const anomalies = computeLocalAnomalies(rows, metrics, skipHead);
  const rng = makeSeededRng(seed);
  const rowByCh = new Map(rows.map((r) => [r.chapter, r]));
  const anomalyByCh = new Map(anomalies.map((a) => [a.chapter, a]));

  const poolChapters = rows.filter((r) => r.chapter > skipHead && r.status !== "empty").map((r) => r.chapter);
  if (!poolChapters.length) {
    return { total_chapters: total, strategy, seed, probes: [] };
  }

  const strataLabels = ["前中段", "中段", "中后段", "尾声段"];
  const stratumCount = Math.min(4, Math.max(1, Math.min(count, poolChapters.length)));
  const stratumOf = (ch: number): { idx: number; label: string } => {
    const pos = Math.max(0, ch - skipHead - 1) / Math.max(1, total - skipHead);
    const idx = Math.min(stratumCount - 1, Math.floor(pos * stratumCount));
    return { idx, label: strataLabels[idx] || `第${idx + 1}段` };
  };

  const anomalyQuota = strategy === "anomaly" ? count : strategy === "random" ? 0 : Math.max(1, Math.ceil((count * 2) / 3));
  const randomQuota = count - anomalyQuota;
  const minSpacing = Math.max(4, Math.min(12, Math.floor(poolChapters.length / (count * 2 + 1))));

  const picked: Array<{ chapter: number; probe_type: "anomaly" | "random" }> = [];
  const isFarEnough = (ch: number) => picked.every((p) => Math.abs(p.chapter - ch) >= minSpacing);

  // 1) 按分层挑局部突变峰值（防止全部挤在同一段）
  if (anomalyQuota > 0 && anomalies.length > 0) {
    const byStratum = new Map<number, ScoredAnomaly[]>();
    for (const a of anomalies) {
      const s = stratumOf(a.chapter).idx;
      const arr = byStratum.get(s) || [];
      arr.push(a);
      byStratum.set(s, arr);
    }
    for (const arr of byStratum.values()) arr.sort((a, b) => b.score - a.score);

    let round = 0;
    while (picked.length < anomalyQuota && round < 10) {
      let added = false;
      for (let s = 0; s < stratumCount && picked.length < anomalyQuota; s += 1) {
        const arr = byStratum.get(s) || [];
        const cand = arr.find((a) => isFarEnough(a.chapter));
        if (cand) {
          picked.push({ chapter: cand.chapter, probe_type: "anomaly" });
          added = true;
        }
      }
      if (!added) break;
      round += 1;
    }
  }

  // 2) 分层真随机探针（专抓日常、对白推拉与非大高潮手艺；若突变名额未满则自动补足）
  const effectiveRandomQuota = Math.max(randomQuota, count - picked.length);
  if (effectiveRandomQuota > 0) {
    for (let r = 0; r < effectiveRandomQuota; r += 1) {
      const targetStratum = r % stratumCount;
      const stratumCands = poolChapters.filter((ch) => stratumOf(ch).idx === targetStratum && isFarEnough(ch));
      const fallbackCands = stratumCands.length ? stratumCands : poolChapters.filter((ch) => isFarEnough(ch));
      if (!fallbackCands.length) break;
      const chosen = fallbackCands[Math.floor(rng() * fallbackCands.length)];
      picked.push({ chapter: chosen, probe_type: "random" });
    }
  }

  picked.sort((a, b) => a.chapter - b.chapter);

  const probes: ScoutProbe[] = picked.map((p) => {
    const row = rowByCh.get(p.chapter)!;
    const anom = anomalyByCh.get(p.chapter);
    const text = lines.slice(row.start_line - 1, row.end_line).join("\n");
    return {
      chapter: p.chapter,
      title: row.title || "",
      chars: row.char_count,
      stratum: stratumOf(p.chapter).label,
      probe_type: p.probe_type,
      anomaly_score: anom?.score ?? 0,
      reasons: p.probe_type === "random" ? ["分层随机探针(日常/对白补盲)"] : (anom?.reasons.length ? anom.reasons : ["局部综合峰值"]),
      suggested_window: [Math.max(1, p.chapter - before), Math.min(total, p.chapter + after)],
      preview: buildThreePartPreview(text, previewChars),
    };
  });

  return { total_chapters: total, strategy, seed, probes };
}

/**
 * 0-Token 默认高光窗口选章器（用于 batch-plan.ts --mode spotlight）：
 * 优先复用拆文库/<书名>/spotlight_windows.json；否则自动选：
 * 黄金开篇(前8章) + 3 个分层局部突变高光窗口 [c-2, c+2] + 1 个中段日常/对白探针窗口 [c-1, c+1]。
 */
export function buildSpotlightSelection(
  rows: ChapterRow[],
  metrics: QuantReport,
  analyzeDir: string
): { selected: number[]; reasonMap: Map<number, string>; windows: ChapterWindow[] } {
  const total = rows.length;
  const reasonMap = new Map<number, string>();

  const saved = loadSavedSpotlightWindows(analyzeDir);
  if (saved) {
    const merged = mergeChapterWindows(saved.windows, total);
    const selected: number[] = [];
    for (const w of merged) {
      for (let ch = w.start; ch <= w.end; ch += 1) {
        selected.push(ch);
        reasonMap.set(ch, w.reason);
      }
    }
    return { selected, reasonMap, windows: merged };
  }

  if (total <= 25) {
    const selected = rows.map((r) => r.chapter);
    selected.forEach((c) => reasonMap.set(c, "短篇全本"));
    return { selected, reasonMap, windows: [{ start: 1, end: total, reason: "短篇全本" }] };
  }

  const headEnd = Math.min(8, total);
  const rawWindows: ChapterWindow[] = [{ start: 1, end: headEnd, reason: `黄金开篇(前${headEnd}章)` }];

  const anomalies = computeLocalAnomalies(rows, metrics, headEnd + 2);
  const stratumCount = 3;
  const span = Math.max(1, total - headEnd - 2);
  const pickedAnchors: number[] = [];

  for (let s = 0; s < stratumCount; s += 1) {
    const sStart = headEnd + 3 + Math.floor((span * s) / stratumCount);
    const sEnd = s === stratumCount - 1 ? total : headEnd + 2 + Math.floor((span * (s + 1)) / stratumCount);
    const top = anomalies
      .filter((a) => a.chapter >= sStart && a.chapter <= sEnd && pickedAnchors.every((p) => Math.abs(p - a.chapter) >= 8))
      .sort((a, b) => b.score - a.score)[0];
    if (top) {
      pickedAnchors.push(top.chapter);
      rawWindows.push({
        start: Math.max(1, top.chapter - 2),
        end: Math.min(total, top.chapter + 2),
        anchor_chapter: top.chapter,
        reason: `高光突变窗口(${top.reasons.slice(0, 2).join("/") || "局部峰值"})`,
      });
    }
  }

  // 补 1 个中段日常/对白探针窗口（稳定确定性选点，避开高光锚点）
  const midTarget = Math.floor(total * 0.45);
  const midRow = rows.find((r) => r.chapter >= midTarget && pickedAnchors.every((p) => Math.abs(p - r.chapter) >= 8));
  if (midRow) {
    rawWindows.push({
      start: Math.max(1, midRow.chapter - 1),
      end: Math.min(total, midRow.chapter + 1),
      anchor_chapter: midRow.chapter,
      reason: "中段日常/对白探针窗口",
    });
  }

  const merged = mergeChapterWindows(rawWindows, total);
  const selected: number[] = [];
  for (const w of merged) {
    for (let ch = w.start; ch <= w.end; ch += 1) {
      selected.push(ch);
      reasonMap.set(ch, w.reason);
    }
  }
  return { selected, reasonMap, windows: merged };
}
