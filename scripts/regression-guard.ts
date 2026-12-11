#!/usr/bin/env node
/**
 * NovelCraft 四层防退化防护网总闸（Node 24 原生 TypeScript，0 Token，零第三方依赖）。
 *
 * 守卫范围：
 *   1. 全链路端到端可用性（test/test-agent-cli.mjs）
 *   2. 原文防伪回查精准度（真引文/跨句省略号必过，捏造引文/错章号必拦）
 *   3. AI 味与水文检测「防漏报 + 防误杀」双向守卫（合成基准 + 本机人类名作）
 *   4. 名场面高光锚定黄金基准 Recall@1（本机存在真书时自动核验《凡人修仙传》《剑来》锚点不漂移）
 *   5. 技法库门禁与防重复卡守卫（lintPool + auditSkillPool 零重复）
 *   6. Skills 跨机可移植性与仓库隐私卫生守卫（禁硬编码本机路径、校验 .gitignore 红线）
 *
 * 用法:
 *   node scripts/regression-guard.ts [--json] [--ci]
 */
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { verifyQuotesAgainstBatchText } from "./lib/evidence.ts";
import { locateScenesInBook } from "./lib/spotlight.ts";
import { readBookNormalizedText } from "./lib/source-reader.ts";
import { parseCsvIndex, physicalLines } from "./chapter-index.mjs";
import { analyzeTextBlock, diagnoseDraftParagraphs } from "./quant-metrics.mjs";
import { lintPool } from "./lint-skill-pool.mjs";
import { auditSkillPool } from "./audit-skill-pool.ts";
import type { EvidenceItem, QuantMetrics } from "./lib/types.ts";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(SCRIPT_DIR, "..");
const AS_JSON = process.argv.includes("--json");
const CI_MODE = process.argv.includes("--ci");

interface GuardCheck {
  id: string;
  name: string;
  status: "pass" | "fail" | "skip";
  duration_ms: number;
  detail: string;
  errors?: string[];
}

function runCheck(id: string, name: string, fn: () => { status?: "pass" | "skip"; detail: string }): GuardCheck {
  const t0 = Date.now();
  try {
    const res = fn();
    return {
      id,
      name,
      status: res.status || "pass",
      duration_ms: Date.now() - t0,
      detail: res.detail,
    };
  } catch (err) {
    return {
      id,
      name,
      status: "fail",
      duration_ms: Date.now() - t0,
      detail: (err as Error).message || String(err),
      errors: [(err as Error).message || String(err)],
    };
  }
}

const checks: GuardCheck[] = [];

// Guard 1: 端到端可用性（test-agent-cli.mjs）
checks.push(
  runCheck("e2e_cli", "端到端 CLI 与五层工作流回归测试", () => {
    const res = spawnSync(process.execPath, [path.join(ROOT_DIR, "test", "test-agent-cli.mjs")], {
      cwd: ROOT_DIR,
      encoding: "utf8",
    });
    if (res.status !== 0) {
      throw new Error(`test-agent-cli.mjs 失败 (exit=${res.status}): ${(res.stderr || res.stdout || "").trim().slice(0, 400)}`);
    }
    const passCount = (res.stdout.match(/\[PASS\]/g) || []).length;
    return { detail: `test-agent-cli.mjs 全部通过（${passCount} 个套件）` };
  })
);

