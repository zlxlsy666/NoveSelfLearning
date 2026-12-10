import fs from "node:fs";
import path from "node:path";
import { parseCsvIndex, physicalLines } from "../chapter-index.mjs";
import { LlmClient } from "./llm-client.ts";
import { readBookNormalizedText, resolveBookSourcePath } from "./source-reader.ts";
import type { BookClassification, QuantReport, StoryChannel } from "./types.ts";

export const CANONICAL_GENRES = [
  "都市重生商战",
  "都市日常神豪",
  "都市脑洞系统",
  "都市高武异能",
  "传统玄幻仙侠",
  "玄幻脑洞反套路",
  "历史架空权谋",
  "末世规则科幻",
  "悬疑灵异推理",
  "西幻游戏同人",
  "现言脑洞快穿",
  "豪门虐恋追妻",
  "古言宅斗重生",
  "年代种田经商",
  "青春甜宠文娱",
  "通用叙事",
] as const;

const GENRE_RULES: Array<{
  genre: (typeof CANONICAL_GENRES)[number];
  channel: StoryChannel;
  keywords: RegExp;
  focus: string[];
}> = [
  {
    genre: "都市重生商战",
    channel: "男频",
    keywords: /重生|回到.*年|200\d|199\d|创业|公司|代理|商机|老板|高考|录取通知书/,
    focus: ["时代锚点与阅历反差", "对白推拉与位势反转", "群像铺垫与事业暗线"],
  },
  {
    genre: "都市日常神豪",
    channel: "男频",
    keywords: /神豪|返现|消费|豪车|别墅|千万|亿万|打赏|相亲|前女友/,
    focus: ["消费爽点铺放比", "围观震惊反应链", "身份落差反转"],
  },
  {
    genre: "都市脑洞系统",
    channel: "男频",
    keywords: /系统|叮|面板|属性|新手礼包|任务奖励|宿主|绑定/,
    focus: ["系统亮牌时机", "短周期正反馈循环", "章末钩子密度"],
  },
  {
    genre: "都市高武异能",
    channel: "男频",
    keywords: /异能|武者|灵气复苏|觉醒|气血|战力|凶兽|武馆/,
    focus: ["战力刻度与越阶铺垫", "冲突节奏压放", "打斗动作切分"],
  },
  {
    genre: "传统玄幻仙侠",
    channel: "男频",
    keywords: /灵气|宗门|修仙|筑基|金丹|丹药|功法|剑修|圣地|长老/,
    focus: ["世界观碎片化投放", "境界压制与越境反杀", "长线伏笔埋设"],
  },
  {
    genre: "玄幻脑洞反套路",
    channel: "男频",
    keywords: /退婚|大师兄|长生|苟|模拟器|师尊|签到|反派/,
    focus: ["反套路预期违背", "信息差碾压", "幽默自嘲口吻"],
  },
  {
    genre: "历史架空权谋",
    channel: "男频",
    keywords: /朝堂|陛下|丞相|皇子|世家|科举|兵权|大将军|天下/,
    focus: ["多方博弈信息差", "台词潜台词与机锋", "长线局势铺陈"],
  },
  {
    genre: "末世规则科幻",
    channel: "男频",
    keywords: /末世|丧尸|规则怪谈|诡异|避难所|星际|机甲|飞船|基因/,
    focus: ["规则压迫感建立", "危机破局与稀缺资源", "POV限制与悬念"],
  },
  {
    genre: "悬疑灵异推理",
    channel: "双通道",
    keywords: /凶手|线索|尸体|推理|诡异|凶宅|案发|侦探|失踪/,
    focus: ["线索误导与反转", "悬疑信息释放节奏", "章节悬念断尾"],
  },
  {
    genre: "古言宅斗重生",
    channel: "女频",
    keywords: /嫡女|庶妹|侯府|王爷|和离|前世|嫁妆|祖母|太后|贵妃/,
    focus: ["语言交锋与暗讽", "护短打脸反应链", "情感与利益双线咬合"],
  },
  {
    genre: "现言脑洞快穿",
    channel: "女频",
    keywords: /快穿|读心术|炮灰|穿书|攻略|男主|虐文|反派大佬/,
    focus: ["人设反差破局", "情感拉扯节奏", "短平快爽点兑现"],
  },
  {
    genre: "豪门虐恋追妻",
    channel: "女频",
    keywords: /总裁|离婚|白月光|替身|契约|订婚|财团|冷漠/,
    focus: ["情绪压抑与爆发配比", "微动作情感暗示", "误会与反转卡点"],
  },
  {
    genre: "年代种田经商",
    channel: "双通道",
    keywords: /七零|八零|下乡|知青|供销社|大队|工分|极品亲戚|发家/,
    focus: ["年代烟火气细节", "极品摩擦与反杀", "致富日常节奏"],
  },
  {
    genre: "青春甜宠文娱",
    channel: "双通道",
    keywords: /顶流|综艺|选秀|影帝|练习生|热搜|校草|学神|暗恋/,
    focus: ["弹幕/路人反应放大", "CP互动甜感微动作", "事业名场面衔接"],
  },
];

