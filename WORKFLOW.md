# NovelCraft · 五层小说拆书与技法吸收操作手册

本手册对应本工作区落地的 **NovelCraft 五层方案**，支持三种常见场景：**快拆急用**、**全本取证拆解**、**闭卷练功验证**。

---

## 〇、推荐用法：直接使用 Skills + Agents（无需打开网页）

本工作区已内置 [`AGENTS.md`](AGENTS.md)、5 个模块化 Skills（`.agents/skills/novelcraft*`，可通过 `node scripts/install-skills.mjs` 链接到全局 `~/.agents/skills/`）以及统一 JSON 调度 CLI（[`scripts/agent-cli.ts`](scripts/agent-cli.ts)），兼容 **Antigravity (`anti`)、DeepSeek Harness (`dsh`)、Claude Code、Codex、OpenCode**：

- **总控与书库管理（`novelcraft`）**：查进度、扫描 `inbox/`、按流派/目录筛选与清理、原生免 API 分类；
- **L1+L2 拆书取证（`novelcraft-deconstruct`）**：默认支持 **Antigravity 统筹 + DSH (`dsh_execute`) 分批取证**、单 Agent 原生闭环（`next-batch` → `save-batch` 0-Token 原文防伪回查 → `aggregate-prep`），以及大批量无头 API 并发脚本；
- **L3 跨书提炼与治理（`novelcraft-distill`）**：`distill-prep` 跨书汇总、`pool-audit` 查重/死卡、逐张呈现候选卡由用户拍板 `adopt-card --commit` 入库、`export-pack` 导出反抄袭写作包；
- **L4 闭卷盲测（`novelcraft-eval`）**：对 `inbox/holdout/` 留出书执行严格隔离的 Arm A vs Arm C 重建盲测与非打分差距诊断；
- **L5 原创试写与诊稿（`novelcraft-write`）**：支持在**任意其他写作目录**全局调用 `write-context` 与 `check-draft`，只注入抽象法则与脱敏纯数字节奏靶点。

> **可选本地 Web 查看器**：如偶尔想在浏览器里翻看报告与量化表格，仍可双击 **[start-ui.bat](start-ui.bat)** 或运行 `node scripts/ui-server.ts --port 3737` 访问 **http://127.0.0.1:3737**（所有状态与 Skills/CLI 完全共享）。

---

## 一、命令行快速上手（从 0 到产出体检报告）

将待拆小说（`.txt`，支持 UTF-8 / GB18030）放入 `test/` 或任意路径后，执行一步初始化：

```powershell
node scripts/init-book.mjs --source "test/你的小说.txt" --book "书名" --human-chapters 1-5
```

脚本会自动完成 **L1 零成本机械摄取**：
1. 解码并标准化原文为只读 `data/<书名>/source.txt` 与 `拆文库/<书名>/原文/原文.txt`；
2. 生成与本机 `story-long-analyze` 100% 兼容的 `拆文库/<书名>/chapter_index.csv`（含精确物理行号与 SHA-256 哈希）；
3. 输出 0 Token 文风量化体检与 AI 味基线报告：`拆文库/<书名>/metrics-summary.md` 与 `metrics.json`；
4. 切出闭卷答案切片 `data/<书名>/human/ch01.txt ...` 并建好 `data/<书名>/skeleton/`。

---

## 二、三条使用路径（按需选择）

### 路径 A · 快拆急用（10–20 分钟抓核心优点）

1. 跑完 `init-book.mjs`，先看 `拆文库/<书名>/metrics-summary.md` 掌握段长、对话占比、情绪密度和 AI 套话基线；
2. 使用 [prompts/00-scene-evidence-extract.md](prompts/00-scene-evidence-extract.md) 对黄金三章或重点大段做**场景级六维技法取证**，落盘 `拆文库/<书名>/evidence/*.jsonl`；
3. 需要整书报告或后续直接喂给 `story-long-write` 仿写时，唤醒本机 `story-long-analyze` 补齐 `文风.md`、`剧情/节奏.md`、`剧情/情绪模块.md` 与 `拆文报告.md`。

