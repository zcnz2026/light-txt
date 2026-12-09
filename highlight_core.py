# -*- coding: utf-8 -*-
"""
高亮核心逻辑（GUI 与命令行共用）

关键词保存在 `关键词配置/关键词设置.json`：
{
  "version": 2,
  "special_groups":   [{"name": "...", "color": "YELLOW", "keywords": [...]}],   # 特殊关键词（全词匹配）
  "highlight_groups": [{"name": "...", "color": "BRIGHT_GREEN", "keywords": [...]}],  # 高亮关键词（包含匹配）
  "exclude_keywords": [...]                                                      # 排除关键词
}
每个分组有自己的颜色，不同分组可以用不同颜色。
"""
import json
import logging
import os
import zipfile
from copy import deepcopy

import docx
import regex as re
from docx.enum.text import WD_COLOR_INDEX
from docx.text.run import Run

logger = logging.getLogger("HighlightApp")

CONFIG_FILE_NAME = "关键词设置.json"
TXT_HIGHLIGHT = "高亮关键词.txt"
TXT_SPECIAL = "特殊关键词.txt"
TXT_EXCLUDE = "排除关键词.txt"

# (配置里保存的键, 界面显示名, Word 高亮枚举, 界面色块颜色)
COLOR_OPTIONS = [
    # 与 Word "突出显示"菜单相同的 15 种颜色，按菜单 3 行 × 5 列的顺序（与网页版一致）
    ("YELLOW",       "黄色",     WD_COLOR_INDEX.YELLOW,       "#FFFF00"),
    ("BRIGHT_GREEN", "鲜绿",     WD_COLOR_INDEX.BRIGHT_GREEN, "#00FF00"),
    ("TURQUOISE",    "青绿",     WD_COLOR_INDEX.TURQUOISE,    "#00FFFF"),
    ("PINK",         "粉红",     WD_COLOR_INDEX.PINK,         "#FF00FF"),
    ("BLUE",         "蓝色",     WD_COLOR_INDEX.BLUE,         "#0000FF"),
    ("RED",          "红色",     WD_COLOR_INDEX.RED,          "#FF0000"),
    ("DARK_BLUE",    "深蓝",     WD_COLOR_INDEX.DARK_BLUE,    "#000080"),
    ("TEAL",         "青色",     WD_COLOR_INDEX.TEAL,         "#008080"),
    ("GREEN",        "绿色",     WD_COLOR_INDEX.GREEN,        "#008000"),
    ("VIOLET",       "紫罗兰",   WD_COLOR_INDEX.VIOLET,       "#800080"),
    ("DARK_RED",     "深红",     WD_COLOR_INDEX.DARK_RED,     "#800000"),
    ("DARK_YELLOW",  "深黄",     WD_COLOR_INDEX.DARK_YELLOW,  "#808000"),
    ("GRAY_50",      "灰色-50%", WD_COLOR_INDEX.GRAY_50,      "#808080"),
    ("GRAY_25",      "灰色-25%", WD_COLOR_INDEX.GRAY_25,      "#C0C0C0"),
    ("BLACK",        "黑色",     WD_COLOR_INDEX.BLACK,        "#000000"),
]
COLOR_BY_KEY = {k: (label, wd, hx) for k, label, wd, hx in COLOR_OPTIONS}
KEY_BY_LABEL = {label: k for k, label, _, _ in COLOR_OPTIONS}
COLOR_LABELS = [label for _, label, _, _ in COLOR_OPTIONS]
DEFAULT_COLOR_KEY = "YELLOW"
# 新建分组时依次使用的颜色（都是浅色，便于阅读文字）
NEW_GROUP_COLOR_CYCLE = ["YELLOW", "BRIGHT_GREEN", "TURQUOISE", "PINK", "GRAY_25", "RED", "BLUE"]


def color_wd(key):
    return COLOR_BY_KEY.get(key, COLOR_BY_KEY[DEFAULT_COLOR_KEY])[1]