export function heuristicClassifyBook(
  bookName: string,
  sampleText: string,
  metrics: QuantReport,
  sourceHash: string
): BookClassification {
  const haystack = `${bookName}\n${sampleText.slice(0, 8000)}`;
  let best = {
    genre: "通用叙事" as string,
    channel: "双通道" as StoryChannel,
    score: 0,
    focus: ["叙事节奏控制", "对白信息推进", "章末钩子设计"],
  };

  for (const rule of GENRE_RULES) {
    const matches = haystack.match(new RegExp(rule.keywords.source, "g")) || [];
    if (matches.length > best.score) {
      best = {
        genre: rule.genre,
        channel: rule.channel,
        score: matches.length,
        focus: rule.focus,
      };
    }
  }

  const totalChapters = metrics.chapters.length || 1;
  // 默认优先使用高光窗口精拆（spotlight），避免千章长篇盲拆全本烧爆 Token；仅 <=25 章短篇直接 full
  let recommendedMode: BookClassification["recommended_mode"] = "spotlight";
  if (totalChapters <= 25) {
    recommendedMode = "full";
  }

  return {
    book: bookName,
    source_sha256: sourceHash,
    classified_by: "heuristic",
    primary_genre: best.genre,
    sub_tags: best.score > 0 ? [best.genre] : ["待LLM精分"],
    channel: best.channel,
    recommended_mode: recommendedMode,
    craft_focus: best.focus,
    target_scope: `${best.genre}专属 + 跨流派基础叙事`,
    rationale: `基于前文特征词命中(${best.score}次)及量化指纹(段长中位${metrics.overall.para_len_median}字, 情绪${metrics.overall.exclam_question_per_1k}/千字)预判`,
  };
}

export function buildSampleSnippetForClassification(analyzeDir: string): string {
  const indexPath = path.join(analyzeDir, "chapter_index.csv");
  const metricsPath = path.join(analyzeDir, "metrics.json");
  if (!resolveBookSourcePath(analyzeDir) || !fs.existsSync(indexPath)) return "";

  const lines = physicalLines(readBookNormalizedText(analyzeDir));
  const rows = parseCsvIndex(indexPath) as Array<Record<string, string>>;
  if (!rows.length) return "";

  const picks = [rows[0]];
  if (rows.length >= 2) picks.push(rows[1]);
  if (rows.length >= 10) picks.push(rows[Math.min(rows.length - 1, Math.floor(rows.length / 2))]);

  const excerpts = picks.map((r) => {
    const s = parseInt(r.start_line, 10);
    const e = parseInt(r.end_line, 10);
    const body = lines.slice(s - 1, Math.min(e, s + 35)).join("\n");
    return `--- 第${r.chapter}章 ${r.title} ---\n${body.slice(0, 1400)}`;
  });

  let quantHead = "";
  if (fs.existsSync(metricsPath)) {
    const rep = JSON.parse(fs.readFileSync(metricsPath, "utf8")) as QuantReport;
    const o = rep.overall;
    quantHead = `总章数=${rows.length}, 总字数=${o.chars}, 段长中位=${o.para_len_median}, 单句成段=${o.single_sentence_para_pct}%, 对话占比=${o.dialogue_char_pct}%, 情绪密度=${o.exclam_question_per_1k}/千字, AI套话=${o.ai_slop_total}`;
  }

  return `${quantHead}\n\n${excerpts.join("\n\n")}`;
}

