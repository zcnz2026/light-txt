# -*- coding: utf-8 -*-
"""
命令行模式：读取 关键词配置/关键词设置.json（与 GUI 共用，可多颜色分组）。
如果还没有 JSON，会自动读取同目录下旧的 高亮关键词.txt / 特殊关键词.txt / 排除关键词.txt。
"""
import logging
import os
import sys

import highlight_core as core

# --- 配置 ---
WORD_DOCUMENT_PATH = r'C:\Users\newnew\Desktop\高亮标记\00【底稿】《卷七 关于追求真理》最新定稿_20251228.docx'
OUTPUT_DOCUMENT_PATH = r'C:\Users\newnew\Desktop\高亮标记\标记高亮_00【底稿】《卷七 关于追求真理》最新定稿_20251228.docx'
CONFIG_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), '关键词配置')
CASE_SENSITIVE_MATCH = False   # True=区分大小写；False=不区分大小写
# --- 配置结束 ---

logger = logging.getLogger("HighlightApp")
logger.setLevel(logging.INFO)
_fmt = logging.Formatter('%(asctime)s - %(levelname)s - %(message)s')
for _h in (logging.FileHandler('highlight_script.log', 'w', encoding='utf-8'), logging.StreamHandler(sys.stdout)):
    _h.setFormatter(_fmt)
    logger.addHandler(_h)

if __name__ == "__main__":
    logger.info("--- 开始执行关键词高亮脚本 ---")
    err = core.get_docx_validation_error(WORD_DOCUMENT_PATH)
    if err:
        logger.error(err)
    else:
        cfg = core.load_config(CONFIG_DIR)
        core.highlight_document(WORD_DOCUMENT_PATH, OUTPUT_DOCUMENT_PATH, cfg, CASE_SENSITIVE_MATCH)
    logger.info("--- 脚本执行结束 ---")
