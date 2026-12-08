# -*- coding: utf-8 -*-
import os
import sys
import logging
import tempfile
import threading
import zipfile

import customtkinter as ctk
from tkinter import filedialog, messagebox
from docx.opc.exceptions import PackageNotFoundError

import highlight_core as core

APP_NAME = "Word高亮工具"
FONT_FAMILY = "Microsoft YaHei"


def get_app_dir():
    """获取程序运行时的根目录，兼容 PyInstaller 打包后的路径"""
    if getattr(sys, 'frozen', False):
        return os.path.dirname(sys.executable)
    return os.path.dirname(os.path.abspath(__file__))


def ensure_writable_dir(path):
    os.makedirs(path, exist_ok=True)
    probe_path = os.path.join(path, ".write_test")
    with open(probe_path, "w", encoding="utf-8") as f:
        f.write("")
    os.remove(probe_path)
    return path


def get_user_data_dir():
    """获取日志和关键词设置使用的可写目录。"""
    if not getattr(sys, 'frozen', False):
        return get_app_dir()

    candidates = []
    if sys.platform == "darwin":
        candidates.extend([
            os.path.join(os.path.expanduser("~/Documents"), APP_NAME),
            os.path.join(os.path.expanduser("~/Library/Application Support"), APP_NAME),
        ])
    else:
        candidates.extend([
            get_app_dir(),
            os.path.join(os.path.expanduser("~/Documents"), APP_NAME),
        ])
    candidates.append(os.path.join(tempfile.gettempdir(), APP_NAME))

    for candidate in candidates:
        try:
            return ensure_writable_dir(candidate)
        except Exception:
            continue
    return tempfile.gettempdir()


def get_log_file_path():
    return os.path.join(get_user_data_dir(), "highlight_gui.log")


def get_config_dir():
    path = os.path.join(get_user_data_dir(), "关键词配置")
    os.makedirs(path, exist_ok=True)
    return path


# --- 日志配置 ---
logger = logging.getLogger("HighlightApp")
logger.setLevel(logging.INFO)
log_formatter = logging.Formatter('%(asctime)s - %(levelname)s - %(message)s')
log_file_handler = logging.FileHandler(get_log_file_path(), 'w', encoding='utf-8')
log_file_handler.setFormatter(log_formatter)
logger.addHandler(log_file_handler)


def log_uncaught_exception(exc_type, exc_value, exc_traceback):
    if issubclass(exc_type, KeyboardInterrupt):
        sys.__excepthook__(exc_type, exc_value, exc_traceback)
        return
    logger.critical("程序发生未捕获异常", exc_info=(exc_type, exc_value, exc_traceback))


sys.excepthook = log_uncaught_exception


def font(size=12, bold=False):
    return ctk.CTkFont(family=FONT_FAMILY, size=size, weight="bold" if bold else "normal")


def read_txt_file_dialog(parent, title):
    """弹出文件选择框读取一个 txt，返回关键词列表；取消返回 None。"""
    path = filedialog.askopenfilename(parent=parent, title=title,
                                      filetypes=[("文本文件", "*.txt"), ("所有文件", "*.*")])
    if not path:
        return None
    for enc in ("utf-8-sig", "gbk"):
        try:
            with open(path, "r", encoding=enc) as f:
                return core.parse_keywords(f.read())
        except UnicodeDecodeError:
            continue
        except Exception as e:
            messagebox.showerror("读取失败", f"无法读取文件：\n{path}\n\n{e}")
            return None
    messagebox.showerror("读取失败", f"无法识别文件编码：\n{path}")
    return None


# --- GUI 桥接日志 Handler ---
class TextboxHandler(logging.Handler):
    def __init__(self, textbox):
        super().__init__()
        self.textbox = textbox

    def emit(self, record):
        msg = self.format(record)
        self.textbox.after(0, self.append_text, msg + "\n")

    def append_text(self, text):
        self.textbox.configure(state="normal")
        self.textbox.insert("end", text)
        self.textbox.see("end")
        self.textbox.configure(state="disabled")


