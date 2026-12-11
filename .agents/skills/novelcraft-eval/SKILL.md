---
name: novelcraft-eval
description: >-
  NovelCraft L4 闭卷盲测裁判技能（腐蚀-重建法）。当用户要求验证技法库是否真的提升了写作手艺、拿 inbox/holdout 留出书跑 Arm A（无卡基线）vs Arm C（当前技法库）盲测、输出非打分差距诊断报告，或根据盲测结果做 1-2 张卡的增量改卡时使用。
---

# NovelCraft L4 · 闭卷盲测与增量调卡

本技能通过**严格信息隔离的腐蚀-重建盲测**，检验 `技法库/` 的卡片是否真正缩小了模型与人类高手之间的手艺差距，而非自我感觉良好。

---

## 一、盲测铁律（防作弊 / 防过拟合）

1. **留出书优先**：默认只允许对 `inbox/holdout/` 中的未训练书籍做盲测；仅在用户明确同意验证非留出书时才加 `--allow-non-holdout` 并注明“非留出验证”。
2. **严格盲写隔离**：
   - **Arm A（空白基线）** 只能看到纯事件骨架 `skeleton/chNN.md`，**严禁**看到人类原章 `human/chNN.txt` 和任何技法卡；
   - **Arm C（当前技法库）** 只能看到 `skeleton/chNN.md` + `技法库/` 卡片目录，必须先把选卡轨迹写入 `reads-armC.txt`（格式 `CARDS_READ:` 区块，供 `pool-audit` 统计死卡），再只读选中的卡片完成重写，**严禁**看到人类原章。
3. **散文差距，禁止打分**：差距报告必须并排引用两边原句讲清“具体哪一段/哪一句差在哪里、缺了什么叙事动作”，**严禁**输出“8.5/10”之类无信息量分数。
4. **每次只改 1–2 张卡**：单轮闭环只提议修订最痛的 1–2 张卡，避免一次性大改无法归因。

---

## 二、标准执行流程

### Step 1：划定留出书（如尚无 holdout）并准备盲测隔离路径

```powershell
# 若 inbox/holdout/ 尚为空，先从完全未拆过的新书里挑 1 本划入留出盲测池（自动拦截已拆书防泄题）
node scripts/agent-cli.ts set-holdout --book "<未拆新书名>"

# 准备盲测目录、人类原章切片与隔离路径
node scripts/agent-cli.ts eval-prep --book "<留出书名>" --chapter 1
```

该命令自动检查 holdout 守卫、切出 `human_file`、创建独立 `run_dir` 并返回 `skeleton_file`、`output_files` 与 `pool_cards_catalog`。

### Step 2：腐蚀（生成纯事件骨架）

- 若 `skeleton_exists === false`：
  - 读取 `prompts/01-corrupt-novel.md` 与 `human_file`；
  - 将原章剥离为**纯客观事件与信息节点骨架**（剔除原著文采、修辞、招牌动作与原句），保存到 `skeleton_file`。

### Step 3：双臂严格闭卷重建

- **方式 A · Antigravity 隔离并发子代理（推荐，零外部 API）**：
  - 同时调用两次 `invoke_subagent`（`TypeName: "self"`，两个独立上下文，**绝不传入 `human_file`**）：
    1. **Arm A 写手子代理**：只给 `skeleton_file` 与字数范围要求，把重写稿写入 `output_files.arm_a`；
    2. **Arm C 写手子代理**：只给 `skeleton_file`、`prompts/02-reconstruct-novel.md` 与 `pool_cards_catalog`。强制它先按 `description` 选出 `00_general_rules/` + 1–3 张最贴合的卡片、把选卡列表与理由写入 `output_files.reads_arm_c`（含 `CARDS_READ:` 标头），再读取这几张卡片完整内容，最后把重写稿写入 `output_files.arm_c`。
- **方式 B · 无头 API 自动跑（含可选 Arm B 历史 Git 冻结库三臂对照）**：
  ```powershell
  node scripts/closed-book-eval.ts --book "<留出书名>" --chapter 1 [--compare-git HEAD~1]
  ```

### Step 4：0-Token 量化对比 + 散文式差距诊断

```powershell
node scripts/agent-cli.ts eval-metrics --human "<human_file>" --arm-a "<arm_a>" --arm-c "<arm_c>"
```

随后主 Agent 读取 `prompts/03-loss-novel.md`、`human_file`、`arm_a`、`arm_c` 与 `reads_arm_c`，将完整对照报告写入 `output_files.eval_report`，必须包含：
1. 0-Token 量化对比表（段长、短段/长段占比、单句成段、对话占比、标点密度、AI 套话与廉价过渡词）；
2. Arm C 相比 Arm A **真正变好的具体段落对照**（引用两边原句，对应到具体命中的技法卡）；
3. Arm C 相比人类原章**仍然存在的 2–3 个最痛手艺差距**（引用两边原句，禁打分）；
4. **挑剔付费读者三问诊断**：① 哪一段最容易让读者出戏划走（隐性 AI 结构腔/水文/毒点）；② **遮名测试**（遮住说话人后角色声口是否千人一面）；③ 读到章尾愿不愿意付费点下一章、缺的那一口劲差在哪；
5. 选卡路由诊断（是否漏选了已有卡，还是缺少某类手艺卡）。

### Step 5：提出增量改卡建议（等待用户拍板）

按 `prompts/04-update-novel.md` 仅给出 **1–2 张最值得修改或新增的卡片草案**，汇报给用户；经用户确认后再修订、过 `lint-skill-pool.mjs` 并提交 `技法库/`，下一轮可用 `--compare-git HEAD~1` 复核退化/进步。
