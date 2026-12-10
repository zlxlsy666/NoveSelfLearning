---
name: novelcraft-distill
description: >-
  NovelCraft L3 跨书提炼与技法库管理技能。当用户要求跨书/跨流派汇总证据、提炼通用或流派专属技法卡、审查或采纳候选卡入库、做技法库健康体检（查重复卡/死卡）、清理旧卡，或打包导出反抄袭写作 Prompt / SKILL.md 时使用。
---

# NovelCraft L3 · 跨书提炼与技法库治理

本技能负责把多本已拆书的证据（自动排除 `inbox/holdout/`）提炼成**零原著痕迹、跨书验证**的原子技法卡，并维护独立 Git 仓库 `技法库/` 的健康度与版本演进。

---

## 一、核心硬规矩（入库前必须 100% 满足）

1. **跨书分层升格门槛**：
   - **≥2 个不同流派**均出现 → `01_craft_elements/`（跨流派核心手艺）或 `00_general_rules/`（极少数每章必守铁律）；
   - **同流派 ≥2 本书**共性 → `02_genre_specifics/`（`description` 必须写清适用与不适用流派边界）；
   - **单书孤立亮点** → 保留在观察结论，**不升格**为通用卡。
2. **反抄袭与 lint 门禁（`scripts/lint-skill-pool.mjs` 强制拦截）**：
   - 每张卡 **≤50 行**，YAML frontmatter 仅含 `description:`，正文以 `## Rules` 开头；
   - **严禁出现**：具体书名《…》、角色名、章号/集号（如“第3章”）、超过 15 字的原文摘抄、“模型写得差/人类写得好”等复盘腔；
   - 每条规则必须是面向下一次写作的**可执行抽象动作**。
3. **用户审批闸门**：
   - 严禁未经用户确认擅自往 `技法库/` 写卡或删卡；必须先展示候选卡摘要、与现有卡的重叠/升级关系，等用户明确拍板后再调用 `adopt-card` / `reject-card` / `retire-card`。

---

## 二、标准执行流程

### Step 1：汇总跨书素材 & 审计现有技法库（0 Token）

```powershell
# 1. 生成跨书/跨流派素材包 拆文库/cross-book-dossier.md 并返回覆盖统计
node scripts/agent-cli.ts distill-prep --min-books 2

# 2. 查现有技法库健康度（2-gram Jaccard 重复卡预警 + 盲测命中/死卡统计）
node scripts/agent-cli.ts pool-audit

# 3. 查看当前已有待审候选卡
node scripts/agent-cli.ts candidates
```

### Step 2：提炼新候选卡（如需新提炼）

- 若已有满意的待审候选卡，可直接进入 Step 3 呈报给用户审批；
- 若需从最新拆书证据中提炼新一轮候选卡，有两种方式：
  1. **Agent 原生提炼（推荐，判断力最高）**：
     - 读取 `prompts/05-memory-policy-novel.md`、`pool-list --with-content`（避免与现有卡重复），并分维度/分流派阅读 `拆文库/cross-book-dossier.md`（若 dossier 很大，先让 `dsh_explore` 按 6 个维度做压缩摘要，再由主 Agent 抽象出最终卡片）；
     - 将每张新候选卡写入 `runs/cross-book-candidates/<00_general_rules|01_craft_elements|02_genre_specifics>/<kebab-case>.md`；
     - 运行 `node scripts/agent-cli.ts candidates` 验证每张卡的 `lint_ok === true` 且 `lines <= 50`。
  2. **无头 API Map-Reduce 提炼（证据量极大时可选）**：
     ```powershell
     node scripts/cross-book-distill.ts --min-books 2 --auto-api
     ```

### Step 3：向用户呈报候选卡与去重建议（审批闸门）

用紧凑表格向用户汇报：
- 每张候选卡的目标目录、文件名、行数、是否过 lint、核心动作一句话总结；
- 与现有 `技法库/` 卡片的关系（新增 / 升级替代某张 `02_genre_specifics/` 旧卡 / 与某张候选卡高度重叠建议合并取一）；
- 若 `pool-audit` 发现重复卡或死卡，一并给出合并/退役建议。

### Step 4：按用户决策执行入库、退役与提交

```powershell
# 采纳单张候选卡并自动过 lint + 提交技法库独立 Git 仓库
node scripts/agent-cli.ts adopt-card --candidate "01_craft_elements/xxx.md" --commit --message "craft(elements): add xxx"

# 驳回不需要的候选卡
node scripts/agent-cli.ts reject-card --candidate "01_craft_elements/yyy.md"

# 退役已被上位卡替代或长期零命中的旧卡
node scripts/agent-cli.ts retire-card --card "02_genre_specifics/old.md" --commit --message "craft(retire): superseded by xxx"
```

> 一次批量采纳多张卡时，可先不加 `--commit` 逐张 `adopt-card`，最后统一执行一次 `node scripts/commit-skill-pool.mjs -m "craft(distill): ..."` 保持 Git 历史整洁；并再跑一次 `pool-audit` 确认无重复预警。

---

## 三、导出反抄袭写作包（给任意外部工具/Prompt 使用）

```powershell
# 导出为通用 SKILL.md（仅含抽象原则 + 可选脱敏纯数字节奏靶点）
node scripts/agent-cli.ts export-pack --format skill --name my-novel-craft [--rhythm-book "书名"]

# 导出为纯 System Prompt Markdown
node scripts/agent-cli.ts export-pack --format prompt [--cards "00_general_rules/a.md,01_craft_elements/b.md"] [--rhythm-book "书名"]
```

完成后汇报产出路径，并建议用 **`novelcraft-eval`** 对新版本 `技法库/` 跑一次留出书闭卷盲测。
