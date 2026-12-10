# 批量小说投放箱（`inbox/`）

本目录已被 `.gitignore` 忽略，**严禁将受版权保护的小说全文提交至仓库**。

## 目录规范

- `inbox/*.txt`（或子目录分类，除 `holdout/` 外）：**待拆书池**。放进来的 `.txt` 会自动进入全库体检、AI 批量取证、报告生成与跨书技法提炼。
- `inbox/holdout/*.txt`：**留出盲测书池**。放在这里的小说**只做 0 Token 索引与量化体检，永久禁止进入 AI 拆书与技法库训练**，专门留作后续闭卷重建盲测验收（防数据污染）。

## 快速命令

```powershell
# 1. 0 Token 预分类体检、生成横评看板与待跑队列（默认 auto 由AI定每本深度）
node scripts/batch-plan.ts --inbox inbox --mode auto

# 2. 探测 OpenCode Go DeepSeek 账号可用模型
node scripts/batch-api-runner.ts --check-models

# 3. 不花钱预演（查看预估 Token 与批次数）
node scripts/batch-api-runner.ts --inbox inbox --mode auto --dry-run

# 4. 启动 OpenCode Go DeepSeek 全自动批量拆书（AI 先自动分类定档再并发深拆）
node scripts/batch-api-runner.ts --inbox inbox --mode auto --concurrency 3 --max-tokens 5000000
```
