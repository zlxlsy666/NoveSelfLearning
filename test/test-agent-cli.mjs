#!/usr/bin/env node
/**
 * NovelCraft 跨 Agent CLI 与 Skills 全链路自动化验收测试（零外部依赖、全隔离临时目录，不污染真实书库）。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TEST_DIR, "..");
const CLI_PATH = path.join(REPO_ROOT, "scripts", "agent-cli.ts");

function runCli(args, { cwd = REPO_ROOT, expectFail = false } = {}) {
  const res = spawnSync(process.execPath, [CLI_PATH, ...args], {
    cwd,
    encoding: "utf8",
  });
  if (!expectFail && res.status !== 0) {
    throw new Error(`CLI failed (exit=${res.status}) for [${args.join(" ")}]:\nSTDOUT: ${res.stdout}\nSTDERR: ${res.stderr}`);
  }
  if (expectFail && res.status === 0) {
    throw new Error(`Expected CLI failure for [${args.join(" ")}], but got exit=0:\n${res.stdout}`);
  }
  return { status: res.status, json: JSON.parse(res.stdout) };
}

function makeSampleNovel(hero, place) {
  return [
    `第1章 风起${place}`,
    "",
    `雨点砸在青石板上，${hero}把那半截断剑塞进袖口，抬眼盯住门外的灯笼。`,
    "",
    `“三息之内，交出名册。”门外人压低声音。`,
    "",
    `${hero}没答话，反手把茶盏扣在桌上，茶水顺着桌沿滴进火盆，嗤地冒起一股白烟。`,
    "",
    `窗纸外的人影顿了半拍。`,
    "",
    `第2章 暗潮落子`,
    "",
    `二楼木梯吱呀一声响，账房先生拎着算盘停在拐角，眼皮都没抬。`,
    "",
    `“旧账还没算清，新客就急着登门？”${hero}把铜钱按在掌心转了两圈。`,
    "",
    `账房指尖停在最上面那颗算珠上，笑意收得一干二净。`,
    "",
  ].join("\n");
}

function run() {
  // 1. 校验 AGENTS.md 与 5 个 Skill 的结构与 YAML frontmatter
  assert.ok(fs.existsSync(path.join(REPO_ROOT, "AGENTS.md")), "AGENTS.md missing");
  const expectedSkills = [
    "novelcraft",
    "novelcraft-deconstruct",
    "novelcraft-distill",
    "novelcraft-eval",
    "novelcraft-write",
  ];
  for (const name of expectedSkills) {
    const p = path.join(REPO_ROOT, ".agents", "skills", name, "SKILL.md");
    assert.ok(fs.existsSync(p), `Missing skill: ${p}`);
    const raw = fs.readFileSync(p, "utf8");
    const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(raw);
    assert.ok(m, `Invalid YAML frontmatter in ${name}`);
    assert.match(m[1], new RegExp(`^name:\\s*${name}\\s*$`, "m"), `Skill name mismatch in ${name}`);
    assert.match(m[1], /^description:/m, `Missing description in ${name}`);
  }
  console.log("[PASS] 1. AGENTS.md 与 5 个 Skills frontmatter 校验通过");

  // 2. 跨目录调用测试（模拟用户在另一个写书项目目录中调用 write-context 和 check-draft）
  const extDir = fs.mkdtempSync(path.join(os.tmpdir(), "novelcraft-ext-writer-"));
  try {
    const draftPath = path.join(extDir, "ch01-draft.md");
    fs.writeFileSync(
      draftPath,
      "雨落下来，他把钥匙放回柜台。\n\n“你确定要签？”对面那人盯着他的手。\n\n他没抬头，指节在纸页上敲了两下。\n",
      "utf8"
    );
    const wc = runCli(["write-context", "--rhythm-book", "傲世九重天"], { cwd: extDir }).json;
    assert.equal(wc.ok, true);
    assert.ok(wc.cards_count >= 1, "should load real pool cards from NOVELCRAFT_HOME");
    assert.ok(!wc.rhythm_targets_text.includes("傲世九重天"), "rhythm_targets_text must NOT leak book title!");

    const cd = runCli(["check-draft", "--file", "./ch01-draft.md", "--rhythm-book", "傲世九重天"], { cwd: extDir }).json;
    assert.equal(cd.ok, true);
    assert.ok(cd.metrics.chars > 30);
    assert.equal(cd.metrics.ai_slop_total, 0);
    assert.equal(cd.rhythm_targets_used, true);
    assert.ok(cd.rhythm_deltas && typeof cd.rhythm_deltas.para_len_median === "number");
    console.log("[PASS] 2. 跨目录调用 write-context（反抄袭脱敏）与 check-draft 相对路径解析通过");
  } finally {
    fs.rmSync(extDir, { recursive: true, force: true });
  }

  // 3. 完整隔离沙盒工作区测试 L1 -> L2 -> L3 -> L4 -> L5 + 清理
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "novelcraft-sandbox-"));
  try {
    fs.mkdirSync(path.join(sandbox, "inbox", "玄幻测试"), { recursive: true });
    fs.mkdirSync(path.join(sandbox, "inbox", "都市测试"), { recursive: true });
    fs.mkdirSync(path.join(sandbox, "inbox", "holdout"), { recursive: true });
    fs.mkdirSync(path.join(sandbox, "技法库", "00_general_rules"), { recursive: true });
    fs.mkdirSync(path.join(sandbox, "runs", "cross-book-candidates", "01_craft_elements"), { recursive: true });

    fs.writeFileSync(path.join(sandbox, "inbox", "玄幻测试", "剑影测试.txt"), makeSampleNovel("陆沉", "青州"), "utf8");
    fs.writeFileSync(path.join(sandbox, "inbox", "都市测试", "商海测试.txt"), makeSampleNovel("周明", "临江"), "utf8");
    fs.writeFileSync(path.join(sandbox, "inbox", "holdout", "盲测新书.txt"), makeSampleNovel("苏禾", "北港"), "utf8");

    fs.writeFileSync(
      path.join(sandbox, "技法库", "00_general_rules", "base-rhythm.md"),
      "---\ndescription: 通用短段节奏与去套话铁律，适用于一切中文网文起草与精修。\n---\n\n## Rules\n\n单段控制在三句以内，用动作代替空泛心理总结。\n",
      "utf8"
    );

    const R = ["--root", sandbox];

    // L1: plan + status + list + folders
    const planRes = runCli(["plan", "--mode", "golden", ...R]).json;
    assert.equal(planRes.ok, true);
    assert.equal(planRes.books_total, 3);
    assert.equal(planRes.books_holdout, 1);

    const statusRes = runCli(["status", ...R]).json;
    assert.equal(statusRes.library.books_total, 3);
    assert.equal(statusRes.library.holdout, 1);

    const listRes = runCli(["list", "--folder", "玄幻测试", ...R]).json;
    assert.equal(listRes.total_matched, 1);
    assert.equal(listRes.books[0].book, "剑影测试");

    const foldersRes = runCli(["folders", "--depth", "2", ...R]).json;
    assert.ok(foldersRes.folders.some((f) => f.rel_path === "玄幻测试" && f.file_count === 1));

    // Native classification
    const clsSlice = runCli(["classify-slice", "--book", "剑影测试", ...R]).json;
    assert.ok(clsSlice.opening_slice.includes("陆沉"));
    runCli(["set-classification", "--book", "剑影测试", "--genre", "传统玄幻", "--mode", "golden", "--focus", "开篇钩子,微动作", ...R]);
    runCli(["set-classification", "--book", "商海测试", "--genre", "都市商战", "--mode", "golden", ...R]);

    // L2: next-batch + quote grounding REJECT fabricated quote + ACCEPT real quote
    const nb = runCli(["next-batch", "--book", "剑影测试", ...R]).json;
    assert.equal(nb.done, false);
    assert.ok(nb.batch_id);

    // Holdout must be blocked from next-batch
    runCli(["next-batch", "--book", "盲测新书", ...R], { expectFail: true });

    const badJsonl = path.join(sandbox, "bad.jsonl");
    fs.writeFileSync(
      badJsonl,
      JSON.stringify({
        chapter: 1,
        locator: "第1章｜行1-3",
        dim: "micro_action_char",
        quote: "这是一句完全捏造出来的假引文原文里根本没有",
        claim: "假测试",
        basis: "原文锚点",
      }) + "\n",
      "utf8"
    );
    const badSave = runCli(["save-batch", "--book", "剑影测试", "--batch-id", nb.batch_id, "--input", badJsonl, ...R], {
      expectFail: true,
    });
    assert.equal(badSave.json.ok, false);
    assert.equal(badSave.json.stage, "quote_grounding");

    const goodJsonl = path.join(sandbox, "good.jsonl");
    fs.writeFileSync(
      goodJsonl,
      JSON.stringify({
        chapter: 1,
        locator: "第1章｜行3-7",
        dim: "micro_action_char",
        quote: "反手把茶盏扣在桌上，茶水顺着桌沿滴进火盆",
        claim: "不接对方威胁台词，直接用扣茶盏起白烟的物理动作反压气场",
        basis: "原文锚点",
      }) + "\n",
      "utf8"
    );
    const goodSave = runCli(["save-batch", "--book", "剑影测试", "--batch-id", nb.batch_id, "--input", goodJsonl, ...R]).json;
    assert.equal(goodSave.ok, true);
    assert.equal(goodSave.grounded_count, 1);
    assert.equal(goodSave.batches_pending, 0);

    // Save batch for 2nd book too so cross-genre distill has 2 genres
    const nb2 = runCli(["next-batch", "--book", "商海测试", ...R]).json;
    const goodJsonl2 = path.join(sandbox, "good2.jsonl");
    fs.writeFileSync(
      goodJsonl2,
      JSON.stringify({
        chapter: 2,
        locator: "第2章｜行14-16",
        dim: "micro_action_char",
        quote: "账房指尖停在最上面那颗算珠上，笑意收得一干二净",
        claim: "用指尖骤停与收笑的微动作传递对手警惕，无需心理旁白",
        basis: "原文锚点",
      }) + "\n",
      "utf8"
    );
    runCli(["save-batch", "--book", "商海测试", "--batch-id", nb2.batch_id, "--input", goodJsonl2, ...R]);

    const agg = runCli(["aggregate-prep", "--book", "剑影测试", ...R]).json;
    assert.equal(agg.evidence_count, 1);

    // L3: distill-prep (must exclude holdout!), adopt-card lint gate, export-pack anti-plagiarism
    const dp = runCli(["distill-prep", "--min-books", "2", ...R]).json;
    assert.equal(dp.books_count, 2);
    assert.equal(dp.genres_count, 2);
    assert.ok(!dp.books.some((b) => b.book === "盲测新书"), "holdout book leaked into distill-prep!");

    // Lint rejects candidate with book title
    const dirtyCand = path.join(sandbox, "runs", "cross-book-candidates", "01_craft_elements", "dirty.md");
    fs.writeFileSync(
      dirtyCand,
      "---\ndescription: 违规测试卡\n---\n\n## Rules\n\n参考《剑影测试》的写法。\n",
      "utf8"
    );
    runCli(["adopt-card", "--candidate", "01_craft_elements/dirty.md", ...R], { expectFail: true });
    runCli(["reject-card", "--candidate", "01_craft_elements/dirty.md", ...R]);

    const cleanCand = path.join(sandbox, "runs", "cross-book-candidates", "01_craft_elements", "action-pressure.md");
    fs.writeFileSync(
      cleanCand,
      "---\ndescription: 适用于对峙场次中用物理微动作代替台词争辩压住节奏；不适用于纯说明段。\n---\n\n## Rules\n\n面对威胁或试探时，先用具体器物或手部动作制造声响或停顿，再决定是否开口。\n",
      "utf8"
    );
    const adoptRes = runCli(["adopt-card", "--candidate", "01_craft_elements/action-pressure.md", ...R]).json;
    assert.equal(adoptRes.ok, true);

    const expPath = path.join(sandbox, "exports", "test-skill.md");
    const expRes = runCli(["export-pack", "--format", "skill", "--rhythm-book", "剑影测试", "--out", expPath, ...R]).json;
    assert.equal(expRes.ok, true);
    const expText = fs.readFileSync(expPath, "utf8");
    assert.ok(!expText.includes("剑影测试"), "exported pack leaked source book title!");
    assert.ok(expText.includes("脱敏量化节奏目标"));

    // L4: eval-prep holdout guard + eval-metrics
    runCli(["eval-prep", "--book", "剑影测试", "--chapter", "1", ...R], { expectFail: true });
    const ep = runCli(["eval-prep", "--book", "盲测新书", "--chapter", "1", ...R]).json;
    assert.equal(ep.ok, true);
    assert.equal(ep.is_holdout, true);
    assert.ok(fs.existsSync(ep.human_file));

    const armA = path.join(ep.run_dir, "armA.md");
    const armC = path.join(ep.run_dir, "armC.md");
    fs.writeFileSync(armA, "他眼中闪过一丝冷意，嘴角勾起一抹弧度，总而言之气氛顿时变得非常紧张。\n", "utf8");
    fs.writeFileSync(armC, "雨点砸在瓦片上。\n\n他把杯子轻轻放下。\n\n“把名册交出来。”\n", "utf8");
    const em = runCli(["eval-metrics", "--human", ep.human_file, "--arm-a", armA, "--arm-c", armC, ...R]).json;
    assert.equal(em.ok, true);
    assert.ok(em.metrics.arm_a.ai_slop_total > em.metrics.arm_c.ai_slop_total);

    // Cleanup: delete-folder + prune-orphans
    fs.rmSync(path.join(sandbox, "inbox", "玄幻测试", "剑影测试.txt"));
    const poDry = runCli(["prune-orphans", "--dry-run", ...R]).json;
    assert.equal(poDry.orphan_count, 1);
    const poReal = runCli(["prune-orphans", ...R]).json;
    assert.equal(poReal.orphan_count, 1);
    assert.ok(!fs.existsSync(path.join(sandbox, "拆文库", "剑影测试")));

    console.log("[PASS] 3. 全隔离沙盒 L1->L2(防伪拒收+通过)->L3(留出隔离+反抄袭门禁+导出)->L4(留出守卫+双臂量化)->清理 全链路通过");

    // 4. 高光窗口猎手测试（locate-scenes / scout-chapters / plan-windows / spotlight 持久化）
    const longChapters = [];
    for (let c = 1; c <= 40; c += 1) {
      if (c === 25) {
        longChapters.push(
          `第25章 虚天殿夺宝死战`,
          "",
          `寒气席卷整座大殿！虚天殿深处的玄玉台轰然炸裂！`,
          `“东西归我了！”对手怒吼！`,
          `“你拿得走吗？”他反手祭出剑阵！`,
          `全场修士齐齐色变，夺宝混战彻底爆发！虚天殿穹顶碎石如雨砸落！`,
          `一剑斩断锁链！他抓起灵匣纵身退入雾中，身后怒喝震天！`,
          `“拦住他！”“别让他逃出虚天殿！”`,
          `他头也不回，袖口微震，三道符箓同时炸开，火浪吞没了半条长廊！`,
          ""
        );
      } else {
        longChapters.push(
          `第${c}章 平常修行第${c}日`,
          "",
          `清晨雾气散去，他在院子里打坐调息，整理了手头的灵石与丹药账目，随后去坊市换了些常见药材，傍晚回到洞府继续研读功法玉简，记录了今日灵气运转的细微偏差。`,
          `夜色渐深，院外虫鸣阵阵，他把门栓落好，盘膝运转周天直至天明，一切平静无波。`,
          ""
        );
      }
    }
    fs.writeFileSync(path.join(sandbox, "inbox", "玄幻测试", "长篇高光测试.txt"), longChapters.join("\n"), "utf8");
    const planLong = runCli(["plan", "--mode", "spotlight", ...R]).json;
    assert.equal(planLong.ok, true);

    const loc = runCli([
      "locate-scenes",
      "--book",
      "长篇高光测试",
      "--keywords",
      "虚天殿 夺宝",
      "--before",
      "2",
      "--after",
      "2",
      "--opening",
      "8",
      ...R,
    ]).json;
    assert.equal(loc.ok, true);
    assert.equal(loc.scenes[0].found, true);
    assert.equal(loc.scenes[0].best_chapter, 25);
    assert.deepEqual(loc.scenes[0].window, [23, 27]);
    assert.equal(loc.recommended_spec, "1-8,23-27");

    const scout = runCli([
      "scout-chapters",
      "--book",
      "长篇高光测试",
      "--count",
      "4",
      "--strategy",
      "mixed",
      "--seed",
      "123",
      ...R,
    ]).json;
    assert.equal(scout.ok, true);
    assert.ok(scout.probes.length >= 2);
    assert.ok(scout.probes.some((p) => p.chapter === 25 && p.probe_type === "anomaly"), "anomaly scout must catch climax ch25");
    assert.ok(scout.probes.some((p) => p.probe_type === "random"), "mixed strategy must include random probe");

    const pw = runCli(["plan-windows", "--book", "长篇高光测试", "--windows", loc.recommended_spec, ...R]).json;
    assert.equal(pw.ok, true);
    assert.equal(pw.effective_mode, "spotlight");
    assert.equal(pw.selected_chapters_count, 13);
    assert.ok(pw.batches_total <= 4);
    assert.ok(fs.existsSync(path.join(sandbox, "拆文库", "长篇高光测试", "spotlight_windows.json")));

    // 重新跑 plan --mode auto 必须保留已存 spotlight_windows.json，不回退全本
    runCli(["plan", "--mode", "auto", ...R]);
    const bs = runCli(["book-status", "--book", "长篇高光测试", ...R]).json;
    assert.equal(bs.batches_total, pw.batches_total);
    console.log("[PASS] 4. 高光窗口猎手（locate-scenes 精准锚定 + scout-chapters 突变/随机探针 + plan-windows 持久化）通过");

    // 5. 逐段隐性 AI 病灶定位 + 黄金三章体检 + set-holdout 防泄题守卫测试
    const sloppyDraft = path.join(sandbox, "sloppy-ch1-3.md");
    fs.writeFileSync(
      sloppyDraft,
      [
        "第1章 异界开篇",
        "太古纪元之前，整片苍穹大陆由九大帝国与三十六座宗门共同维系着古老而庞大且极其复杂的灵气法则体系，每一代王朝更迭都伴随着漫长的疆域划分与血脉传承制度演变，世人皆以踏入仙途为毕生荣耀，而各大世家之间盘根错节的利益纠葛早已延续了整整三千年之久。",
        "这片大陆的修行境界分为炼气、筑基、金丹、元婴、化神五个大层次，每一个大层次又细分为初期中期后期圆满四个小阶段，灵石则分为下品中品上品极品四种货币流通于各州郡坊市之间，寻常百姓终其一生也难窥其全貌。",
        "北境寒州的地理格局尤为奇特，东临沧海西接荒漠，四季风雪不断，城池依山而建，商旅往来全靠官道驿站维系，每年秋末的赋税征收都是地方府衙最繁重的政务之一。",
        "“你竟然敢违抗家规？”长老冷冷地说道，整个人显得格外气场强大。",
        "他知道，这不是普通的羞辱，而是命运的考验。从这一刻起，他暗暗发誓，一切才刚刚开始。",
        "第2章 暗流",
        "清晨雨落，他把钥匙放回桌面。",
        "“三日后交账。”掌柜压低声音。",
        "他没答话，转身出门。",
      ].join("\n\n"),
      "utf8"
    );
    const cdBad = runCli(["check-draft", "--file", sloppyDraft, ...R]).json;
    assert.equal(cdBad.ok, true);
    assert.ok(cdBad.diagnosis.structural_ai_total >= 3, "should detect structural AI slop");
    assert.ok(cdBad.diagnosis.exposition_streaks >= 1, "should detect exposition streak");
    assert.equal(cdBad.diagnosis.ending_has_summary_slop, false);
    assert.ok(cdBad.diagnosis.hotspots.length >= 4);

    const g3 = runCli(["golden-three", "--file", sloppyDraft, ...R]).json;
    assert.equal(g3.ok, true);
    assert.equal(g3.chapters_checked, 2);
    assert.equal(g3.opening_500_audit.info_dump_risk, true);
    assert.equal(g3.chapters[0].ending_has_summary_slop, true);
    assert.equal(g3.chapters[1].ending_has_summary_slop, false);

    // set-holdout 必须拦截已有取证的书（商海测试），允许未拆新书（长篇高光测试）
    runCli(["set-holdout", "--book", "商海测试", ...R], { expectFail: true });
    const sh = runCli(["set-holdout", "--book", "长篇高光测试", ...R]).json;
    assert.equal(sh.ok, true);
    assert.equal(sh.is_holdout, true);
    assert.ok(sh.moved_to.includes("holdout"));
    console.log("[PASS] 5. 逐段隐性 AI 病灶定位 + 黄金三章体检 + set-holdout 防泄题守卫通过");
  } finally {
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
}

run();
