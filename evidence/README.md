# 技法证据账本（`evidence/`）

本目录位于独立 Git 仓库 `技法库/` 之外，专门存放每张技法卡对应的**跨书证据索引**（保证卡片本体 ≤50 行且不含具体章号与复盘腔）。

## 记录规范

每条证据记录使用 JSONL 或 Markdown 表格，包含：
- `card`: 对应技法卡路径（如 `01_craft_elements/dialogue-subtext-pushpull.md`）
- `book`: 来源书名（内部自用，不外传）
- `chapter` / `locator`: 章节与行号定位
- `mechanism`: 抽象后的可迁移机制（不复刻原著设定与原句）
- `verified_books_count`: 已验证出现该机制的独立作品数（`≥2` 才可升级进 `00_general_rules/` 或通用 `01_craft_elements/`）