def color_label(key):
    return COLOR_BY_KEY.get(key, COLOR_BY_KEY[DEFAULT_COLOR_KEY])[0]


def color_hex(key):
    return COLOR_BY_KEY.get(key, COLOR_BY_KEY[DEFAULT_COLOR_KEY])[2]


def next_group_color(existing_keys):
    for key in NEW_GROUP_COLOR_CYCLE:
        if key not in existing_keys:
            return key
    return NEW_GROUP_COLOR_CYCLE[len(existing_keys) % len(NEW_GROUP_COLOR_CYCLE)]


# --- 关键词与配置 ---
def parse_keywords(text):
    """把多行文本拆成关键词列表：一行一个，去空行、去首尾空格、去重（保留顺序）。"""
    seen = set()
    result = []
    for line in text.splitlines():
        kw = line.strip()
        if kw and kw not in seen:
            seen.add(kw)
            result.append(kw)
    return result


def load_txt_keywords(filepath):
    if not os.path.exists(filepath):
        return []
    try:
        with open(filepath, "r", encoding="utf-8-sig") as f:
            return parse_keywords(f.read())
    except Exception as e:
        logger.error(f"读取关键词文件 {os.path.basename(filepath)} 失败: {e}")
        return []


def empty_config():
    return {"version": 2, "special_groups": [], "highlight_groups": [], "exclude_keywords": []}


def _normalize_groups(groups):
    result = []
    for g in groups or []:
        if not isinstance(g, dict):
            continue
        color = g.get("color", DEFAULT_COLOR_KEY)
        if color not in COLOR_BY_KEY:
            color = DEFAULT_COLOR_KEY
        keywords = g.get("keywords", [])
        if isinstance(keywords, str):
            keywords = parse_keywords(keywords)
        else:
            keywords = parse_keywords("\n".join(str(k) for k in keywords))
        result.append({"name": str(g.get("name", "")), "color": color, "keywords": keywords})
    return result


def normalize_config(data):
    cfg = empty_config()
    if isinstance(data, dict):
        cfg["special_groups"] = _normalize_groups(data.get("special_groups"))
        cfg["highlight_groups"] = _normalize_groups(data.get("highlight_groups"))
        ex = data.get("exclude_keywords", [])
        cfg["exclude_keywords"] = parse_keywords("\n".join(str(k) for k in ex)) if isinstance(ex, list) else parse_keywords(str(ex))
    return cfg


def config_from_txt_folder(folder):
    """从旧版的三个 txt 文件生成配置（旧版只有一种颜色，所以都放进黄色分组）。"""
    cfg = empty_config()
    special = load_txt_keywords(os.path.join(folder, TXT_SPECIAL))
    highlight = load_txt_keywords(os.path.join(folder, TXT_HIGHLIGHT))
    cfg["special_groups"].append({"name": "", "color": "YELLOW", "keywords": special})
    cfg["highlight_groups"].append({"name": "", "color": "YELLOW", "keywords": highlight})
    cfg["exclude_keywords"] = load_txt_keywords(os.path.join(folder, TXT_EXCLUDE))
    return cfg


def load_config(config_dir):
    """读取关键词设置；JSON 不存在时，自动从同目录下旧的 txt 文件导入。"""
    path = os.path.join(config_dir, CONFIG_FILE_NAME)
    if os.path.exists(path):
        try:
            with open(path, "r", encoding="utf-8-sig") as f:
                cfg = normalize_config(json.load(f))
            logger.info(f"已读取关键词设置: {path}")
            return cfg
        except Exception as e:
            logger.error(f"读取关键词设置失败（{e}），改为从 txt 导入。")
    cfg = config_from_txt_folder(config_dir)
    n = sum(len(g["keywords"]) for g in cfg["special_groups"] + cfg["highlight_groups"])
    if n or cfg["exclude_keywords"]:
        logger.info(f"首次使用：已从旧 txt 文件导入 {n} 个高亮/特殊关键词、{len(cfg['exclude_keywords'])} 个排除关键词。")
    return cfg


