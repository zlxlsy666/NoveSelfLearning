# NovelCraft 拆书工坊 · 跨 Agent 使用指南

**NovelCraft** 是一个**零第三方依赖**的小说拆解、技法抽象提炼、闭卷盲测与原创写作工作台（基于 Node.js 24 原生 TypeScript 运行，无需 `npm install`，无需 Python）。

它以 **Skills + Agent 协议 + 统一 CLI** 为一等公民，支持 **Antigravity (`anti`)、DeepSeek Harness (`dsh`)、Claude Code、Codex、OpenCode** 等任意 Agent 直接使用或混合协作；同时保留本地 Web UI 作为可选只读/辅助查看器。

核心铁律只有一句话：**只学抽象手艺，绝不抄袭搬运**。

- **拆解有依据**：任何 Agent 产出的取证都必须经过 `agent-cli.ts save-batch` 做 0-Token 原文连续片段与章号回查，杜绝编造引文。
- **提炼全脱敏**：进入 `技法库/`、导出写作包或注入试写的，**只有抽象写作法则与可选的脱敏纯数字节奏靶点**，绝不包含原著书名、人名、设定或 >15 字原文摘抄。
- **练功可验证**：用 `inbox/holdout/` 留出新书做「闭卷腐蚀-重建盲测（空白基线 vs 当前技法库）」，靠量化指标与非打分差距报告证明技法真有效。

---

## 一、环境准备与全局安装

- **运行环境**：Node.js v24+（本机已验证 `v24.14.0`）
- **项目内 Skills**：已内置于 `.agents/skills/novelcraft*` 与根目录 [`AGENTS.md`](AGENTS.md)
- **一键链接到全局 `~/.agents/skills/`**（让你在其他任意写书项目目录里也能直接调用本技法库写稿/诊稿）：

```powershell
node scripts/install-skills.mjs
```

> 如需取消全局链接，运行 `node scripts/install-skills.mjs --uninstall`。

---

## 二、5 个模块化 Skills 怎么用（直接对话，不用点网页）

只要在 **Antigravity、DSH、Claude Code、Codex 或 OpenCode** 中直接说人话，就会自动激活对应 Skill：

| Skill | 适用场景 | 典型自然语言指令示例 |
|---|---|---|
| `novelcraft` | 查进度、扫 `inbox/`、按流派/目录筛选或批量删书、清孤儿书、分类 | “看看拆书工坊现在的状态”“列出玄幻目录下还没拆的前 10 本”“把悬疑那个目录连同拆文库一起清掉” |
| `novelcraft-deconstruct` | L1+L2 拆书、六维防伪取证、滚动弧线、单书拆文报告与文风 DNA | “用 dsh 把《庆余年》和《雪中悍刀行》按采样档拆了”“重拆《傲世九重天》” |
| `novelcraft-distill` | L3 跨书/跨流派提炼、候选卡逐张审批入库、查重/死卡体检、导出写作包 | “把现在待审的 7 张候选卡讲一下，帮我看看哪些值得入库、哪些重叠”“导出成通用写作 SKILL.md” |
| `novelcraft-eval` | L4 留出书闭卷盲测（严格隔离原章）、Arm A vs Arm C 量化与散文差距诊断 | “拿留出书第 1 章跑一次闭卷盲测，看看新入库的卡有没有拉低长段率和 AI 味” |
| `novelcraft-write` | L5 原创章纲试写、草稿体检诊稿与多轮精修（**任意写作目录全局可用**） | “按这个章纲试写第一章，节奏参考《傲世九重天》”“帮我体检并逐段诊断 `./ch01.md`” |

---

## 三、不同 Agent 的推荐用法

### 1. Antigravity + DSH 混合协作（默认推荐，性价比最高）
- 你在 **Antigravity** 中直接提需求：
  - **高判断力活**（审候选卡、去重合并、闭卷差距诊断、原创试写与多轮改稿）由 Antigravity 主模型亲自把关；
  - **重体力 / 吃长文活**（多批次原文取证、批量分类、长篇 30 章滚动弧线压缩）由 Antigravity 通过 `dsh_execute` 委派本地 **DeepSeek Harness (`dsh`)** 执行，既省高阶额度又无需折腾外部 API 代理。

### 2. 直接在终端用 `dsh` / Claude Code / Codex / OpenCode
进入本仓库目录打开任意 Agent，它会自动读取 [`AGENTS.md`](AGENTS.md) 和 `.agents/skills/novelcraft*`，调用同一套 `scripts/agent-cli.ts` 独立完成全流程，且与 Antigravity **100% 共享断点与产物**。

