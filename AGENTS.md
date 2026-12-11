# NovelCraft · 跨 Agent 小说拆书与技法吸收工作区守则

本仓库是 **NovelCraft 拆书工坊**（五层小说拆书、跨书技法提炼、闭卷盲测与原创写作工作台），以 **Skills + 零依赖 Node 24 CLI** 为一等公民，支持 **Antigravity (`anti`)、DeepSeek Harness (`dsh`)、Claude Code、Codex、OpenCode** 等任意 Agent 独立使用或混合协作。

---

## 一、五条不可违背的硬红线（所有 Agent 强制遵守）

1. **只吸优势，绝不抄袭**：
   - `技法库/`、导出写作包（`exports/`）以及原创试写/诊稿产出中，**严禁出现**任何既有小说的书名《…》、角色名、设定专词、桥段搬运或超过 15 字的原文摘抄。
   - 节奏参考只允许使用来自 `metrics.json` 的**脱敏纯数字靶点**（段长中位数、短段占比、对话占比、标点密度等）。
2. **单份原文原则**：
   - 原始 `.txt` / `.epub` 只保存在 `inbox/`，严禁向 `拆文库/<书名>/原文/原文.txt` 或 `data/<书名>/source.txt` 重复拷贝整本原文。
   - 读取原文必须通过 `scripts/agent-cli.ts` 或 `scripts/lib/source-reader.ts`。
3. **Holdout 留出盲测隔离**：
   - `inbox/holdout/` 中的书籍永久隔离，**严禁**进入拆书取证、跨书提炼或泄露给闭卷重建写手，仅用于 L4 闭卷验证。
4. **防伪取证与技法库门禁**：
   - 无论由哪个 Agent 产出批次取证 JSONL，**必须**通过 `node scripts/agent-cli.ts save-batch` 完成 0-Token 原文防伪回查后才能落盘。
   - 任何写入 `技法库/` 的卡片必须通过 `node scripts/lint-skill-pool.mjs 技法库`，并通过 `node scripts/commit-skill-pool.mjs` 提交到 `技法库/` 独立 Git 仓库。
5. **隐私与仓库卫生**：
   - 严禁打印或提交 `.env` 中的 `LLM_API_KEY`；主仓库不提交 `inbox/*`、`拆文库/`、`data/*`、`runs/`、`exports/`。

---

## 二、工作区五层目录地图

| 层级 | 目录 / 文件 | 职责 |
|---|---|---|
| L0 调度入口 | `scripts/agent-cli.ts` | 跨 Agent 统一 JSON CLI（自动解析 `NOVELCRAFT_HOME`，支持跨目录调用） |
| L1 原始摄取 | `inbox/`、`inbox/holdout/` | 原始 `.txt` / `.epub` 与留出盲测集 |
| L2 拆书取证 | `拆文库/<书名>/` | `chapter_index.csv`、`metrics.json`、`classification.json`、`evidence/*.jsonl`、`arcs/*.md`、`拆文报告.md`、`文风DNA.md` |
| L3 技法资产 | `技法库/`（独立 Git 仓库） | `00_general_rules/`（全题材铁律）、`01_craft_elements/`（跨流派通用）、`02_genre_specifics/`（同流派专属） |
| L4 闭卷验证 | `data/<书名>/`、`runs/` | 人类原章切片 `human/`、剥离骨架 `skeleton/`、盲测对照与候选卡 `runs/` |
| L5 写作输出 | `exports/`、`prompts/` | 反抄袭写作包导出与五层提示词模板 |
| 可选看板 | `ui/`、`scripts/ui-server.ts`、`start-ui.bat` | 可选本地 Web 查看器（非必需，所有操作优先通过 Skills / CLI 完成） |

---

## 三、多 Agent 分工与引擎选择策略

所有断点与产物都落在共享文件系统中（`_batch_plan.json`、`evidence/*.jsonl`、`技法库/`），任意 Agent 可随时无缝接力：

1. **Antigravity + DSH 混合协作（默认推荐）**：
   - **重体力 / 吃长文活**（批量分类、多批次原文取证、大篇幅滚动弧线压缩）→ 在 Antigravity 中优先委派给本地 `dsh_execute`（DeepSeek Harness）或并发子代理，节省高阶模型额度。
   - **高判断力活**（跨书抽象提炼、审候选卡与去重、闭卷盲测差距诊断、原创试写与多轮改稿）→ 由 Antigravity 主模型亲自把关并向用户确认。
2. **单 Agent 独立运行（直接用 `dsh` / Claude Code / Codex / OpenCode）**：
   - 直接读取 `.agents/skills/novelcraft*/SKILL.md` 并调用 `node scripts/agent-cli.ts <cmd>` 即可独立走完 L1–L5，无需配置外部 API Key 或代理。
3. **无头 API 并发挂机（几十~百本大批量）**：
   - 仅当用户要求挂后台跑几十上百本书时，调用 `scripts/batch-api-runner.ts` / `scripts/classify-books.ts` / `scripts/cross-book-distill.ts --auto-api`。

---

## 四、Skills 路由索引（`.agents/skills/`）

| Skill | 适用任务 |
|---|---|
| `novelcraft` | 总控路由、查进度、筛选/清理书库与 `inbox/` 目录、分类、决定执行引擎 |
| `novelcraft-deconstruct` | L1+L2 拆书建索引、分批防伪取证、滚动弧线与单书报告/文风 DNA 聚合 |
| `novelcraft-distill` | L3 跨书/跨流派提炼、候选卡审批入库、技法库体检（重复卡/死卡）与导出写作包 |
| `novelcraft-eval` | L4 闭卷腐蚀-重建盲测（严格隔离原章）、量化与散文差距诊断、增量改卡 |
| `novelcraft-write` | L5 原创章纲试写、草稿体检诊稿与多轮改稿（支持从全局任意写作目录调用） |
| `novel-manju-radar` | 网文 × 漫剧政策雷达、开书选向与漫改潜力评估、合同/AI 封号五大避坑体检 |
| `manju-horror-greenlight` | 漫剧/短剧恐怖题材立项与合规判定（规则怪谈、中式恐怖、无限流、同质化换皮检查） |

---

## 五、常用开发与验证规范

- 运行环境：Windows PowerShell 5.1 + Node.js v24（原生 TypeScript，`erasableSyntaxOnly` 风格，零第三方 npm 依赖，无 Python）。
- 拆书默认采用 **高光窗口精拆（`spotlight`）**：黄金开篇（前 8 章）+ 全网名场面 `locate-scenes` 锚定扩窗 `[c-2, c+2]` + `scout-chapters` 分层突变/随机探针扩窗 → `plan-windows` 精准切 6–8 批，**严禁默认对千章长篇盲拆全本**（仅 ≤25 章短篇或用户显式要求时才跑 `full`）。
- **防退化防护网硬纪律**：任何 Agent 修改了 `scripts/`、`prompts/` 或 `.agents/skills/` 后，**必须**运行 `node scripts/regression-guard.ts` 确认 6 大守卫全部 GREEN（0 FAIL）后才能交付或提交。
- 批量处理时**默认跳过已完成书籍**（已有 `拆文报告.md` 且有 `文风DNA.md`）；仅在用户明确指定单本重拆时才重跑已完成流程。
