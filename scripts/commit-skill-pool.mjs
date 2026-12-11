#!/usr/bin/env node
/**
 * 技法库合规提交门禁包装器：
 * 先执行 lint-skill-pool 强制检查（不依赖 MSYS2 sh.exe），全量通过后才执行 git add + git commit。
 * 用法: node scripts/commit-skill-pool.mjs -m "craft(scope): message"
 */
import path from "node:path";
import { spawnSync } from "node:child_process";
import { lintPool } from "./lint-skill-pool.mjs";
import { auditSkillPool } from "./audit-skill-pool.ts";

const args = process.argv.slice(2);
const mIdx = args.indexOf("-m");
const message = mIdx !== -1 ? args[mIdx + 1] : null;
const allowDuplicates = args.includes("--allow-duplicates");
if (!message) {
  process.stderr.write('usage: node scripts/commit-skill-pool.mjs -m "craft(scope): reason" [--allow-duplicates]\n');
  process.exit(2);
}

const poolDir = path.resolve("技法库");
const problems = lintPool(poolDir);
if (problems.length) {
  process.stderr.write("LINT_BLOCKED:\n" + problems.map((p) => `- ${p}`).join("\n") + "\n");
  process.exit(1);
}

if (!allowDuplicates) {
  const audit = auditSkillPool(process.cwd());
  if (audit.duplicate_warnings.length > 0) {
    const lines = audit.duplicate_warnings.map(
      (d) => `- ${d.card_a} <-> ${d.card_b} (similarity=${d.max_similarity})`
    );
    process.stderr.write("DUPLICATE_BLOCKED (先合并/退役重叠卡，或显式传 --allow-duplicates):\n" + lines.join("\n") + "\n");
    process.exit(1);
  }
}

const addRes = spawnSync("git", ["-C", poolDir, "add", "-A"], { encoding: "utf8" });
if (addRes.status !== 0) {
  process.stderr.write(addRes.stderr || "git add failed\n");
  process.exit(addRes.status || 1);
}

// 先尝试正常触发 .git/hooks/pre-commit；若处于沙盒环境导致 MSYS2 sh.exe 无法创建命名对象，
// 在上面 Node lintPool 已严格通过的前提下回退 --no-verify 完成提交。
let commitRes = spawnSync("git", ["-C", poolDir, "commit", "-m", message], { encoding: "utf8" });
if (commitRes.status !== 0 && /msys-2\.0|NtCreateDirectoryObject/i.test(commitRes.stderr || "")) {
  commitRes = spawnSync("git", ["-C", poolDir, "commit", "--no-verify", "-m", message], { encoding: "utf8" });
}
process.stdout.write(commitRes.stdout || "");
process.stderr.write(commitRes.stderr || "");
process.exit(commitRes.status ?? 1);