### 路径 B · 提炼成可复用技法卡（P2）

1. 从 `拆文库/<书名>/evidence/*.jsonl` 中按主题聚类（对白推拉、钩子卡点、微动作立人设、打脸反应链等）；
2. 按 [prompts/05-memory-policy-novel.md](prompts/05-memory-policy-novel.md) 写进独立 Git 仓库 `技法库/`（单书观察放 `02_genre_specifics/`，跨 `≥2` 本书验证的通用动作放 `00_general_rules/` 或 `01_craft_elements/`），同步把出处记在 `evidence/` 目录；
3. 提交时 `技法库/.git/hooks/pre-commit` 会自动拦截超 50 行、章号、复盘腔等违规卡片。

### 路径 C · 闭卷腐蚀-重建验证（P3，证明真的学会了）

1. **腐蚀**：用 [prompts/01-corrupt-novel.md](prompts/01-corrupt-novel.md) 把 `data/<书名>/human/chNN.txt` 剥成纯事件骨架 `data/<书名>/skeleton/chNN.md`（并做三档标定）；
2. **闭卷重建**：用 [prompts/02-reconstruct-novel.md](prompts/02-reconstruct-novel.md) 让写手**只看骨架 + `技法库/`** 重写，强制先记 `reads.txt` 选卡轨迹，产物落盘 `runs/<run-id>/rebuild.md`；
3. **差距诊断（Loss）**：运行 `node scripts/quant-metrics.mjs` 量化对比两版，再用 [prompts/03-loss-novel.md](prompts/03-loss-novel.md) 写散文式差距报告（引两边原句，**禁打分**）；
4. **增量改卡**：用 [prompts/04-update-novel.md](prompts/04-update-novel.md) 仅改 1–2 张卡并 `git commit`；换未参与训练的新书盲测，确认差距报告变短。

---

## 四、大批量 AI 自动拆书实战（几十本～全本）

### 1. 投喂待拆书籍与留出盲测集
- 把所有要拆的小说 `.txt` 放进 `inbox/`（支持自动清洗书名、GB18030/UTF-8 解码与开头目录块剔除）；
- **重要**：留 1–2 本同题材新书放进 `inbox/holdout/`，系统只做 0 Token 统计、永久隔离不进 AI 拆书，专供闭卷验证用。

### 2. 全库体检与 AI 自动分类定档（无需人工先给书分类）
```powershell
# 默认 auto 模式：本地先做 0 Token 预分类与量化体检；跑批时 AI 自动精分流派、定深度（full/arc/sampled）与偷师方向
node scripts/batch-plan.ts --inbox inbox --mode auto

# 也可只先让 AI 给全库书籍做一次极低成本的流派分类与深度推荐，看看板后再开拆：
node scripts/classify-books.ts --inbox inbox

# 若想强制全部书都拆全本（每 30 章自动滚出弧线汇总，防爆上下文）：
node scripts/batch-plan.ts --inbox inbox --mode full
```
运行后会生成全库横评看板 `拆文库/BATCH_DASHBOARD.md`（含每本书的 AI 判定流派、推荐深度、偷师重点）与断点队列 `拆文库/_batch_plan.json`。**从浅档升级到 `full` 时会自动跳过已拆批次。**

### 3. 两种 AI 自动拆书引擎（断点 100% 互通）

#### 引擎 A · OpenCode Go DeepSeek 无头自动跑（适合大批量/全本后台跑）
1. 复制 `.env.example` 为 `.env`，填入你的 OpenCode Go API Key（默认端点 `https://opencode.ai/zen/go/v1`）；
2. 探测账号下准确模型 ID 并做 0 成本预算预演：
   ```powershell
   node scripts/batch-api-runner.ts --check-models
   node scripts/batch-api-runner.ts --inbox inbox --mode auto --dry-run
   ```
3. 启动全自动并发拆书（AI 先自动分类定档，再按重点方向并发取证，含 429 自动降并发退避、JSONL 自修复、预算硬熔断、单书报告与文风 DNA 聚合）：
   ```powershell
   node scripts/batch-api-runner.ts --inbox inbox --mode auto --concurrency 3 --max-tokens 5000000
   ```

