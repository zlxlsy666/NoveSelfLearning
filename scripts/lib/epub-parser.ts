/**
 * 零依赖 EPUB 解析器（基于 Node.js 内置 node:zlib，无需任何第三方 npm 包）。
 * 支持标准 ZIP Stored (0) 与 Deflate (8) 压缩方法：
 *   ZIP EOCD -> Central Directory -> META-INF/container.xml -> content.opf manifest & spine -> XHTML 纯文本抽取。
 */
import zlib from "node:zlib";
import path from "node:path";

interface ZipCentralEntry {
  name: string;
  compressionMethod: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
}

export interface EpubParseResult {
  title: string;
  text: string;
  spineCount: number;
}

const EOCD_SIG = 0x06054b50;
const CD_SIG = 0x02014b50;
const LFH_SIG = 0x04034b50;

function normalizeZipPath(p: string): string {
  return p.replace(/\\/g, "/").replace(/^\/+/, "");
}

function findEocdOffset(buf: Buffer): number {
  const minOffset = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= minOffset; i -= 1) {
    if (buf.readUInt32LE(i) === EOCD_SIG) {
      return i;
    }
  }
  throw new Error("无效的 EPUB/ZIP 文件：未找到 Central Directory 结束标志 (EOCD)");
}

function parseZipEntries(buf: Buffer): Map<string, ZipCentralEntry> {
  if (buf.length < 22) {
    throw new Error("无效的 EPUB/ZIP 文件：文件长度不足");
  }
  const eocdOffset = findEocdOffset(buf);
  const entryCount = buf.readUInt16LE(eocdOffset + 10);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  const entries = new Map<string, ZipCentralEntry>();

  let pos = cdOffset;
  for (let i = 0; i < entryCount; i += 1) {
    if (pos + 46 > buf.length || buf.readUInt32LE(pos) !== CD_SIG) {
      throw new Error(`无效的 ZIP Central Directory 条目（偏移 ${pos}）`);
    }
    const compressionMethod = buf.readUInt16LE(pos + 10);
    const compressedSize = buf.readUInt32LE(pos + 20);
    const uncompressedSize = buf.readUInt32LE(pos + 24);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const localHeaderOffset = buf.readUInt32LE(pos + 42);
    const name = normalizeZipPath(buf.subarray(pos + 46, pos + 46 + nameLen).toString("utf8"));

    entries.set(name, {
      name,
      compressionMethod,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
    });
    pos += 46 + nameLen + extraLen + commentLen;
  }

  return entries;
}

function readZipEntryBuffer(buf: Buffer, entry: ZipCentralEntry): Buffer {
  const off = entry.localHeaderOffset;
  if (off + 30 > buf.length || buf.readUInt32LE(off) !== LFH_SIG) {
    throw new Error(`无效的 ZIP Local File Header（${entry.name}）`);
  }
  const localNameLen = buf.readUInt16LE(off + 26);
  const localExtraLen = buf.readUInt16LE(off + 28);
  const dataStart = off + 30 + localNameLen + localExtraLen;
  const dataEnd = dataStart + entry.compressedSize;
  if (dataEnd > buf.length) {
    throw new Error(`ZIP 条目数据越界（${entry.name}）`);
  }
  const raw = buf.subarray(dataStart, dataEnd);
  if (entry.compressionMethod === 0) {
    return Buffer.from(raw);
  }
  if (entry.compressionMethod === 8) {
    return zlib.inflateRawSync(raw);
  }
  throw new Error(`不支持的 ZIP 压缩方式 ${entry.compressionMethod}（${entry.name}）`);
}

function getEntryCaseInsensitive(entries: Map<string, ZipCentralEntry>, target: string): ZipCentralEntry | null {
  const norm = normalizeZipPath(target);
  if (entries.has(norm)) return entries.get(norm)!;
  const lower = norm.toLowerCase();
  for (const [k, v] of entries.entries()) {
    if (k.toLowerCase() === lower) return v;
  }
  return null;
}

function parseXmlAttrs(tag: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const re = /([a-zA-Z0-9_:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(tag)) !== null) {
    attrs[m[1].toLowerCase()] = m[2] ?? m[3] ?? "";
  }
  return attrs;
}

const NAMED_ENTITIES: Record<string, string> = {
  nbsp: " ",
  lt: "<",
  gt: ">",
  amp: "&",
  quot: '"',
  apos: "'",
  ldquo: "“",
  rdquo: "”",
  lsquo: "‘",
  rsquo: "’",
  mdash: "—",
  ndash: "–",
  hellip: "…",
  middot: "·",
  copy: "©",
  emsp: "　",
  ensp: " ",
};