def save_config(config_dir, cfg):
    os.makedirs(config_dir, exist_ok=True)
    path = os.path.join(config_dir, CONFIG_FILE_NAME)
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(normalize_config(cfg), f, ensure_ascii=False, indent=2)
    os.replace(tmp, path)
    return path


# --- Word 文件校验 ---
def get_docx_validation_error(filepath):
    """返回 Word 文档校验错误；有效时返回 None。"""
    if not os.path.exists(filepath):
        return f"找不到指定的 Word 文件：\n{filepath}"
    try:
        if os.path.getsize(filepath) == 0:
            return f"该 Word 文件大小为 0 字节，无法读取：\n{filepath}"
        if not zipfile.is_zipfile(filepath):
            return f"该文件不是有效的 .docx 文件，请选择真正的 Word 文档：\n{filepath}"
        with zipfile.ZipFile(filepath) as zf:
            names = set(zf.namelist())
            if "[Content_Types].xml" not in names or "word/document.xml" not in names:
                return f"该文件不是标准 Word .docx 文档，无法处理：\n{filepath}"
    except OSError as e:
        return f"无法读取该 Word 文件：\n{filepath}\n\n{e}"
    except zipfile.BadZipFile:
        return f"该文件损坏或不是有效的 .docx 文件：\n{filepath}"
    return None


# --- 匹配 ---
def has_cjk(text):
    return any('一' <= ch <= '鿿' for ch in text)


def create_pattern_for_keyword(kw, match_type):
    """
    match_type: 'highlight'（包含匹配）、'exact'（全词匹配）、'exclude'
    中文不加单词边界；英文短语始终全词匹配；英文单词在 highlight 下做包含匹配。
    """
    escaped = re.escape(kw)
    if has_cjk(kw):
        return escaped
    if match_type == 'highlight':
        return f'\\b{escaped}\\b' if ' ' in kw else escaped
    return f'\\b{escaped}\\b'


class KeywordMatcher:
    """
    把一个段落的文字算成"每个字的颜色"。
    冲突规则：
      1. 先去掉落在排除关键词内部的匹配；
      2. 重叠时，较长的匹配优先（"人性恶劣" 优先于 "人性"）；
      3. 一样长时，特殊关键词优先于高亮关键词，排在前面的分组优先。
    """

    def __init__(self, cfg, case_sensitive=False):
        flags = 0 if case_sensitive else re.IGNORECASE
        self.rules = []  # (compiled, wd_color, priority, keyword)
        self.exclude = []
        priority = 0
        first_seen = {}

        def add_groups(groups, match_type, kind):
            nonlocal priority
            for gi, g in enumerate(groups):
                wd = color_wd(g["color"])
                for kw in g["keywords"]:
                    key = kw if case_sensitive else kw.lower()
                    where = f"{kind}第{gi + 1}组"
                    if key in first_seen:
                        logger.warning(f"关键词 '{kw}' 同时出现在 {first_seen[key]} 和 {where}，以前者的颜色为准。")
                    else:
                        first_seen[key] = where
                    try:
                        self.rules.append((re.compile(create_pattern_for_keyword(kw, match_type), flags), wd, priority, kw))
                    except re.error as e:
                        logger.error(f"关键词 '{kw}' 无法使用: {e}")
                priority += 1

        add_groups(cfg.get("special_groups", []), 'exact', "特殊关键词")
        add_groups(cfg.get("highlight_groups", []), 'highlight', "高亮关键词")

        for kw in cfg.get("exclude_keywords", []):
            try:
                self.exclude.append(re.compile(create_pattern_for_keyword(kw, 'exclude'), flags))
            except re.error as e:
                logger.error(f"排除关键词 '{kw}' 无法使用: {e}")

    @property
    def has_rules(self):
        return bool(self.rules)

    def char_colors(self, text):
        """返回与 text 等长的颜色列表（None 表示不高亮）；没有任何高亮时返回 None。"""
        if not text.strip():
            return None
        matches = []
        for pat, wd, pri, _ in self.rules:
            for m in pat.finditer(text):
                if m.end() > m.start():
                    matches.append((m.start(), m.end(), wd, pri))
        if not matches:
            return None

        if self.exclude:
            ex_spans = [(m.start(), m.end()) for pat in self.exclude for m in pat.finditer(text)]
            if ex_spans:
                matches = [mt for mt in matches
                           if not any(mt[0] >= es and mt[1] <= ee for es, ee in ex_spans)]
                if not matches:
                    return None

        matches.sort(key=lambda mt: (-(mt[1] - mt[0]), mt[3], mt[0]))
        colors = [None] * len(text)
        for start, end, wd, _ in matches:
            for i in range(start, end):
                if colors[i] is None:
                    colors[i] = wd
        return colors