# --- 关键词输入控件 ---
class KeywordTextbox(ctk.CTkTextbox):
    """一行一个关键词的输入框，带数量统计回调。"""

    def __init__(self, master, on_change=None, **kwargs):
        super().__init__(master, font=font(13), wrap="none", border_width=1, **kwargs)
        self._on_change = on_change
        self.bind("<KeyRelease>", lambda e: self._changed())
        self.bind("<<Paste>>", lambda e: self.after(10, self._changed))

    def _changed(self):
        if self._on_change:
            self._on_change()

    def get_keywords(self):
        return core.parse_keywords(self.get("1.0", "end"))

    def set_keywords(self, keywords):
        self.delete("1.0", "end")
        if keywords:
            self.insert("1.0", "\n".join(keywords))
        self._changed()

    def append_keywords(self, keywords):
        merged = core.parse_keywords("\n".join(self.get_keywords() + list(keywords)))
        self.set_keywords(merged)


class KeywordGroupFrame(ctk.CTkFrame):
    """一个颜色分组：颜色 + 备注 + 关键词列表。"""

    def __init__(self, master, owner, group):
        super().__init__(master, corner_radius=10, border_width=1)
        self.owner = owner
        self.color_key = group.get("color", core.DEFAULT_COLOR_KEY)
        self.grid_columnconfigure(3, weight=1)

        self.swatch = ctk.CTkLabel(self, text="", width=26, height=26, corner_radius=6)
        self.swatch.grid(row=0, column=0, padx=(10, 6), pady=(10, 6))

        self.color_menu = ctk.CTkOptionMenu(self, values=core.COLOR_LABELS, width=110,
                                            font=font(12), dropdown_font=font(12),
                                            command=self._on_color_selected)
        self.color_menu.grid(row=0, column=1, padx=4, pady=(10, 6))

        self.count_label = ctk.CTkLabel(self, text="0 个", width=60, text_color="gray", font=font(12))
        self.count_label.grid(row=0, column=2, padx=4, pady=(10, 6))

        self.name_entry = ctk.CTkEntry(self, placeholder_text="分组备注（可选，例如：人性类）", font=font(12))
        self.name_entry.grid(row=0, column=3, padx=6, pady=(10, 6), sticky="ew")
        if group.get("name"):
            self.name_entry.insert(0, group["name"])

        self.import_btn = ctk.CTkButton(self, text="导入txt", width=70, font=font(12),
                                        fg_color="transparent", border_width=1,
                                        text_color=("gray10", "gray90"),
                                        command=self._import_txt)
        self.import_btn.grid(row=0, column=4, padx=4, pady=(10, 6))

        self.delete_btn = ctk.CTkButton(self, text="删除分组", width=70, font=font(12),
                                        fg_color=("#d9534f", "#a94442"), hover_color=("#c9302c", "#843534"),
                                        command=self._delete)
        self.delete_btn.grid(row=0, column=5, padx=(4, 10), pady=(10, 6))

        self.textbox = KeywordTextbox(self, on_change=self._update_count, height=130)
        self.textbox.grid(row=1, column=0, columnspan=6, padx=10, pady=(0, 10), sticky="ew")

        self._apply_color(self.color_key)
        self.textbox.set_keywords(group.get("keywords", []))

    def _apply_color(self, key):
        self.color_key = key
        self.color_menu.set(core.color_label(key))
        self.swatch.configure(fg_color=core.color_hex(key))

    def _on_color_selected(self, label):
        self._apply_color(core.KEY_BY_LABEL.get(label, core.DEFAULT_COLOR_KEY))

    def _update_count(self):
        self.count_label.configure(text=f"{len(self.textbox.get_keywords())} 个")

    def _import_txt(self):
        kws = read_txt_file_dialog(self, "选择要导入到此分组的 txt（一行一个关键词）")
        if kws:
            self.textbox.append_keywords(kws)
            logger.info(f"已导入 {len(kws)} 个关键词到分组（{core.color_label(self.color_key)}）")

    def _delete(self):
        n = len(self.textbox.get_keywords())
        if n and not messagebox.askyesno("删除分组", f"该分组有 {n} 个关键词，确定删除吗？"):
            return
        self.owner.remove_group(self)

    def get_data(self):
        return {"name": self.name_entry.get().strip(), "color": self.color_key,
                "keywords": self.textbox.get_keywords()}

    def set_enabled(self, enabled):
        state = "normal" if enabled else "disabled"
        for w in (self.color_menu, self.import_btn, self.delete_btn, self.name_entry):
            w.configure(state=state)
        self.textbox.configure(state=state)


