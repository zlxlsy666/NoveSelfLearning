---
name: novelcraft
description: >-
  NovelCraft 拆书工坊总控入口与书库大管家。当用户要查看拆书进度、导入或扫描 inbox 小说、按流派/目录/状态筛选或批量删除书籍、清理孤儿书、给书分类，或一句话发起“拆书 / 跨书提炼 / 审技法卡 / 闭卷盲测 / 用技法库试写或诊稿”等跨阶段请求时使用。
---

# NovelCraft 总控路由与书库管理

本技能是 NovelCraft 五层拆书与技法吸收体系的总控入口，兼容 **Antigravity (`anti`)、DeepSeek Harness (`dsh`)、Claude Code、Codex、OpenCode**。

## CLI 定位约定（支持跨目录调用）

所有操作均通过统一 JSON CLI 执行：

```powershell
# 在本仓库目录内：
node scripts/agent-cli.ts <command> [options]

# 在其他任意工作目录内（全局链接调用时）：
node "$env:NOVELCRAFT_HOME/scripts/agent-cli.ts" <command> [options]
```

> 若设置了环境变量 `NOVELCRAFT_HOME`，CLI 会优先指向该目录；未设置时自动定位到脚本所在仓库根目录。

---

## 第一步：按用户意图快速路由

收到用户请求后，先判断属于哪一类，直接加载对应专职 Skill 或执行管理命令：

| 用户意图 | 下一步动作 |
|---|---|
| 查总进度、看拆了几本、还有几张候选卡 | 运行 `status`，用简洁摘要汇报 |
| 找书、筛选未拆/某流派/某目录的书 | 运行 `list`（配合 `--genre`、`--status`、`--query`、`--folder`、`--limit`） |
| 扫描新放入 `inbox/` 的 `.txt`/`.epub` | 运行 `plan --mode auto` |
| 删书、按 `inbox/` 目录批量清理、清孤儿书 | 先展示将受影响的书单/目录获确认，再执行 `delete-books` / `delete-folder` / `prune-orphans` |
| 给指定书目分类/改深度 | 单本少量走 `classify-slice` + `set-classification`；大批量可派 `dsh` 或跑 `scripts/classify-books.ts` |
| **拆书 / 取证 / 出单书报告与文风 DNA** | 加载 **`novelcraft-deconstruct`** |
| **跨书提炼 / 审候选卡入库 / 查重查死卡 / 导出写作包** | 加载 **`novelcraft-distill`** |
| **留出书闭卷盲测 / 验证技法库是否有效** | 加载 **`novelcraft-eval`** |
| **原创章纲试写 / 草稿体检与多轮诊稿** | 加载 **`novelcraft-write`** |

---

## 第二步：书库管理常用命令

```powershell
# 1. 全库与技法库总览（先跑这个摸底，永远不要一次列出几百本书炸上下文）
node scripts/agent-cli.ts status

# 2. 条件分页查询书单
node scripts/agent-cli.ts list --status pending --genre 玄幻 --limit 20

# 3. 查看 inbox/ 1-3 级目录占用与书数
node scripts/agent-cli.ts folders --depth 3

# 4. 扫描 inbox/ 增量建索引与切批规划（0 Token，自动跳过异常文件）
node scripts/agent-cli.ts plan --mode auto

# 5. 安全清理（破坏性操作前务必先向用户列出清单确认）
node scripts/agent-cli.ts prune-orphans --dry-run
node scripts/agent-cli.ts delete-books --books "书1,书2"
node scripts/agent-cli.ts delete-folder --folder "子目录相对路径" --purge-library
```

---

## 第三步：原生免 API 书籍分类流程

当用户要求给几本书定流派/拆书深度而不走外部 API 时：
1. 调用 `classify-slice --book "<书名>" --chapters 3 --max-chars 6000` 获取开篇切片与量化指标；
2. 判断 `primary_genre`（准确中文流派名）、`channel`（男频/女频/双通道）、`recommended_mode`（`golden` / `sampled` / `arc` / `full`）与 3 条具体 `craft_focus`；
3. 调用 `set-classification --book "<书名>" --genre "..." --channel "..." --mode "..." --focus "点1,点2,点3"` 落盘；
4. 若需给几十本以上未分类书批跑，可在 Antigravity 中委派 `dsh_execute` 分批处理，或运行 `node scripts/classify-books.ts --inbox inbox`。

---

## 硬性约束

- **绝对防抄袭**：任何面向写作的产出不得携带原著书名、人名或 >15 字原文摘抄。
- **不碰 Holdout**：`inbox/holdout/` 的书只能进 `novelcraft-eval`，严禁拉去拆书或提炼。
- **批量跳过已完成**：批量任务默认跳过已有 `拆文报告.md` 与 `文风DNA.md` 的书；仅单本明确要求重拆时允许重跑。
- **Web UI 降级为可选**：除非用户明确要求打开网页看板，否则一律直接用 Skills + CLI 在对话中完成全部交互。
