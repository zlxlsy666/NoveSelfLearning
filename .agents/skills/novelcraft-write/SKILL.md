---
name: novelcraft-write
description: >-
  NovelCraft L5 原创试写与多轮诊稿技能（支持在任意写作项目目录跨仓调用）。当用户给出原创章纲要求用技法库试写样章、或粘贴/指定自己的小说草稿要求按技法库和节奏指标做体检诊稿与多轮改稿时使用。严格反抄袭，只使用抽象写作原则与可选脱敏纯数字节奏靶点。
---

# NovelCraft L5 · 原创试写与多轮诊稿

本技能把你沉淀在 `技法库/` 中的抽象写作手艺直接带入**任意写作目录**，支持在对话中连续多轮试写、量化体检与逐段精修。

> **跨目录可用**：即使你当前不在 `NoveSelfLearning` 仓库里，本技能也会通过 `$env:NOVELCRAFT_HOME/scripts/agent-cli.ts`（或本 `SKILL.md` 真实路径向上定位 `../../../scripts/agent-cli.ts`）自动加载最新的 `技法库/`，同时把 `--file` 按你当前写作目录解析。

---

## 一、反抄袭铁律

- **绝不**带入、提及或模仿任何已拆原著的书名、人物名、设定专词、剧情桥段或原句；
- 若用户指定了 `--rhythm-book`（例如“节奏参考《傲世九重天》”），只读取 `write-context` 返回的**脱敏纯数字节奏靶点**（段长中位数、短段占比、对话占比、标点克制度），绝不读取原著文本或报告。

---

## 二、模式 A · 原创章纲试写（Draft）

当用户提供原创章纲 / 场景梗概并要求写样章时：

1. **加载抽象技法上下文（0 外部 API）**：
   ```powershell
   node scripts/agent-cli.ts write-context [--genre "<题材>"] [--rhythm-book "<节奏参考书名>"] [--cards "<指定卡片路径>"]
   ```
2. **先做透明选卡**：从返回的 `cards` 中挑选全部 `00_general_rules/` + 最贴合本章场景的 2–4 张 `01_craft_elements/` / `02_genre_specifics/`，先用一句话告诉用户本次将启用哪几张技法卡（以及是否叠加了脱敏纯数字节奏靶点）。
3. **起草原创正文**：严格遵守每张选中卡的 `rules` 与节奏靶点，完全围绕用户原创设定与角色落笔。
4. **0-Token 量化与逐段病灶自检**：
   - 将初稿写入临时文件（或目标草稿文件）并执行：
     ```powershell
     node scripts/agent-cli.ts check-draft --file "<草稿路径>" [--rhythm-book "<节奏参考书名>"]
     ```
   - 若 `metrics.ai_slop_total > 0`、`diagnosis.structural_ai_total > 0`、`diagnosis.ending_has_summary_slop === true` 或存在 `severity: "high"` 病灶，**只针对 `diagnosis.hotspots` 指向的具体段号做微创修磨并复检**，不动已经写好的流畅段落。
   - 若正在起草或修改开篇前 3 章，额外跑一次签约编辑视角体检：
     ```powershell
     node scripts/agent-cli.ts golden-three --file "<前3章草稿路径>"
     ```
5. **交付**：输出正文 + 极简量化体检摘要（字数、段长中位数、短段/长段比、对话比、AI 套话/廉价过渡词命中数），询问用户下一轮想从哪条维度继续拉紧（如对白推拉、章末卡点、压放节奏）。

---

## 三、模式 B · 草稿体检与手术级诊稿（Critique）

当用户粘贴一段正文或给出草稿文件路径要求诊稿时：

1. **同步运行上下文加载与 0-Token 量化体检**：
   ```powershell
   node scripts/agent-cli.ts write-context [--genre "<题材>"] [--rhythm-book "<节奏参考书名>"]
   node scripts/agent-cli.ts check-draft --file "<草稿路径>" [--rhythm-book "<节奏参考书名>"]
   ```
   （若用户直接在对话框粘贴文本，可先写入临时文件或用 `--text` 传入。）
2. **输出三段式诊稿报告（保留作者原声，按 `diagnosis.hotspots` 做微创手术，不强行整章代写覆盖）**：
   - **量化与隐性 AI 病灶雷达**：段长、短段/长段占比、对话占比、显性/隐性 AI 结构腔（`不是…而是…`、对白情绪副词、段尾升华）、连续说明灌水区、纯对白缺动作区，以及精确到段号的 `hotspots` 清单；
   - **对照技法库与毒点红线的逐段手术建议**：指出具体段号与原句、触发了哪条技法或毒点规则（含**遮名测试**检查角色声口是否趋同）、给出 1–2 个保留作者口吻的局部改写示范；
   - **保留亮点**：明确指出草稿中已经写得好的地方，避免改稿改丢原作灵气。
3. **多轮迭代**：用户确认要改哪些点后，再按指定范围局部重写并复跑 `check-draft` 验证指标改善。
