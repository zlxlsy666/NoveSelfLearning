#!/usr/bin/env node
/**
 * 技法库健康度审计器（Node 24 原生 TypeScript，0 Token）：
 * 1. 计算卡片间 2-gram Jaccard 相似度，揪出高度重叠的重复卡（>0.55）
 * 2. 扫描 runs/ 下全部 reads*.txt，统计每张卡真实命中率并标记长期 0 命中死卡
 *
 * 用法: node scripts/audit-skill-pool.ts [--pool 技法库] [--runs runs]
 */
import fs from "node:fs";
import path from "node:path";

export interface CardAuditItem {
  rel_path: string;
  folder: string;
  lines: number;
  chars: number;
  hits: number;
  status: "active" | "dead_card" | "untested";
}

export interface DuplicatePair {
  card_a: string;
  card_b: string;
  desc_similarity: number;
  rules_similarity: number;
  max_similarity: number;
}

export interface SkillPoolAuditReport {
  generated_at: string;
  total_cards: number;
  total_read_traces: number;
  cards: CardAuditItem[];
  duplicate_warnings: DuplicatePair[];
  dead_cards: string[];
}

function charBigrams(text: string): Set<string> {
  const norm = text.replace(/[\s　“”"‘’'《》「」【】（）()、，。！？!?,.:：;；\-—…]/g, "").toLowerCase();
  const set = new Set<string>();
  for (let i = 0; i < norm.length - 1; i += 1) {
    set.add(norm.slice(i, i + 2));
  }
  return set;
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  for (const x of a) {
    if (b.has(x)) inter += 1;
  }
  return Number((inter / (a.size + b.size - inter)).toFixed(3));
}

function parseCardParts(raw: string): { desc: string; rules: string } {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/.exec(raw.trim());
  if (!m) return { desc: "", rules: raw };
  const d = /^description:\s*(.+)$/m.exec(m[1]);
  return {
    desc: d ? d[1].trim() : "",
    rules: m[2].replace(/^##\s+Rules\s*\r?\n?/m, "").trim(),
  };
}

function collectReadTraceFiles(runsDir: string): string[] {
  if (!fs.existsSync(runsDir)) return [];
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(full);
      } else if (ent.isFile() && /^reads.*\.txt$/i.test(ent.name)) {
        out.push(full);
      }
    }
  };
  walk(runsDir);
  return out;
}

export function auditSkillPool(
  rootDir = process.cwd(),
  { poolRel = "技法库", runsRel = "runs", dupThreshold = 0.55 } = {}
): SkillPoolAuditReport {
  const poolDir = path.resolve(rootDir, poolRel);
  const runsDir = path.resolve(rootDir, runsRel);

  const loaded: Array<{
    rel_path: string;
    folder: string;
    lines: number;
    chars: number;
    descSet: Set<string>;
    rulesSet: Set<string>;
  }> = [];

  for (const folder of ["00_general_rules", "01_craft_elements", "02_genre_specifics"]) {
    const dir = path.join(poolDir, folder);
    if (!fs.existsSync(dir)) continue;
    for (const f of fs.readdirSync(dir).filter((x) => x.endsWith(".md")).sort()) {
      const full = path.join(dir, f);
      const raw = fs.readFileSync(full, "utf8");
      const { desc, rules } = parseCardParts(raw);
      loaded.push({
        rel_path: `${folder}/${f}`,
        folder,
        lines: raw.split(/\r?\n/).length,
        chars: raw.length,
        descSet: charBigrams(desc),
        rulesSet: charBigrams(rules),
      });
    }
  }

  const traceFiles = collectReadTraceFiles(runsDir);
  const hitMap = new Map<string, number>();
  for (const c of loaded) hitMap.set(c.rel_path, 0);

  for (const tf of traceFiles) {
    const content = fs.readFileSync(tf, "utf8");
    const readSection = content.split("CARDS_READ:")[1] || content;
    for (const c of loaded) {
      if (readSection.includes(c.rel_path)) {
        hitMap.set(c.rel_path, (hitMap.get(c.rel_path) || 0) + 1);
      }
    }
  }

  const duplicate_warnings: DuplicatePair[] = [];
  for (let i = 0; i < loaded.length; i += 1) {
    for (let j = i + 1; j < loaded.length; j += 1) {
      const a = loaded[i];
      const b = loaded[j];
      const dSim = jaccard(a.descSet, b.descSet);
      const rSim = jaccard(a.rulesSet, b.rulesSet);
      const maxSim = Math.max(dSim, rSim);
      if (maxSim >= dupThreshold) {
        duplicate_warnings.push({
          card_a: a.rel_path,
          card_b: b.rel_path,
          desc_similarity: dSim,
          rules_similarity: rSim,
          max_similarity: maxSim,
        });
      }
    }
  }

  const cards: CardAuditItem[] = loaded.map((c) => {
    const hits = hitMap.get(c.rel_path) || 0;
    let status: CardAuditItem["status"] = "active";
    if (hits === 0) {
      status = traceFiles.length >= 5 ? "dead_card" : "untested";
    }
    return {
      rel_path: c.rel_path,
      folder: c.folder,
      lines: c.lines,
      chars: c.chars,
      hits,
      status,
    };
  });

  return {
    generated_at: new Date().toISOString(),
    total_cards: cards.length,
    total_read_traces: traceFiles.length,
    cards,
    duplicate_warnings,
    dead_cards: cards.filter((c) => c.status === "dead_card").map((c) => c.rel_path),
  };
}

if (import.meta.url === `file:///${process.argv[1].replace(/\\/g, "/")}` || process.argv[1]?.endsWith("audit-skill-pool.ts")) {
  const args = process.argv.slice(2);
  if (args.includes("--help") || args.includes("-h")) {
    process.stdout.write("用法: node scripts/audit-skill-pool.ts [--pool 技法库] [--runs runs]\n");
    process.exit(0);
  }
  const getArg = (f: string) => {
    const i = args.indexOf(f);
    return i !== -1 && i + 1 < args.length ? args[i + 1] : null;
  };
  const rep = auditSkillPool(process.cwd(), {
    poolRel: getArg("--pool") || "技法库",
    runsRel: getArg("--runs") || "runs",
  });
  process.stdout.write(JSON.stringify(rep, null, 2) + "\n");
}
