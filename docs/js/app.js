/* Word 关键词高亮 —— 网页界面 */
(function () {
  "use strict";
  var Core = window.HighlightCore;
  var STORAGE_KEY = "wordHighlight.settings.v2";
  var LAYOUT_PREVIEW_LIMIT = 3 * 1024 * 1024; // document.xml 超过 3 MB 时，排版预览先询问（大文档渲染很慢）
  var QUICK_CHUNK = 800;                       // 快速预览每次显示的段落/表格数
  var ENV = { DOMParser: window.DOMParser, XMLSerializer: window.XMLSerializer };
  var DARK_VALS = { black: 1, blue: 1, darkBlue: 1, darkRed: 1, darkMagenta: 1, darkGreen: 1, darkCyan: 1, darkGray: 1, red: 1 };
  var HEX_BY_VAL = {};
  Core.COLORS.forEach(function (c) { HEX_BY_VAL[c.val] = c.hex; });

  var $ = function (id) { return document.getElementById(id); };
  function el(tag, attrs, children) {
    var e = document.createElement(tag);
    if (attrs) Object.keys(attrs).forEach(function (k) {
      if (k === "class") e.className = attrs[k];
      else if (k === "text") e.textContent = attrs[k];
      else if (k.slice(0, 2) === "on") e.addEventListener(k.slice(2), attrs[k]);
      else e.setAttribute(k, attrs[k]);
    });
    (children || []).forEach(function (c) { if (c) e.appendChild(typeof c === "string" ? document.createTextNode(c) : c); });
    return e;
  }

  // ---------------- 状态 ----------------
  var state = {
    config: null,
    caseSensitive: false,
    tab: "highlight",
    files: [],          // {id, file, path, status, result, error, stale}
    activeId: null,
    view: "result",     // result | original
    mode: "layout",     // layout | quick
    busy: false,
    renderSeq: 0,
    nextId: 1
  };

  function defaultConfig() {
    var c = Core.emptyConfig();
    c.special_groups.push({ name: "", color: "PINK", keywords: [] });
    c.highlight_groups.push({ name: "", color: "YELLOW", keywords: [] });
    return c;
  }

  function loadSettings() {
    try {
      var raw = window.localStorage.getItem(STORAGE_KEY);
      if (raw) {
        var data = JSON.parse(raw);
        state.config = Core.normalizeConfig(data.config);
        state.caseSensitive = !!data.caseSensitive;
      }
    } catch (e) { /* 浏览器禁用了本地存储时忽略 */ }
    if (!state.config) state.config = defaultConfig();
    if (!state.config.special_groups.length) state.config.special_groups.push({ name: "", color: "PINK", keywords: [] });
    if (!state.config.highlight_groups.length) state.config.highlight_groups.push({ name: "", color: "YELLOW", keywords: [] });
  }

  var saveTimer = null;
  function saveSettings() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(function () {
      try {
        window.localStorage.setItem(STORAGE_KEY, JSON.stringify({ config: state.config, caseSensitive: state.caseSensitive }));
      } catch (e) { /* 忽略 */ }
    }, 300);
  }

  function configChanged() {
    saveSettings();
    var stale = 0;
    state.files.forEach(function (f) {
      if (f.status === "done" || f.status === "nohit") { f.stale = true; stale++; }
    });
    if (stale) {
      renderFileList();
      setStatus("关键词已修改：已处理的 " + stale + " 个文件需要重新点“开始高亮”。", "");
    }
  }

  // ---------------- 状态栏 ----------------
  function setStatus(text, kind) {
    var s = $("statusText");
    s.textContent = text;
    s.className = "status-text" + (kind ? " " + kind : "");
  }
  function setProgress(ratio) { $("progressBar").style.width = Math.round(Math.max(0, Math.min(1, ratio)) * 100) + "%"; }

  // ---------------- 关键词面板 ----------------
  var palette = { target: null };

  function groupsOf(kind) { return kind === "special" ? state.config.special_groups : state.config.highlight_groups; }

  function renderGroups(kind) {
    var box = kind === "special" ? $("groupsSpecial") : $("groupsHighlight");
    box.textContent = "";
    groupsOf(kind).forEach(function (g, idx) { box.appendChild(buildGroupCard(kind, g, idx)); });
  }

  function buildGroupCard(kind, g, idx) {
    var color = Core.colorOf(g.color);
    var bar = el("span", { class: "bar" }); bar.style.background = color.hex;
    var colorBtn = el("button", { class: "color-btn", type: "button", title: "突出显示颜色：" + color.label, "aria-label": "选择颜色，当前：" + color.label },
      [el("span", { class: "stack" }, [el("span", { class: "pen", text: "🖍" }), bar]), el("span", { class: "caret", text: "▼" })]);
    colorBtn.addEventListener("click", function (ev) { ev.stopPropagation(); openPalette(colorBtn, kind, idx); });

    var name = el("input", { class: "group-name", type: "text", maxlength: "60", placeholder: "分组备注（可选）" });
    name.value = g.name || "";
    name.addEventListener("input", function () { g.name = name.value; saveSettings(); });

    var del = el("button", { class: "icon-btn", type: "button", title: "删除分组", "aria-label": "删除分组", text: "×" });
    del.addEventListener("click", function () {
      if (g.keywords.length && !window.confirm("该分组有 " + g.keywords.length + " 个关键词，确定删除吗？")) return;
      groupsOf(kind).splice(idx, 1);
      renderGroups(kind); updateHint(); configChanged();
    });

    var ta = el("textarea", { spellcheck: "false", placeholder: "一行一个关键词" });
    ta.value = g.keywords.join("\n");
    var count = el("span", { text: g.keywords.length + " 个" });
    ta.addEventListener("input", function () {
      g.keywords = Core.parseKeywords(ta.value);
      count.textContent = g.keywords.length + " 个";
      updateHint(); configChanged();
    });

    return el("div", { class: "group" }, [
      el("div", { class: "group-head" }, [colorBtn, name, del]),
      ta,
      el("div", { class: "group-foot" }, [el("span", { text: "第 " + (idx + 1) + " 组 · " + color.label }), count])
    ]);
  }

  function buildPalette() {
    var grid = $("paletteGrid");
    Core.COLORS.forEach(function (c) {
      var b = el("button", { class: "swatch", type: "button", title: c.label, "aria-label": c.label, "data-key": c.key });
      b.style.background = c.hex;
      b.addEventListener("click", function () {
        if (!palette.target) return;
        var g = groupsOf(palette.target.kind)[palette.target.idx];
        if (g) { g.color = c.key; renderGroups(palette.target.kind); configChanged(); }
        closePalette();
      });
      grid.appendChild(b);
    });
    document.addEventListener("click", function (ev) { if (!$("palette").contains(ev.target)) closePalette(); });
    document.addEventListener("keydown", function (ev) { if (ev.key === "Escape") { closePalette(); closeHelp(); } });
    window.addEventListener("resize", closePalette);
  }

  function openPalette(anchor, kind, idx) {
    var p = $("palette");
    palette.target = { kind: kind, idx: idx };
    var current = groupsOf(kind)[idx].color;
    Array.prototype.forEach.call(p.querySelectorAll(".swatch"), function (s) {
      s.classList.toggle("selected", s.getAttribute("data-key") === current);
    });
    p.hidden = false;
    var r = anchor.getBoundingClientRect();
    var left = Math.min(r.left, window.innerWidth - p.offsetWidth - 8);
    var top = r.bottom + 4;
    if (top + p.offsetHeight > window.innerHeight - 8) top = Math.max(8, r.top - p.offsetHeight - 4);
    p.style.left = Math.max(8, left) + "px";
    p.style.top = top + "px";
    var sel = p.querySelector(".swatch.selected") || p.querySelector(".swatch");
    if (sel) sel.focus();
  }
  function closePalette() { $("palette").hidden = true; palette.target = null; }

  function switchTab(tab) {
    state.tab = tab;
    Array.prototype.forEach.call(document.querySelectorAll(".kwtab"), function (b) {
      var on = b.getAttribute("data-tab") === tab;
      b.classList.toggle("active", on);
      b.setAttribute("aria-selected", on ? "true" : "false");
    });
    $("groupsSpecial").hidden = tab !== "special";
    $("groupsHighlight").hidden = tab !== "highlight";
    $("excludeWrap").hidden = tab !== "exclude";
    $("btnAddGroup").hidden = tab === "exclude";
    updateHint();
  }

  function updateHint() {
    var n = function (gs) { return gs.reduce(function (s, g) { return s + g.keywords.length; }, 0); };
    var t;
    if (state.tab === "exclude") t = "共 " + state.config.exclude_keywords.length + " 个排除关键词";
    else {
      var gs = groupsOf(state.tab);
      t = gs.length + " 个颜色分组，共 " + n(gs) + " 个关键词";
    }
    $("kwHint").textContent = t;
    $("excludeCount").textContent = state.config.exclude_keywords.length + " 个";
  }

  function renderAllKeywords() {
    renderGroups("special");
    renderGroups("highlight");
    $("excludeText").value = state.config.exclude_keywords.join("\n");
    $("chkCase").checked = state.caseSensitive;
    updateHint();
  }

  // ---------------- 文件 ----------------
  function isDocx(name) {
    var base = name.split("/").pop();
    return /\.docx$/i.test(base) && base.indexOf("~$") !== 0 && base.indexOf(".~lock") !== 0;
  }

  function addFiles(list) {
    var added = 0, skipped = 0;
    var existing = {};
    state.files.forEach(function (f) { existing[f.path + "|" + f.file.size + "|" + f.file.lastModified] = true; });
    list.forEach(function (item) {
      var file = item.file, path = (item.path || file.name).replace(/^\/+/, "");
      if (!isDocx(path)) { skipped++; return; }
      var key = path + "|" + file.size + "|" + file.lastModified;
      if (existing[key]) return;
      existing[key] = true;
      state.files.push({ id: state.nextId++, file: file, path: path, status: "pending", result: null, error: null, stale: false });
      added++;
    });
    renderFileList();
    if (added && (!state.activeId || !findFile(state.activeId))) selectFile(state.files[state.files.length - added].id);
    var msg = "已添加 " + added + " 个 .docx 文件";
    if (skipped) msg += "，跳过 " + skipped + " 个非 .docx 文件（.doc 旧格式请先在 Word 里另存为 .docx）";
    setStatus(added || skipped ? msg + "。" : "没有找到新的 .docx 文件。", added ? "" : "error");
    updateButtons();
  }

  function findFile(id) { for (var i = 0; i < state.files.length; i++) if (state.files[i].id === id) return state.files[i]; return null; }

  function fileSubText(f) {
    if (f.status === "pending") return { t: "待处理 · " + formatSize(f.file.size), c: "" };
    if (f.status === "processing") return { t: "处理中…", c: "" };
    if (f.status === "error") return { t: "出错：" + f.error, c: "err" };
    var stale = f.stale ? "（关键词已改，需重新处理）" : "";
    if (f.status === "nohit") return { t: "没有命中关键词" + stale, c: f.stale ? "err" : "" };
    return { t: "已高亮 " + f.result.count + " 处" + stale, c: f.stale ? "err" : "ok" };
  }

  function renderFileList() {
    var ul = $("fileList");
    ul.textContent = "";
    state.files.forEach(function (f) {
      var sub = fileSubText(f);
      var dl = null;
      if (f.status === "done" && f.result && f.result.data) {
        dl = el("button", { class: "file-dl", type: "button", title: "下载这个文件", "aria-label": "下载 " + f.path, text: "⬇" });
        dl.addEventListener("click", function (ev) { ev.stopPropagation(); downloadSingle(f); });
      }
      var li = el("li", { class: "file-item" + (f.id === state.activeId ? " active" : ""), title: f.path, tabindex: "0" }, [
        el("div", { class: "file-main" }, [
          el("div", { class: "file-name", text: f.path.split("/").pop() }),
          el("div", { class: "file-sub " + sub.c, text: (f.path.indexOf("/") > 0 ? f.path.slice(0, f.path.lastIndexOf("/")) + " · " : "") + sub.t })
        ]),
        dl
      ]);
      li.addEventListener("click", function () { selectFile(f.id); });
      li.addEventListener("keydown", function (ev) { if (ev.key === "Enter") selectFile(f.id); });
      ul.appendChild(li);
    });
    $("fileCount").textContent = state.files.length + " 个";
    $("dropHint").hidden = state.files.length > 0;
  }

  function formatSize(n) {
    if (n < 1024) return n + " B";
    if (n < 1048576) return (n / 1024).toFixed(0) + " KB";
    return (n / 1048576).toFixed(1) + " MB";
  }

  function updateButtons() {
    var anyDone = state.files.some(function (f) { return f.status === "done"; });
    $("btnDownload").disabled = state.busy || !anyDone;
    $("btnRun").disabled = state.busy || !state.files.length;
    $("btnClear").disabled = state.busy || !state.files.length;
    $("btnOpenFiles").disabled = state.busy;
    $("btnOpenFolder").disabled = state.busy;
    $("btnImport").disabled = state.busy;
  }

  // 拖放：支持文件和文件夹
  function readEntry(entry, prefix, out) {
    return new Promise(function (resolve) {
      if (entry.isFile) {
        entry.file(function (file) { out.push({ file: file, path: prefix + file.name }); resolve(); }, function () { resolve(); });
      } else if (entry.isDirectory) {
        var reader = entry.createReader(), all = [];
        var next = function () {
          reader.readEntries(function (batch) {
            if (!batch.length) {
              Promise.all(all.map(function (e) { return readEntry(e, prefix + entry.name + "/", out); })).then(function () { resolve(); });
            } else { all = all.concat(Array.prototype.slice.call(batch)); next(); }
          }, function () { resolve(); });
        };
        next();
      } else resolve();
    });
  }

  function setupDrop() {
    var zone = document.querySelector(".files");
    var preview = $("previewBody");
    [zone, preview].forEach(function (z) {
      z.addEventListener("dragover", function (ev) { ev.preventDefault(); zone.classList.add("dragover"); });
      z.addEventListener("dragleave", function () { zone.classList.remove("dragover"); });
      z.addEventListener("drop", function (ev) {
        ev.preventDefault(); zone.classList.remove("dragover");
        if (state.busy) return;
        var items = ev.dataTransfer.items, out = [], jobs = [];
        if (items && items.length && items[0].webkitGetAsEntry) {
          Array.prototype.forEach.call(items, function (it) {
            var entry = it.webkitGetAsEntry && it.webkitGetAsEntry();
            if (entry) jobs.push(readEntry(entry, "", out));
          });
          Promise.all(jobs).then(function () { addFiles(out); });
        } else {
          addFiles(Array.prototype.map.call(ev.dataTransfer.files, function (f) { return { file: f, path: f.name }; }));
        }
      });
    });
  }

  // ---------------- 处理 ----------------
  function nextFrame() { return new Promise(function (r) { setTimeout(r, 30); }); }

  async function runAll() {
    if (state.busy || !state.files.length) return;
    var cfg = Core.normalizeConfig(state.config);
    var total = cfg.special_groups.concat(cfg.highlight_groups).reduce(function (s, g) { return s + g.keywords.length; }, 0);
    if (!total) { setStatus("请先在“特殊关键词”或“高亮关键词”里输入关键词（一行一个）。", "error"); return; }

    state.busy = true; updateButtons(); setProgress(0);
    var done = 0, ok = 0, nohit = 0, failed = 0, hits = 0, warnings = [];
    for (var i = 0; i < state.files.length; i++) {
      var f = state.files[i];
      f.status = "processing"; f.error = null; f.result = null; f.stale = false;
      renderFileList();
      setStatus("正在处理 " + (i + 1) + "/" + state.files.length + "：" + f.path, "");
      await nextFrame();
      try {
        var buf = await f.file.arrayBuffer();
        var res = await Core.processDocx(buf, cfg, state.caseSensitive, window.JSZip, ENV);
        if (!warnings.length && res.warnings.length) warnings = res.warnings;
        if (res.count) { f.status = "done"; f.result = res; ok++; hits += res.count; }
        else { f.status = "nohit"; f.result = res; nohit++; }
      } catch (e) {
        f.status = "error"; f.error = (e && e.message) || String(e); failed++;
      }
      done++; setProgress(done / state.files.length);
    }
    state.busy = false;
    renderFileList(); updateButtons();
    var msg = "完成：" + ok + " 个文件共高亮 " + hits + " 处";
    if (nohit) msg += "，" + nohit + " 个没有命中";
    if (failed) msg += "，" + failed + " 个出错（见左侧列表）";
    if (warnings.length) msg += "。注意：" + warnings.length + " 个关键词在多个分组重复，如 " + warnings[0];
    setStatus(msg + "。", failed ? "error" : "ok");
    state.view = "result"; syncSegButtons();
    renderPreview();
  }

  // ---------------- 下载 ----------------
  function outputName(path) {
    var base = path.split("/").pop();
    return base.replace(/\.docx$/i, "") + "高亮.docx";
  }
  function safeZipPath(path) {
    var parts = path.split(/[\\/]+/).filter(function (p) { return p && p !== "." && p !== ".."; });
    parts[parts.length - 1] = outputName(parts[parts.length - 1]);
    return parts.join("/");
  }
  function saveBlob(blob, name) {
    var url = URL.createObjectURL(blob);
    var a = el("a", { href: url, download: name });
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 60000);
  }
  function downloadSingle(f) {
    saveBlob(new Blob([f.result.data], { type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" }), outputName(f.path));
  }
  async function downloadAll() {
    var ready = state.files.filter(function (f) { return f.status === "done" && f.result && f.result.data; });
    if (!ready.length) return;
    var stale = ready.some(function (f) { return f.stale; });
    if (stale && !window.confirm("关键词在处理之后改过，下载的是按修改前关键词生成的结果。仍要下载吗？")) return;
    if (ready.length === 1) { downloadSingle(ready[0]); return; }
    state.busy = true; updateButtons();
    setStatus("正在打包 " + ready.length + " 个文件…", "");
    try {
      var zip = new window.JSZip(), used = {};
      ready.forEach(function (f) {
        var p = safeZipPath(f.path), k = p, n = 2;
        while (used[k.toLowerCase()]) { k = p.replace(/\.docx$/i, "(" + n++ + ").docx"); }
        used[k.toLowerCase()] = true;
        zip.file(k, f.result.data);
      });
      var blob = await zip.generateAsync({ type: "blob", compression: "STORE" });
      var d = new Date(), pad = function (x) { return (x < 10 ? "0" : "") + x; };
      saveBlob(blob, "高亮结果_" + d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate()) + "_" + pad(d.getHours()) + pad(d.getMinutes()) + ".zip");
      var skipped = state.files.length - ready.length;
      setStatus("已打包下载 " + ready.length + " 个文件" + (skipped ? "（" + skipped + " 个没有命中或出错的文件未包含）" : "") + "。", "ok");
    } catch (e) {
      setStatus("打包失败：" + e.message, "error");
    }
    state.busy = false; updateButtons();
  }

  // ---------------- 导入 / 导出 ----------------
  function exportConfig() {
    var json = JSON.stringify(Core.normalizeConfig(state.config), null, 2);
    saveBlob(new Blob([json], { type: "application/json" }), "关键词设置.json");
    setStatus("已导出 关键词设置.json（与桌面版通用）。", "ok");
  }

  function readTextFile(file) {
    return file.arrayBuffer().then(function (buf) {
      var bytes = new Uint8Array(buf);
      try { return new TextDecoder("utf-8", { fatal: true }).decode(bytes).replace(/^﻿/, ""); }
      catch (e) { return new TextDecoder("gbk").decode(bytes); }
    });
  }

  async function importFile(file) {
    if (file.size > 5 * 1024 * 1024) { setStatus("导入文件太大（超过 5 MB）。", "error"); return; }
    var text = await readTextFile(file);
    if (/\.json$/i.test(file.name)) {
      var data;
      try { data = JSON.parse(text); } catch (e) { setStatus("JSON 格式不正确，无法导入。", "error"); return; }
      var cfg = Core.normalizeConfig(data);
      var n = cfg.special_groups.concat(cfg.highlight_groups).reduce(function (s, g) { return s + g.keywords.length; }, 0);
      if (!window.confirm("导入会替换当前全部关键词设置：\n" + cfg.special_groups.length + " 个特殊分组、" + cfg.highlight_groups.length + " 个高亮分组，共 " + n + " 个关键词；排除关键词 " + cfg.exclude_keywords.length + " 个。\n继续吗？")) return;
      if (!cfg.special_groups.length) cfg.special_groups.push({ name: "", color: "PINK", keywords: [] });
      if (!cfg.highlight_groups.length) cfg.highlight_groups.push({ name: "", color: "YELLOW", keywords: [] });
      state.config = cfg;
      renderAllKeywords(); configChanged();
      setStatus("已导入关键词设置：" + file.name, "ok");
    } else {
      var kws = Core.parseKeywords(text);
      if (state.tab === "exclude") {
        state.config.exclude_keywords = Core.parseKeywords(state.config.exclude_keywords.concat(kws).join("\n"));
        $("excludeText").value = state.config.exclude_keywords.join("\n");
      } else {
        var gs = groupsOf(state.tab);
        gs.push({ name: file.name.replace(/\.txt$/i, ""), color: Core.nextGroupColor(gs.map(function (g) { return g.color; })), keywords: kws });
        renderGroups(state.tab);
      }
      updateHint(); configChanged();
      setStatus("已从 " + file.name + " 导入 " + kws.length + " 个关键词到“" + ({ special: "特殊关键词", highlight: "高亮关键词", exclude: "排除关键词" })[state.tab] + "”。", "ok");
    }
  }

  // ---------------- 预览 ----------------
  function syncSegButtons() {
    Array.prototype.forEach.call(document.querySelectorAll("[data-view]"), function (b) { b.classList.toggle("active", b.getAttribute("data-view") === state.view); });
    Array.prototype.forEach.call(document.querySelectorAll("[data-mode]"), function (b) { b.classList.toggle("active", b.getAttribute("data-mode") === state.mode); });
  }

  function selectFile(id) {
    state.activeId = id;
    renderFileList();
    renderPreview();
  }

  function renderLegend(f) {
    var box = $("legend");
    box.textContent = "";
    if (!f || !f.result || state.view !== "result") return;
    Core.COLORS.forEach(function (c) {
      var n = f.result.byColor[c.val];
      if (!n) return;
      var i = el("i"); i.style.background = c.hex;
      box.appendChild(el("span", { class: "legend-item", title: c.label }, [i, c.label + " " + n]));
    });
  }

  async function renderPreview(force) {
    var seq = ++state.renderSeq;
    var f = findFile(state.activeId);
    var doc = $("previewDoc");
    doc.textContent = "";
    $("previewEmpty").hidden = !!f;
    $("previewTitle").textContent = f ? f.path.split("/").pop() : "预览";
    renderLegend(f);
    if (!f) return;

    var useResult = state.view === "result" && f.status === "done" && f.result && f.result.data;
    if (state.view === "result" && !useResult) {
      var note = f.status === "pending" ? "这个文件还没处理，下面显示的是原文。点“开始高亮”后可以看到高亮效果。"
        : f.status === "nohit" ? "这个文件没有命中任何关键词，下面显示的是原文。"
        : f.status === "error" ? "处理出错：" + f.error : "";
      if (note) doc.appendChild(el("div", { class: "preview-msg", text: note }));
      if (f.status === "error") return;
    }
    var data;
    try { data = useResult ? f.result.data : new Uint8Array(await f.file.arrayBuffer()); }
    catch (e) { doc.appendChild(el("div", { class: "preview-msg", text: "无法读取文件：" + e.message })); return; }
    if (seq !== state.renderSeq) return;

    var zip;
    try { zip = await window.JSZip.loadAsync(data); }
    catch (e) { doc.appendChild(el("div", { class: "preview-msg", text: "不是有效的 .docx 文件，无法预览。" })); return; }
    var entry = zip.file("word/document.xml");
    if (!entry) { doc.appendChild(el("div", { class: "preview-msg", text: "不是标准的 Word 文档，无法预览。" })); return; }
    var xmlSize = entry._data && entry._data.uncompressedSize || 0;

    if (state.mode === "layout" && xmlSize > LAYOUT_PREVIEW_LIMIT && force !== "layout") {
      var msg = el("div", { class: "preview-msg" }, [
        el("div", { text: "这个文档很大（正文约 " + formatSize(xmlSize) + "），排版预览可能要等很久，期间页面会卡住。建议先用快速预览查看高亮效果。" }),
        el("button", { class: "rbtn primary", type: "button", text: "使用快速预览", onclick: function () { state.mode = "quick"; syncSegButtons(); renderPreview(); } }),
        " ",
        el("button", { class: "rbtn", type: "button", text: "仍然排版预览", onclick: function () { renderPreview("layout"); } })
      ]);
      doc.appendChild(msg);
      return;
    }

    if (state.mode === "quick") {
      var xml = await entry.async("string");
      if (seq !== state.renderSeq) return;
      renderQuick(xml, doc, seq);
      return;
    }

    var loading = el("div", { class: "preview-msg", text: "正在生成排版预览…" });
    var holder = el("div");
    doc.appendChild(loading);
    doc.appendChild(holder);
    await nextFrame();
    if (seq !== state.renderSeq) return;
    try {
      await window.docx.renderAsync(new Blob([data]), holder, null, {
        className: "docx", inWrapper: true, breakPages: true, ignoreLastRenderedPageBreak: true,
        renderHeaders: true, renderFooters: true, renderFootnotes: true, renderEndnotes: true,
        renderChanges: true, renderComments: false, useBase64URL: false, experimental: false
      });
      loading.remove();
    } catch (e) {
      if (seq !== state.renderSeq) return;
      loading.remove();
      holder.textContent = "";
      holder.appendChild(el("div", { class: "preview-msg", text: "排版预览失败（" + e.message + "），已切换到快速预览。" }));
      state.mode = "quick"; syncSegButtons();
      var xml2 = await entry.async("string");
      renderQuick(xml2, doc, seq, true);
    }
  }

  // 快速预览：直接把正文段落和表格画出来（只显示文字和高亮颜色）
  function renderQuick(xmlText, container, seq, append) {
    var W = Core.W;
    var xdoc = new DOMParser().parseFromString(xmlText, "application/xml");
    var body = xdoc.getElementsByTagNameNS(W, "body")[0];
    if (!append) container.textContent = "";
    container.appendChild(el("div", { class: "quick-note", text: "快速预览：只显示文字和高亮颜色，不显示排版。" }));
    var page = el("div", { class: "quick" });
    container.appendChild(page);
    if (!body) return;
    var blocks = [];
    (function collect(node) {
      for (var c = node.firstChild; c; c = c.nextSibling) {
        if (c.nodeType !== 1 || c.namespaceURI !== W) continue;
        if (c.localName === "p" || c.localName === "tbl") blocks.push(c);
        else if (c.localName === "sdt") { var sc = firstChildW(c, "sdtContent"); if (sc) collect(sc); }
      }
    })(body);

    var shown = 0;
    function more() {
      var end = Math.min(blocks.length, shown + QUICK_CHUNK);
      var frag = document.createDocumentFragment();
      for (; shown < end; shown++) frag.appendChild(renderBlock(blocks[shown]));
      var old = page.querySelector(".more"); if (old) old.remove();
      page.appendChild(frag);
      if (shown < blocks.length) {
        page.appendChild(el("div", { class: "more" }, [
          el("button", { class: "small-btn", type: "button", text: "显示更多（还有 " + (blocks.length - shown) + " 段）", onclick: function () { if (seq === state.renderSeq) more(); } })
        ]));
      }
    }
    more();
  }

  function firstChildW(node, name) {
    for (var c = node.firstChild; c; c = c.nextSibling) if (c.nodeType === 1 && c.namespaceURI === Core.W && c.localName === name) return c;
    return null;
  }

  function renderBlock(node) {
    if (node.localName === "tbl") {
      var table = el("table");
      Array.prototype.forEach.call(node.childNodes, function (tr) {
        if (tr.nodeType !== 1 || tr.localName !== "tr") return;
        var row = el("tr");
        Array.prototype.forEach.call(tr.childNodes, function (tc) {
          if (tc.nodeType !== 1 || tc.localName !== "tc") return;
          var cell = el("td");
          Array.prototype.forEach.call(tc.childNodes, function (b) {
            if (b.nodeType === 1 && (b.localName === "p" || b.localName === "tbl")) cell.appendChild(renderBlock(b));
          });
          row.appendChild(cell);
        });
        table.appendChild(row);
      });
      return table;
    }
    var p = el("p");
    var W = Core.W;
    var runs = node.getElementsByTagNameNS(W, "r");
    for (var i = 0; i < runs.length; i++) {
      var r = runs[i], anc = r.parentNode, skip = false, inserted = false, deleted = false;
      while (anc && anc !== node) {
        if (anc.namespaceURI === W && (anc.localName === "moveFrom" || anc.localName === "p" || anc.localName === "r")) { skip = true; break; }
        if (anc.namespaceURI === W && anc.localName === "del") deleted = true;
        if (anc.namespaceURI === W && (anc.localName === "ins" || anc.localName === "moveTo")) inserted = true;
        anc = anc.parentNode;
      }
      if (skip) continue;
      var text = "";
      for (var c = r.firstChild; c; c = c.nextSibling) {
        if (c.nodeType !== 1 || c.namespaceURI !== W) continue;
        if (c.localName === "t" || c.localName === "delText") text += c.textContent;
        else if (c.localName === "tab" || c.localName === "ptab") text += "\t";
        else if (c.localName === "br" || c.localName === "cr") text += "\n";
        else if (c.localName === "noBreakHyphen") text += "-";
      }
      if (!text) continue;
      var rPr = firstChildW(r, "rPr"), hv = null, bold = false, italic = false;
      if (rPr) {
        var h = firstChildW(rPr, "highlight"); if (h) hv = h.getAttributeNS(W, "val") || h.getAttribute("w:val");
        bold = !!firstChildW(rPr, "b"); italic = !!firstChildW(rPr, "i");
      }
      var span = el(deleted ? "del" : inserted ? "ins" : "span", { text: text });
      if (hv && HEX_BY_VAL[hv]) { span.style.background = HEX_BY_VAL[hv]; if (DARK_VALS[hv]) span.style.color = "#fff"; }
      if (bold) span.style.fontWeight = "700";
      if (italic) span.style.fontStyle = "italic";
      p.appendChild(span);
    }
    if (!p.firstChild) p.appendChild(document.createTextNode(" "));
    return p;
  }

  // ---------------- 帮助 ----------------
  function openHelp() { $("helpModal").hidden = false; $("btnHelpClose").focus(); }
  function closeHelp() { $("helpModal").hidden = true; }

  // ---------------- 初始化 ----------------
  function init() {
    loadSettings();
    buildPalette();
    renderAllKeywords();
    switchTab("highlight");
    syncSegButtons();
    renderFileList();
    updateButtons();
    setupDrop();

    $("btnOpenFiles").addEventListener("click", function () { $("inputFiles").click(); });
    $("btnOpenFolder").addEventListener("click", function () { $("inputFolder").click(); });
    $("inputFiles").addEventListener("change", function () {
      addFiles(Array.prototype.map.call(this.files, function (f) { return { file: f, path: f.name }; }));
      this.value = "";
    });
    $("inputFolder").addEventListener("change", function () {
      addFiles(Array.prototype.map.call(this.files, function (f) { return { file: f, path: f.webkitRelativePath || f.name }; }));
      this.value = "";
    });
    $("btnClear").addEventListener("click", function () {
      if (!window.confirm("清空左侧文件列表？（不会删除你电脑上的文件）")) return;
      state.files = []; state.activeId = null;
      renderFileList(); renderPreview(); updateButtons(); setProgress(0);
      setStatus("文件列表已清空。", "");
    });
    $("btnRun").addEventListener("click", runAll);
    $("btnDownload").addEventListener("click", downloadAll);
    $("chkCase").addEventListener("change", function () { state.caseSensitive = this.checked; configChanged(); });
    $("btnExport").addEventListener("click", exportConfig);
    $("btnImport").addEventListener("click", function () { $("inputImport").click(); });
    $("inputImport").addEventListener("change", function () {
      var f = this.files[0]; this.value = "";
      if (f) importFile(f).catch(function (e) { setStatus("导入失败：" + e.message, "error"); });
    });
    $("btnTogglePanel").addEventListener("click", function () {
      var panel = $("kwPanel"), hide = !panel.hidden;
      panel.hidden = hide;
      this.setAttribute("aria-expanded", hide ? "false" : "true");
      $("toggleIco").textContent = hide ? "▾" : "▴";
      $("toggleText").textContent = hide ? "展开关键词" : "收起关键词";
    });
    Array.prototype.forEach.call(document.querySelectorAll(".kwtab"), function (b) {
      b.addEventListener("click", function () { switchTab(b.getAttribute("data-tab")); });
    });
    $("btnAddGroup").addEventListener("click", function () {
      var gs = groupsOf(state.tab);
      gs.push({ name: "", color: Core.nextGroupColor(gs.map(function (g) { return g.color; })), keywords: [] });
      renderGroups(state.tab); updateHint(); saveSettings();
      var box = state.tab === "special" ? $("groupsSpecial") : $("groupsHighlight");
      box.scrollLeft = box.scrollWidth;
      var tas = box.querySelectorAll("textarea"); if (tas.length) tas[tas.length - 1].focus();
    });
    $("excludeText").addEventListener("input", function () {
      state.config.exclude_keywords = Core.parseKeywords(this.value);
      updateHint(); configChanged();
    });
    Array.prototype.forEach.call(document.querySelectorAll("[data-view]"), function (b) {
      b.addEventListener("click", function () { state.view = b.getAttribute("data-view"); syncSegButtons(); renderPreview(); });
    });
    Array.prototype.forEach.call(document.querySelectorAll("[data-mode]"), function (b) {
      b.addEventListener("click", function () { state.mode = b.getAttribute("data-mode"); syncSegButtons(); renderPreview(); });
    });
    $("btnHelp").addEventListener("click", openHelp);
    $("btnHelpClose").addEventListener("click", closeHelp);
    $("helpModal").addEventListener("click", function (ev) { if (ev.target === this) closeHelp(); });
    window.addEventListener("beforeunload", function (ev) {
      if (state.files.some(function (f) { return f.status === "done"; })) { ev.preventDefault(); ev.returnValue = ""; }
    });
  }

  if (!window.JSZip || !Core) {
    document.body.textContent = "页面资源加载失败，请刷新重试。";
    return;
  }
  init();
})();
