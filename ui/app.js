const VIEW_TITLES = {
  books: "书库与导入",
  batch: "批量拆书台",
  reader: "报告与文风阅读",
  skills: "技法库管理",
  eval: "闭卷盲测台",
  playground: "原创试写与诊稿",
  settings: "接口与模型",
};

const STAGE_LABELS = {
  classify: "自动分类",
  extract: "批次取证",
  arc: "弧线汇总",
  report: "拆文报告",
  dna: "文风DNA",
  distill: "跨书提炼",
  eval: "闭卷盲测",
  playground: "试写诊稿",
};

const DIM_LABELS = {
  info_release: "信息释放与悬念",
  pacing_release: "场景压放与反应",
  dialogue_pushpull: "对白推拉",
  pov_transition: "视角与转场",
  micro_action_char: "微动作立人设",
  chapter_hook: "章末卡点",
};

const state = {
  overview: null,
  skills: null,
  skillsAudit: null,
  usage: null,
  evals: [],
  selectedEvalId: "",
  currentView: "books",
  selectedBook: "",
  bookDetail: null,
  readerTab: "report",
  evidenceDimFilter: "all",
  selectedCardRel: "",
  skillsSubtab: "pack",
  pgSubtab: "draft",
  lastPackFilename: "writing-prompt.md",
  lastPackContent: "",
  lastPgDraft: "",
  lastPgCritique: "",
  selectedBooks: new Set(),
  bookSearch: "",
  bookGenreFilter: "",
  bookStatusFilter: "all",
  inboxFolders: [],
  orphanBooks: [],
  folderDepthFilter: "all",
  folderSearch: "",
  booksSubtab: "list",
  bookPage: 1,
  bookPageSize: 20,
  batchTargetBooks: new Set(),
  providers: [],
  activeProvider: "",
  keyDrafts: {},
};

async function copyToClipboard(text) {
  if (!text) throw new Error("没有可复制的内容");
  if (navigator.clipboard && navigator.clipboard.writeText) {
    await navigator.clipboard.writeText(text);
    return;
  }
  const ta = document.createElement("textarea");
  ta.value = text;
  document.body.appendChild(ta);
  ta.select();
  document.execCommand("copy");
  document.body.removeChild(ta);
}