### 3. 在其他写作目录直接调用技法库写稿/诊稿
链接全局 Skills 后，在任何新小说目录里直接说：
> “用 `novelcraft-write` 按我的技法库试写这个章纲……” 或 “帮我用技法库诊一下当前目录的 `chapter1.md`”

`agent-cli.ts` 会自动定位本仓库的 `技法库/`，同时按你当前写作目录解析 `--file`。

### 4. 大批量无人值守挂机（几十~百本书，可选走外部 API）
如果你需要一次挂后台跑几十上百本书，仍可配置 `.env`（复制 `.env.example`，支持 OpenCode Go / DeepSeek 官方 API）运行无头并发脚本：

```powershell
# 批量自动跳过已完成书籍；单本重拆可加 --rerun-done
node scripts/batch-api-runner.ts --book "书1,书2" --mode auto --concurrency 3
node scripts/cross-book-distill.ts --min-books 2 --auto-api
```

---

## 四、统一 Agent CLI 速查（`scripts/agent-cli.ts`）

所有命令输出干净 JSON，支持任意 Agent 或手工脚本调用：

```powershell
# 全库、技法库与待审候选卡总览
node scripts/agent-cli.ts status

# 条件分页查书 / 查看 inbox 1-3 级目录 / 扫描新书
node scripts/agent-cli.ts list --status pending --genre 玄幻 --limit 20
node scripts/agent-cli.ts folders --depth 3
node scripts/agent-cli.ts plan --mode auto

# 单书高光窗口精拆（默认策略，省 95%+ Token：名场面定位 + 分层探针 + 精准切批）
node scripts/agent-cli.ts locate-scenes --book "书名" --keywords "名场面1,名场面2,名场面3" --before 2 --after 2 --opening 8
node scripts/agent-cli.ts scout-chapters --book "书名" --count 6 --strategy mixed --before 2 --after 2
node scripts/agent-cli.ts plan-windows --book "书名" --windows "1-8,124-128,310-314"

# 单书原生拆书闭环（免外部 API，强制 0-Token 原文防伪回查）
node scripts/agent-cli.ts book-status --book "书名"
node scripts/agent-cli.ts next-batch --book "书名"
node scripts/agent-cli.ts save-batch --book "书名" --batch-id "<id>" --input "<jsonl>"
node scripts/agent-cli.ts aggregate-prep --book "书名"

# 跨书提炼、候选卡审批入库、健康审计与反抄袭导出
node scripts/agent-cli.ts distill-prep --min-books 2
node scripts/agent-cli.ts candidates
node scripts/agent-cli.ts pool-audit
node scripts/agent-cli.ts adopt-card --candidate "01_craft_elements/xxx.md" --commit
node scripts/agent-cli.ts export-pack --format skill --name my-novel-craft

# 闭卷盲测 & 原创写作/诊稿
node scripts/agent-cli.ts eval-prep --book "留出书名" --chapter 1
node scripts/agent-cli.ts write-context --genre 都市 --rhythm-book "傲世九重天"
node scripts/agent-cli.ts check-draft --file path/to/draft.md --rhythm-book "傲世九重天"
```

---

## 五、可选本地 Web 查看器（非必需）

如果你偶尔想在浏览器里可视化翻看拆文报告、量化体检表或证据账本，仍可随时双击 [`start-ui.bat`](start-ui.bat) 或运行：

```powershell
node scripts/ui-server.ts --port 3737
```

然后访问 **http://127.0.0.1:3737**。所有数据与 Skills/CLI 完全互通。

---

## 六、目录结构与隐私安全

- `AGENTS.md` & `.agents/skills/`：跨 Agent 守则与 5 个模块化 Skills（纳入 Git）
- `scripts/agent-cli.ts` & `scripts/`：零依赖核心引擎（纳入 Git）
- `inbox/` & `inbox/holdout/`：原始 `.txt`/`.epub`（单份存放不重复拷贝，已忽略不上传）
- `拆文库/` & `data/` & `runs/` & `exports/`：拆解证据、报告、盲测与导出（已忽略不上传）
- `技法库/`：独立 Git 仓库，所有入库与提交均强制经过 `lint-skill-pool.mjs` 反抄袭与格式门禁
- `.env`：本地 API 密钥与代理配置（已忽略，绝不上传）