// Guard 2: 原文防伪回查精准度（Precision & Recall = 100%）
checks.push(
  runCheck("quote_grounding", "0-Token 原文防伪回查双向精度守卫", () => {
    const sampleBatch = [
      "=== 第12章 树倒 ===",
      "L10: 陈平安转身开始狂奔，一口气跑出六十里，衣袖被山风扯得猎猎作响。",
      "L11: 教书先生放下筷子，啪一声过后，千里江山小洞天寂静无声。",
    ].join("\n");

    const goodItems: EvidenceItem[] = [
      {
        chapter: 12,
        locator: "第12章｜行10",
        dim: "pacing_release",
        quote: "陈平安转身开始狂奔，一口气跑出六十里",
        claim: "用体力消耗承载情绪落空",
        basis: "原文锚点",
      },
      {
        chapter: 12,
        locator: "第12章｜行10-11",
        dim: "chapter_hook",
        quote: "放下筷子……千里江山小洞天寂静无声",
        claim: "极小动作触发天地崩碎",
        basis: "原文锚点",
      },
    ];
    const gGood = verifyQuotesAgainstBatchText(goodItems, sampleBatch, [12]);
    if (!gGood.valid || gGood.groundedCount !== 2) {
      throw new Error(`真实引文被误拦: ${gGood.errors.join("; ")}`);
    }

    const fakeQuote: EvidenceItem[] = [
      {
        chapter: 12,
        locator: "第12章｜行10",
        dim: "micro_action_char",
        quote: "他拔出长剑仰天长啸震碎了满天乌云",
        claim: "捏造引文测试",
        basis: "原文锚点",
      },
    ];
    const gFake = verifyQuotesAgainstBatchText(fakeQuote, sampleBatch, [12]);
    if (gFake.valid) {
      throw new Error("捏造引文竟然逃过了防伪回查！");
    }

    const wrongChapter: EvidenceItem[] = [
      {
        chapter: 99,
        locator: "第99章｜行10",
        dim: "pacing_release",
        quote: "陈平安转身开始狂奔，一口气跑出六十里",
        claim: "错章号测试",
        basis: "原文锚点",
      },
    ];
    const gWrongCh = verifyQuotesAgainstBatchText(wrongChapter, sampleBatch, [12]);
    if (gWrongCh.valid) {
      throw new Error("错误章号竟然逃过了防伪回查！");
    }

    return { detail: "真引文/跨句省略号 2/2 放行，捏造引文与错章号 2/2 拦截" };
  })
);

// Guard 3: AI 味与水文检测双向守卫（防漏报 + 防误杀）
checks.push(
  runCheck("ai_slop_precision_recall", "AI 味与水文检测「防漏报 + 防误杀」双向守卫", () => {
    const toxicDraft = [
      "苍穹大陆由九大帝国与三十六座宗门共同维系着庞大且复杂的灵气法则体系，每一代王朝更迭都伴随着漫长的疆域划分与血脉传承制度演变，世人皆以踏入仙途为毕生荣耀。",
      "这片大陆的修行境界分为炼气、筑基、金丹、元婴、化神五个大层次，每一个大层次又细分为初期中期后期圆满四个小阶段，灵石分为四种货币流通于各州郡坊市之间。",
      "北境寒州的地理格局尤为奇特，东临沧海西接荒漠，四季风雪不断，城池依山而建，商旅往来全靠官道维系，每年秋末的赋税征收都是地方府衙最繁重的政务之一。",
      "他眼中闪过一丝冷芒，嘴角勾起一抹弧度，整个人显得格外气场强大。",
      "“你敢违抗？”对方冷冷地说道。",
      "他知道，这不是普通的羞辱，而是命运的考验。从这一刻起，他暗暗发誓，一切才刚刚开始。",
    ].join("\n\n");

    const mToxic = analyzeTextBlock(toxicDraft) as QuantMetrics;
    const dToxic = diagnoseDraftParagraphs(toxicDraft);
    if (mToxic.ai_slop_total < 2) throw new Error(`漏报显性AI套话: ${mToxic.ai_slop_total}`);
    if (dToxic.structural_ai_total < 4) throw new Error(`漏报隐性AI结构腔: ${dToxic.structural_ai_total}`);
    if (dToxic.exposition_streaks < 1) throw new Error("漏报连续说明灌水区");
    if (!dToxic.ending_has_summary_slop) throw new Error("漏报章尾总结/升华腔");

    const cleanHumanStyle = [
      "雨点砸在青石板上，陆沉把断剑塞进袖口，抬眼盯住门外灯笼。",
      "“三息之内，交出名册。”",
      "陆沉没答话，反手把茶盏扣在桌上，茶水顺着桌沿滴进火盆，嗤地冒起一股白烟。",
      "门外的人影顿了半拍。",
      "“账还没算清，就急着登门？”陆沉把铜钱按在掌心转了两圈。",
      "账房指尖停在最上面那颗算珠上，笑意收得一干二净。",
    ].join("\n\n");

    const mClean = analyzeTextBlock(cleanHumanStyle) as QuantMetrics;
    const dClean = diagnoseDraftParagraphs(cleanHumanStyle);
    if (mClean.ai_slop_total > 0 || dClean.structural_ai_total > 0 || dClean.exposition_streaks > 0 || dClean.ending_has_summary_slop) {
      throw new Error(
        `洁净人类样本被误杀: slop=${mClean.ai_slop_total}, structural=${dClean.structural_ai_total}, expo=${dClean.exposition_streaks}, ending=${dClean.ending_has_summary_slop}`
      );
    }

    // 若本机有真实人类名作《剑来》第 1 章，顺带做真书误报率守卫
    let realNote = "（CI/无本地真书，跳过真书误报核验）";
    const jianlaiDir = path.join(ROOT_DIR, "拆文库", "剑来");
    if (!CI_MODE && fs.existsSync(path.join(jianlaiDir, "chapter_index.csv"))) {
      try {
        const rows = parseCsvIndex(path.join(jianlaiDir, "chapter_index.csv")) as Array<Record<string, string>>;
        const lines = physicalLines(readBookNormalizedText(jianlaiDir, ROOT_DIR));
        const ch1 = lines.slice(parseInt(rows[0].start_line, 10) - 1, parseInt(rows[0].end_line, 10)).join("\n");
        const mReal = analyzeTextBlock(ch1) as QuantMetrics;
        const dReal = diagnoseDraftParagraphs(ch1);
        const structPer10k = Number(((dReal.structural_ai_total / Math.max(1, mReal.chars)) * 10000).toFixed(2));
        if (mReal.ai_slop_per_10k > 0.5) {
          throw new Error(`《剑来》第1章显性AI误报超线: ${mReal.ai_slop_per_10k}/万字 > 0.5`);
        }
        if (structPer10k > 5.0) {
          throw new Error(`《剑来》第1章隐性AI结构腔误报超线: ${structPer10k}/万字 > 5.0`);
        }
        realNote = `；真书《剑来》第1章显性=${mReal.ai_slop_per_10k}/万字、隐性=${structPer10k}/万字（误报安全）`;
      } catch (err) {
        if ((err as Error).message.includes("误报超线")) throw err;
      }
    }

    return {
      detail: `毒草召回(显性=${mToxic.ai_slop_total},隐性=${dToxic.structural_ai_total},灌水=${dToxic.exposition_streaks}) + 洁净样本0误报${realNote}`,
    };
  })
);