# --- 写回 Word ---
# 原则：只加高亮颜色，其他内容（修订 w:ins/w:del、书签、域代码、图片、分页标记等）一律原样保留。
from docx.oxml.ns import qn

_W_P = qn('w:p')
_W_R = qn('w:r')
_W_T = qn('w:t')
_W_RPR = qn('w:rPr')
_TEXT_TAGS = {qn('w:t'), qn('w:tab'), qn('w:br'), qn('w:cr'), qn('w:noBreakHyphen'), qn('w:ptab')}
_W_DEL = qn('w:del')
_W_DEL_TEXT = qn('w:delText')
_W_MOVE_FROM = qn('w:moveFrom')
_XML_SPACE = '{http://www.w3.org/XML/1998/namespace}space'
_W_RPR_CHANGE = qn('w:rPrChange')


def _set_highlight(r, color):
    """只设置高亮颜色；格式修订 w:rPrChange 必须保持在 rPr 的最后。"""
    Run(r, None).font.highlight_color = color
    rpr = r.find(_W_RPR)
    if rpr is not None:
        change = rpr.find(_W_RPR_CHANGE)
        if change is not None and rpr[-1] is not change:
            rpr.remove(change)
            rpr.append(change)


def _run_groups(p):
    """正文和插入一起匹配，每段删除记录独立匹配。"""
    groups = {}
    for r in p.iter(_W_R):
        node = r.getparent()
        group = p
        while node is not None and node is not p:
            if node.tag in (_W_MOVE_FROM, _W_P, _W_R):
                break
            if node.tag == _W_DEL:
                group = node
            node = node.getparent()
        if node is p:
            groups.setdefault(group, []).append(r)
    return groups.values()


def _item_text(child):
    if child.tag == _W_DEL_TEXT:
        return child.text or ""
    return str(child) if child.tag in _TEXT_TAGS else ""


def _run_items(r):
    """把 run 的子元素拆成 (元素, 字符长度)；非文字元素长度为 0。"""
    items = []
    for child in r:
        if child.tag == _W_RPR:
            continue
        items.append((child, len(_item_text(child))))
    return items


def _run_text(r):
    return "".join(_item_text(c) for c in r)