#### 引擎 B · Antigravity 零额外 API Key 并发子代理跑
- 无需配置 `.env`：先跑 `node scripts/batch-plan.ts` 生成 `拆文库/_batch_plan.json`；
- 直接在 Antigravity 对话里指令：“读取 `拆文库/_batch_plan.json` 中所有 `status=pending` 批次，按 3 并发派发子代理执行 `prompts/00-scene-evidence-extract.md`，全部完成后聚合单书报告”，即可直接跑通（长任务可配 `/goal`）。

### 4. 跨书与跨流派 AI 自动分层提炼
```powershell
node scripts/cross-book-distill.ts --min-books 2 --auto-api
```
系统按每本书的 `classification.json` 自动分流汇总到 `拆文库/cross-book-dossier.md`：
- **≥2 个不同流派均出现**的机制 → AI 自动判定为**跨流派通用技法**，生成到 `runs/cross-book-candidates/01_craft_elements/` 或 `00_general_rules/`；
- **同流派 ≥2 本书共性** → AI 自动归入 `runs/cross-book-candidates/02_genre_specifics/`（`description` 自带适用与不适用流派边界）；
- **单书孤立亮点** → 保留在观察区，防单本书带偏通用库。全部候选自动过 `lint-skill-pool.mjs` 检验，确认后 `commit-skill-pool.mjs` 入库并用 `inbox/holdout/` 闭卷盲测。

---

## 五、常用脚本速查

| 脚本 | 作用 | 示例 |
|---|---|---|
| `scripts/init-book.mjs` | 单书一键解码、建索引、量化体检、切闭卷样本 | `node scripts/init-book.mjs --source "test/book.txt" --book "书名"` |
| `scripts/classify-books.ts` | 让 AI 单独给 `inbox/` 批量书自动分流派、定深度与偷师方向 | `node scripts/classify-books.ts --inbox inbox` |
| `scripts/batch-plan.ts` | 批量全库摄取、横评看板与动态切批规划（默认 `auto`） | `node scripts/batch-plan.ts --inbox inbox --mode auto` |
| `scripts/batch-api-runner.ts` | OpenCode Go DeepSeek 无头全自动批量拆书 | `node scripts/batch-api-runner.ts --inbox inbox --mode auto` |
| `scripts/cross-book-distill.ts` | 跨流派 vs 同流派 Map-Reduce 无损汇总与候选技法卡生成 | `node scripts/cross-book-distill.ts --min-books 2 --auto-api` |
| `scripts/closed-book-eval.ts` | 自动化闭卷盲测（双臂/可选三臂对比历史 Git 技法库） | `node scripts/closed-book-eval.ts --book "留出书名" --chapter 1 [--compare-git HEAD~1]` |
| `scripts/audit-skill-pool.ts` | 0-Token 技法库健康体检（2-gram 重复卡 + 盲测死卡统计） | `node scripts/audit-skill-pool.ts` |
| `scripts/craft-playground.ts` | 原创章纲试写（`draft`）与草稿逐段体检诊稿（`critique`） | `node scripts/craft-playground.ts draft --outline "章纲"` |
| `scripts/chapter-index.mjs` | 单独生成/重建 `chapter_index.csv`（带目录块剔除） | `node scripts/chapter-index.mjs --source "原文.txt" --output "chapter_index.csv"` |
| `scripts/quant-metrics.mjs` | 对任意小说/重写稿跑 0 Token 量化体检 | `node scripts/quant-metrics.mjs --source "rebuild.md" --out-dir "runs/r1"` |
| `scripts/lint-skill-pool.mjs` | 校验 `技法库/` 卡片格式与中英文禁令 | `node scripts/lint-skill-pool.mjs 技法库` |
| `scripts/commit-skill-pool.mjs` | 带合规门禁的 `技法库/` 自动提交 | `node scripts/commit-skill-pool.mjs -m "craft(scope): msg"` |