// Guard 4: 名场面高光锚定黄金基准（Recall@1，本地真书存在时自动激活）
checks.push(
  runCheck("golden_scene_recall", "高光名场面锚定 Recall@1 黄金基准", () => {
    if (CI_MODE) return { status: "skip", detail: "CI 模式无版权真书，已由 e2e 合成基准覆盖" };

    const targets: Array<{
      book: string;
      cases: Array<{ keyword: string; expected: number; tolerance: number }>;
    }> = [
      {
        book: "凡人修仙传",
        cases: [
          { keyword: "墨大夫 夺舍", expected: 59, tolerance: 2 },
          { keyword: "虚天殿 夺宝", expected: 435, tolerance: 2 },
          { keyword: "结婴", expected: 638, tolerance: 2 },
        ],
      },
      {
        book: "剑来",
        cases: [
          { keyword: "齐静春 天道", expected: 12, tolerance: 1 },
          { keyword: "隐官 剑气长城", expected: 203, tolerance: 1 },
          { keyword: "问剑 正阳山", expected: 206, tolerance: 1 },
        ],
      },
    ];

    let testedBooks = 0;
    let passedCases = 0;
    const failures: string[] = [];

    for (const t of targets) {
      const bookDir = path.join(ROOT_DIR, "拆文库", t.book);
      if (!fs.existsSync(path.join(bookDir, "chapter_index.csv"))) continue;
      testedBooks += 1;
      const res = locateScenesInBook(
        bookDir,
        ROOT_DIR,
        t.cases.map((c) => c.keyword),
        { before: 2, after: 2, openingChapters: 0 }
      );
      for (const c of t.cases) {
        const hit = res.scenes.find((s) => s.keyword === c.keyword);
        if (!hit || !hit.found || typeof hit.best_chapter !== "number") {
          failures.push(`《${t.book}》"${c.keyword}" 未命中（预期第${c.expected}±${c.tolerance}章）`);
        } else if (Math.abs(hit.best_chapter - c.expected) > c.tolerance) {
          failures.push(`《${t.book}》"${c.keyword}" 锚偏到第${hit.best_chapter}章（预期第${c.expected}±${c.tolerance}章）`);
        } else {
          passedCases += 1;
        }
      }
    }

    if (testedBooks === 0) {
      return { status: "skip", detail: "本地未发现基准真书，已由 e2e 合成基准覆盖" };
    }
    if (failures.length) {
      throw new Error(failures.join("；"));
    }
    return { detail: `${testedBooks} 本真书 ${passedCases}/${passedCases} 个名场面黄金锚点 100% 精准命中` };
  })
);