class GroupListPanel(ctk.CTkFrame):
    """一个标签页：多个颜色分组。"""

    def __init__(self, master, hint):
        super().__init__(master, fg_color="transparent")
        self.grid_columnconfigure(0, weight=1)
        self.grid_rowconfigure(1, weight=1)
        self.groups = []

        top = ctk.CTkFrame(self, fg_color="transparent")
        top.grid(row=0, column=0, sticky="ew", pady=(0, 6))
        top.grid_columnconfigure(0, weight=1)
        ctk.CTkLabel(top, text=hint, text_color="gray", font=font(12), justify="left",
                     anchor="w").grid(row=0, column=0, sticky="w")
        self.add_btn = ctk.CTkButton(top, text="＋ 添加颜色分组", width=130, font=font(12, True),
                                     command=self.add_group)
        self.add_btn.grid(row=0, column=1, sticky="e")

        self.scroll = ctk.CTkScrollableFrame(self, fg_color="transparent")
        self.scroll.grid(row=1, column=0, sticky="nsew")
        self.scroll.grid_columnconfigure(0, weight=1)

    def _regrid(self):
        for i, g in enumerate(self.groups):
            g.grid(row=i, column=0, sticky="ew", padx=2, pady=(0, 10))

    def add_group(self, group=None):
        if group is None:
            group = {"name": "", "color": core.next_group_color([g.color_key for g in self.groups]),
                     "keywords": []}
        frame = KeywordGroupFrame(self.scroll, self, group)
        self.groups.append(frame)
        self._regrid()
        return frame

    def remove_group(self, frame):
        self.groups.remove(frame)
        frame.destroy()
        self._regrid()

    def set_groups(self, groups):
        for g in list(self.groups):
            g.destroy()
        self.groups = []
        for g in groups:
            self.add_group(g)
        if not self.groups:
            self.add_group()

    def get_groups(self):
        return [g.get_data() for g in self.groups]

    def set_enabled(self, enabled):
        self.add_btn.configure(state="normal" if enabled else "disabled")
        for g in self.groups:
            g.set_enabled(enabled)


class ExcludePanel(ctk.CTkFrame):
    def __init__(self, master, hint):
        super().__init__(master, fg_color="transparent")
        self.grid_columnconfigure(0, weight=1)
        self.grid_rowconfigure(1, weight=1)

        top = ctk.CTkFrame(self, fg_color="transparent")
        top.grid(row=0, column=0, sticky="ew", pady=(0, 6))
        top.grid_columnconfigure(0, weight=1)
        ctk.CTkLabel(top, text=hint, text_color="gray", font=font(12), justify="left",
                     anchor="w").grid(row=0, column=0, sticky="w")
        self.count_label = ctk.CTkLabel(top, text="0 个", text_color="gray", font=font(12))
        self.count_label.grid(row=0, column=1, padx=8)
        self.import_btn = ctk.CTkButton(top, text="导入txt", width=80, font=font(12),
                                        command=self._import_txt)
        self.import_btn.grid(row=0, column=2, sticky="e")

        self.textbox = KeywordTextbox(self, on_change=self._update_count)
        self.textbox.grid(row=1, column=0, sticky="nsew")

    def _update_count(self):
        self.count_label.configure(text=f"{len(self.textbox.get_keywords())} 个")

    def _import_txt(self):
        kws = read_txt_file_dialog(self, "选择要导入的排除关键词 txt（一行一个）")
        if kws:
            self.textbox.append_keywords(kws)

    def set_enabled(self, enabled):
        state = "normal" if enabled else "disabled"
        self.import_btn.configure(state=state)
        self.textbox.configure(state=state)


