#!/usr/bin/env node
/**
 * 将本项目 .agents/skills/novelcraft* 通过目录联接（Windows Junction / POSIX Symlink）
 * 安装到全局 ~/.agents/skills/，使 Antigravity、DSH、Claude Code、Codex、OpenCode
 * 在任意写作项目目录中都能直接唤起 NovelCraft 技法库与五层流程。
 *
 * 用法:
 *   node scripts/install-skills.mjs [--uninstall] [--target <dir>]
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, "..");
const SRC_ROOT = path.join(REPO_ROOT, ".agents", "skills");

const argv = process.argv.slice(2);
const uninstall = argv.includes("--uninstall");
const targetIdx = argv.indexOf("--target");
const targetRoot =
  targetIdx !== -1 && argv[targetIdx + 1]
    ? path.resolve(argv[targetIdx + 1])
    : path.join(os.homedir(), ".agents", "skills");

if (!fs.existsSync(SRC_ROOT)) {
  console.error(`找不到源 Skills 目录: ${SRC_ROOT}`);
  process.exit(1);
}

const skillNames = fs
  .readdirSync(SRC_ROOT, { withFileTypes: true })
  .filter((e) => e.isDirectory() && e.name.startsWith("novelcraft"))
  .map((e) => e.name)
  .sort();

fs.mkdirSync(targetRoot, { recursive: true });
const results = [];

for (const name of skillNames) {
  const src = path.join(SRC_ROOT, name);
  const dst = path.join(targetRoot, name);

  const exists = fs.existsSync(dst) || (() => {
    try {
      fs.lstatSync(dst);
      return true;
    } catch {
      return false;
    }
  })();

  if (uninstall) {
    if (exists) {
      fs.rmSync(dst, { recursive: true, force: true });
      results.push({ skill: name, action: "uninstalled", target: dst });
    } else {
      results.push({ skill: name, action: "not_found", target: dst });
    }
    continue;
  }

  if (exists) {
    const stat = fs.lstatSync(dst);
    if (stat.isSymbolicLink()) {
      const curTarget = path.resolve(path.dirname(dst), fs.readlinkSync(dst));
      if (curTarget.toLowerCase() === src.toLowerCase()) {
        results.push({ skill: name, action: "already_linked", target: dst, source: src });
        continue;
      }
      fs.rmSync(dst, { recursive: true, force: true });
    } else {
      fs.rmSync(dst, { recursive: true, force: true });
    }
  }

  const linkType = process.platform === "win32" ? "junction" : "dir";
  fs.symlinkSync(src, dst, linkType);
  results.push({ skill: name, action: "linked", link_type: linkType, target: dst, source: src });
}

process.stdout.write(
  JSON.stringify(
    {
      ok: true,
      source_root: SRC_ROOT,
      target_root: targetRoot,
      count: results.length,
      results,
    },
    null,
    2
  ) + "\n"
);