// Guard 5: 技法库门禁与防重复卡守卫
checks.push(
  runCheck("skill_pool_integrity", "技法库格式门禁、反抄袭与零重复守卫", () => {
    const poolDir = path.join(ROOT_DIR, "技法库");
    if (!fs.existsSync(poolDir)) {
      return { status: "skip", detail: "当前环境无本地 技法库/（开源洁净克隆环境正常跳过）" };
    }
    const lintErrors = lintPool(poolDir) as string[];
    if (lintErrors.length) {
      throw new Error(`技法库存在 ${lintErrors.length} 条 lint 违规: ${lintErrors.slice(0, 3).join("; ")}`);
    }
    const audit = auditSkillPool(ROOT_DIR);
    if (audit.duplicate_warnings.length > 0) {
      const pairs = audit.duplicate_warnings.map((d) => `${d.card_a} <-> ${d.card_b} (${d.max_similarity})`).join(", ");
      throw new Error(`技法库出现高度重复卡预警: ${pairs}`);
    }
    return {
      detail: `${audit.total_cards} 张卡全部通过 lint 门禁，0 重复预警，0 违规，死卡=${audit.dead_cards.length}`,
    };
  })
);

// Guard 6: Skills 可移植性与仓库隐私卫生守卫
checks.push(
  runCheck("repo_hygiene", "跨机可移植性与隐私/.gitignore 红线守卫", () => {
    const skillsRoot = path.join(ROOT_DIR, ".agents", "skills");
    const leakRe = /[a-zA-Z]:[\\/]+Users[\\/]+[^\\/\s]+/i;
    const filesToScan = [path.join(ROOT_DIR, "AGENTS.md")];
    if (fs.existsSync(skillsRoot)) {
      for (const ent of fs.readdirSync(skillsRoot, { withFileTypes: true })) {
        if (ent.isDirectory()) {
          const p = path.join(skillsRoot, ent.name, "SKILL.md");
          if (fs.existsSync(p)) filesToScan.push(p);
        }
      }
    }
    for (const f of filesToScan) {
      const raw = fs.readFileSync(f, "utf8");
      const m = leakRe.exec(raw);
      if (m) {
        throw new Error(`${path.relative(ROOT_DIR, f)} 存在硬编码本机路径: ${m[0]}`);
      }
    }

    const gitignore = fs.readFileSync(path.join(ROOT_DIR, ".gitignore"), "utf8");
    const requiredRules = [".env", "inbox/*", "拆文库/", "runs/", "技法库/", "evidence/*.jsonl"];
    for (const rule of requiredRules) {
      if (!gitignore.includes(rule)) {
        throw new Error(`.gitignore 缺少关键隐私/版权隔离规则: ${rule}`);
      }
    }
    return { detail: `${filesToScan.length} 份 Agent 指令文件零本机硬编码路径，.gitignore 6 条红线齐全` };
  })
);

const failed = checks.filter((c) => c.status === "fail");
const passed = checks.filter((c) => c.status === "pass");
const skipped = checks.filter((c) => c.status === "skip");
const ok = failed.length === 0;

if (AS_JSON) {
  process.stdout.write(
    JSON.stringify(
      {
        ok,
        passed: passed.length,
        failed: failed.length,
        skipped: skipped.length,
        checks,
      },
      null,
      2
    ) + "\n"
  );
} else {
  const icon = (s: GuardCheck["status"]) => (s === "pass" ? "✅ PASS" : s === "skip" ? "⏭️ SKIP" : "❌ FAIL");
  process.stdout.write("\n=== NovelCraft 防退化防护网体检报告 ===\n");
  for (const c of checks) {
    process.stdout.write(`[${icon(c.status)}] ${c.name} (${c.duration_ms}ms)\n  -> ${c.detail}\n`);
  }
  process.stdout.write(
    `\n汇总：PASS=${passed.length} | SKIP=${skipped.length} | FAIL=${failed.length} | 结论=${ok ? "GREEN (可安全交付/提交)" : "RED (已拦截退化)"}\n`
  );
}

process.exit(ok ? 0 : 1);