# --- GUI 主类 ---
class WordHighlighterApp(ctk.CTk):
    def __init__(self):
        super().__init__()
        self.title("Word 关键词高亮智能工具")
        self.geometry("920x900")
        self.minsize(820, 720)
        ctk.set_appearance_mode("System")
        ctk.set_default_color_theme("blue")

        self.help_window = None
        self.config_dir = get_config_dir()

        self.grid_columnconfigure(0, weight=1)
        self.grid_rowconfigure(2, weight=3)
        self.grid_rowconfigure(5, weight=1)

        # --- 1. 标题栏 ---
        header = ctk.CTkFrame(self, fg_color="transparent")
        header.grid(row=0, column=0, padx=20, pady=(15, 8), sticky="ew")
        header.grid_columnconfigure(0, weight=1)
        ctk.CTkLabel(header, text="Word 关键词高亮智能工具", font=font(22, True)).grid(row=0, column=0, sticky="w")
        ctk.CTkButton(header, text="❓ 使用说明", width=90, height=28, fg_color="transparent",
                      text_color=("#1f77b4", "#52a3db"), hover_color=("#e6f2fc", "#2a3c4d"),
                      command=self.open_help_window, font=font(12, True)).grid(row=0, column=1, padx=(10, 20))
        self.theme_switch = ctk.CTkSwitch(header, text="深色模式", command=self.toggle_theme, font=font(12))
        self.theme_switch.grid(row=0, column=2, sticky="e")
        if ctk.get_appearance_mode() == "Dark":
            self.theme_switch.select()

        # --- 2. 文档与选项 ---
        cfg_frame = ctk.CTkFrame(self, border_width=1, corner_radius=12)
        cfg_frame.grid(row=1, column=0, padx=20, pady=6, sticky="ew")
        cfg_frame.grid_columnconfigure(1, weight=1)

        ctk.CTkLabel(cfg_frame, text="选择 Word 文档:", font=font(13, True)).grid(
            row=0, column=0, padx=(15, 10), pady=(12, 8), sticky="w")
        self.doc_entry = ctk.CTkEntry(cfg_frame, placeholder_text="点击右侧按钮选择需要高亮的 .docx 文件...",
                                      font=font(12))
        self.doc_entry.grid(row=0, column=1, padx=10, pady=(12, 8), sticky="ew")
        self.doc_entry.configure(state="readonly")
        self.doc_button = ctk.CTkButton(cfg_frame, text="选择文件", width=100, command=self.select_docx_file,
                                        font=font(12))
        self.doc_button.grid(row=0, column=2, padx=(10, 15), pady=(12, 8))

        ctk.CTkLabel(cfg_frame, text="大小写匹配:", font=font(13, True)).grid(
            row=1, column=0, padx=(15, 10), pady=(0, 12), sticky="w")
        self.case_switch = ctk.CTkSwitch(cfg_frame, text="区分大小写（关闭时不区分，默认）", font=font(12))
        self.case_switch.grid(row=1, column=1, padx=10, pady=(0, 12), sticky="w")

        # --- 3. 关键词编辑区 ---
        self.tabview = ctk.CTkTabview(self, corner_radius=12, border_width=1)
        self.tabview.grid(row=2, column=0, padx=20, pady=6, sticky="nsew")
        for name in ("① 特殊关键词", "② 高亮关键词", "③ 排除关键词"):
            tab = self.tabview.add(name)
            tab.grid_columnconfigure(0, weight=1)
            tab.grid_rowconfigure(0, weight=1)
        self.tabview._segmented_button.configure(font=font(13, True))

        self.special_panel = GroupListPanel(
            self.tabview.tab("① 特殊关键词"),
            "全词匹配（英文只匹配独立单词，如 host 不会匹配 hosts）。每个分组一种颜色，一行一个关键词。")
        self.special_panel.grid(row=0, column=0, sticky="nsew")

        self.highlight_panel = GroupListPanel(
            self.tabview.tab("② 高亮关键词"),
            "包含匹配（中文、英文单词都匹配到部分内容）。每个分组一种颜色，一行一个关键词。")
        self.highlight_panel.grid(row=0, column=0, sticky="nsew")

        self.exclude_panel = ExcludePanel(
            self.tabview.tab("③ 排除关键词"),
            "出现在这些词里面的关键词不高亮（例如高亮'属'，但'属性'里的'属'不标）。一行一个。")
        self.exclude_panel.grid(row=0, column=0, sticky="nsew")
        self.tabview.set("② 高亮关键词")

        # 关键词保存栏
        save_bar = ctk.CTkFrame(self, fg_color="transparent")
        save_bar.grid(row=3, column=0, padx=20, pady=(0, 4), sticky="ew")
        save_bar.grid_columnconfigure(0, weight=1)
        self.save_status = ctk.CTkLabel(save_bar, text="", text_color="gray", font=font(11), anchor="w")
        self.save_status.grid(row=0, column=0, sticky="w")
        self.open_dir_btn = ctk.CTkButton(save_bar, text="打开配置文件夹", width=110, font=font(12),
                                          fg_color="transparent", border_width=1,
                                          text_color=("gray10", "gray90"), command=self.open_config_dir)
        self.open_dir_btn.grid(row=0, column=1, padx=(0, 8))
        self.save_btn = ctk.CTkButton(save_bar, text="💾 保存关键词", width=120, font=font(12, True),
                                      command=self.save_keywords)
        self.save_btn.grid(row=0, column=2)

        # --- 4. 进度与运行 ---
        control = ctk.CTkFrame(self, fg_color="transparent")
        control.grid(row=4, column=0, padx=20, pady=6, sticky="ew")
        control.grid_columnconfigure(0, weight=1)
        self.progress_label = ctk.CTkLabel(control, text="等待开始...", font=font(12))
        self.progress_label.grid(row=0, column=0, padx=5, pady=(0, 4), sticky="w")
        self.progress_bar = ctk.CTkProgressBar(control, height=12, corner_radius=6)
        self.progress_bar.grid(row=1, column=0, padx=5, pady=4, sticky="ew")
        self.progress_bar.set(0.0)
        self.run_button = ctk.CTkButton(control, text="开始高亮处理", height=40, width=160,
                                        fg_color="#1f77b4", hover_color="#105a8f",
                                        command=self.start_processing_thread, font=font(14, True))
        self.run_button.grid(row=0, column=1, rowspan=2, padx=(20, 5), pady=4, sticky="ns")

        # --- 5. 日志 ---
        self.log_textbox = ctk.CTkTextbox(self, corner_radius=8, height=110,
                                          font=ctk.CTkFont(family="Consolas", size=11),
                                          wrap="word", border_width=1)
        self.log_textbox.grid(row=5, column=0, padx=20, pady=(4, 18), sticky="nsew")
        self.log_textbox.configure(state="disabled")
        self.textbox_handler = TextboxHandler(self.log_textbox)
        self.textbox_handler.setFormatter(log_formatter)
        logger.addHandler(self.textbox_handler)

        # 读取关键词
        self.load_keywords_into_ui()
        self.protocol("WM_DELETE_WINDOW", self.on_close)
        self.center_window()

    # ---------- 关键词读写 ----------
    def load_keywords_into_ui(self):
        cfg = core.load_config(self.config_dir)
        self.special_panel.set_groups(cfg["special_groups"])
        self.highlight_panel.set_groups(cfg["highlight_groups"])
        self.exclude_panel.textbox.set_keywords(cfg["exclude_keywords"])
        self.save_status.configure(text=f"关键词保存在：{os.path.join(self.config_dir, core.CONFIG_FILE_NAME)}")

    def collect_config(self):
        return core.normalize_config({
            "special_groups": self.special_panel.get_groups(),
            "highlight_groups": self.highlight_panel.get_groups(),
            "exclude_keywords": self.exclude_panel.textbox.get_keywords(),
        })

    def save_keywords(self, quiet=False):
        try:
            path = core.save_config(self.config_dir, self.collect_config())
            self.save_status.configure(text=f"已保存：{path}")
            if not quiet:
                logger.info(f"关键词已保存到 {path}")
            return True
        except Exception as e:
            logger.error(f"保存关键词失败: {e}")
            if not quiet:
                messagebox.showerror("保存失败", f"保存关键词失败：\n{e}")
            return False

    def open_config_dir(self):
        try:
            if sys.platform.startswith("win"):
                os.startfile(self.config_dir)
            elif sys.platform == "darwin":
                os.system(f'open "{self.config_dir}"')
            else:
                os.system(f'xdg-open "{self.config_dir}"')
        except Exception as e:
            messagebox.showerror("打开失败", str(e))

    def on_close(self):
        self.save_keywords(quiet=True)
        self.destroy()

    # ---------- 界面 ----------
    def center_window(self):
        self.update_idletasks()
        w, h = 920, 900
        x = max(0, (self.winfo_screenwidth() - w) // 2)
        y = max(0, (self.winfo_screenheight() - h) // 2 - 20)
        self.geometry(f"{w}x{h}+{x}+{y}")

    def toggle_theme(self):
        ctk.set_appearance_mode("Dark" if self.theme_switch.get() == 1 else "Light")

    def open_help_window(self):
        if self.help_window is not None and self.help_window.winfo_exists():
            self.help_window.deiconify()
            self.help_window.focus()
            return
        win = ctk.CTkToplevel(self)
        self.help_window = win
        win.title("使用说明")
        w, h = 640, 500
        win.geometry(f"{w}x{h}+{self.winfo_x() + (self.winfo_width() - w) // 2}+{self.winfo_y() + (self.winfo_height() - h) // 2}")
        win.transient(self)
        win.grab_set()
        win.grid_columnconfigure(0, weight=1)
        win.grid_rowconfigure(0, weight=1)

        box = ctk.CTkTextbox(win, font=font(12), wrap="word")
        box.grid(row=0, column=0, padx=15, pady=(15, 8), sticky="nsew")
        box.insert("1.0", (
            "📖 Word 关键词高亮工具使用说明\n\n"
            "关键词直接在软件里输入，一行一个，不再需要编辑 txt。\n\n"
            "① 特殊关键词（全词匹配）\n"
            "   英文只在独立成词时高亮，例如 host 不会匹配 hosts。\n\n"
            "② 高亮关键词（包含匹配）\n"
            "   中文直接包含匹配；英文单词会匹配到单词的一部分。\n\n"
            "🎨 多种颜色\n"
            "   在①②里点【＋ 添加颜色分组】，每个分组选一种颜色，\n"
            "   不同分组的关键词用不同颜色高亮。\n"
            "   关键词重叠时：较长的词优先；一样长时特殊关键词优先，排在上面的分组优先。\n\n"
            "③ 排除关键词\n"
            "   出现在这些词里面的关键词不高亮。例如高亮'治'，但不想标'政治'里的'治'，\n"
            "   就把'政治'写进排除关键词。\n\n"
            "💾 保存\n"
            "   点【保存关键词】或开始处理、关闭软件时都会自动保存，下次打开自动读取。\n"
            "   每个分组的【导入txt】可以把旧的 txt 关键词导入进来。\n\n"
            "🔠 大小写\n"
            "   默认不区分大小写；打开开关后只匹配大小写完全一致的内容。\n\n"
            "处理完成后，会在原文档旁边生成【原文件名高亮.docx】。"
        ))
        box.configure(state="disabled")
        ctk.CTkButton(win, text="我知道了", width=100, command=win.destroy, font=font(12, True)).grid(
            row=1, column=0, pady=(0, 15))

    def select_docx_file(self):
        file_path = filedialog.askopenfilename(initialdir=os.path.expanduser("~/Desktop"),
                                               title="选择要高亮的 Word 文档",
                                               filetypes=[("Word 文档", "*.docx")])
        if file_path:
            self.doc_entry.configure(state="normal")
            self.doc_entry.delete(0, "end")
            self.doc_entry.insert(0, file_path)
            self.doc_entry.configure(state="readonly")

    def set_widgets_state(self, state):
        enabled = state == "normal"
        for w in (self.doc_button, self.case_switch, self.run_button, self.theme_switch,
                  self.save_btn, self.open_dir_btn):
            w.configure(state=state)
        self.special_panel.set_enabled(enabled)
        self.highlight_panel.set_enabled(enabled)
        self.exclude_panel.set_enabled(enabled)

    def safe_update_progress(self, current, total, text_desc):
        val = current / total if total > 0 else 0
        self.after(0, lambda: self.progress_bar.set(val))
        self.after(0, lambda: self.progress_label.configure(text=f"{text_desc} ({int(val * 100)}%)"))

    # ---------- 处理 ----------
    def start_processing_thread(self):
        doc_path = self.doc_entry.get().strip()
        case_sensitive = self.case_switch.get() == 1

        if not doc_path:
            messagebox.showerror("参数缺失", "请先选择需要高亮的 Word 文档！")
            return
        docx_error = core.get_docx_validation_error(doc_path)
        if docx_error:
            messagebox.showerror("Word 文档无效", docx_error)
            return

        cfg = self.collect_config()
        total_kw = sum(len(g["keywords"]) for g in cfg["special_groups"] + cfg["highlight_groups"])
        if total_kw == 0:
            messagebox.showwarning("没有关键词", "请先在【特殊关键词】或【高亮关键词】里输入关键词（一行一个）。")
            return
        self.save_keywords(quiet=True)

        self.set_widgets_state("disabled")
        self.progress_bar.set(0.0)
        self.progress_label.configure(text="开始处理中...")
        self.log_textbox.configure(state="normal")
        self.log_textbox.delete("1.0", "end")
        self.log_textbox.configure(state="disabled")

        worker = threading.Thread(target=self.run_highlighting_task, args=(doc_path, cfg, case_sensitive),
                                  daemon=True)
        worker.start()

    def run_highlighting_task(self, doc_path, cfg, case_sensitive):
        dir_name, file_name = os.path.split(doc_path)
        base_name, ext = os.path.splitext(file_name)
        output_path = os.path.join(dir_name, f"{base_name}高亮{ext}")
        try:
            logger.info("--- 开启关键词高亮任务 ---")
            logger.info(f"大小写匹配模式: {'区分大小写' if case_sensitive else '不区分大小写'}")
            for kind, groups in (("特殊关键词", cfg["special_groups"]), ("高亮关键词", cfg["highlight_groups"])):
                for i, g in enumerate(groups):
                    if g["keywords"]:
                        note = f"（{g['name']}）" if g["name"] else ""
                        logger.info(f"{kind} 第{i + 1}组{note}：{core.color_label(g['color'])}，{len(g['keywords'])} 个")
            logger.info(f"排除关键词：{len(cfg['exclude_keywords'])} 个")

            count = core.highlight_document(doc_path, output_path, cfg, case_sensitive,
                                            progress=self.safe_update_progress)
            logger.info("--- 任务处理成功结束 ---")
            self.after(0, lambda: self.on_task_finished(True, f"{output_path}\n\n共高亮 {count} 处。"))
        except PermissionError:
            err_msg = f"保存文档失败！输出文件 '{os.path.basename(output_path)}' 可能已被其他程序（如Word）打开，请先关闭该文件并重试。"
            logger.error(f"错误: {err_msg}")
            self.after(0, lambda: self.on_task_finished(False, err_msg))
        except (PackageNotFoundError, zipfile.BadZipFile):
            err_msg = f"Word 文档无效或已损坏，无法读取：\n{doc_path}"
            logger.error(f"错误: {err_msg}")
            self.after(0, lambda: self.on_task_finished(False, err_msg))
        except Exception as e:
            err_msg = f"处理过程中发生未知错误: {e}"
            logger.error(err_msg, exc_info=True)
            self.after(0, lambda: self.on_task_finished(False, err_msg))

    def on_task_finished(self, success, result_msg):
        self.set_widgets_state("normal")
        if success:
            self.progress_bar.set(1.0)
            self.progress_label.configure(text="处理完成！")
            messagebox.showinfo("处理成功", f"文件高亮标记已处理完成！\n\n新文件已生成在：\n{result_msg}")
        else:
            self.progress_bar.set(0.0)
            self.progress_label.configure(text="处理失败")
            messagebox.showerror("运行出错", result_msg)


def main():
    try:
        from ctypes import windll
        windll.shcore.SetProcessDpiAwareness(1)
    except Exception:
        pass
    logger.info(f"程序启动，日志文件: {get_log_file_path()}")
    app = WordHighlighterApp()
    app.mainloop()


if __name__ == "__main__":
    try:
        main()
    except Exception as e:
        logger.critical("程序启动失败", exc_info=True)
        try:
            messagebox.showerror("启动失败", f"程序启动失败：{e}\n\n请查看日志文件：\n{get_log_file_path()}")
        except Exception:
            pass
        sys.exit(1)