function downloadTextFile(filename, content) {
  if (!content) {
    showToast("当前内容为空，无法下载", true);
    return;
  }
  const blob = new Blob([content], { type: "text/markdown;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));

let toastTimer = null;
function showToast(msg, isError = false) {
  const el = $("#toast");
  el.textContent = msg;
  el.className = isError ? "toast error" : "toast";
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.textContent = "";
  }, 4500);
}

function escapeHtml(str) {
  return String(str || "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

// 轻量 Markdown 渲染器（支持标题、表格、引用、代码块、无序列表与加粗/行内代码）
function renderMarkdown(md) {
  if (!md || !md.trim()) return '<p class="muted">暂无内容。</p>';
  const lines = md.replace(/\r\n/g, "\n").split("\n");
  const out = [];
  let inCode = false;
  let codeBuf = [];
  let inList = false;
  let tableRows = [];

  const flushList = () => {
    if (inList) {
      out.push("</ul>");
      inList = false;
    }
  };
  const flushTable = () => {
    if (!tableRows.length) return;
    const parseCells = (row) =>
      row
        .trim()
        .replace(/^\|/, "")
        .replace(/\|$/, "")
        .split("|")
        .map((c) => inlineMd(c.trim()));
    const header = parseCells(tableRows[0]);
    const bodyStart = tableRows.length > 1 && /^[\s|:-]+$/.test(tableRows[1]) ? 2 : 1;
    let html = "<table><thead><tr>" + header.map((h) => `<th>${h}</th>`).join("") + "</tr></thead><tbody>";
    for (let i = bodyStart; i < tableRows.length; i += 1) {
      const cells = parseCells(tableRows[i]);
      html += "<tr>" + cells.map((c) => `<td>${c}</td>`).join("") + "</tr>";
    }
    html += "</tbody></table>";
    out.push(html);
    tableRows = [];
  };

  const inlineMd = (txt) =>
    escapeHtml(txt)
      .replace(/`([^`]+)`/g, "<code>$1</code>")
      .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");

  for (const line of lines) {
    if (line.trim().startsWith("```")) {
      flushList();
      flushTable();
      if (inCode) {
        out.push("<pre>" + escapeHtml(codeBuf.join("\n")) + "</pre>");
        codeBuf = [];
        inCode = false;
      } else {
        inCode = true;
      }
      continue;
    }
    if (inCode) {
      codeBuf.push(line);
      continue;
    }
    if (/^\s*\|.+\|\s*$/.test(line)) {
      flushList();
      tableRows.push(line);
      continue;
    }
    flushTable();

    if (!line.trim()) {
      flushList();
      continue;
    }
    if (/^---+$/.test(line.trim())) {
      flushList();
      out.push("<hr />");
      continue;
    }
    const hMatch = /^(#{1,3})\s+(.+)$/.exec(line);
    if (hMatch) {
      flushList();
      const lvl = hMatch[1].length;
      out.push(`<h${lvl}>${inlineMd(hMatch[2])}</h${lvl}>`);
      continue;
    }
    if (line.startsWith("> ")) {
      flushList();
      out.push(`<blockquote>${inlineMd(line.slice(2))}</blockquote>`);
      continue;
    }
    if (/^\s*[-*]\s+/.test(line)) {
      if (!inList) {
        out.push("<ul>");
        inList = true;
      }
      out.push(`<li>${inlineMd(line.replace(/^\s*[-*]\s+/, ""))}</li>`);
      continue;
    }
    flushList();
    out.push(`<p>${inlineMd(line)}</p>`);
  }
  flushList();
  flushTable();
  if (inCode) out.push("<pre>" + escapeHtml(codeBuf.join("\n")) + "</pre>");
  return `<div class="prose">${out.join("\n")}</div>`;
}

async function api(path, options = {}) {
  const res = await fetch(path, {
    headers: { "Content-Type": "application/json" },
    ...options,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || data.stderr || `请求失败 (${res.status})`);
  return data;
}

function switchView(viewName) {
  state.currentView = viewName;
  $("#view-title").textContent = VIEW_TITLES[viewName] || "拆书工坊";
  $$(".nav-item").forEach((btn) => btn.classList.toggle("active", btn.dataset.view === viewName));
  $$(".view").forEach((sec) => sec.classList.toggle("active", sec.id === `view-${viewName}`));
  if (viewName === "batch") loadUsage();
  if (viewName === "skills") loadSkills();
  if (viewName === "eval") {
    loadSkills();
    loadEvals();
  }
  if (viewName === "playground") renderPlaygroundSelects();
  if (viewName === "reader" && state.selectedBook) loadBookDetail(state.selectedBook);
}

function renderOverview() {
  const ov = state.overview;
  if (!ov) return;

  $("#nav-books-count").textContent = String(ov.books.length);
  $("#nav-skills-count").textContent = String(ov.skills_count);

  const apiBadge = $("#rail-api-status");
  apiBadge.textContent = ov.settings.hasApiKey ? "已配置" : "未配置";
  apiBadge.className = ov.settings.hasApiKey ? "status-badge ok" : "status-badge warn";

  const lintBadge = $("#rail-lint-status");
  lintBadge.textContent = ov.pool_valid ? "通过" : "有违规";
  lintBadge.className = ov.pool_valid ? "status-badge ok" : "status-badge warn";

  renderJobStatus(ov.job);

  // 更新流派筛选下拉框
  const genreSel = $("#book-genre-filter");
  if (genreSel) {
    const genreCounts = new Map();
    for (const b of ov.books) {
      const g = b.classification?.primary_genre || "未分类";
      genreCounts.set(g, (genreCounts.get(g) || 0) + 1);
    }
    const prevG = state.bookGenreFilter;
    genreSel.innerHTML =
      `<option value="">全部流派 (${ov.books.length})</option>` +
      [...genreCounts.entries()]
        .sort((a, b) => b[1] - a[1])
        .map(([g, cnt]) => `<option value="${escapeHtml(g)}">${escapeHtml(g)} (${cnt})</option>`)
        .join("");
    if (prevG && genreCounts.has(prevG)) genreSel.value = prevG;
    else state.bookGenreFilter = "";
  }

  // 清理已不存在的勾选项
  const existingSet = new Set(ov.books.map((b) => b.book));
  for (const name of [...state.selectedBooks]) {
    if (!existingSet.has(name)) state.selectedBooks.delete(name);
  }

  renderBooksTable();

  // 同步阅读器下拉列表
  const sel = $("#reader-book-select");
  const prev = state.selectedBook || sel.value;
  sel.innerHTML = ov.books.map((b) => `<option value="${escapeHtml(b.book)}">${escapeHtml(b.book)}</option>`).join("");
  if (prev && ov.books.some((b) => b.book === prev)) {
    sel.value = prev;
    state.selectedBook = prev;
  } else if (ov.books.length) {
    sel.value = ov.books[0].book;
    state.selectedBook = ov.books[0].book;
  }

  // 同步设置表单
  const settings = ov.settings || {};
  const providers = Array.isArray(settings.providers) ? settings.providers : [];
  state.providers = providers;
  state.activeProvider = settings.provider || (providers[0] ? providers[0].id : "");
  const providerSel = $("#set-provider");
  if (providerSel && providers.length) {
    providerSel.innerHTML = providers
      .map((p) => `<option value="${escapeHtml(p.id)}">${escapeHtml(p.label)}</option>`)
      .join("");
    providerSel.value = state.activeProvider;
  }
  $("#set-base-url").value = settings.baseUrl || "";
  $("#set-fast-model").value = settings.fastModel || "";
  $("#set-strong-model").value = settings.strongModel || "";
  $("#set-timeout").value = settings.timeoutMs || 120000;
  if ($("#set-proxy-url")) $("#set-proxy-url").value = settings.proxyUrl || "";
  updateProviderHint();

  renderEvalBookSelect();
  renderPlaygroundSelects();
  renderBatchTargetPicker();
}

function currentProviderPreset() {
  const providers = state.providers || [];
  const sel = $("#set-provider");
  const id = sel ? sel.value : state.activeProvider;
  return providers.find((p) => p.id === id) || providers[0] || null;
}

function updateProviderHint() {
  const preset = currentProviderPreset();
  const hint = $("#set-provider-hint");
  const keyInput = $("#set-api-key");
  if (!preset) return;
  if (hint) {
    hint.textContent = `${preset.label}：${preset.baseUrl} ｜ 快模型 ${preset.fastModel} / 强模型 ${preset.strongModel}`;
  }
  if (keyInput) {
    if (preset.hasApiKey) {
      keyInput.placeholder = `已配置 (${preset.apiKeyMasked})，留空则保留原密钥`;
    } else if (state.overview?.settings?.hasGenericKey) {
      keyInput.placeholder = "该供应商未单独配置，将回退使用 LLM_API_KEY；如需更换请粘贴新 Key";
    } else {
      keyInput.placeholder = preset.keyHint;
    }
  }
}

function getFilteredBooks() {
  const all = state.overview?.books || [];
  const q = state.bookSearch.trim().toLowerCase();
  const gFilter = state.bookGenreFilter;
  const sFilter = state.bookStatusFilter;
  return all.filter((b) => {
    const genre = b.classification?.primary_genre || "未分类";
    if (gFilter && genre !== gFilter) return false;
    if (sFilter === "unextracted" && (b.evidence_count > 0 || b.has_report || b.is_holdout)) return false;
    if (sFilter === "extracted" && !(b.evidence_count > 0 || b.has_report)) return false;
    if (sFilter === "holdout" && !b.is_holdout) return false;
    if (q) {
      const focus = (b.classification?.craft_focus || []).join(" ");
      const hay = `${b.book} ${genre} ${focus}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

function updateBatchDeleteBar(filteredBooks, pageBooks) {
  const btn = $("#btn-batch-delete");
  const runSelBtn = $("#btn-run-selected-books");
  const checkAll = $("#books-check-all");
  const summary = $("#books-filter-summary");
  const total = state.overview?.books?.length || 0;
  if (summary) {
    summary.textContent =
      filteredBooks.length === total ? `（共 ${total} 本）` : `（筛选出 ${filteredBooks.length} / ${total} 本）`;
  }
  const n = state.selectedBooks.size;
  if (btn) {
    btn.disabled = n === 0;
    btn.textContent = `批量删除已选 (${n})`;
  }
  if (runSelBtn) {
    runSelBtn.disabled = n === 0;
    runSelBtn.textContent = `去拆已选 (${n})`;
  }
  if (checkAll) {
    const visible = pageBooks || filteredBooks;
    const allChecked = visible.length > 0 && visible.every((b) => state.selectedBooks.has(b.book));
    checkAll.checked = allChecked;
  }
}

function renderBatchTargetPicker() {
  const dl = $("#batch-books-datalist");
  const trainBooks = (state.overview?.books || []).filter((b) => !b.is_holdout);
  if (dl) {
    dl.innerHTML = trainBooks.map((b) => `<option value="${escapeHtml(b.book)}"></option>`).join("");
  }
  const validSet = new Set(trainBooks.map((b) => b.book));
  for (const name of [...state.batchTargetBooks]) {
    if (!validSet.has(name)) state.batchTargetBooks.delete(name);
  }
  const list = [...state.batchTargetBooks];
  const labelEl = $("#batch-target-label");
  const chipsEl = $("#batch-target-chips");
  const clearBtn = $("#btn-batch-clear-books");
  const runBtn = document.querySelector('[data-job="run"]');
  const rerunWrap = $("#batch-rerun-single-wrap");

  if (clearBtn) clearBtn.disabled = list.length === 0;
  if (rerunWrap) rerunWrap.style.display = list.length === 1 ? "block" : "none";
  if (labelEl) {
    if (list.length === 1) {
      labelEl.innerHTML = `<strong>目标范围：单书精拆《${escapeHtml(list[0])}》</strong>（仅单独选 1 本书时，可重跑已执行过的流程）`;
    } else if (list.length > 1) {
      labelEl.innerHTML = `<strong>目标范围：批量处理已选的 ${list.length} 本书</strong>（已完整走过流程的书会自动跳过，不重复消耗 Token）`;
    } else {
      labelEl.innerHTML = `<strong>目标范围：全库训练书（${trainBooks.length} 本）</strong>（批量模式自动跳过已走完流程的书；如需重跑某本，请单独选中它）`;
    }
  }
  if (chipsEl) {
    chipsEl.innerHTML = list
      .map(
        (name) =>
          `<div class="inbox-chip"><span class="tag tag-accent">已选</span><span>${escapeHtml(name)}</span><button type="button" data-rm-target="${escapeHtml(name)}" title="移出本次拆书列表">×</button></div>`
      )
      .join("");
  }
  if (runBtn) {
    runBtn.textContent = list.length ? `开始批量拆书（仅拆已选 ${list.length} 本）` : "开始批量拆书（全库）";
  }
}

function renderBooksTable() {
  const tbody = $("#books-tbody");
  const filtered = getFilteredBooks();
  const totalPages = Math.max(1, Math.ceil(filtered.length / state.bookPageSize));
  if (state.bookPage > totalPages) state.bookPage = totalPages;
  if (state.bookPage < 1) state.bookPage = 1;

  const start = (state.bookPage - 1) * state.bookPageSize;
  const pageItems = filtered.slice(start, start + state.bookPageSize);
  updateBatchDeleteBar(filtered, pageItems);

  const pageInfo = $("#books-page-info");
  if (pageInfo) {
    pageInfo.textContent = `第 ${state.bookPage} / ${totalPages} 页（共 ${filtered.length} 本，当前显示 ${filtered.length ? start + 1 : 0}–${start + pageItems.length}）`;
  }
  const prevBtn = $("#btn-page-prev");
  const nextBtn = $("#btn-page-next");
  if (prevBtn) prevBtn.disabled = state.bookPage <= 1;
  if (nextBtn) nextBtn.disabled = state.bookPage >= totalPages;

  if (!pageItems.length) {
    tbody.innerHTML =
      '<tr><td colspan="11" class="empty-cell">没有符合当前筛选条件的书籍。</td></tr>';
    return;
  }
  tbody.innerHTML = pageItems
    .map((b) => {
      const m = b.metrics_overall;
      const cls = b.classification;
      const checked = state.selectedBooks.has(b.book) ? "checked" : "";
      const roleTag = b.is_holdout
        ? '<span class="tag tag-seal">留出盲测</span>'
        : '<span class="tag tag-accent">训练拆解</span>';
      const genreHtml = cls
        ? `${escapeHtml(cls.primary_genre)} <span class="muted">(${escapeHtml(cls.channel)})</span>`
        : '<span class="muted">未分类</span>';
      const focusText = cls?.craft_focus?.slice(0, 2).join("；") || "—";
      const quant1 = m ? `${m.para_len_median}字 / ${m.single_sentence_para_pct}%` : "—";
      const quant2 = m ? `${m.dialogue_char_pct}% / ${m.exclam_question_per_1k} / ${m.ai_slop_total}` : "—";
      const prog = b.is_holdout
        ? "隔离"
        : `${b.evidence_count}条${b.batches_total ? ` (${b.batches_done}/${b.batches_total})` : ""}`;
      return `
        <tr>
          <td><input type="checkbox" data-check-book="${escapeHtml(b.book)}" ${checked} /></td>
          <td><strong>${escapeHtml(b.book)}</strong></td>
          <td>${roleTag}</td>
          <td>${genreHtml}</td>
          <td><span class="tag">${escapeHtml(b.is_holdout ? "隔离" : b.effective_mode)}</span></td>
          <td class="muted">${escapeHtml(focusText)}</td>
          <td class="num">${b.total_chapters}章 / ${b.total_chars.toLocaleString()}</td>
          <td class="num">${quant1}</td>
          <td class="num">${quant2}</td>
          <td class="num">${prog}</td>
          <td>
            <div class="row-actions">
              <button class="btn btn-tiny btn-subtle" data-open-book="${escapeHtml(b.book)}">查看</button>
              <button class="btn btn-tiny btn-subtle" data-edit-cls="${escapeHtml(b.book)}">改分类</button>
              <button class="btn btn-tiny btn-subtle" data-reset-book="${escapeHtml(b.book)}">重拆</button>
              <button class="btn btn-tiny btn-danger" data-del-book="${escapeHtml(b.book)}">删除</button>
            </div>
          </td>
        </tr>
      `;
    })
    .join("");
}

function renderJobStatus(job) {
  if (!job) return;
  const map = {
    idle: ["空闲", "status-badge"],
    running: ["运行中", "status-badge ok"],
    done: ["已完成", "status-badge ok"],
    error: ["出错", "status-badge warn"],
    stopped: ["已停止", "status-badge warn"],
  };
  const [label, cls] = map[job.status] || map.idle;
  const badge = $("#rail-job-status");
  badge.textContent = label;
  badge.className = cls;

  const isRunning = job.status === "running";
  $("#nav-job-dot").className = isRunning ? "nav-dot running" : "nav-dot";
  $("#btn-stop-job").disabled = !isRunning;
  $$("[data-job]").forEach((btn) => (btn.disabled = isRunning));
  const btnRunEval = $("#btn-run-eval");
  const btnStopEval = $("#btn-stop-eval");
  if (btnRunEval) btnRunEval.disabled = isRunning;
  if (btnStopEval) btnStopEval.disabled = !isRunning;

  if (job.logs && job.logs.length) {
    const joined = job.logs.join("\n");
    const body = $("#console-body");
    body.textContent = joined;
    body.scrollTop = body.scrollHeight;
    if (job.action === "eval") {
      const wrap = $("#eval-console-wrap");
      const evBody = $("#eval-console-body");
      if (wrap && evBody) {
        wrap.style.display = "block";
        evBody.textContent = joined;
        evBody.scrollTop = evBody.scrollHeight;
      }
    }
  }
}

async function loadInboxFolders() {
  try {
    const res = await api("/api/inbox/folders");
    state.inboxFolders = res.folders || [];
    state.orphanBooks = res.orphans || [];
    renderInboxFolders();
  } catch (err) {
    showToast(err.message, true);
  }
}

function renderInboxFolders() {
  const keepReported = $("#orphan-keep-reported")?.checked;
  const pruneTargets = state.orphanBooks.filter((o) => !(keepReported && (o.has_report || o.evidence_count > 0)));
  const pruneBtn = $("#btn-prune-orphans");
  if (pruneBtn) {
    pruneBtn.disabled = pruneTargets.length === 0;
    pruneBtn.textContent = `清理 inbox 中已不存在的书 (${pruneTargets.length})`;
  }

  const tbody = $("#inbox-folders-tbody");
  if (!tbody) return;
  const q = state.folderSearch.trim().toLowerCase();
  const dFilter = state.folderDepthFilter;
  const filtered = state.inboxFolders.filter((f) => {
    if (dFilter !== "all" && String(f.depth) !== dFilter) return false;
    if (q && !f.rel_path.toLowerCase().includes(q)) return false;
    return true;
  });

  if (!filtered.length) {
    tbody.innerHTML = '<tr><td colspan="4" class="empty-cell">当前筛选下没有子目录。</td></tr>';
    return;
  }

  tbody.innerHTML = filtered
    .map((f) => {
      const depthTag = `<span class="tag ${f.depth === 2 ? "tag-accent" : ""}">${f.depth} 级</span>`;
      const holdoutTag = f.is_holdout ? ' <span class="tag tag-seal">盲测池</span>' : "";
      return `
        <tr>
          <td>${depthTag}</td>
          <td><code>${escapeHtml(f.rel_path)}</code>${holdoutTag}</td>
          <td class="num">${f.book_files} 本</td>
          <td>
            <button class="btn btn-tiny btn-danger" data-del-folder="${escapeHtml(f.rel_path)}" data-folder-books="${f.book_files}">删除目录及档案</button>
          </td>
        </tr>
      `;
    })
    .join("");
}

async function loadOverview() {
  try {
    state.overview = await api("/api/overview");
    renderOverview();
    loadInboxFolders();
  } catch (err) {
    showToast(err.message, true);
  }
}

async function decodeNovelFile(file) {
  const buf = await file.arrayBuffer();
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(buf);
  } catch {
    return new TextDecoder("gb18030").decode(buf);
  }
}

function arrayBufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const sub = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode.apply(null, sub);
  }
  return btoa(binary);
}

async function uploadFiles(fileList) {
  const files = Array.from(fileList).filter((f) => /\.(txt|epub)$/i.test(f.name));
  if (!files.length) {
    showToast("请选择 .txt 或 .epub 格式的小说文件", true);
    return;
  }
  const holdout = $("#upload-holdout").checked;
  let okCount = 0;
  for (const file of files) {
    showToast(`正在导入 ${file.name}…`);
    try {
      const isEpub = file.name.toLowerCase().endsWith(".epub");
      const payload = isEpub
        ? { filename: file.name, epubBase64: arrayBufferToBase64(await file.arrayBuffer()), holdout }
        : { filename: file.name, content: await decodeNovelFile(file), holdout };
      await api("/api/upload", {
        method: "POST",
        body: JSON.stringify(payload),
      });
      okCount += 1;
    } catch (err) {
      showToast(`导入 ${file.name} 失败：${err.message}`, true);
    }
  }
  if (okCount > 0) {
    showToast(`已成功导入 ${okCount} 本小说并完成量化体检`);
    await loadOverview();
  }
}

async function loadBookDetail(bookName) {
  if (!bookName) return;
  state.selectedBook = bookName;
  $("#reader-book-select").value = bookName;
  try {
    state.bookDetail = await api(`/api/book/${encodeURIComponent(bookName)}`);
    renderBookReader();
  } catch (err) {
    showToast(err.message, true);
  }
}

function renderBookReader() {
  const d = state.bookDetail;
  const metaEl = $("#reader-meta");
  const pane = $("#reading-pane");
  if (!d) {
    pane.innerHTML = '<p class="muted">请选择书籍。</p>';
    return;
  }

  const tags = [];
  if (d.classification) {
    tags.push(`<span class="tag tag-accent">${escapeHtml(d.classification.primary_genre)} (${escapeHtml(d.classification.channel)})</span>`);
    tags.push(`<span class="tag">建议深度：${escapeHtml(d.classification.recommended_mode)}</span>`);
    for (const f of d.classification.craft_focus || []) {
      tags.push(`<span class="tag">${escapeHtml(f)}</span>`);
    }
  }
  if (d.metrics?.overall) {
    tags.push(`<span class="tag">共 ${d.metrics.overall.chars.toLocaleString()} 字</span>`);
    tags.push(`<span class="tag">证据 ${d.evidence.length} 条</span>`);
  }
  metaEl.innerHTML = tags.join("");

  if (state.readerTab === "report") {
    pane.innerHTML = d.report
      ? renderMarkdown(d.report)
      : '<p class="muted">尚未生成拆文报告。请前往「批量拆书台」执行批量拆书。</p>';
  } else if (state.readerTab === "dna") {
    pane.innerHTML = d.dna
      ? renderMarkdown(d.dna)
      : '<p class="muted">尚未生成文风 DNA 档案。</p>';
  } else if (state.readerTab === "metrics") {
    pane.innerHTML = renderMarkdown(d.metrics_summary);
  } else if (state.readerTab === "arcs") {
    if (!d.arcs.length) {
      pane.innerHTML = '<p class="muted">本书未触发 30 章以上滚动弧线汇总（短篇或尚未拆满 30 章）。</p>';
    } else {
      pane.innerHTML = d.arcs.map((a) => renderMarkdown(a.content)).join('<hr style="margin:28px 0;" />');
    }
  } else if (state.readerTab === "evidence") {
    const dims = ["all", ...Object.keys(DIM_LABELS)];
    const filterBar =
      '<div class="evidence-filter">' +
      dims
        .map((dim) => {
          const label = dim === "all" ? `全部 (${d.evidence.length})` : DIM_LABELS[dim];
          const active = state.evidenceDimFilter === dim ? "pill active" : "pill";
          return `<button class="${active}" data-ev-dim="${dim}">${label}</button>`;
        })
        .join("") +
      "</div>";
    const list =
      state.evidenceDimFilter === "all"
        ? d.evidence
        : d.evidence.filter((e) => e.dim === state.evidenceDimFilter);
    const body = list.length
      ? list
          .map(
            (e) => `
          <div class="evidence-item">
            <div>
              <span class="tag tag-accent">${escapeHtml(DIM_LABELS[e.dim] || e.dim)}</span>
              <span class="tag">${escapeHtml(e.locator)}</span>
            </div>
            <div style="margin-top:6px;">${escapeHtml(e.claim)}</div>
            <div class="evidence-quote">「${escapeHtml(e.quote)}」</div>
          </div>`
          )
          .join("")
      : '<p class="muted">该维度暂无取证条目。</p>';
    pane.innerHTML = filterBar + body;
  }
}

async function loadSkills() {
  try {
    const [skills, audit] = await Promise.all([
      api("/api/skills"),
      api("/api/skills/audit").catch(() => null),
    ]);
    state.skills = skills;
    state.skillsAudit = audit;
    renderSkills();
    renderEvalGitSelect();
  } catch (err) {
    showToast(err.message, true);
  }
}

function getCardAuditInfo(relPath) {
  if (!state.skillsAudit?.cards) return null;
  return state.skillsAudit.cards.find((c) => c.rel_path === relPath) || null;
}

function renderAuditBadge(relPath) {
  const info = getCardAuditInfo(relPath);
  if (!info) return "";
  if (info.status === "dead_card") return '<span class="tag tag-seal">死卡(0命中)</span>';
  if (info.status === "active") return `<span class="tag tag-accent">命中${info.hits}次</span>`;
  return '<span class="tag">待测</span>';
}

function renderSkillsAuditBanner() {
  const el = $("#skills-audit-banner");
  const a = state.skillsAudit;
  if (!el || !a) return;
  const dups = a.duplicate_warnings || [];
  const dead = a.dead_cards || [];
  if (dups.length || dead.length) {
    el.className = "audit-banner visible warn";
    const lines = [];
    if (dups.length) {
      const dupText = dups
        .slice(0, 3)
        .map((d) => `${d.card_a} 与 ${d.card_b}（相似度 ${Math.round((d.max_similarity || 0) * 100)}%）`)
        .join("；");
      lines.push(`发现 ${dups.length} 组高相似重复卡：${dupText}`);
    }
    if (dead.length) {
      lines.push(`发现 ${dead.length} 张死卡（累计 ${a.total_read_traces || 0} 次盲测均未被路由命中）：${dead.join("、")}`);
    }
    el.innerHTML = `<strong>技法库健康提醒：</strong>${escapeHtml(lines.join(" ｜ "))}`;
  } else {
    el.className = "audit-banner visible ok";
    el.textContent = `技法库健康：共 ${a.total_cards} 张卡，0 组高相似重复，0 张死卡（已统计 ${a.total_read_traces || 0} 份盲测命中轨迹）。`;
  }
}

function renderSkills() {
  const s = state.skills;
  if (!s) return;
  renderSkillsAuditBanner();

  const folders = [
    ["00_general_rules", "00_general_rules · 通用铁律"],
    ["01_craft_elements", "01_craft_elements · 跨流派手艺"],
    ["02_genre_specifics", "02_genre_specifics · 流派专属"],
  ];

  const treeParts = [];
  for (const [key, label] of folders) {
    treeParts.push(`<div class="skill-folder-label">${label}</div>`);
    const items = s.cards.filter((c) => c.folder === key);
    if (!items.length) {
      treeParts.push('<div class="muted" style="font-size:12px;padding:2px 6px;">暂无卡片</div>');
    } else {
      for (const c of items) {
        const cls = state.selectedCardRel === c.rel_path ? "skill-item active" : "skill-item";
        const errMark = c.lint_errors.length
          ? '<span class="tag tag-seal">违规</span>'
          : renderAuditBadge(c.rel_path);
        treeParts.push(`<button class="${cls}" data-select-card="${escapeHtml(c.rel_path)}"><span>${escapeHtml(c.name)}</span>${errMark}</button>`);
      }
    }
  }
  $("#skills-tree").innerHTML = treeParts.join("");

  const candEl = $("#candidates-list");
  if (!s.candidates.length) {
    candEl.innerHTML = '<div class="muted" style="font-size:12px;">暂无待审候选卡。跑完跨书提炼后会出现在这里。</div>';
  } else {
    candEl.innerHTML = s.candidates
      .map(
        (c) => `
      <div class="skill-item">
        <span>${escapeHtml(c.rel_path)}</span>
        <button class="btn btn-tiny btn-outline" data-promote-card="${escapeHtml(c.rel_path)}">采纳</button>
      </div>`
      )
      .join("");
  }

  $("#git-log-list").innerHTML = s.git_log.length
    ? s.git_log.map((l) => `<li>${escapeHtml(l)}</li>`).join("")
    : "<li>暂无提交记录</li>";

  if (!state.selectedCardRel && s.cards.length) {
    selectCard(s.cards[0].rel_path);
  }
  renderPackBuilder();
}

function extractCardDesc(content) {
  const m = /^description:\s*(.+)$/m.exec(content || "");
  return m ? m[1].trim() : "";
}

function renderPackBuilder() {
  const s = state.skills;
  if (!s) return;
  const listEl = $("#pack-cards-checklist");
  const prevChecked = new Set($$("#pack-cards-checklist input:checked").map((i) => i.value));
  const hasPrev = listEl.children.length > 0;

  if (!s.cards.length) {
    listEl.innerHTML = '<div class="muted" style="font-size:12px;">技法库暂无卡片。</div>';
  } else {
    listEl.innerHTML = s.cards
      .map((c) => {
        const checked = hasPrev ? prevChecked.has(c.rel_path) : true;
        const desc = extractCardDesc(c.content);
        const badge =
          c.folder === "00_general_rules"
            ? '<span class="tag tag-accent">通用铁律</span>'
            : c.folder === "01_craft_elements"
            ? '<span class="tag tag-accent">跨流派手艺</span>'
            : '<span class="tag">流派专属</span>';
        return `
          <label class="pack-check-item">
            <input type="checkbox" value="${escapeHtml(c.rel_path)}" data-folder="${c.folder}" ${checked ? "checked" : ""} />
            <div>
              <div>${badge} <strong>${escapeHtml(c.name)}</strong></div>
              <div class="pack-check-desc">${escapeHtml(desc)}</div>
            </div>
          </label>
        `;
      })
      .join("");
  }

  const dnaSelect = $("#pack-book-dna");
  const prevDna = dnaSelect.value;
  const metricBooks = (state.overview?.books || []).filter((b) => b.metrics_overall);
  dnaSelect.innerHTML =
    '<option value="">不叠加数字节奏（纯抽象技法卡）</option>' +
    metricBooks
      .map(
        (b) =>
          `<option value="${escapeHtml(b.book)}">参考《${escapeHtml(b.book)}》纯数字节奏（中位${b.metrics_overall.para_len_median}字 / 对话${b.metrics_overall.dialogue_char_pct}%）</option>`
      )
      .join("");
  if (prevDna && metricBooks.some((b) => b.book === prevDna)) {
    dnaSelect.value = prevDna;
  }

  if (!state.lastPackContent && s.cards.length) {
    buildCraftPackFromUi(false);
  }
}

async function buildCraftPackFromUi(saveToDisk = false) {
  const cardPaths = $$("#pack-cards-checklist input:checked").map((i) => i.value);
  const bookDna = $("#pack-book-dna").value;
  const format = $("#pack-format").value;
  try {
    const res = await api("/api/skills/export-pack", {
      method: "POST",
      body: JSON.stringify({ cardPaths, bookDna, format, saveToDisk }),
    });
    state.lastPackFilename = res.filename;
    state.lastPackContent = res.content;
    $("#pack-output").value = res.content;
    $("#pack-preview-title").textContent = `组装预览：${res.filename}（含 ${res.cardsUsed} 张卡，${res.content.length} 字）`;
    if (saveToDisk && res.savedPath) {
      showToast(`已保存到 ${res.savedPath}`);
    }
    return res;
  } catch (err) {
    showToast(err.message, true);
    return null;
  }
}

function getCurrentReaderExport() {
  const d = state.bookDetail;
  if (!d) return { filename: "export.md", content: "" };
  if (state.readerTab === "report") return { filename: `${d.book}-拆文报告.md`, content: d.report || "" };
  if (state.readerTab === "dna") return { filename: `${d.book}-文风DNA.md`, content: d.dna || "" };
  if (state.readerTab === "metrics") return { filename: `${d.book}-量化体检.md`, content: d.metrics_summary || "" };
  if (state.readerTab === "arcs") {
    return {
      filename: `${d.book}-阶段弧线.md`,
      content: d.arcs.map((a) => a.content).join("\n\n---\n\n"),
    };
  }
  const items =
    state.evidenceDimFilter === "all"
      ? d.evidence
      : d.evidence.filter((e) => e.dim === state.evidenceDimFilter);
  const md = [
    `# 《${d.book}》六维证据账本`,
    "",
    ...items.map((e) => `- **[${DIM_LABELS[e.dim] || e.dim}] ${e.locator}**：${e.claim}\n  > 「${e.quote}」`),
    "",
  ].join("\n");
  return { filename: `${d.book}-证据账本.md`, content: md };
}

function selectCard(relPath) {
  const card = state.skills?.cards.find((c) => c.rel_path === relPath);
  if (!card) return;
  state.selectedCardRel = relPath;
  $("#card-folder").value = card.folder;
  $("#card-name").value = card.name;
  $("#card-content").value = card.content;
  updateCardCounters();
  renderCardLint(card.lint_errors);
  renderSkills();
}

function updateCardCounters() {
  const txt = $("#card-content").value;
  const lines = txt ? txt.split(/\r?\n/).length : 0;
  $("#card-line-count").textContent = `${lines} / 50 行`;
  $("#card-char-count").textContent = `${txt.length} / 4800 字符`;
}

function renderCardLint(errors) {
  const box = $("#card-lint-box");
  if (!errors || !errors.length) {
    box.className = "lint-box ok";
    box.textContent = "校验通过：符合行数、结构与中英文禁令规范。";
  } else {
    box.className = "lint-box err";
    box.innerHTML = "<strong>校验未通过：</strong><br />" + errors.map((e) => escapeHtml(e)).join("<br />");
  }
}

function connectJobStream() {
  const es = new EventSource("/api/jobs/stream");
  es.addEventListener("status", (ev) => {
    const job = JSON.parse(ev.data);
    renderJobStatus(job);
    if (job.status === "done" || job.status === "error" || job.status === "stopped") {
      loadOverview();
      loadUsage();
      if (state.currentView === "skills") loadSkills();
      if (job.action === "eval" || state.currentView === "eval") loadEvals();
    }
  });
  es.addEventListener("log", (ev) => {
    const { line } = JSON.parse(ev.data);
    const body = $("#console-body");
    body.textContent = body.textContent ? `${body.textContent}\n${line}` : line;
    body.scrollTop = body.scrollHeight;
    const evBody = $("#eval-console-body");
    const evWrap = $("#eval-console-wrap");
    if (evBody && evWrap && evWrap.style.display !== "none") {
      evBody.textContent = evBody.textContent ? `${evBody.textContent}\n${line}` : line;
      evBody.scrollTop = evBody.scrollHeight;
    }
  });
}

// === V2：Token 账单、手工改分类、盲测台、原创试写与诊稿 ===
async function loadUsage() {
  try {
    state.usage = await api("/api/usage");
    renderUsage();
  } catch {
    // ignore
  }
}

function renderUsage() {
  const u = state.usage;
  if (!u) return;
  const totalEl = $("#usage-total-tokens");
  const callsEl = $("#usage-calls");
  const stagesEl = $("#usage-stages");
  if (!totalEl) return;
  totalEl.textContent = (u.totals?.total_tokens || 0).toLocaleString();
  callsEl.textContent = `（${u.totals?.calls || 0} 次调用，输入 ${(u.totals?.prompt_tokens || 0).toLocaleString()} / 输出 ${(u.totals?.completion_tokens || 0).toLocaleString()}）`;
  const entries = Object.entries(u.by_stage || {});
  stagesEl.innerHTML = entries.length
    ? entries
        .map(
          ([k, v]) =>
            `<span class="tag">${escapeHtml(STAGE_LABELS[k] || k)}：${Number(v.total_tokens || 0).toLocaleString()}</span>`
        )
        .join("")
    : '<span class="muted">尚无 API 消耗记录</span>';
}

function openClassifyModal(bookName) {
  const rec = state.overview?.books?.find((b) => b.book === bookName);
  if (!rec) return;
  const cls = rec.classification || {};
  $("#cls-book-name").value = bookName;
  $("#cls-genre").value = cls.primary_genre || "";
  $("#cls-channel").value = cls.channel || "男频";
  $("#cls-mode").value = cls.recommended_mode || rec.effective_mode || "arc";
  $("#cls-focus").value = (cls.craft_focus || []).join("；");
  $("#classify-modal").style.display = "grid";
}

function closeClassifyModal() {
  $("#classify-modal").style.display = "none";
}

function renderEvalBookSelect() {
  const sel = $("#eval-book");
  if (!sel || !state.overview) return;
  const prev = sel.value;
  const sorted = [...(state.overview.books || [])].sort((a, b) => Number(b.is_holdout) - Number(a.is_holdout));
  if (!sorted.length) {
    sel.innerHTML = '<option value="">请先导入小说文件</option>';
    return;
  }
  sel.innerHTML = sorted
    .map(
      (b) =>
        `<option value="${escapeHtml(b.book)}">${b.is_holdout ? "[留出盲测] " : "[训练书] "}${escapeHtml(b.book)}（共${b.total_chapters}章）</option>`
    )
    .join("");
  if (prev && sorted.some((b) => b.book === prev)) sel.value = prev;
}

function renderEvalGitSelect() {
  const sel = $("#eval-compare-git");
  if (!sel) return;
  const prev = sel.value;
  const log = state.skills?.git_log || [];
  sel.innerHTML =
    '<option value="">不对比（双臂：空白基线 vs 当前技法库）</option>' +
    log
      .map((line) => {
        const hash = line.split(/\s+/)[0];
        return `<option value="${escapeHtml(hash)}">对比历史版本 ${escapeHtml(line)}</option>`;
      })
      .join("");
  if (prev) sel.value = prev;
}

async function loadEvals() {
  try {
    const res = await api("/api/evals");
    state.evals = res.evals || [];
    const cnt = $("#nav-evals-count");
    if (cnt) cnt.textContent = String(state.evals.length);
    renderEvals();
  } catch (err) {
    showToast(err.message, true);
  }
}

function renderEvals() {
  const listEl = $("#eval-history-list");
  if (!listEl) return;
  if (!state.evals.length) {
    listEl.innerHTML = '<div class="muted" style="font-size:12px;">暂无盲测记录。</div>';
    return;
  }
  if (!state.selectedEvalId || !state.evals.some((e) => e.run_id === state.selectedEvalId)) {
    state.selectedEvalId = state.evals[0].run_id;
  }
  listEl.innerHTML = state.evals
    .map((e) => {
      const r = e.result || {};
      const active = state.selectedEvalId === e.run_id ? "skill-item active" : "skill-item";
      const label = r.book ? `${r.book} · 第${r.chapter}章` : e.run_id;
      const badge = r.compare_git ? '<span class="tag tag-accent">三臂</span>' : '<span class="tag">双臂</span>';
      return `<button class="${active}" data-select-eval="${escapeHtml(e.run_id)}"><span>${escapeHtml(label)}</span>${badge}</button>`;
    })
    .join("");

  const cur = state.evals.find((e) => e.run_id === state.selectedEvalId);
  const metaEl = $("#eval-detail-meta");
  const pane = $("#eval-detail-pane");
  if (!cur) return;
  const r = cur.result || {};
  const tags = [`<span class="tag">${escapeHtml(cur.run_id)}</span>`];
  if (r.book) tags.push(`<span class="tag tag-accent">${escapeHtml(r.book)} 第${r.chapter}章</span>`);
  if (r.is_holdout === false) tags.push('<span class="tag tag-seal">非留出自测</span>');
  if (r.arm_c_reads?.length) {
    tags.push(`<span class="tag">Arm C 命中 ${r.arm_c_reads.length} 张卡</span>`);
  }
  if (r.tokens_used) {
    tags.push(`<span class="tag">消耗 ${Number(r.tokens_used).toLocaleString()} tokens</span>`);
  }
  metaEl.innerHTML = tags.join("");
  pane.innerHTML = cur.report ? renderMarkdown(cur.report) : '<p class="muted">该次盲测暂无报告文本。</p>';
}

function renderPlaygroundSelects() {
  const metricBooks = (state.overview?.books || []).filter((b) => b.metrics_overall);
  const optionsHtml =
    '<option value="">不叠加数字节奏（纯抽象技法库）</option>' +
    metricBooks
      .map(
        (b) =>
          `<option value="${escapeHtml(b.book)}">参考《${escapeHtml(b.book)}》纯数字节奏（中位${b.metrics_overall.para_len_median}字 / 对话${b.metrics_overall.dialogue_char_pct}%）</option>`
      )
      .join("");
  for (const id of ["#pg-draft-rhythm", "#pg-crit-rhythm"]) {
    const sel = $(id);
    if (!sel) continue;
    const prev = sel.value;
    sel.innerHTML = optionsHtml;
    if (prev && metricBooks.some((b) => b.book === prev)) sel.value = prev;
  }
}

function renderQuantTags(m) {
  if (!m) return "";
  const slopCls = m.ai_slop_total > 0 ? "tag tag-seal" : "tag tag-accent";
  return [
    `<span class="tag">字数：${m.chars}</span>`,
    `<span class="tag">段中位：${m.para_len_median}字</span>`,
    `<span class="tag"><=30字短段：${m.le30_pct}%</span>`,
    `<span class="tag">对话占比：${m.dialogue_char_pct}%</span>`,
    `<span class="tag">感叹/问号：${m.exclam_question_per_1k}/千字</span>`,
    `<span class="${slopCls}">AI味：${m.ai_slop_total}次</span>`,
  ].join("");
}

// 事件绑定
function bindEvents() {
  $$(".nav-item").forEach((btn) =>
    btn.addEventListener("click", () => switchView(btn.dataset.view))
  );

  $("#btn-refresh").addEventListener("click", () => {
    loadOverview();
    if (state.currentView === "skills") loadSkills();
    showToast("已刷新");
  });

  $("#btn-goto-batch").addEventListener("click", () => switchView("batch"));
  $("#btn-quick-classify").addEventListener("click", async () => {
    switchView("batch");
    await startJob("classify");
  });

  // 拖拽上传
  const drop = $("#dropzone");
  const input = $("#file-input");
  $("#btn-pick-files").addEventListener("click", () => input.click());
  input.addEventListener("change", (e) => {
    uploadFiles(e.target.files);
    input.value = "";
  });
  drop.addEventListener("dragover", (e) => {
    e.preventDefault();
    drop.classList.add("dragover");
  });
  drop.addEventListener("dragleave", () => drop.classList.remove("dragover"));
  drop.addEventListener("drop", (e) => {
    e.preventDefault();
    drop.classList.remove("dragover");
    uploadFiles(e.dataTransfer.files);
  });

  // 书库子页签切换（书库列表 vs inbox 目录清理）
  $("#books-subtabs").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-btab]");
    if (!btn) return;
    state.booksSubtab = btn.dataset.btab;
    $$("#books-subtabs .pill").forEach((p) => p.classList.toggle("active", p === btn));
    $("#books-list-panel").style.display = state.booksSubtab === "list" ? "block" : "none";
    $("#books-folders-panel").style.display = state.booksSubtab === "folders" ? "block" : "none";
    if (state.booksSubtab === "folders") loadInboxFolders();
  });

  // 书库筛选、分页与批量勾选删除
  $("#book-search").addEventListener("input", (e) => {
    state.bookSearch = e.target.value;
    state.bookPage = 1;
    renderBooksTable();
  });
  $("#book-genre-filter").addEventListener("change", (e) => {
    state.bookGenreFilter = e.target.value;
    state.bookPage = 1;
    renderBooksTable();
  });
  $("#book-status-filter").addEventListener("change", (e) => {
    state.bookStatusFilter = e.target.value;
    state.bookPage = 1;
    renderBooksTable();
  });
  $("#books-page-size").addEventListener("change", (e) => {
    state.bookPageSize = Number(e.target.value || 20);
    state.bookPage = 1;
    renderBooksTable();
  });
  $("#btn-page-prev").addEventListener("click", () => {
    if (state.bookPage > 1) {
      state.bookPage -= 1;
      renderBooksTable();
    }
  });
  $("#btn-page-next").addEventListener("click", () => {
    state.bookPage += 1;
    renderBooksTable();
  });
  $("#btn-select-all-filtered").addEventListener("click", () => {
    const filtered = getFilteredBooks();
    const allSelected = filtered.length > 0 && filtered.every((b) => state.selectedBooks.has(b.book));
    if (allSelected) {
      filtered.forEach((b) => state.selectedBooks.delete(b.book));
    } else {
      filtered.forEach((b) => state.selectedBooks.add(b.book));
    }
    renderBooksTable();
  });
  $("#books-check-all").addEventListener("change", (e) => {
    const filtered = getFilteredBooks();
    const start = (state.bookPage - 1) * state.bookPageSize;
    const pageItems = filtered.slice(start, start + state.bookPageSize);
    if (e.target.checked) {
      pageItems.forEach((b) => state.selectedBooks.add(b.book));
    } else {
      pageItems.forEach((b) => state.selectedBooks.delete(b.book));
    }
    renderBooksTable();
  });
  $("#btn-run-selected-books").addEventListener("click", () => {
    const picked = [...state.selectedBooks];
    if (!picked.length) return;
    const holdoutSet = new Set((state.overview?.books || []).filter((b) => b.is_holdout).map((b) => b.book));
    const runnable = picked.filter((b) => !holdoutSet.has(b));
    if (!runnable.length) {
      showToast("勾选的都是留出盲测书（不进拆书训练），请勾选训练拆解书", true);
      return;
    }
    state.batchTargetBooks = new Set(runnable);
    renderBatchTargetPicker();
    switchView("batch");
    showToast(`已将 ${runnable.length} 本书带入「批量拆书台」，确认参数后点击开始即可`);
  });

  // 批量拆书台选书器
  const addBatchTargetBook = () => {
    const input = $("#batch-book-pick-input");
    const val = (input?.value || "").trim();
    if (!val) return;
    const trainBooks = (state.overview?.books || []).filter((b) => !b.is_holdout);
    const exact = trainBooks.find((b) => b.book === val);
    const matched = exact || trainBooks.find((b) => b.book.includes(val));
    if (!matched) {
      showToast(`书库中未找到匹配「${val}」的训练书`, true);
      return;
    }
    state.batchTargetBooks.add(matched.book);
    input.value = "";
    renderBatchTargetPicker();
  };
  $("#btn-batch-add-book").addEventListener("click", addBatchTargetBook);
  $("#batch-book-pick-input").addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      addBatchTargetBook();
    }
  });
  $("#btn-batch-clear-books").addEventListener("click", () => {
    state.batchTargetBooks.clear();
    renderBatchTargetPicker();
  });
  $("#batch-target-chips").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-rm-target]");
    if (!btn) return;
    state.batchTargetBooks.delete(btn.dataset.rmTarget);
    renderBatchTargetPicker();
  });

  $("#btn-batch-delete").addEventListener("click", async () => {
    const books = [...state.selectedBooks];
    if (!books.length) return;
    const deleteInbox = $("#batch-del-inbox").checked;
    const tip = deleteInbox
      ? `确定批量删除选中的 ${books.length} 本书（并同步删除 inbox/ 里的对应原文件）吗？删除后不可恢复。`
      : `确定批量删除选中的 ${books.length} 本书的拆解档案吗？（保留 inbox/ 原文件）`;
    if (!confirm(tip)) return;
    const btn = $("#btn-batch-delete");
    btn.disabled = true;
    btn.textContent = `正在删除 (${books.length})…`;
    try {
      const res = await api("/api/books/batch-delete", {
        method: "POST",
        body: JSON.stringify({ books, deleteInbox }),
      });
      state.selectedBooks.clear();
      showToast(`已批量删除 ${res.deleted_books} 本书（清理原文件 ${res.deleted_inbox_files} 个）`);
      await loadOverview();
    } catch (err) {
      showToast(err.message, true);
      updateBatchDeleteBar(getFilteredBooks());
    }
  });

  // 书库与 inbox 事件委托
  $("#books-tbody").addEventListener("change", (e) => {
    const cb = e.target.closest("[data-check-book]");
    if (!cb) return;
    const book = cb.dataset.checkBook;
    if (cb.checked) state.selectedBooks.add(book);
    else state.selectedBooks.delete(book);
    const filtered = getFilteredBooks();
    const start = (state.bookPage - 1) * state.bookPageSize;
    updateBatchDeleteBar(filtered, filtered.slice(start, start + state.bookPageSize));
  });
  $("#books-tbody").addEventListener("click", async (e) => {
    const openBtn = e.target.closest("[data-open-book]");
    if (openBtn) {
      switchView("reader");
      loadBookDetail(openBtn.dataset.openBook);
      return;
    }
    const clsBtn = e.target.closest("[data-edit-cls]");
    if (clsBtn) {
      openClassifyModal(clsBtn.dataset.editCls);
      return;
    }
    const resetBtn = e.target.closest("[data-reset-book]");
    if (resetBtn) {
      const book = resetBtn.dataset.resetBook;
      if (!confirm(`确定清除《${book}》已拆出的证据、弧线和报告并重新拆解吗？（原书文件会保留）`)) return;
      try {
        await api("/api/book/reset", {
          method: "POST",
          body: JSON.stringify({ book, mode: "reanalyze" }),
        });
        showToast(`已重置《${book}》的拆解进度`);
        await loadOverview();
      } catch (err) {
        showToast(err.message, true);
      }
      return;
    }
    const delBtn = e.target.closest("[data-del-book]");
    if (delBtn) {
      const book = delBtn.dataset.delBook;
      if (!confirm(`确定彻底删除《${book}》的拆解档案与缓存数据吗？`)) return;
      try {
        await api("/api/book/reset", {
          method: "POST",
          body: JSON.stringify({ book, mode: "delete", deleteInbox: false }),
        });
        showToast(`已删除《${book}》拆解档案`);
        await loadOverview();
      } catch (err) {
        showToast(err.message, true);
      }
    }
  });

  // 手工改分类弹窗
  $("#btn-cls-cancel").addEventListener("click", closeClassifyModal);
  $("#classify-modal").addEventListener("click", (e) => {
    if (e.target.id === "classify-modal") closeClassifyModal();
  });
  $("#btn-cls-save").addEventListener("click", async () => {
    try {
      await api("/api/book/classification", {
        method: "POST",
        body: JSON.stringify({
          book: $("#cls-book-name").value,
          primary_genre: $("#cls-genre").value.trim(),
          channel: $("#cls-channel").value,
          recommended_mode: $("#cls-mode").value,
          craft_focus: $("#cls-focus").value.trim(),
        }),
      });
      closeClassifyModal();
      showToast("已更新书籍分类并刷新拆书计划");
      await loadOverview();
    } catch (err) {
      showToast(err.message, true);
    }
  });

  // inbox 1-3 级目录管理与孤儿书清理事件
  $("#folder-search").addEventListener("input", (e) => {
    state.folderSearch = e.target.value;
    renderInboxFolders();
  });
  $("#folder-depth-tabs").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-fdepth]");
    if (!btn) return;
    state.folderDepthFilter = btn.dataset.fdepth;
    $$("#folder-depth-tabs .pill").forEach((p) => p.classList.toggle("active", p === btn));
    renderInboxFolders();
  });
  $("#orphan-keep-reported").addEventListener("change", renderInboxFolders);

  $("#btn-prune-orphans").addEventListener("click", async () => {
    const keepReported = $("#orphan-keep-reported").checked;
    const targets = state.orphanBooks.filter((o) => !(keepReported && (o.has_report || o.evidence_count > 0)));
    if (!targets.length) return;
    const preview = targets.slice(0, 12).map((o) => `《${o.book}》`).join("、") + (targets.length > 12 ? " 等" : "");
    if (!confirm(`确定清理这 ${targets.length} 本在 inbox/ 中已不存在的残留书吗？\n\n${preview}`)) return;
    try {
      const res = await api("/api/books/prune-orphans", {
        method: "POST",
        body: JSON.stringify({ keepReported }),
      });
      showToast(`已清理 ${res.deleted_books} 本 inbox 缺失的残留书`);
      await loadOverview();
    } catch (err) {
      showToast(err.message, true);
    }
  });

  $("#inbox-folders-tbody").addEventListener("click", async (e) => {
    const btn = e.target.closest("[data-del-folder]");
    if (!btn) return;
    const rel = btn.dataset.delFolder;
    const cnt = btn.dataset.folderBooks || "0";
    if (!confirm(`确定删除整个目录「inbox/${rel}」（含 ${cnt} 本小说）以及拆文库中对应的全部档案吗？删除后不可恢复。`)) return;
    btn.disabled = true;
    btn.textContent = "删除中…";
    try {
      const res = await api("/api/inbox/delete-folder", {
        method: "POST",
        body: JSON.stringify({ rel_path: rel, deleteLibrary: true }),
      });
      showToast(`已删除目录 ${rel}，同步清理 ${res.deleted_books} 本拆文库档案`);
      await loadOverview();
    } catch (err) {
      showToast(err.message, true);
      loadInboxFolders();
    }
  });

  // 批量任务按钮
  async function startJob(action) {
    const selectedTargets = [...state.batchTargetBooks];
    const trainTotal = (state.overview?.books || []).filter((b) => !b.is_holdout).length;
    if (action === "run" && selectedTargets.length === 0 && trainTotal > 20) {
      if (!confirm(`当前未选定特定书目，将对全库 ${trainTotal} 本训练书启动批量拆书。\n\n建议先选定几本书试跑；确定要对全库开跑吗？`)) {
        return;
      }
    }
    try {
      await api("/api/jobs/start", {
        method: "POST",
        body: JSON.stringify({
          action,
          mode: $("#batch-mode").value,
          concurrency: Number($("#batch-concurrency").value || 3),
          arcChapters: Number($("#batch-arc-chapters").value || 60),
          maxTokens: Number($("#batch-max-tokens").value || 0),
          bookFilter: selectedTargets.join(","),
          rerunSingle: selectedTargets.length === 1 && Boolean($("#batch-rerun-single")?.checked),
          minBooks: 2,
          autoApi: true,
        }),
      });
      showToast(selectedTargets.length ? `已启动任务（仅针对选定的 ${selectedTargets.length} 本书）` : "任务已启动");
    } catch (err) {
      showToast(err.message, true);
    }
  }

  $$("[data-job]").forEach((btn) =>
    btn.addEventListener("click", () => startJob(btn.dataset.job))
  );

  $("#btn-stop-job").addEventListener("click", async () => {
    try {
      await api("/api/jobs/stop", { method: "POST" });
      showToast("已停止任务");
    } catch (err) {
      showToast(err.message, true);
    }
  });

  $("#btn-clear-log").addEventListener("click", () => {
    $("#console-body").textContent = "";
  });

  // 阅读器切换
  $("#reader-book-select").addEventListener("change", (e) => loadBookDetail(e.target.value));
  $("#reader-tabs").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-rtab]");
    if (!btn) return;
    state.readerTab = btn.dataset.rtab;
    $$("#reader-tabs .pill").forEach((p) => p.classList.toggle("active", p === btn));
    renderBookReader();
  });
  $("#reading-pane").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-ev-dim]");
    if (!btn) return;
    state.evidenceDimFilter = btn.dataset.evDim;
    renderBookReader();
  });
  $("#btn-copy-reader").addEventListener("click", async () => {
    try {
      const exp = getCurrentReaderExport();
      await copyToClipboard(exp.content);
      showToast(`已复制 ${exp.filename} 内容到剪贴板`);
    } catch (err) {
      showToast(err.message, true);
    }
  });
  $("#btn-download-reader").addEventListener("click", () => {
    const exp = getCurrentReaderExport();
    downloadTextFile(exp.filename, exp.content);
  });

  // 技法库子页签与一键打包
  $("#skills-subtabs").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-stab]");
    if (!btn) return;
    state.skillsSubtab = btn.dataset.stab;
    $$("#skills-subtabs .pill").forEach((p) => p.classList.toggle("active", p === btn));
    $("#skills-pack-panel").style.display = state.skillsSubtab === "pack" ? "grid" : "none";
    $("#skills-edit-panel").style.display = state.skillsSubtab === "edit" ? "grid" : "none";
  });
  $("#btn-pack-universal").addEventListener("click", () => {
    $$("#pack-cards-checklist input").forEach((el) => {
      el.checked = el.dataset.folder === "00_general_rules" || el.dataset.folder === "01_craft_elements";
    });
    buildCraftPackFromUi(false);
  });
  $("#btn-pack-all").addEventListener("click", () => {
    $$("#pack-cards-checklist input").forEach((el) => (el.checked = true));
    buildCraftPackFromUi(false);
  });
  $("#btn-pack-none").addEventListener("click", () => {
    $$("#pack-cards-checklist input").forEach((el) => (el.checked = false));
  });
  $("#btn-build-pack").addEventListener("click", async () => {
    const res = await buildCraftPackFromUi(false);
    if (res) showToast("已重新组装写作包");
  });
  $("#btn-copy-pack").addEventListener("click", async () => {
    const res = await buildCraftPackFromUi(false);
    if (!res) return;
    try {
      await copyToClipboard(res.content);
      showToast("已复制完整写作指令包，直接贴给任意 AI 即可开写");
    } catch (err) {
      showToast(err.message, true);
    }
  });
  $("#btn-download-pack").addEventListener("click", async () => {
    const res = await buildCraftPackFromUi(false);
    if (res) downloadTextFile(res.filename, res.content);
  });
  $("#btn-save-pack-disk").addEventListener("click", () => buildCraftPackFromUi(true));

  // 技法库编辑
  $("#skills-tree").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-select-card]");
    if (btn) selectCard(btn.dataset.selectCard);
  });
  $("#candidates-list").addEventListener("click", async (e) => {
    const btn = e.target.closest("[data-promote-card]");
    if (!btn) return;
    try {
      const res = await api("/api/skills/promote", {
        method: "POST",
        body: JSON.stringify({ rel_path: btn.dataset.promoteCard }),
      });
      showToast(`已采纳 ${res.rel_path}`);
      await loadSkills();
      selectCard(res.rel_path);
    } catch (err) {
      showToast(err.message, true);
    }
  });
  $("#btn-new-card").addEventListener("click", () => {
    state.selectedCardRel = "";
    $("#card-folder").value = "01_craft_elements";
    $("#card-name").value = "";
    $("#card-content").value =
      "---\ndescription: 用于某类具体场景时。不适用于相邻的例外场景。\n---\n\n## Rules\n写出下一次写作可直接执行的动作规则。\n";
    updateCardCounters();
    $("#card-lint-box").className = "lint-box";
    renderSkills();
  });
  $("#card-content").addEventListener("input", updateCardCounters);
  $("#btn-save-card").addEventListener("click", async () => {
    try {
      const res = await api("/api/skills/save", {
        method: "POST",
        body: JSON.stringify({
          folder: $("#card-folder").value,
          name: $("#card-name").value.trim(),
          content: $("#card-content").value,
        }),
      });
      renderCardLint(res.lint_errors);
      showToast(res.ok ? `已保存 ${res.rel_path}` : "已保存，但有校验问题需修复", !res.ok);
      state.selectedCardRel = res.rel_path;
      await loadSkills();
      await loadOverview();
    } catch (err) {
      showToast(err.message, true);
    }
  });
  $("#btn-commit-pool").addEventListener("click", async () => {
    try {
      await api("/api/skills/commit", {
        method: "POST",
        body: JSON.stringify({ message: $("#commit-message").value.trim() }),
      });
      $("#commit-message").value = "";
      showToast("已提交到技法库 Git 仓库");
      await loadSkills();
      await loadOverview();
    } catch (err) {
      showToast(err.message, true);
    }
  });

  // 设置与模型检测
  $("#set-provider").addEventListener("change", () => {
    const preset = currentProviderPreset();
    if (!preset) return;
    // 切换供应商时取回各自的草稿 Key，避免把上一家的 Key 误存到这一家
    $("#set-api-key").value = state.keyDrafts[preset.id] || "";
    $("#set-base-url").value = preset.baseUrl;
    $("#set-fast-model").value = preset.fastModel;
    $("#set-strong-model").value = preset.strongModel;
    $("#models-result").innerHTML = "";
    updateProviderHint();
  });

  $("#set-api-key").addEventListener("input", () => {
    const preset = currentProviderPreset();
    if (preset) state.keyDrafts[preset.id] = $("#set-api-key").value;
  });

  $("#btn-save-settings").addEventListener("click", async () => {
    try {
      await api("/api/settings", {
        method: "POST",
        body: JSON.stringify({
          provider: $("#set-provider").value,
          baseUrl: $("#set-base-url").value.trim(),
          apiKey: $("#set-api-key").value.trim(),
          fastModel: $("#set-fast-model").value.trim(),
          strongModel: $("#set-strong-model").value.trim(),
          timeoutMs: Number($("#set-timeout").value || 120000),
          proxyUrl: $("#set-proxy-url") ? $("#set-proxy-url").value.trim() : "",
        }),
      });
      state.keyDrafts[$("#set-provider").value] = "";
      $("#set-api-key").value = "";
      showToast("接口配置已保存到 .env");
      await loadOverview();
    } catch (err) {
      showToast(err.message, true);
    }
  });

  $("#btn-check-models").addEventListener("click", async () => {
    const box = $("#models-result");
    box.innerHTML = '<span class="muted">正在向接口请求可用模型列表…</span>';
    try {
      const res = await api("/api/check-models", {
        method: "POST",
        body: JSON.stringify({
          provider: $("#set-provider").value,
          baseUrl: $("#set-base-url").value.trim(),
          apiKey: $("#set-api-key").value.trim(),
        }),
      });
      if (!res.models.length) {
        box.innerHTML = '<span class="muted">接口返回空模型列表。</span>';
        return;
      }
      box.innerHTML = res.models
        .map((m) => `<button class="model-pill" data-pick-model="${escapeHtml(m)}" title="点击设为快模型，Shift+点击设为强模型">${escapeHtml(m)}</button>`)
        .join("");
      showToast(`检测到 ${res.models.length} 个可用模型${res.provider ? `（${res.provider}）` : ""}`);
    } catch (err) {
      box.innerHTML = `<span class="tag tag-seal">${escapeHtml(err.message)}</span>`;
      showToast(err.message, true);
    }
  });

  $("#models-result").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-pick-model]");
    if (!btn) return;
    const m = btn.dataset.pickModel;
    if (e.shiftKey) {
      $("#set-strong-model").value = m;
      showToast(`已填入强模型：${m}`);
    } else {
      $("#set-fast-model").value = m;
      showToast(`已填入快模型：${m}（按住 Shift 点击可填入强模型）`);
    }
  });

  // 闭卷盲测台事件
  $("#btn-run-eval").addEventListener("click", async () => {
    const book = $("#eval-book").value;
    if (!book) {
      showToast("请先选择要盲测的书籍", true);
      return;
    }
    const chapter = Math.max(1, Number($("#eval-chapter").value || 1));
    const compareGit = $("#eval-compare-git").value;
    const allowNonHoldout = $("#eval-allow-non-holdout").checked;
    $("#eval-console-wrap").style.display = "block";
    $("#eval-console-body").textContent = "正在启动闭卷盲测…";
    try {
      await api("/api/jobs/start", {
        method: "POST",
        body: JSON.stringify({ action: "eval", book, chapter, compareGit, allowNonHoldout }),
      });
      showToast(`已启动《${book}》第 ${chapter} 章闭卷盲测`);
    } catch (err) {
      showToast(err.message, true);
    }
  });
  $("#btn-stop-eval").addEventListener("click", async () => {
    try {
      await api("/api/jobs/stop", { method: "POST" });
      showToast("已停止盲测任务");
    } catch (err) {
      showToast(err.message, true);
    }
  });
  $("#btn-refresh-evals").addEventListener("click", () => {
    loadEvals();
    showToast("已刷新盲测记录");
  });
  $("#eval-history-list").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-select-eval]");
    if (!btn) return;
    state.selectedEvalId = btn.dataset.selectEval;
    renderEvals();
  });

  // 原创试写与诊稿事件
  $("#pg-subtabs").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-pgtab]");
    if (!btn) return;
    state.pgSubtab = btn.dataset.pgtab;
    $$("#pg-subtabs .pill").forEach((p) => p.classList.toggle("active", p === btn));
    $("#pg-draft-panel").style.display = state.pgSubtab === "draft" ? "grid" : "none";
    $("#pg-critique-panel").style.display = state.pgSubtab === "critique" ? "grid" : "none";
  });

  $("#btn-pg-draft").addEventListener("click", async () => {
    const outline = $("#pg-draft-outline").value.trim();
    if (!outline) {
      showToast("请先输入原创章纲", true);
      return;
    }
    const btn = $("#btn-pg-draft");
    btn.disabled = true;
    btn.textContent = "正在匹配技法并生成样章…";
    try {
      const res = await api("/api/playground/draft", {
        method: "POST",
        body: JSON.stringify({
          outline,
          genre: $("#pg-draft-genre").value.trim(),
          targetChars: Number($("#pg-draft-chars").value || 1500),
          rhythmBook: $("#pg-draft-rhythm").value,
        }),
      });
      state.lastPgDraft = res.draft || "";
      $("#pg-draft-output").value = state.lastPgDraft;
      $("#pg-draft-cards").innerHTML = (res.selected_cards || [])
        .map((c) => `<span class="tag tag-accent">命中：${escapeHtml(c.rel_path)}</span>`)
        .join("");
      $("#pg-draft-metrics").innerHTML = renderQuantTags(res.metrics);
      showToast(`原创样章已生成（消耗 ${(res.tokens_used?.total_tokens || 0).toLocaleString()} tokens）`);
      loadUsage();
    } catch (err) {
      showToast(err.message, true);
    } finally {
      btn.disabled = false;
      btn.textContent = "自动匹配技法并试写";
    }
  });

  $("#btn-pg-copy-draft").addEventListener("click", async () => {
    try {
      await copyToClipboard(state.lastPgDraft || $("#pg-draft-output").value);
      showToast("已复制样章正文");
    } catch (err) {
      showToast(err.message, true);
    }
  });
  $("#btn-pg-dl-draft").addEventListener("click", () => {
    downloadTextFile(`original-draft-${new Date().toISOString().slice(0, 10)}.md`, state.lastPgDraft || $("#pg-draft-output").value);
  });

  $("#btn-pg-critique").addEventListener("click", async () => {
    const draft = $("#pg-crit-input").value.trim();
    if (!draft) {
      showToast("请先粘贴待体检的原创草稿", true);
      return;
    }
    const btn = $("#btn-pg-critique");
    btn.disabled = true;
    btn.textContent = "正在量化体检并诊稿…";
    try {
      const res = await api("/api/playground/critique", {
        method: "POST",
        body: JSON.stringify({
          draft,
          genre: $("#pg-crit-genre").value.trim(),
          rhythmBook: $("#pg-crit-rhythm").value,
        }),
      });
      state.lastPgCritique = res.critique || "";
      $("#pg-crit-cards").innerHTML = (res.selected_cards || [])
        .map((c) => `<span class="tag tag-accent">对照：${escapeHtml(c.rel_path)}</span>`)
        .join("");
      $("#pg-crit-metrics").innerHTML = renderQuantTags(res.metrics);
      $("#pg-crit-output").innerHTML = renderMarkdown(state.lastPgCritique);
      showToast(`诊稿完成（消耗 ${(res.tokens_used?.total_tokens || 0).toLocaleString()} tokens）`);
      loadUsage();
    } catch (err) {
      showToast(err.message, true);
    } finally {
      btn.disabled = false;
      btn.textContent = "量化体检并生成诊稿建议";
    }
  });

  $("#btn-pg-copy-crit").addEventListener("click", async () => {
    try {
      await copyToClipboard(state.lastPgCritique);
      showToast("已复制诊稿建议");
    } catch (err) {
      showToast(err.message, true);
    }
  });
}

bindEvents();
connectJobStream();
loadOverview();
loadUsage();
loadEvals();
