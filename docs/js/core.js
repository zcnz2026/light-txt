/*
 * Word 关键词高亮 —— 核心逻辑（网页版）
 * 与桌面版 highlight_core.py 规则一致：
 *   - 特殊关键词：全词匹配；高亮关键词：包含匹配；排除关键词：落在其内部的匹配不高亮
 *   - 重叠时：较长的匹配优先；一样长时特殊关键词优先、排在前面的分组优先
 *   - 只加高亮颜色：修订（插入/删除/格式修订）、书签、域代码、图片、分页标记等原样保留；
 *     修订插入和删除的文字均可高亮，每段删除记录单独匹配
 * 关键词设置的 JSON 格式与桌面版 关键词配置/关键词设置.json 通用。
 *
 * 浏览器中挂到 window.HighlightCore；Node 中 module.exports（用于自动化测试）。
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.HighlightCore = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  var W = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
  var XML_NS = "http://www.w3.org/XML/1998/namespace";
  var MAX_UNCOMPRESSED_BYTES = 1024 * 1024 * 1024; // 1 GB，防压缩炸弹
  var MAX_FILE_BYTES = 300 * 1024 * 1024;          // 单个文件上限 300 MB

  // 与 Word "突出显示"菜单相同的 15 种颜色，按菜单里 3 行 × 5 列的顺序排列。
  // key 与桌面版一致；val 是写入 Word 的 w:highlight 值；hex 是 Word 显示的颜色。
  var COLORS = [
    { key: "YELLOW",       label: "黄色",   val: "yellow",      hex: "#FFFF00" },
    { key: "BRIGHT_GREEN", label: "鲜绿",   val: "green",       hex: "#00FF00" },
    { key: "TURQUOISE",    label: "青绿",   val: "cyan",        hex: "#00FFFF" },
    { key: "PINK",         label: "粉红",   val: "magenta",     hex: "#FF00FF" },
    { key: "BLUE",         label: "蓝色",   val: "blue",        hex: "#0000FF" },
    { key: "RED",          label: "红色",   val: "red",         hex: "#FF0000" },
    { key: "DARK_BLUE",    label: "深蓝",   val: "darkBlue",    hex: "#000080" },
    { key: "TEAL",         label: "青色",   val: "darkCyan",    hex: "#008080" },
    { key: "GREEN",        label: "绿色",   val: "darkGreen",   hex: "#008000" },
    { key: "VIOLET",       label: "紫罗兰", val: "darkMagenta", hex: "#800080" },
    { key: "DARK_RED",     label: "深红",   val: "darkRed",     hex: "#800000" },
    { key: "DARK_YELLOW",  label: "深黄",   val: "darkYellow",  hex: "#808000" },
    { key: "GRAY_50",      label: "灰色-50%", val: "darkGray",  hex: "#808080" },
    { key: "GRAY_25",      label: "灰色-25%", val: "lightGray", hex: "#C0C0C0" },
    { key: "BLACK",        label: "黑色",   val: "black",       hex: "#000000" }
  ];
  var COLOR_BY_KEY = {};
  COLORS.forEach(function (c) { COLOR_BY_KEY[c.key] = c; });
  var DEFAULT_COLOR = "YELLOW";
  var NEW_GROUP_COLOR_CYCLE = ["YELLOW", "BRIGHT_GREEN", "TURQUOISE", "PINK", "GRAY_25", "RED", "BLUE"];

  function colorOf(key) { return COLOR_BY_KEY[key] || COLOR_BY_KEY[DEFAULT_COLOR]; }

  function nextGroupColor(existingKeys) {
    for (var i = 0; i < NEW_GROUP_COLOR_CYCLE.length; i++) {
      if (existingKeys.indexOf(NEW_GROUP_COLOR_CYCLE[i]) < 0) return NEW_GROUP_COLOR_CYCLE[i];
    }
    return NEW_GROUP_COLOR_CYCLE[existingKeys.length % NEW_GROUP_COLOR_CYCLE.length];
  }

  // ---------- 关键词与配置 ----------
  function parseKeywords(text) {
    var seen = Object.create(null), out = [];
    String(text || "").split(/\r\n|\r|\n/).forEach(function (line) {
      var kw = line.trim();
      if (kw && !seen[kw]) { seen[kw] = true; out.push(kw); }
    });
    return out;
  }

  function emptyConfig() {
    return { version: 2, special_groups: [], highlight_groups: [], exclude_keywords: [] };
  }

  function normalizeGroups(groups) {
    if (!Array.isArray(groups)) return [];
    return groups.filter(function (g) { return g && typeof g === "object"; }).map(function (g) {
      var kws = Array.isArray(g.keywords) ? g.keywords.map(String).join("\n") : String(g.keywords || "");
      return {
        name: String(g.name || "").slice(0, 200),
        color: COLOR_BY_KEY[g.color] ? g.color : DEFAULT_COLOR,
        keywords: parseKeywords(kws)
      };
    });
  }

  function normalizeConfig(data) {
    var cfg = emptyConfig();
    if (data && typeof data === "object") {
      cfg.special_groups = normalizeGroups(data.special_groups);
      cfg.highlight_groups = normalizeGroups(data.highlight_groups);
      var ex = data.exclude_keywords;
      cfg.exclude_keywords = parseKeywords(Array.isArray(ex) ? ex.map(String).join("\n") : String(ex || ""));
    }
    return cfg;
  }

  // ---------- 匹配 ----------
  function hasCjk(text) { return /[一-鿿]/.test(text); }

  function escapeRegExp(s) { return s.replace(/[\\^$.*+?()[\]{}|\/]/g, "\\$&"); }

  // Unicode 单词边界（与 Python regex 的 \b 一致，JS 自带的 \b 只认 ASCII）
  var WB_BEFORE = "(?<![\\p{L}\\p{M}\\p{N}_])";
  var WB_AFTER = "(?![\\p{L}\\p{M}\\p{N}_])";

  function patternFor(kw, matchType) {
    var esc = escapeRegExp(kw);
    if (hasCjk(kw)) return esc;
    if (matchType === "highlight" && kw.indexOf(" ") < 0) return esc;
    return WB_BEFORE + esc + WB_AFTER;
  }

  function Matcher(cfg, caseSensitive) {
    var flags = "gu" + (caseSensitive ? "" : "i");
    var self = this;
    this.rules = [];
    this.exclude = [];
    this.warnings = [];
    var priority = 0, firstSeen = Object.create(null);

    function addGroups(groups, matchType, kind) {
      groups.forEach(function (g, gi) {
        var val = colorOf(g.color).val;
        g.keywords.forEach(function (kw) {
          var k = caseSensitive ? kw : kw.toLowerCase();
          var where = kind + "第" + (gi + 1) + "组";
          if (firstSeen[k]) self.warnings.push("关键词“" + kw + "”同时出现在 " + firstSeen[k] + " 和 " + where + "，以前者的颜色为准。");
          else firstSeen[k] = where;
          self.rules.push({ re: new RegExp(patternFor(kw, matchType), flags), val: val, priority: priority });
        });
        priority++;
      });
    }
    addGroups(cfg.special_groups || [], "exact", "特殊关键词");
    addGroups(cfg.highlight_groups || [], "highlight", "高亮关键词");
    (cfg.exclude_keywords || []).forEach(function (kw) {
      self.exclude.push(new RegExp(patternFor(kw, "exclude"), flags));
    });
  }

  Matcher.prototype.hasRules = function () { return this.rules.length > 0; };

  /** 返回与 text 等长的数组（每个位置是 w:highlight 值或 null）；没有任何高亮时返回 null。 */
  Matcher.prototype.charColors = function (text) {
    if (!text.trim()) return null;
    var matches = [], i, m;
    for (i = 0; i < this.rules.length; i++) {
      var rule = this.rules[i];
      rule.re.lastIndex = 0;
      while ((m = rule.re.exec(text)) !== null) {
        if (m[0].length === 0) { rule.re.lastIndex++; continue; }
        matches.push([m.index, m.index + m[0].length, rule.val, rule.priority]);
      }
    }
    if (!matches.length) return null;

    if (this.exclude.length) {
      var ex = [];
      this.exclude.forEach(function (re) {
        re.lastIndex = 0;
        var mm;
        while ((mm = re.exec(text)) !== null) {
          if (mm[0].length === 0) { re.lastIndex++; continue; }
          ex.push([mm.index, mm.index + mm[0].length]);
        }
      });
      if (ex.length) {
        matches = matches.filter(function (mt) {
          return !ex.some(function (e) { return mt[0] >= e[0] && mt[1] <= e[1]; });
        });
        if (!matches.length) return null;
      }
    }

    matches.sort(function (a, b) {
      return (b[1] - b[0]) - (a[1] - a[0]) || a[3] - b[3] || a[0] - b[0];
    });
    var colors = new Array(text.length).fill(null);
    matches.forEach(function (mt) {
      for (var j = mt[0]; j < mt[1]; j++) if (colors[j] === null) colors[j] = mt[2];
    });
    return colors;
  };

  // ---------- 写回 Word XML ----------
  function isW(node, name) {
    return node && node.nodeType === 1 && node.namespaceURI === W && node.localName === name;
  }
  function childElements(node) {
    var out = [];
    for (var c = node.firstChild; c; c = c.nextSibling) if (c.nodeType === 1) out.push(c);
    return out;
  }

  // 与 python-docx 的 run.text 一致：只有这些元素算文字
  function itemLength(el) {
    if (el.namespaceURI !== W) return 0;
    switch (el.localName) {
      case "delText": case "t": return (el.textContent || "").length;
      case "tab": case "ptab": case "cr": case "noBreakHyphen": return 1;
      case "br": {
        var type = el.getAttributeNS(W, "type") || el.getAttribute("w:type");
        return (!type || type === "textWrapping") ? 1 : 0;
      }
      default: return 0;
    }
  }
  function itemText(el) {
    switch (el.localName) {
      case "delText": case "t": return el.textContent || "";
      case "tab": case "ptab": return "\t";
      case "cr": return "\n";
      case "noBreakHyphen": return "-";
      case "br": return itemLength(el) ? "\n" : "";
      default: return "";
    }
  }

  function runText(r) {
    var s = "";
    childElements(r).forEach(function (c) { if (!isW(c, "rPr")) s += itemText(c); });
    return s;
  }

  /** 正文与插入共用一组，每个删除修订单独匹配，避免新旧文字拼接。 */
  function runGroups(p) {
    var all = p.getElementsByTagNameNS(W, "r"), groups = new Map();
    for (var i = 0; i < all.length; i++) {
      var r = all[i], node = r.parentNode, group = p;
      while (node && node !== p) {
        if (node.nodeType === 1 && node.namespaceURI === W &&
            (node.localName === "moveFrom" || node.localName === "p" || node.localName === "r")) {
          break;
        }
        if (isW(node, "del")) group = node;
        node = node.parentNode;
      }
      if (node !== p) continue;
      if (!groups.has(group)) groups.set(group, []);
      groups.get(group).push(r);
    }
    return groups;
  }

  // rPr 子元素中排在 w:highlight 之后的元素（ECMA-376 的顺序），新高亮插在它们前面
  var AFTER_HIGHLIGHT = { u: 1, effect: 1, bdr: 1, shd: 1, fitText: 1, vertAlign: 1, rtl: 1, cs: 1, em: 1,
    lang: 1, eastAsianLayout: 1, specVanish: 1, oMath: 1, rPrChange: 1 };

  function setHighlight(doc, prefix, r, val) {
    var rPr = null;
    childElements(r).forEach(function (c) { if (!rPr && isW(c, "rPr")) rPr = c; });
    if (!rPr) {
      rPr = doc.createElementNS(W, prefix + ":rPr");
      r.insertBefore(rPr, r.firstChild);
    }
    childElements(rPr).forEach(function (c) { if (isW(c, "highlight")) rPr.removeChild(c); });
    var hl = doc.createElementNS(W, prefix + ":highlight");
    hl.setAttributeNS(W, prefix + ":val", val);
    var before = null;
    childElements(rPr).forEach(function (c) {
      if (!before && c.namespaceURI === W && AFTER_HIGHLIGHT[c.localName]) before = c;
    });
    rPr.insertBefore(hl, before);
  }

  function splitRun(doc, prefix, r, runColors, counter) {
    var items = childElements(r).filter(function (c) { return !isW(c, "rPr"); })
      .map(function (c) { return [c, itemLength(c)]; });
    var n = runColors.length, total = 0;
    items.forEach(function (it) { total += it[1]; });
    if (total !== n) return 0; // 结构异常：保持原样

    var segs = [], i = 0;
    while (i < n) {
      var j = i + 1;
      while (j < n && runColors[j] === runColors[i]) j++;
      segs.push([i, j, runColors[i]]);
      i = j;
    }
    function segAt(pos) {
      for (var k = 0; k < segs.length; k++) if (segs[k][0] <= pos && pos < segs[k][1]) return k;
      return segs.length - 1;
    }

    var newRuns = segs.map(function () {
      var nr = r.cloneNode(true);
      childElements(nr).forEach(function (c) { if (!isW(c, "rPr")) nr.removeChild(c); });
      return nr;
    });

    var pos = 0;
    items.forEach(function (it) {
      var el = it[0], len = it[1];
      if (len === 0) { newRuns[segAt(pos)].appendChild(el.cloneNode(true)); return; }
      if (isW(el, "t") || isW(el, "delText")) {
        var text = el.textContent || "", k = segAt(pos);
        while (text.length) {
          var take = Math.min(text.length, segs[k][1] - pos);
          var piece = el.cloneNode(false);
          piece.appendChild(doc.createTextNode(text.slice(0, take)));
          if (piece.textContent !== piece.textContent.trim()) piece.setAttributeNS(XML_NS, "xml:space", "preserve");
          newRuns[k].appendChild(piece);
          text = text.slice(take); pos += take; k++;
        }
      } else {
        newRuns[segAt(pos)].appendChild(el.cloneNode(true));
        pos += len;
      }
    });

    var count = 0;
    newRuns.forEach(function (nr, idx) {
      var val = segs[idx][2];
      if (val !== null) { setHighlight(doc, prefix, nr, val); count++; counter[val] = (counter[val] || 0) + 1; }
      r.parentNode.insertBefore(nr, r);
    });
    r.parentNode.removeChild(r);
    return count;
  }

  function highlightRuns(doc, prefix, runs, matcher, counter) {
    var texts = runs.map(runText);
    var colors = matcher.charColors(texts.join(""));
    if (!colors) return 0;
    var count = 0, pos = 0;
    runs.forEach(function (r, idx) {
      var n = texts[idx].length, rc = colors.slice(pos, pos + n);
      pos += n;
      if (!n || rc.every(function (c) { return c === null; })) return;
      if (rc.every(function (c) { return c === rc[0]; })) {
        setHighlight(doc, prefix, r, rc[0]); count++; counter[rc[0]] = (counter[rc[0]] || 0) + 1;
      } else {
        count += splitRun(doc, prefix, r, rc, counter);
      }
    });
    return count;
  }

  /**
   * 处理 word/document.xml 文本。env 需提供 DOMParser 与 XMLSerializer。
   * 返回 { xml, count, byColor }；count 为 0 时 xml 为 null（不改动原文件）。
   */
  function highlightDocumentXml(xmlText, matcher, env) {
    var doc = new env.DOMParser().parseFromString(xmlText, "application/xml");
    if (doc.getElementsByTagName("parsererror").length) throw new Error("document.xml 无法解析，文档可能已损坏。");
    var root = doc.documentElement;
    var prefix = (root.lookupPrefix && root.lookupPrefix(W)) || "w";
    var body = doc.getElementsByTagNameNS(W, "body")[0];
    if (!body) throw new Error("文档中没有正文（w:body）。");
    var paragraphs = Array.prototype.slice.call(body.getElementsByTagNameNS(W, "p"));
    var count = 0, counter = {};
    paragraphs.forEach(function (p) {
      runGroups(p).forEach(function (runs) {
        count += highlightRuns(doc, prefix, runs, matcher, counter);
      });
    });
    if (!count) return { xml: null, count: 0, byColor: counter };
    var out = new env.XMLSerializer().serializeToString(doc);
    if (!/^<\?xml/.test(out)) {
      var decl = /^\s*(<\?xml[^>]*\?>)/.exec(xmlText);
      out = (decl ? decl[1] : '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>') + "\r\n" + out;
    }
    return { xml: out, count: count, byColor: counter };
  }

  // ---------- .docx 文件 ----------
  function validateZip(zip, byteLength) {
    if (byteLength > MAX_FILE_BYTES) return "文件超过 " + (MAX_FILE_BYTES / 1048576) + " MB，已跳过。";
    if (!zip.file("[Content_Types].xml") || !zip.file("word/document.xml")) return "不是标准的 Word .docx 文档。";
    var total = 0;
    zip.forEach(function (_, f) {
      var sz = f._data && typeof f._data.uncompressedSize === "number" ? f._data.uncompressedSize : 0;
      total += sz;
    });
    if (total > MAX_UNCOMPRESSED_BYTES) return "解压后超过 1 GB，可能已损坏，已拒绝处理。";
    return null;
  }

  /**
   * 处理一个 .docx（ArrayBuffer / Uint8Array）。
   * 返回 { data: Uint8Array|null, count, byColor, warnings }；没有命中时 data 为 null。
   */
  async function processDocx(buffer, cfg, caseSensitive, JSZip, env) {
    var zip;
    try { zip = await JSZip.loadAsync(buffer); }
    catch (e) { throw new Error("不是有效的 .docx 文件（可能是 .doc 旧格式、已加密或已损坏）。"); }
    var err = validateZip(zip, buffer.byteLength);
    if (err) throw new Error(err);
    var matcher = new Matcher(normalizeConfig(cfg), caseSensitive);
    var xml = await zip.file("word/document.xml").async("string");
    var res = highlightDocumentXml(xml, matcher, env);
    if (!res.count) return { data: null, count: 0, byColor: res.byColor, warnings: matcher.warnings };
    zip.file("word/document.xml", res.xml, { createFolders: false }); // 不新增文件夹条目，保持原包结构
    var data = await zip.generateAsync({
      type: "uint8array", compression: "DEFLATE", compressionOptions: { level: 6 },
      mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
    });
    return { data: data, count: res.count, byColor: res.byColor, warnings: matcher.warnings };
  }

  return {
    W: W, COLORS: COLORS, COLOR_BY_KEY: COLOR_BY_KEY, DEFAULT_COLOR: DEFAULT_COLOR,
    colorOf: colorOf, nextGroupColor: nextGroupColor,
    parseKeywords: parseKeywords, emptyConfig: emptyConfig, normalizeConfig: normalizeConfig,
    Matcher: Matcher, highlightDocumentXml: highlightDocumentXml, processDocx: processDocx,
    MAX_FILE_BYTES: MAX_FILE_BYTES
  };
});