export async function classifyBookWithLlm(
  client: LlmClient,
  fastModel: string,
  bookName: string,
  analyzeDir: string,
  sourceHash: string
): Promise<{ classification: BookClassification; tokensUsed: number; promptTokens: number; completionTokens: number }> {
  const sample = buildSampleSnippetForClassification(analyzeDir);
  const prompt = [
    `你是资深网络小说总编。请根据书名《${bookName}》、量化体检数据与抽样正文，自主判断这本书属于什么题材流派、适合沉淀到哪类技法库、以及建议用什么深度去拆解它。`,
    "",
    "请严格只输出一个合法 JSON 对象（不要 Markdown 代码块围栏，不要多余文字），字段如下：",
    `{"primary_genre":"从以下最贴近的选1个，都不贴近可自拟4-6字中文流派名：${CANONICAL_GENRES.join(" | ")}","sub_tags":["2-3个具体标签，如生活流/群像/双女主/系统流"],"channel":"男频 | 女频 | 双通道","recommended_mode":"spotlight | arc | sampled | golden | full（判断依据：绝大多数长篇默认选 spotlight 高光窗口精拆省95%开销；<=25章短篇才选 full；只看开篇选 golden；需连续首卷主干才选 arc）","craft_focus":["2-4条本书最值得偷师的具体技法方向，例如：对白潜台词推拉、时代感微细节、围观反应链、悬疑信息差"],"target_scope":"写明应归入：跨流派通用技法 / 某流派专属技法 / 两者兼有","rationale":"一句话说明判断理由"}`,
    "",
    "## 量化与抽样文本",
    sample,
  ].join("\n");

  let parsed: Partial<BookClassification> | null = null;
  let totalTokens = 0;
  let totalPromptTokens = 0;
  let totalCompletionTokens = 0;
  let lastErr: unknown = null;

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const res = await client.chatCompletion([{ role: "user", content: prompt }], {
      model: fastModel,
      temperature: 0.1,
      maxTokens: attempt === 0 ? 4096 : 8192,
    });
    totalTokens += res.usage.total_tokens;
    totalPromptTokens += res.usage.prompt_tokens;
    totalCompletionTokens += res.usage.completion_tokens;

    const cleaned = res.content
      .replace(/^\s*```(?:json)?\s*/i, "")
      .replace(/\s*```\s*$/i, "")
      .trim();
    const jsonSlice = /\{[\s\S]*\}/.exec(cleaned)?.[0] || cleaned;
    try {
      parsed = JSON.parse(jsonSlice) as Partial<BookClassification>;
      break;
    } catch (err) {
      lastErr = err;
    }
  }

  if (!parsed) {
    throw new Error(`分类 JSON 解析失败: ${(lastErr as Error)?.message || "unknown"}`);
  }

  const validModes = new Set(["spotlight", "full", "arc", "sampled", "golden"]);
  const validChannels = new Set(["男频", "女频", "双通道"]);

  const classification: BookClassification = {
    book: bookName,
    source_sha256: sourceHash,
    classified_by: "llm",
    primary_genre: (parsed.primary_genre || "通用叙事").trim(),
    sub_tags: Array.isArray(parsed.sub_tags) ? parsed.sub_tags.map(String).slice(0, 5) : [],
    channel: validChannels.has(String(parsed.channel)) ? (parsed.channel as StoryChannel) : "双通道",
    recommended_mode: validModes.has(String(parsed.recommended_mode))
      ? (parsed.recommended_mode as BookClassification["recommended_mode"])
      : "spotlight",
    craft_focus: Array.isArray(parsed.craft_focus) && parsed.craft_focus.length
      ? parsed.craft_focus.map(String).slice(0, 4)
      : ["叙事节奏控制", "对白推拉"],
    target_scope: (parsed.target_scope || "流派专属 + 跨流派候选").trim(),
    rationale: (parsed.rationale || "").trim(),
  };

  const outPath = path.join(analyzeDir, "classification.json");
  fs.writeFileSync(outPath, JSON.stringify(classification, null, 2), "utf8");

  return {
    classification,
    tokensUsed: totalTokens,
    promptTokens: totalPromptTokens,
    completionTokens: totalCompletionTokens,
  };
}
