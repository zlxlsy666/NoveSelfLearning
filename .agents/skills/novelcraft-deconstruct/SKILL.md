---
name: novelcraft-deconstruct
description: >-
  NovelCraft L1+L2 拆书与防伪取证技能（默认高光窗口精拆 spotlight，省 95%+ Token）。当用户要求拆某一本或多本小说、全网找名场面定位高潮窗口、分层探针抽样扩窗、提取六维写作技法证据、产出单书拆文报告与文风 DNA 时使用。
---

# NovelCraft L1+L2 · 高光窗口精拆与防伪取证

本技能默认采用 **「高光窗口猎手（Spotlight Window）」** 策略：**不再对千章长篇盲拆全本**，而是锁定 **黄金开篇（前 8 章）+ 3 个名场面高潮窗口 `[c-2, c+2]` + 1–2 个日常/突变探针窗口**（合计约 25–35 章 / 6–8 批），把 Token 消耗压低 95%+，同时完整覆盖“蓄压→爆发→反应链→收尾钩子”跨章机制。

> 仅当全书 ≤25 章，或用户明确要求“全本拆”时，才使用 `full` 模式。

CLI 基准路径（在仓库目录内直接用 `scripts/agent-cli.ts`；跨目录调用时用 `$env:NOVELCRAFT_HOME/scripts/agent-cli.ts` 或本 Skill 真实路径 `../../../scripts/agent-cli.ts`）：
```powershell
$CLI = "scripts/agent-cli.ts"
```

---

## 一、先选执行引擎（按任务量与当前 Agent 决定）

| 场景 | 推荐引擎 | 说明 |
|---|---|---|
| 在 **Antigravity** 中拆 1–10 本（每本 6–8 批） | **引擎 1 · Anti 统筹找窗口 + DSH (`dsh_execute`) 或原生闭环执行** | Antigravity 联网找名场面并 `plan-windows` 敲定 6–8 批，随后直接原生或派 `dsh` 逐批取证落盘 |
| 直接在 **`dsh` / Claude Code / Codex / OpenCode** 中 | **引擎 2 · 当前 Agent 原生闭环** | `scout-chapters` 速览挑高能章 → `plan-windows` → `next-batch` → `save-batch` → `aggregate-prep`，零外部 API |
| 一次挂后台无人值守跑 **>15 本** | **引擎 3 · 无头 API 并发脚本** | `node scripts/batch-api-runner.ts --mode spotlight --book "..." --concurrency 3` |

> **跳过与隔离守卫**：
> - 批量拆多本书时，已有 `has_report && has_dna` 的书**默认跳过**；仅单本明确要求重拆时加 `--allow-rerun` / `--rerun-done`；
> - 若 `is_holdout: true`，**立即拒绝拆书**（留出盲测书严禁入库）。

---

## 二、标准执行流程（高光窗口优先）

### Step 0：摸底与精准定窗（0-Token 锁定 6–8 批，告别全本硬拆）

```powershell
# 若刚放入新书，先 0-Token 增量扫描
node scripts/agent-cli.ts plan --mode auto

# 检查目标书状态
node scripts/agent-cli.ts book-status --book "<书名>"
```

随后按环境选择定窗通道（将每书精准收敛到 **~25–35 章 / 6–8 批**）：

#### 通道 A · 有联网能力（名作 / 完本网文首选，命中率最高）
1. **外网找名场面关键词（1 次搜索）**：搜索 `《<书名>》 名场面 高潮 经典桥段`，提炼 2–4 个公认高潮的**核心事件/地点/角色关键词**（多词用空格连接以提高精准度，如 `"墨大夫 夺舍,血色禁地,虚天殿 夺宝,结婴"`）。
2. **本地 0-Token 精准锚定与扩窗 `[c-2, c+2]`**：
   ```powershell
   node scripts/agent-cli.ts locate-scenes --book "<书名>" --keywords "关键词1,关键词2,关键词3" --before 2 --after 2 --opening 8
   ```
   检查返回的每个 `best_chapter`、`title` 与 `preview` 是否对上真实名场面。
3. **补 1–2 个非大高潮探针（防只学大决战、漏日常推拉）**：
   ```powershell
   node scripts/agent-cli.ts scout-chapters --book "<书名>" --count 4 --strategy mixed --before 2 --after 2
   ```
   速览这 4 章的 ~900 字三段预览，挑 1–2 个对白/人设/冲突精彩的探针章，取其 `suggested_window` 并入。
