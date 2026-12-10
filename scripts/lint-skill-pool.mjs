#!/usr/bin/env node
/**
 * 技能卡格式检查器（零第三方依赖，与 skill-self-training/scripts/lint.py 规则 100% 等价）。
 * 用法: node scripts/lint-skill-pool.mjs <skill_pool_dir>
 */
import fs from "node:fs";
import path from "node:path";

const FOLDERS = ["00_general_rules", "01_craft_elements", "02_genre_specifics"];
const MAX_LINES = 50;
const MAX_BODY = 4800;
const MAX_DESC = 800;
const HEADING = "## Rules";

const FORBIDDEN = [
  [
    /\b(ep|episode|chapter|case|pr)\s*\.?\s*#?\d+\b/i,
    "no item numbers -- a rule for one instance is not a rule",
  ],
  [
    /第\s*[0-9一二三四五六七八九十百]+\s*[集章回节话场幕]/,
    "禁止出现集号/章号 —— 只适用于某一次的规则不是规则",
  ],
  [
    /\b(the )?(AI|model|agent)('s)? (mistake|error|draft|tendency)|\b(the )?human('s)? (version|standard|draft)/i,
    "no 'the AI did X, the human did Y'",
  ],
  [
    /模型(写|做|生成)得?(不够|不好|太)|人类(写|做)得?(更好|更)/,
    "禁止写「模型做得差/人类做得好」——写下一次该怎么做",
  ],
  [
    /《[^》\n]{1,40}》/,
    "禁止在技法卡中出现具体书名《...》 —— 卡片必须是脱敏的抽象写作原则",
  ],
  [
    /[“「][^”」\n]{16,}[”」]/,
    "禁止在技法卡中摘抄超过 15 字的原句 —— 只提炼抽象手艺，不搬运原文",
  ],
];

function parseEntry(text) {
  const lines = text.split(/\r?\n/);
  if (!lines.length || lines[0].trim() !== "---") {
    throw new Error("must start with `---` frontmatter");
  }
  const endIdx = lines.slice(1).findIndex((l) => l.trim() === "---");
  if (endIdx === -1) {
    throw new Error("frontmatter never closed with `---`");
  }
  const closeLine = endIdx + 1;
  const fields = {};
  for (let i = 1; i < closeLine; i += 1) {
    const line = lines[i];
    if (!line.trim()) continue;
    const colon = line.indexOf(":");
    if (colon === -1) {
      throw new Error(`frontmatter line ${i + 1} is not \`key: value\``);
    }
    const key = line.slice(0, colon).trim();
    const val = line.slice(colon + 1).trim();
    fields[key] = val;
  }
  return { fields, body: lines.slice(closeLine + 1).join("\n"), lineCount: lines.length };
}

export function lintEntry(filePath) {
  const problems = [];
  const text = fs.readFileSync(filePath, "utf8");
  const lines = text.split(/\r?\n/);
  if (lines.length > MAX_LINES) {
    problems.push(`${lines.length} lines > ${MAX_LINES}`);
  }
  let parsed;
  try {
    parsed = parseEntry(text);
  } catch (err) {
    problems.push(err.message);
    return problems.map((p) => `${path.basename(path.dirname(filePath))}/${path.basename(filePath)}: ${p}`);
  }
  const { fields, body } = parsed;
  const desc = fields.description || "";
  if (!desc) {
    problems.push("missing `description`");
  } else if (desc.length > MAX_DESC) {
    problems.push(`description ${desc.length} > ${MAX_DESC}`);
  }
  const extra = Object.keys(fields).filter((k) => k !== "description").sort();
  if (extra.length) {
    problems.push(`only \`description\` allowed, found ${JSON.stringify(extra)}`);
  }
  if (body.length > MAX_BODY) {
    problems.push(`body ${body.length} > ${MAX_BODY} -- compress or split`);
  }
  const headings = body.match(/^##\s+.*$/gm) || [];
  if (headings.length !== 1 || headings[0] !== HEADING) {
    problems.push(`body must contain exactly one \`${HEADING}\``);
  }
  for (const [pat, msg] of FORBIDDEN) {
    if (pat.test(text)) {
      problems.push(msg);
    }
  }
  const dirName = path.basename(path.dirname(filePath));
  const fileName = path.basename(filePath);
  return problems.map((p) => `${dirName}/${fileName}: ${p}`);
}

export function lintPool(poolDir) {
  const problems = [];
  for (const folder of FOLDERS) {
    const p = path.join(poolDir, folder);
    if (!fs.existsSync(p) || !fs.statSync(p).isDirectory()) {
      problems.push(`${folder}/: required folder missing`);
    }
  }
  const entries = fs.readdirSync(poolDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const child of entries) {
    if (child.name === ".git") continue;
    if (child.isFile() && !child.name.startsWith(".")) {
      problems.push(`${child.name}: nothing in the pool root`);
    } else if (child.isDirectory() && !FOLDERS.includes(child.name)) {
      problems.push(`${child.name}/: not one of ${JSON.stringify(FOLDERS)}`);
    } else if (child.isDirectory()) {
      const subDir = path.join(poolDir, child.name);
      for (const nested of fs.readdirSync(subDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        if (nested.isDirectory()) {
          problems.push(`${child.name}/${nested.name}/: no nesting`);
        } else if (path.extname(nested.name) !== ".md") {
          problems.push(`${child.name}/${nested.name}: only .md`);
        } else {
          problems.push(...lintEntry(path.join(subDir, nested.name)));
        }
      }
    }
  }
  return problems;
}

function main() {
  const args = process.argv.slice(2);
  if (args.length !== 1) {
    process.stderr.write("usage: node scripts/lint-skill-pool.mjs <skill_pool_dir>\n");
    process.exit(2);
  }
  const poolDir = path.resolve(args[0]);
  if (!fs.existsSync(poolDir) || !fs.statSync(poolDir).isDirectory()) {
    process.stderr.write(`LINT_ERROR: no such pool: ${poolDir}\n`);
    process.exit(2);
  }
  const bad = lintPool(poolDir);
  if (bad.length) {
    process.stdout.write(bad.map((p) => `- ${p}`).join("\n") + "\n");
    process.exit(1);
  }
  let count = 0;
  for (const folder of FOLDERS) {
    const p = path.join(poolDir, folder);
    if (fs.existsSync(p)) {
      count += fs.readdirSync(p).filter((f) => f.endsWith(".md")).length;
    }
  }
  process.stdout.write(`OK ${count} entries\n`);
  process.exit(0);
}

if (import.meta.url === `file:///${process.argv[1].replace(/\\/g, "/")}` || process.argv[1]?.endsWith("lint-skill-pool.mjs")) {
  main();
}
