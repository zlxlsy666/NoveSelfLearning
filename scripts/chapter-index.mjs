#!/usr/bin/env node
/**
 * 机械章节索引生成器（兼容 story-long-analyze/scripts/build_chapter_index.js 的 CSV 格式与 SHA-256 绑定）。
 * 支持 UTF-8 (含 BOM) 与 GB18030 自动解码，统一输出 LF 物理行号。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const PARSER_VERSION = "3";
export const CSV_COLUMNS = [
  "chapter", "source_chapter", "volume", "title", "start_line", "end_line",
  "char_count", "source_locator", "status", "chapter_sha256", "source_sha256",
  "parser_version",
];

const MAX_HEADING_CHARS = 50;
const MAX_VOLUME_HEADING_CHARS = 30;
const HEADING_PREFIX = "^\\s*(?:#{1,6}\\s+)?";
const HEADING_SEP = "[\\s:：、.．\\-—【《「（(]";
const NUMBER = "〇零一二三四五六七八九十百千万两0-9";
const VOLUME_RE = new RegExp(
  `${HEADING_PREFIX}(?:第(?<number>[${NUMBER}]+)(?:卷|部(?!分))(?=$|${HEADING_SEP})|卷(?<cn_number>[${NUMBER}]+)(?=$|${HEADING_SEP}))(?<title>.*)$`
);
const COMBINED_RE = new RegExp(
  `${HEADING_PREFIX}第(?<volume>[${NUMBER}]+)(?:卷|部(?!分))` +
    `(?:\\s+|《(?<vol_title>[^》\\n]{1,16})》\\s*)` +
    `第(?<chapter>[${NUMBER}]+)` +
    `(?:章(?!至[${NUMBER}]+章)(?<title>.*)|[回节](?<title_rs>$|(?=${HEADING_SEP}).*))$`
);
const CHAPTER_RE = new RegExp(
  `${HEADING_PREFIX}第(?<number>[${NUMBER}]+)` +
    `(?:章(?<title>.*)|[回节](?<title_rs>$|(?=${HEADING_SEP}).*))$`
);
const ENGLISH_RE = new RegExp(`${HEADING_PREFIX}Chapter\\s+(?<number>[0-9]+)\\b(?<title>.*)$`, "i");
const NUMERIC_RE = new RegExp(`${HEADING_PREFIX}(?<number>[0-9]+)[.．、]\\s*(?<title>.*)$`);
const SPECIAL_RE = new RegExp(
  `${HEADING_PREFIX}(?<label>楔子|序章|引子|前言|后记|尾声|番外(?:[${NUMBER}]+)?)` +
    `(?:[\\s:：\\-—]+(?<title>.*))?\\s*$`
);
const TITLE_PREFIX_RE = /^[\s\-—:：、.．,，]+/;
// 部分 txt 用装饰符包裹章节标题（如 `===第一章 xxx===`、`***第2章***`），先剥壳再匹配
const HEADING_DECOR_RE = /^[=＝*＊~～·]{2,}\s*|\s*[=＝*＊~～·]{2,}$/g;
function stripHeadingDecoration(text) {
  return text.replace(HEADING_DECOR_RE, "").trim();
}
const DIGITS = {
  "〇": 0, "零": 0, "一": 1, "二": 2, "两": 2, "三": 3, "四": 4,
  "五": 5, "六": 6, "七": 7, "八": 8, "九": 9,
};
const UNITS = { "十": 10, "百": 100, "千": 1000, "万": 10000 };

export function sha256(data) {
  return crypto.createHash("sha256").update(data).digest("hex");
}

export function decodeSource(raw) {
  const start = raw.length >= 3 && raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf ? 3 : 0;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(raw.subarray(start));
  } catch {
    // fallback to gb18030
  }
  try {
    return new TextDecoder("gb18030", { fatal: true }).decode(raw);
  } catch {
    throw new Error("source_encoding_unsupported");
  }
}

export function normalizeLf(text) {
  return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

export function physicalLines(text) {
  const lines = normalizeLf(text).split("\n");
  if (lines.length && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

function parseNumber(raw) {
  if (/^[0-9]+$/.test(raw)) return parseInt(raw, 10);
  const chars = [...raw];
  const hasUnit = chars.some((ch) => Object.prototype.hasOwnProperty.call(UNITS, ch));
  if (!hasUnit) {
    const digits = chars.map((ch) => {
      if (!Object.prototype.hasOwnProperty.call(DIGITS, ch)) throw new Error(`chapter_number_invalid:${raw}`);
      return String(DIGITS[ch]);
    }).join("");
    return parseInt(digits, 10);
  }
  let total = 0;
  let section = 0;
  let num = 0;
  for (const ch of chars) {
    if (Object.prototype.hasOwnProperty.call(DIGITS, ch)) {
      num = DIGITS[ch];
    } else if (Object.prototype.hasOwnProperty.call(UNITS, ch)) {
      const unit = UNITS[ch];
      if (unit === 10000) {
        total += (section + num) * unit;
        section = 0;
      } else {
        section += (num || 1) * unit;
      }
      num = 0;
    } else {
      throw new Error(`chapter_number_invalid:${raw}`);
    }
  }
  return total + section + num;
}

function cleanTitle(raw, fallback) {
  const title = (raw || "").replace(TITLE_PREFIX_RE, "").trim();
  return title || fallback;
}

export function sanitizeBookTitle(filePathOrName) {
  const base = path.basename(filePathOrName, path.extname(filePathOrName));
  const bookBracket = /《([^》]+)》/.exec(base);
  let name = bookBracket ? bookBracket[1] : base;
  name = name
    .replace(/^\s*\[[^\]]*(?:sxsy|soushu|zlib|z-lib|1lib|zlibrary|www\.|\.com|\.org|\.pw|\.sk)[^\]]*\]\s*/gi, "")
    .replace(/^\s*[A-Za-z0-9._-]+\.(?:com|org|pw|sk|net|cc)@\s*/gi, "")
    .replace(/[（(][^）)]*(?:校对|精校|全本|完结|整理|TXT|txt|未删节|z-library|z-lib|1lib|zlibrary)[^）)]*[）)]/g, "")
    .replace(/【[^】]*(?:校对|精校|全本|完结|整理|TXT|txt)[^】]*】/g, "")
    .replace(/(?:作者|著)\s*[:：].*$/g, "")
    .replace(/[\\/:*?"<>|]/g, "_")
    .trim();
  return name || base.replace(/[\\/:*?"<>|]/g, "_").trim() || "untitled";
}

function identityKey(candidate) {
  const vol = candidate.volume_number === null || candidate.volume_number === undefined ? "" : candidate.volume_number;
  return `${vol}\0${String(candidate.source_chapter)}`;
}

function medianNum(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

export function dropLeadingToc(candidates) {
  if (candidates.length < 6) return candidates;
  const maxPrefix = Math.min(Math.floor(candidates.length / 2), 500);
  for (let prefixCount = maxPrefix; prefixCount > 2; prefixCount -= 1) {
    const prefix = candidates.slice(0, prefixCount);
    if (prefix[0].line > 200) continue;
    const gaps = [];
    for (let i = 1; i < prefix.length; i += 1) {
      gaps.push(prefix[i].line - prefix[i - 1].line);
    }
    if (!gaps.length || medianNum(gaps) > 3) continue;
    const signatureLength = Math.min(8, prefixCount);
    const signature = prefix.slice(0, signatureLength).map(identityKey);
    for (let bodyStart = prefixCount; bodyStart <= candidates.length - signatureLength; bodyStart += 1) {
      let equal = true;
      for (let k = 0; k < signatureLength; k += 1) {
        if (identityKey(candidates[bodyStart + k]) !== signature[k]) {
          equal = false;
          break;
        }
      }
      if (equal && candidates[bodyStart].line - prefix[prefix.length - 1].line > 3) {
        return candidates.slice(bodyStart);
      }
    }
  }
  return candidates;
}

export function dropAdjacentDuplicateHeadings(candidates, lines) {
  const deduplicated = [];
  for (const candidate of candidates) {
    if (deduplicated.length) {
      const previous = deduplicated[deduplicated.length - 1];
      const gap = candidate.line - previous.line;
      const between = lines.slice(previous.line, candidate.line - 1);
      if (
        candidate.number_value !== null &&
        candidate.number_value !== undefined &&
        previous.number_value !== null &&
        previous.number_value !== undefined &&
        gap >= 1 &&
        gap <= 3 &&
        between.every((line) => !line.trim()) &&
        identityKey(candidate) === identityKey(previous)
      ) {
        if (previous.bare_title && !candidate.bare_title) {
          previous.title = candidate.title;
          previous.bare_title = false;
        }
        continue;
      }
    }
    deduplicated.push(candidate);
  }
  return deduplicated;
}

function headingCandidates(lines) {
  const explicit = [];
  const numericCandidates = [];
  let volumeNumber = null;
  let volumeTitle = "";
  for (let i = 0; i < lines.length; i += 1) {
    const lineNumber = i + 1;
    const line = lines[i];
    const stripped = line.trim();
    if (!stripped) continue;
    const decorated = stripHeadingDecoration(stripped);
    if (!decorated || [...decorated].length > MAX_HEADING_CHARS) continue;

    const combined = COMBINED_RE.exec(decorated);
    if (combined) {
      volumeNumber = parseNumber(combined.groups.volume);
      const volSub = combined.groups.vol_title;
      volumeTitle = volSub ? `《${volSub.trim()}》` : `第${combined.groups.volume}卷`;
      const rawTitle = combined.groups.title ?? combined.groups.title_rs;
      const cleaned = (rawTitle || "").replace(TITLE_PREFIX_RE, "").trim();
      const chVal = parseNumber(combined.groups.chapter);
      explicit.push({
        line: lineNumber,
        source_chapter: String(chVal),
        number_value: chVal,
        volume_number: volumeNumber,
        volume: volumeTitle,
        title: cleaned || `第${combined.groups.chapter}章`,
      });
      continue;
    }

    const volume = VOLUME_RE.exec(decorated);
    if (volume && !CHAPTER_RE.test(decorated) && [...decorated].length <= MAX_VOLUME_HEADING_CHARS && !/[。…]$/.test(decorated)) {
      const rawVolume = volume.groups.number || volume.groups.cn_number;
      volumeNumber = parseNumber(rawVolume);
      volumeTitle = cleanTitle(volume.groups.title, volume.groups.cn_number ? `卷${rawVolume}` : `第${rawVolume}卷`);
      continue;
    }

    const chapter = CHAPTER_RE.exec(decorated);
    const english = ENGLISH_RE.exec(decorated);
    const match = chapter || english;
    if (match) {
      const rawChapter = match.groups.number;
      const value = parseNumber(rawChapter);
      const rawTitle = chapter ? (chapter.groups.title ?? chapter.groups.title_rs) : english.groups.title;
      const cleaned = (rawTitle || "").replace(TITLE_PREFIX_RE, "").trim();
      explicit.push({
        line: lineNumber,
        source_chapter: String(value),
        number_value: value,
        volume_number: volumeNumber,
        volume: volumeTitle,
        title: cleaned || `第${rawChapter}章`,
        bare_title: !cleaned,
      });
      continue;
    }

    const special = SPECIAL_RE.exec(decorated);
    if (special) {
      const label = special.groups.label;
      explicit.push({
        line: lineNumber,
        source_chapter: label,
        number_value: null,
        volume_number: volumeNumber,
        volume: volumeTitle,
        title: cleanTitle(special.groups.title || "", label),
      });
      continue;
    }

    const numeric = NUMERIC_RE.exec(decorated);
    if (numeric) {
      const rawChapter = numeric.groups.number;
      const value = parseNumber(rawChapter);
      numericCandidates.push({
        line: lineNumber,
        source_chapter: String(value),
        number_value: value,
        volume_number: volumeNumber,
        volume: volumeTitle,
        title: cleanTitle(numeric.groups.title, `第${rawChapter}章`),
      });
    }
  }
  return explicit.length ? explicit : numericCandidates;
}

function csvEscape(value) {
  const text = value === null || value === undefined ? "" : String(value);
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function normalizedChapterText(lines, startLine, endLine) {
  const selected = lines.slice(startLine - 1, endLine);
  while (selected.length && !selected[selected.length - 1].trim()) selected.pop();
  return selected.join("\n");
}

export function buildChapterIndex(sourcePath, outputPath, { locatorPath = "原文/原文.txt", allowSingleChapter = false } = {}) {
  const raw = fs.readFileSync(sourcePath);
  const text = decodeSource(raw);
  const lfText = normalizeLf(text);
  const sourceHash = sha256(Buffer.from(lfText, "utf8"));
  const lines = physicalLines(lfText);
  const candidates = dropAdjacentDuplicateHeadings(dropLeadingToc(headingCandidates(lines)), lines);

  if (!candidates.length && !allowSingleChapter) {
    throw new Error("chapter_heading_not_found");
  }

  const rows = [];
  if (!candidates.length) {
    const charCount = [...lfText.replace(/\s+/g, "")].length;
    rows.push({
      chapter: 1,
      source_chapter: "1",
      volume: "",
      title: "全文",
      start_line: 1,
      end_line: lines.length,
      char_count: charCount,
      source_locator: `${locatorPath}:L1-L${lines.length}`,
      status: charCount ? "ok" : "empty",
      chapter_sha256: sha256(Buffer.from(normalizedChapterText(lines, 1, lines.length), "utf8")),
      source_sha256: sourceHash,
      parser_version: PARSER_VERSION,
    });
  } else {
    for (let i = 0; i < candidates.length; i += 1) {
      const c = candidates[i];
      const startLine = c.line;
      const endLine = i + 1 < candidates.length ? candidates[i + 1].line - 1 : lines.length;
      const body = lines.slice(startLine, endLine).join("\n");
      const charCount = [...body.replace(/\s+/g, "")].length;
      rows.push({
        chapter: i + 1,
        source_chapter: c.source_chapter,
        volume: c.volume,
        title: c.title,
        start_line: startLine,
        end_line: endLine,
        char_count: charCount,
        source_locator: `${locatorPath}:L${startLine}-L${endLine}`,
        status: charCount ? "ok" : "empty",
        chapter_sha256: sha256(Buffer.from(normalizedChapterText(lines, startLine, endLine), "utf8")),
        source_sha256: sourceHash,
        parser_version: PARSER_VERSION,
      });
    }
  }

  const csvStr =
    [CSV_COLUMNS.map(csvEscape).join(","), ...rows.map((r) => CSV_COLUMNS.map((col) => csvEscape(r[col])).join(","))].join("\n") + "\n";
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  fs.writeFileSync(outputPath, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(csvStr, "utf8")]));
  return { rows, lines, sourceHash };
}

export function parseCsvIndex(csvPath) {
  const raw = fs.readFileSync(csvPath, "utf8").replace(/^\uFEFF/, "");
  const lines = raw.split(/\r?\n/).filter(Boolean);
  if (lines.length < 2) return [];
  const parseLine = (line) => {
    const out = [];
    let cur = "";
    let q = false;
    for (let i = 0; i < line.length; i += 1) {
      const ch = line[i];
      if (q) {
        if (ch === '"' && line[i + 1] === '"') {
          cur += '"';
          i += 1;
        } else if (ch === '"') {
          q = false;
        } else {
          cur += ch;
        }
      } else if (ch === '"') {
        q = true;
      } else if (ch === ",") {
        out.push(cur);
        cur = "";
      } else {
        cur += ch;
      }
    }
    out.push(cur);
    return out;
  };
  const headers = parseLine(lines[0]);
  return lines.slice(1).map((line) => {
    const vals = parseLine(line);
    const row = {};
    headers.forEach((h, idx) => {
      row[h] = vals[idx] ?? "";
    });
    return row;
  });
}

if (
  process.argv[1] &&
  (import.meta.url === `file:///${process.argv[1].replace(/\\/g, "/")}` || process.argv[1].endsWith("chapter-index.mjs"))
) {
  const args = process.argv.slice(2);
  const getArg = (flag) => {
    const i = args.indexOf(flag);
    return i !== -1 ? args[i + 1] : null;
  };
  const source = getArg("--source");
  const output = getArg("--output");
  if (!source || !output) {
    process.stderr.write("usage: node scripts/chapter-index.mjs --source <txt> --output <chapter_index.csv>\n");
    process.exit(2);
  }
  const result = buildChapterIndex(source, output, { allowSingleChapter: args.includes("--allow-single-chapter") });
  process.stdout.write(JSON.stringify({ ok: true, chapters: result.rows.length, source_sha256: result.sourceHash }) + "\n");
}