def _split_run(r, run_colors):
    """
    按颜色把一个 w:r 拆成多个 w:r。所有子元素原样复制（只有 w:t 和 w:delText 会按字截开），
    原有格式 rPr 原样复制，只在需要高亮的片段上设置高亮颜色。
    """
    items = _run_items(r)
    n = len(run_colors)
    if sum(length for _, length in items) != n:
        return 0  # 结构异常，保持原样，不冒险修改

    # 颜色分段 [(start, end, color)]
    segs = []
    i = 0
    while i < n:
        j = i + 1
        while j < n and run_colors[j] == run_colors[i]:
            j += 1
        segs.append((i, j, run_colors[i]))
        i = j

    def seg_index_at(pos):
        for k, (s0, e0, _) in enumerate(segs):
            if s0 <= pos < e0:
                return k
        return len(segs) - 1

    rpr = r.find(_W_RPR)
    new_runs = []
    for _ in segs:
        nr = deepcopy(r)
        for child in list(nr):
            if child.tag != _W_RPR:
                nr.remove(child)
        new_runs.append(nr)

    pos = 0
    for child, length in items:
        if length == 0:
            new_runs[seg_index_at(pos)].append(deepcopy(child))
            continue
        if child.tag in (_W_T, _W_DEL_TEXT):
            text = child.text or ""
            k = seg_index_at(pos)
            while text:
                s0, e0, _ = segs[k]
                take = min(len(text), e0 - pos)
                piece = deepcopy(child)
                piece.text = text[:take]
                if piece.text != piece.text.strip():
                    piece.set(_XML_SPACE, 'preserve')
                new_runs[k].append(piece)
                text = text[take:]
                pos += take
                k += 1
        else:
            new_runs[seg_index_at(pos)].append(deepcopy(child))
            pos += length

    count = 0
    for nr, (_, _, color) in zip(new_runs, segs):
        if color is not None:
            _set_highlight(nr, color)
            count += 1
        r.addprevious(nr)
    r.getparent().remove(r)
    return count


def highlight_paragraph(paragraph, matcher):
    """高亮一个段落，返回高亮片段数。只给文字加颜色，不改动其他任何内容。"""
    return sum(_highlight_runs(runs, matcher) for runs in _run_groups(paragraph._p))


def _highlight_runs(runs, matcher):
    texts = [_run_text(r) for r in runs]
    colors = matcher.char_colors("".join(texts))
    if colors is None:
        return 0

    count = 0
    pos = 0
    for r, text in zip(runs, texts):
        n = len(text)
        run_colors = colors[pos:pos + n]
        pos += n
        if n == 0 or all(c is None for c in run_colors):
            continue
        if all(c == run_colors[0] for c in run_colors):
            _set_highlight(r, run_colors[0])  # 整个 run 同色：直接加颜色，不拆分
            count += 1
        else:
            count += _split_run(r, run_colors)
    return count


def _iter_table_paragraphs(table, seen):
    for row in table.rows:
        for cell in row.cells:
            # 合并单元格会重复出现，只处理一次。
            # 注意：必须保存元素本身而不是 id()——临时对象释放后 id 会被复用，导致漏处理单元格。
            tc = cell._tc
            if tc in seen:
                continue
            seen.add(tc)
            yield from cell.paragraphs
            for inner in cell.tables:
                yield from _iter_table_paragraphs(inner, seen)


def highlight_document(doc_path, output_path, cfg, case_sensitive=False, progress=None):
    """
    处理整个文档并保存。progress(current, total, desc) 可选。
    返回高亮片段总数。
    """
    matcher = KeywordMatcher(cfg, case_sensitive)
    if not matcher.has_rules:
        logger.warning("警告: 没有任何高亮/特殊关键词，文档不会有高亮。")

    logger.info(f"正在加载 Word 文档: {os.path.basename(doc_path)}")
    document = docx.Document(doc_path)
    logger.info("Word 文档加载成功。")

    paragraphs = list(document.paragraphs)
    tables = list(document.tables)
    total = len(paragraphs) + len(tables)
    done = 0
    count = 0

    logger.info(f"开始高亮正文段落（共 {len(paragraphs)} 段）...")
    for i, p in enumerate(paragraphs):
        count += highlight_paragraph(p, matcher)
        done += 1
        if progress and (done % 20 == 0 or done == total):
            progress(done, total, f"正在处理正文段落 {i + 1}/{len(paragraphs)}")

    if tables:
        logger.info(f"开始高亮表格（共 {len(tables)} 个）...")
    seen = set()
    for ti, table in enumerate(tables):
        for p in _iter_table_paragraphs(table, seen):
            count += highlight_paragraph(p, matcher)
        done += 1
        if progress:
            progress(done, total, f"正在处理表格 {ti + 1}/{len(tables)}")

    logger.info(f"共高亮 {count} 处，正在保存...")
    document.save(output_path)
    logger.info(f"保存成功！新文件：{output_path}")
    return count