4. **单书精准切批（O(1) 秒级落盘，保存 `spotlight_windows.json`）**：
   ```powershell
   node scripts/agent-cli.ts plan-windows --book "<书名>" --windows "1-8,124-128,310-314,..."
   ```

#### 通道 B · 无联网环境 / 冷门新书（如纯本地 `dsh`）
1. **0-Token 分层突变 + 随机探针速览**：
   ```powershell
   node scripts/agent-cli.ts scout-chapters --book "<书名>" --count 6 --strategy mixed --before 2 --after 2
   ```
2. **两步低耗判别 → 命中再扩窗**：快速读 6 个探针章的 `preview`（每章仅 ~900 字），舍弃水章，只对有强冲突、反转、精彩对白或立人设的 3–4 章取 `suggested_window`（`[c-2, c+2]`），连同黄金开篇 `1-8` 一起传给 `plan-windows`：
   ```powershell
   node scripts/agent-cli.ts plan-windows --book "<书名>" --windows "1-8,..."
   ```
   > 如想极致省事，可直接运行 `plan-windows --book "<书名>" --auto` 由 0-Token 局部 Z-score 突变算法自动生成黄金开篇 + 3 个高光突变窗 + 1 个中段日常窗。

---

### Step 1：分批六维取证（强制过 0-Token 原文防伪校验）

定好 6–8 个精准批次后，循环执行（可由当前 Agent 原生跑，或每 3–4 批打包派给 `dsh_execute`）：

1. 运行 `node scripts/agent-cli.ts next-batch --book "<书名>"` 获取当前待拆 `batch_id`、`batch_file`、`chapters`、`craft_focus`、`prior_threads_hint`；
2. 读取 `batch_file` 与 `prompts/00-scene-evidence-extract.md`，提取纯 JSONL（每章 1–3 条高含金量证据，`quote` **必须逐字原样复制** 10–45 字，`dim` 仅限 `info_release | pacing_release | dialogue_pushpull | pov_transition | micro_action_char | chapter_hook`，`basis` 为 `"原文锚点"`）；
3. 写入临时文件并强制经门禁落盘：
   ```powershell
   node scripts/agent-cli.ts save-batch --book "<书名>" --batch-id "<id>" --input "<临时jsonl>"
   ```
4. 若 `save-batch` 返回 `ok: false`（格式错或原文回查未通过），按 `errors` 修正引文/章号重试（最多 2 次）；通过后删除临时文件，直至 `next-batch` 返回 `"done": true`。

---

### Step 2：聚合阶段弧线、拆文报告与文风 DNA

全部精选批次完成后运行：

```powershell
node scripts/agent-cli.ts aggregate-prep --book "<书名>"
```

1. **阶段弧线（仅当需要且 `arcs` 存在大量跨度时）**：高光窗口精拆通常总计 25–35 章、60–100 条高密度证据，如证据超过 150 条再按 `aggregate-prep --arc-index <N>` 压缩到 `arcs/arc-NN.md`；否则可直接基于全部高光窗口证据汇总。
2. **写入 `targets.report_file`（`拆文报告.md`）**：基于 `metrics_summary_compact` + 证据/弧线撰写：
   - 一、作品定位与量化画像；
   - 二、黄金开篇钩子与留存设计；
   - 三、各高光窗口的「蓄压→爆发→反应链→收尾钩子」拆解（附章节定位）；
   - 四、对白推拉、微动作立人设与信息释放招牌手艺；
   - 五、可迁移抽象优点与局限边界。
3. **写入 `targets.dna_file`（`文风DNA.md`）**：聚焦节奏颗粒度、对话配比、句式呼吸、标点克制度与可迁移抽象清单（严禁整段搬运原文）。

---

## 三、验收与汇报

运行 `book-status --book "<书名>"` 确认 `batches_pending === 0`、`has_report === true`、`has_dna === true`，向用户汇报：
- 最终采用的高光窗口清单（`spotlight_windows.json`）与总批次数；
- 通过防伪回查的证据条数与核心亮点；
- `拆文报告.md` 与 `文风DNA.md` 文件链接，并提示是否进入 `novelcraft-distill` 跨书提炼。