function decodeHtmlEntities(input: string): string {
  return input.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (full, body: string) => {
    if (body.startsWith("#x") || body.startsWith("#X")) {
      const code = parseInt(body.slice(2), 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : full;
    }
    if (body.startsWith("#")) {
      const code = parseInt(body.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : full;
    }
    return NAMED_ENTITIES[body.toLowerCase()] ?? full;
  });
}

function xhtmlToPlainText(xhtml: string): string {
  let content = xhtml;
  const bodyMatch = /<body\b[^>]*>([\s\S]*?)<\/body>/i.exec(content);
  if (bodyMatch) {
    content = bodyMatch[1];
  } else {
    content = content.replace(/<head\b[^>]*>[\s\S]*?<\/head>/gi, "");
  }

  content = content
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/h[1-6]\s*>/gi, "\n\n")
    .replace(/<h[1-6]\b[^>]*>/gi, "\n")
    .replace(/<\/(p|div|li|tr|blockquote|section|article)\s*>/gi, "\n")
    .replace(/<hr\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, "");

  content = decodeHtmlEntities(content);

  const lines = content
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.replace(/[\uFEFF\u200B\u00A0]/g, " ").trim());

  const cleaned: string[] = [];
  let consecutiveBlank = 0;
  for (const line of lines) {
    if (!line) {
      consecutiveBlank += 1;
      if (consecutiveBlank <= 1 && cleaned.length > 0) cleaned.push("");
    } else {
      consecutiveBlank = 0;
      cleaned.push(line);
    }
  }
  while (cleaned.length > 0 && cleaned[cleaned.length - 1] === "") {
    cleaned.pop();
  }
  return cleaned.join("\n");
}

function resolveOpfHref(opfDir: string, href: string): string {
  let decoded = href;
  try {
    decoded = decodeURIComponent(href);
  } catch {
    decoded = href;
  }
  const cleanHref = decoded.split("#")[0];
  if (!opfDir || opfDir === ".") return normalizeZipPath(cleanHref);
  return normalizeZipPath(path.posix.normalize(`${opfDir}/${cleanHref}`));
}

export function parseEpubBuffer(buf: Buffer): EpubParseResult {
  const entries = parseZipEntries(buf);

  // 1. 定位 OPF 路径
  let opfPath = "";
  const containerEntry = getEntryCaseInsensitive(entries, "META-INF/container.xml");
  if (containerEntry) {
    const containerXml = readZipEntryBuffer(buf, containerEntry).toString("utf8");
    const m = /full-path\s*=\s*(?:"([^"]+)"|'([^']+)')/i.exec(containerXml);
    if (m) opfPath = normalizeZipPath(m[1] || m[2] || "");
  }
  if (!opfPath) {
    for (const key of entries.keys()) {
      if (key.toLowerCase().endsWith(".opf")) {
        opfPath = key;
        break;
      }
    }
  }
  if (!opfPath) {
    throw new Error("EPUB 解析失败：未找到 content.opf 清单文件");
  }

  const opfEntry = getEntryCaseInsensitive(entries, opfPath);
  if (!opfEntry) {
    throw new Error(`EPUB 解析失败：container.xml 指向的 OPF 不存在（${opfPath}）`);
  }
  const opfXml = readZipEntryBuffer(buf, opfEntry).toString("utf8");
  const opfDir = path.posix.dirname(opfPath);

  // 2. 提取书名
  let title = "";
  const titleMatch = /<dc:title\b[^>]*>([\s\S]*?)<\/dc:title>/i.exec(opfXml);
  if (titleMatch) {
    title = decodeHtmlEntities(titleMatch[1].replace(/<[^>]+>/g, "")).trim();
  }

  // 3. 解析 manifest 与 spine
  const manifest = new Map<string, { href: string; mediaType: string; properties: string }>();
  const itemRe = /<item\b[^>]*>/gi;
  let itemMatch: RegExpExecArray | null;
  while ((itemMatch = itemRe.exec(opfXml)) !== null) {
    const attrs = parseXmlAttrs(itemMatch[0]);
    if (attrs.id && attrs.href) {
      manifest.set(attrs.id, {
        href: attrs.href,
        mediaType: (attrs["media-type"] || "").toLowerCase(),
        properties: (attrs.properties || "").toLowerCase(),
      });
    }
  }

  const spineItems: Array<{ idref: string; href: string; isNav: boolean; isNonLinear: boolean }> = [];
  const itemrefRe = /<itemref\b[^>]*>/gi;
  let refMatch: RegExpExecArray | null;
  while ((refMatch = itemrefRe.exec(opfXml)) !== null) {
    const attrs = parseXmlAttrs(refMatch[0]);
    const idref = attrs.idref;
    if (!idref) continue;
    const man = manifest.get(idref);
    if (!man) continue;
    spineItems.push({
      idref,
      href: resolveOpfHref(opfDir, man.href),
      isNav: man.properties.includes("nav") || /^(nav|toc|cover)$/i.test(idref),
      isNonLinear: (attrs.linear || "").toLowerCase() === "no",
    });
  }

  let orderedHrefs: string[];
  if (spineItems.length > 0) {
    const mainItems = spineItems.filter((it) => !it.isNav && !it.isNonLinear);
    const chosen = mainItems.length > 0 ? mainItems : spineItems;
    orderedHrefs = chosen.map((it) => it.href);
  } else {
    orderedHrefs = [...entries.keys()]
      .filter((k) => /\.(xhtml|html|htm)$/i.test(k))
      .sort((a, b) => a.localeCompare(b));
  }

  // 4. 逐章提取纯文本
  const sections: string[] = [];
  for (const href of orderedHrefs) {
    const entry = getEntryCaseInsensitive(entries, href);
    if (!entry) continue;
    const xhtml = readZipEntryBuffer(buf, entry).toString("utf8");
    const plain = xhtmlToPlainText(xhtml);
    if (plain.trim()) {
      sections.push(plain);
    }
  }

  if (sections.length === 0) {
    throw new Error("EPUB 解析失败：spine 中未提取到有效正文内容");
  }

  return {
    title,
    text: sections.join("\n\n") + "\n",
    spineCount: sections.length,
  };
}
