"""キットの検査(その 2): 書かない語(K6)と、指し先・命令・種類の許可表(K7)。

標準ライブラリだけ・読むだけ(木を書き換えない・命令を流さない・外の命令を起こさない)。

  python3 tools/check-kit.py                       K6 と K7 を木の全ファイルに当てる
  python3 tools/check-kit.py --allow-fill-in       書きかけの印が残っていても不合格にしない(数は出す)
  python3 tools/check-kit.py --self-check          K6 と種類の許可表だけ(木が揃う前の、部分ごとの自己検査用。K7 の残りは見ない)

共通: --root DIR(既定 = 今の dir)・--json
出力: 1 件 1 行(タブ区切り)  K の番号・path・行・当たった形の名前・当たった文字列
      最後に K ごとの件数の 1 行。
終了コード: 0 = 0 件 / 10 = 1 件以上 / 2 = 使い方の誤り / 3 = 読めない物・測れない物が在る
            (1 件以上と 3 が重なる時は 10。対象が 0 件の木は 3)

K7 の中身
  - 種類の許可表(拡張子・拡張子の無い名前・点で始まる名前・node_modules・bytecode・OS が作る隠しファイル)
  - 文書の指し先(相対リンク・見出しへの指し先)と、本文の中の path と命令が在るか
  - 命令の一覧(spec/cli.md)の全部が、章(docs/)に 1 回以上 出るか

命令の見つけ方(文書の本文のコードの印と、コードブロックの行)
  - 行の頭(コードブロックでは行頭の $ や > を除いた所)が aafc か node host/bin/aafc.mjs で、続く小文字の語が命令。
    例: aafc doctor  /  node host/bin/aafc.mjs wait --timeout 30
  - 行の頭の NAME=VALUE は読み飛ばす。node のオプション(-- で始まる語)も読み飛ばす。
  - 命令の語が無い呼び方(名前だけ・オプションだけ)は、名前の言及として扱い、命令の確かめの対象にしない。
  - 命令の語が spec/cli.md に無ければ command_unknown。
  - コードブロックは言語名を問わない(読み取れない行・aafc でない行は、黙って読み飛ばす)。
出力の 5 列目: K6 は当たった字の頭の 4 字だけ。K7 は指し先・path・命令の語・拡張子をそのまま見せる(直すのに要る。秘密ではない)。
spec/cli.md の読み方: 見出し(`…` の中)・表の最初の列(見出しの行を除く)・箇条の最初の `…` の、小文字の語が命令。
"""

from __future__ import annotations

import argparse
import json
import os
import posixpath
import re
import shlex
import sys
import unicodedata
from collections import namedtuple
from pathlib import Path
from urllib.parse import unquote

EXIT_OK = 0
EXIT_FOUND = 10
EXIT_USAGE = 2
EXIT_UNREADABLE = 3

MAX_FILE_BYTES = 16 * 1024 * 1024
CHAPTER_DIRS = ("docs",)
CLI_SPEC = "spec/cli.md"                         # 命令の一覧の正本
CLI_ENTRY = "host/bin/aafc.mjs"                  # 入口
CLI_NAME = "aafc"                                # 道具の名前(単独で呼ぶ形)
COMMAND_HEAD = "node host/bin/aafc.mjs"          # 命令の行の頭(node で呼ぶ形)
# 置き場($AAFC_HOME)の中身の頭。木の中には無いので、path の確かめに回さない。
RUNTIME_PREFIXES = ("state/", "secrets/", "conversations/", "context/", "roster/", "people/", "questions/",
                    "answers/", "tasks/", "outbox/", "rejections/", "push-ledger/", "seen-events/", "log/")

Finding = namedtuple("Finding", "k path line form hit")


def _j(*parts):
    return "".join(parts)


def norm(text):
    return unicodedata.normalize("NFKC", text)


def mask(text):
    """当たった文字列は、頭の 4 字だけ出して残りを伏せる。"""
    text = text.strip()
    if len(text) <= 4:
        return text
    return text[:4] + "\u2026(" + str(len(text)) + ")"


# ---------------------------------------------------------------- K6: 書かない語

FILL_IN = _j("@@FILL-IN-", "WAVE-2@@")

WORD_PATTERNS = []
for _parts, _before, _gap, _after in (
    (("準", "備中"), "", "", ""),
    (("近", "日"), "(?<!最)", "", ""),
    (("今後", "対応"), "", r"\s*", ""),
    (("後日", "対応"), "", r"\s*", ""),
    (("対応", "予定"), "", "", ""),
    (("実装", "予定"), "", "", ""),
    (("未", "実装"), "", "", ""),
    (("未", "完成"), "", "", ""),
    (("未", "定"), "", "", "(?!義)"),
    (("検討", "中"), "", "", ""),
    (("暫", "定"), "", "", ""),
    (("仮", "置き"), "", "", ""),
):
    WORD_PATTERNS.append((_j(*_parts), re.compile(_before + _gap.join(_parts) + _after)))
for _w in (_j("TO", "DO"), _j("TB", "D"), _j("WI", "P"), _j("FIX", "ME"), _j("XX", "X")):
    WORD_PATTERNS.append((_w, re.compile(r"(?<![A-Za-z0-9])" + _w + r"(?![A-Za-z0-9])")))
for _w, _rx in (
    (_j("coming", " soon"), r"\bcoming\s+soon\b"),
    (_j("not", " yet"), r"\bnot\s+yet\b"),
    (_j("plan", "ned"), r"\bplanned\b"),
    (_j("st", "ub"), r"\bstubs?\b"),
    (_j("place", "holder"), r"\bplaceholders?\b"),
):
    WORD_PATTERNS.append((_w, re.compile(_rx, re.I)))


def k6_hits(line):
    """(形の名前, 当たった字, 印か) の並び。line は NFKC にした 1 行。"""
    hits = []
    for name, rx in WORD_PATTERNS:
        for m in rx.finditer(line):
            hits.append(("word:" + name, m.group(0), False))
    start = line.find(FILL_IN)
    while start >= 0:
        hits.append(("fill_in_marker", FILL_IN, True))
        start = line.find(FILL_IN, start + len(FILL_IN))
    return hits


# ---------------------------------------------------------------- 木を読む

class Tree:
    def __init__(self, root):
        self.root = root
        self.files = []          # (rel, full)
        self.problems = []       # 読めない物: (rel, 理由)
        self.special = []        # symlink など: (rel, 形)
        self.texts = {}          # rel -> (text, utf8_ok, binary)
        self._walk()

    def _walk(self):
        def onerror(exc):
            self.problems.append(("(directory)", type(exc).__name__))

        for dirpath, dirnames, filenames in os.walk(self.root, topdown=True, onerror=onerror, followlinks=False):
            keep = []
            for d in sorted(dirnames):
                if d == ".git":
                    continue
                full = os.path.join(dirpath, d)
                if os.path.islink(full):
                    self.special.append((self.rel(full), "symlink"))
                else:
                    keep.append(d)
            dirnames[:] = keep
            for fn in sorted(filenames):
                full = os.path.join(dirpath, fn)
                rel = self.rel(full)
                if os.path.islink(full):
                    self.special.append((rel, "symlink"))
                elif not os.path.isfile(full):
                    self.special.append((rel, "not_regular"))
                else:
                    self.files.append((rel, full))

    def rel(self, full):
        return os.path.relpath(full, self.root).replace(os.sep, "/")

    def load(self):
        for rel, full in list(self.files):
            try:
                with open(full, "rb") as f:
                    data = f.read(MAX_FILE_BYTES + 1)
            except OSError as exc:
                self.problems.append((rel, type(exc).__name__))
                continue
            if len(data) > MAX_FILE_BYTES:
                self.problems.append((rel, "too_large"))
                continue
            if b"\0" in data:
                self.texts[rel] = (None, False, True)
                continue
            try:
                self.texts[rel] = (data.decode("utf-8").lstrip("﻿"), True, False)
            except UnicodeDecodeError:
                self.texts[rel] = (data.decode("latin-1"), False, False)

    def lines(self, rel):
        text = self.texts[rel][0]
        return text.replace("\r\n", "\n").replace("\r", "\n").split("\n") if text is not None else []

    def exists(self, rel):
        return os.path.lexists(os.path.join(self.root, *rel.split("/")))

    def is_dir(self, rel):
        return os.path.isdir(os.path.join(self.root, *rel.split("/")))


# ---------------------------------------------------------------- K7: 種類の許可表

ALLOWED_EXT = (".md", ".js", ".mjs", ".json", ".jsonc", ".jsonl", ".yml", ".txt", ".py", ".sh", ".ps1",
               ".service", ".plist", ".xml")
ALLOWED_BARE = ("LICENSE", "NOTICE")
ALLOWED_DOT = (".gitignore", ".gitattributes", ".gitkeep")
OS_JUNK = (".DS_Store", "Thumbs.db", "desktop.ini")


def file_type_problem(rel):
    parts = rel.split("/")
    base = parts[-1]
    if "node_modules" in parts[:-1]:
        return "node_modules"
    if "__pycache__" in parts[:-1] or base.endswith((".pyc", ".pyo")):
        return "bytecode"
    if base in OS_JUNK or base.startswith("._"):
        return "os_hidden_file"
    if parts[0] == ".github" and len(parts) > 1:
        return None if base.endswith(ALLOWED_EXT) else "extension_not_allowed"
    if any(p.startswith(".") and p not in ALLOWED_DOT for p in parts):
        return "hidden_not_allowed"
    if base in ALLOWED_DOT or base in ALLOWED_BARE:
        return None
    if "." not in base:
        return "no_extension_not_allowed"
    return None if base.endswith(ALLOWED_EXT) else "extension_not_allowed"


# ---------------------------------------------------------------- 文書の読み取り

_FENCE = re.compile(r"^ {0,3}(`{3,}|~{3,})\s*(.*)$")
_INLINE = re.compile(r"(`+)([^`\n]+?)\1")
_LINK = re.compile(r"(!?)\[(?:[^\]\\]|\\.)*\]\(\s*(<[^>]*>|[^)\s]*)(?:\s+(?:\"[^\"]*\"|'[^']*'))?\s*\)")
_REFDEF = re.compile(r"^ {0,3}\[[^\]]+\]:\s*(<[^>]*>|\S+)")
_HEADING = re.compile(r"^ {0,3}#{1,6}\s+(.*?)\s*#*\s*$")
_SCHEME = re.compile(r"^[A-Za-z][A-Za-z0-9+.-]*:")
_ID_LIKE = re.compile(r"(?:^|[/_-])(?:[UGLRAPDE]-[0-9]{4}|" + _j("la", "ne") + r"-[0-9]{4})(?:[./_-]|$)")


class Block:
    def __init__(self, info, start, lines):
        self.info = info
        self.start = start      # 開きの行(1 始まり)
        self.lines = lines


def parse_markdown(lines):
    """(散文の行の並び [(行番号, 文字列)], コードブロックの並び) を返す。"""
    prose = []
    blocks = []
    fence = None
    for no, raw in enumerate(lines, 1):
        m = _FENCE.match(raw)
        if fence is None:
            if m:
                fence = (m.group(1)[0], len(m.group(1)), m.group(2).strip(), no, [])
            else:
                prose.append((no, raw))
            continue
        ch, n, info, start, body = fence
        closing = raw.strip()
        if closing and set(closing) == {ch} and len(closing) >= n:
            blocks.append(Block(info.split()[0] if info.split() else "", start, body))
            fence = None
        else:
            body.append(raw)
    if fence is not None:
        blocks.append(Block(fence[2].split()[0] if fence[2].split() else "", fence[3], fence[4]))
    return prose, blocks


def slugify(heading):
    h = re.sub(r"!?\[([^\]]*)\]\([^)]*\)", r"\1", heading)
    h = norm(h).lower()
    out = []
    for c in h:
        cat = unicodedata.category(c)
        if c == " ":
            out.append("-")
        elif c == "-" or cat[0] in "LMN" or cat == "Pc":
            out.append(c)
    return "".join(out)


def anchors_of(tree, rel):
    prose, _ = parse_markdown(tree.lines(rel))
    seen = {}
    slugs = set()
    for _, raw in prose:
        m = _HEADING.match(raw)
        if not m:
            continue
        s = slugify(m.group(1))
        n = seen.get(s, 0)
        seen[s] = n + 1
        slugs.add(s if n == 0 else s + "-" + str(n))
    return slugs


# ---------------------------------------------------------------- spec/cli.md の命令の一覧

def parse_cli_commands(lines):
    """{命令の語の組: 行番号}。"""
    cmds = {}

    def add(text, no):
        t = text.strip().strip("`").strip()
        # 命令として読むのは、命令の行の頭(node で呼ぶ形か道具の名前)で始まる物だけ。
        for prefix in (COMMAND_HEAD + " ", COMMAND_HEAD.replace("/", "\\") + " ", CLI_NAME + " "):
            if t.startswith(prefix):
                t = t[len(prefix):]
                break
        else:
            return
        words = []
        for w in t.split():
            if re.fullmatch(r"[a-z][a-z0-9-]*", w):
                words.append(w)
                if len(words) == 2:
                    break
            else:
                break
        if words:
            cmds.setdefault(tuple(words), no)

    for i, raw in enumerate(lines):
        no = i + 1
        s = raw.strip()
        nxt = lines[i + 1].strip() if i + 1 < len(lines) else ""
        if s.startswith("#"):
            for span in re.findall(r"`([^`]+)`", s):
                add(span, no)
        elif s.startswith("|"):
            if re.match(r"^\|?\s*:?-{3,}", nxt):
                continue
            if re.match(r"^\|?\s*:?-{3,}", s):
                continue
            cell = s.strip("|").split("|")[0]
            spans = re.findall(r"`([^`]+)`", cell)
            for span in spans or [cell]:
                add(span, no)
        elif re.match(r"^[-*+]\s+`", s):
            m = re.match(r"^[-*+]\s+`([^`]+)`", s)
            add(m.group(1), no)
    return cmds


def command_words(tokens):
    words = []
    for w in tokens:
        if re.fullmatch(r"[a-z][a-z0-9-]*", w):
            words.append(w)
        else:
            break
    return tuple(words)


def known_command(words, cmds):
    return any(words[:len(c)] == c for c in cmds)


# ---------------------------------------------------------------- 命令の呼び方の読み取り

_ENV_ASSIGN = re.compile(r"[A-Za-z_][A-Za-z0-9_]*=.*")
_PROMPTS = ("$ ", "PS> ", "> ")


def args_of(tokens):
    """語の並びが aafc か node host/bin/aafc.mjs の呼び方なら、その後ろの語の並び。違えば None。"""
    tokens = list(tokens)
    while tokens and _ENV_ASSIGN.fullmatch(tokens[0]):
        tokens.pop(0)
    if not tokens:
        return None
    first = tokens[0].replace("\\", "/")
    if first.rsplit("/", 1)[-1] == CLI_NAME:
        return tokens[1:]
    if re.fullmatch(r"node(?:js)?(?:\.exe)?", first.rsplit("/", 1)[-1]):
        rest = tokens[1:]
        while rest and rest[0].startswith("-"):
            rest.pop(0)
        if rest:
            head = rest[0].replace("\\", "/")
            if head == CLI_ENTRY or head.endswith("/" + CLI_ENTRY):
                return rest[1:]
    return None


def parse_command(text):
    """1 行の文から、aafc の呼び方の引数の並び。aafc の呼び方でない・読めない文は None。"""
    text = text.replace(COMMAND_HEAD.replace("/", "\\"), COMMAND_HEAD)   # Windows の書き方を、共通の形へ
    try:
        return args_of(shlex.split(text, posix=True))
    except ValueError:
        return None


def block_commands(block):
    """[(行番号, 引数の並び)]。行頭の $ と > は除く。末尾が逆斜線の行は、次の行へ続ける。"""
    items = []
    pending = None
    for off, raw in enumerate(block.lines):
        no = block.start + 1 + off
        text = raw.strip()
        if pending is not None:
            no, text = pending[0], pending[1] + " " + text
            pending = None
        else:
            for pr in _PROMPTS:
                if raw.startswith(pr):
                    text = raw[len(pr):].strip()
                    break
        if text.endswith("\\"):
            pending = (no, text[:-1].rstrip())
            continue
        args = parse_command(text)
        if args is not None:
            items.append((no, args))
    if pending is not None:
        args = parse_command(pending[1])
        if args is not None:
            items.append((pending[0], args))
    return items


# ---------------------------------------------------------------- K7 の本体

def resolve_doc_path(tree, token):
    return tree.exists(token.rstrip("/"))


def looks_like_path(tok, top_names):
    t = tok.strip("\"'")
    if not re.fullmatch(r"[A-Za-z0-9_.\-]+(?:/[A-Za-z0-9_.\-]+)+/?", t):
        return None
    if t.startswith((".", "-")) or "/." in t or ".." in t:
        return None
    first = t.split("/")[0]
    if not (t.endswith("/") or t.endswith(ALLOWED_EXT) or first in top_names):
        return None
    if t.startswith(RUNTIME_PREFIXES) or _ID_LIKE.search(t):
        return None
    return t


def check_markdown(tree, rel, cmds, findings, unmeasured_flags):
    lines = tree.lines(rel)
    prose, blocks = parse_markdown(lines)
    top = set()
    try:
        top.update(os.listdir(tree.root))
    except OSError:
        pass
    own_anchors = None
    dirpart = posixpath.dirname(rel)

    def check_target(no, target, form_prefix=""):
        nonlocal own_anchors
        t = target.strip()
        if t.startswith("<") and t.endswith(">"):
            t = t[1:-1]
        if not t or _SCHEME.match(t) or t.startswith("//"):
            return
        path, _, frag = t.partition("#")
        path = path.split("?", 1)[0]
        frag = unquote(frag)
        if path.startswith("/"):
            findings.append(Finding("K7", rel, no, "link_absolute", path))
            return
        if path == "":
            target_rel = rel
        else:
            target_rel = posixpath.normpath(posixpath.join(dirpart, unquote(path)))
            if target_rel.startswith("..") or target_rel == "..":
                findings.append(Finding("K7", rel, no, "link_outside_root", path))
                return
        if not tree.exists(target_rel):
            findings.append(Finding("K7", rel, no, "link_broken", path or "#" + frag))
            return
        if frag and target_rel.endswith(".md") and target_rel in tree.texts:
            slugs = own_anchors if target_rel == rel and own_anchors is not None else anchors_of(tree, target_rel)
            if target_rel == rel:
                own_anchors = slugs
            if frag.lower() not in slugs:
                findings.append(Finding("K7", rel, no, "anchor_missing", "#" + frag))

    seen = set()

    def check_command(no, args):
        """命令の語が在る呼び方だけを確かめる(名前だけ・オプションだけは、名前の言及として数えない)。"""
        if args is None:
            return
        words = command_words(args)
        if not words:
            return
        seen.add(words)
        if cmds is None:
            unmeasured_flags["cli"] = True
        elif not known_command(words, cmds):
            findings.append(Finding("K7", rel, no, "command_unknown", " ".join(words)))

    for no, raw in prose:
        line = _INLINE.sub(lambda m: " " * len(m.group(0)), raw)
        for m in _LINK.finditer(line):
            check_target(no, m.group(2))
        m = _REFDEF.match(line)
        if m:
            check_target(no, m.group(1))
        for m in _INLINE.finditer(raw):
            span = norm(m.group(2)).strip()
            tokens = span.split()
            if not tokens:
                continue
            check_command(no, args_of(tokens))
            for tok in tokens:
                p = looks_like_path(tok, top)
                if p and not resolve_doc_path(tree, p):
                    findings.append(Finding("K7", rel, no, "path_missing", p))
    for b in blocks:
        for no, args in block_commands(b):
            check_command(no, args)
    return seen


# 角かっこの直後の丸かっこの中身として許す形: URL・節の印(#…)・相対 path(ASCII)。後ろに引用符の題を付けてよい。
_LINK_OPEN = re.compile(r"\]\(")
_LINK_DEST = re.compile(
    r"\s*(?:<[^<>\s]+>|[A-Za-z][A-Za-z0-9+.-]*://[^\s()]+|#[A-Za-z0-9_.~%-]+"
    r"|[A-Za-z0-9_.~%/-]*[A-Za-z0-9_~%-][A-Za-z0-9_.~%/-]*(?:#[A-Za-z0-9_.~%-]+)?)"
    r"(?:\s+(?:\"[^\"]*\"|'[^']*'))?\s*"
)


def check_link_forms(tree, rel, findings):
    """Markdown の角かっこの直後に、URL でも相対 path でも節の印でもない丸かっこが来る書き方を数える。"""
    prose, _blocks = parse_markdown(tree.lines(rel))
    for no, raw in prose:
        line = _INLINE.sub(lambda m: " " * len(m.group(0)), raw)
        for m in _LINK_OPEN.finditer(line):
            start = m.end()
            depth = 1
            end = start
            while end < len(line) and depth > 0:
                if line[end] == "(":
                    depth += 1
                elif line[end] == ")":
                    depth -= 1
                end += 1
            inner = line[start:end - 1] if depth == 0 else line[start:]
            if depth != 0 or not _LINK_DEST.fullmatch(inner):
                findings.append(Finding("K7", rel, no, "link_form", mask(inner.strip() or "()")))


def run_checks(root, allow_fill_in=False, self_check=False):
    tree = Tree(Path(root))
    tree.load()
    result = {"findings": [], "unreadable": list(tree.problems), "unmeasured": [], "files": len(tree.files),
              "fill_in": 0, "allow_fill_in": allow_fill_in, "self_check": self_check}
    findings = result["findings"]

    # K6
    for rel in sorted(tree.texts):
        text, _utf8, binary = tree.texts[rel]
        if binary:
            continue
        for no, raw in enumerate(tree.lines(rel), 1):
            line = norm(raw)
            for form, hit, is_marker in k6_hits(line):
                if is_marker:
                    result["fill_in"] += 1
                    if allow_fill_in:
                        continue
                findings.append(Finding("K6", rel, no, form, mask(hit)))

    # K7: 種類の許可表
    for rel, form in tree.special:
        findings.append(Finding("K7", rel, 0, form, rel.rsplit("/", 1)[-1]))
    for rel, _full in tree.files:
        problem = file_type_problem(rel)
        if problem:
            base = rel.rsplit("/", 1)[-1]
            ext = base[base.rfind("."):] if "." in base else base
            findings.append(Finding("K7", rel, 0, "file_type:" + problem, ext))
        elif rel in tree.texts and not tree.texts[rel][1] and not tree.texts[rel][2]:
            findings.append(Finding("K7", rel, 0, "not_utf8", "utf-8"))

    # K7: リンクの形(木が揃う前の自己検査でも見る)
    for rel in sorted(tree.texts):
        if rel.endswith(".md") and tree.texts[rel][0] is not None:
            check_link_forms(tree, rel, findings)

    if not self_check:
        # K7: 命令の一覧
        cmds = None
        flags = {}
        if tree.exists(CLI_SPEC) and CLI_SPEC in tree.texts:
            cmds = parse_cli_commands(tree.lines(CLI_SPEC))
            if not cmds:
                result["unmeasured"].append(("K7:cli_spec", CLI_SPEC + ": no commands found"))
                cmds = None
        else:
            result["unmeasured"].append(("K7:cli_spec", CLI_SPEC + " not found"))

        # K7: 文書(リンク・path・命令)
        chapter_words = set()
        for rel in sorted(tree.texts):
            if rel.endswith(".md") and tree.texts[rel][0] is not None:
                seen = check_markdown(tree, rel, cmds, findings, flags)
                if rel.startswith(tuple(d + "/" for d in CHAPTER_DIRS)):
                    chapter_words |= seen
        if flags.get("cli") and not any(w == "K7:cli_spec" for w, _ in result["unmeasured"]):
            result["unmeasured"].append(("K7:cli_spec", "commands in text not checked"))

        # K7: 命令の一覧の全部が章に出るか
        if cmds is not None:
            for c, no in sorted(cmds.items(), key=lambda kv: kv[1]):
                if not any(w[:len(c)] == c for w in chapter_words):
                    findings.append(Finding("K7", CLI_SPEC, no, "cli_command_not_in_chapters", " ".join(c)))

    if not tree.files:
        result["unmeasured"].append(("tree", "no files to check"))
    findings.sort(key=lambda f: (f.path, f.line, f.k, f.form, f.hit))
    return result


# ---------------------------------------------------------------- 出力

def counts_of(result):
    return {
        "K6": sum(1 for f in result["findings"] if f.k == "K6"),
        "K7": sum(1 for f in result["findings"] if f.k == "K7"),
    }


def exit_code(result):
    if result["findings"]:
        return EXIT_FOUND
    if result["unreadable"] or result["unmeasured"]:
        return EXIT_UNREADABLE
    return EXIT_OK


def render_text(result, out, err):
    for f in result["findings"]:
        print("\t".join((f.k, f.path, str(f.line), f.form, f.hit)), file=out)
    for what, why in result["unreadable"]:
        print("unreadable\t" + what + "\t" + why, file=err)
    for what, why in result["unmeasured"]:
        print("unmeasured\t" + what + "\t" + why, file=err)
    c = counts_of(result)
    parts = ["K6=" + str(c["K6"]), "K7=" + str(c["K7"]), "fill_in=" + str(result["fill_in"]), "files=" + str(result["files"])]
    if result["unreadable"]:
        parts.append("unreadable=" + str(len(result["unreadable"])))
    if result["unmeasured"]:
        parts.append("unmeasured=" + str(len(result["unmeasured"])))
    print(" ".join(parts), file=out)


def render_json(result, out):
    payload = {
        "tool": "check-kit",
        "files": result["files"],
        "findings": [f._asdict() for f in result["findings"]],
        "counts": counts_of(result),
        "fill_in": result["fill_in"],
        "allow_fill_in": result["allow_fill_in"],
        "self_check": result["self_check"],
        "unreadable": [{"path": a, "reason": b} for a, b in result["unreadable"]],
        "unmeasured": [{"what": a, "reason": b} for a, b in result["unmeasured"]],
        "exit": exit_code(result),
    }
    print(json.dumps(payload, ensure_ascii=False, sort_keys=True), file=out)


def build_parser():
    p = argparse.ArgumentParser(prog="check-kit.py", allow_abbrev=False,
                                description="K6(書かない語)と K7(指し先・命令・流し直し・種類の許可表)を当てる(読むだけ)。")
    p.add_argument("--root", default=".", metavar="DIR", help="検査する木(既定 = 今の dir)")
    p.add_argument("--json", action="store_true", help="機械が読む形で出す")
    p.add_argument("--allow-fill-in", action="store_true", help="書きかけの印が残っていても不合格にしない(数は出す)")
    p.add_argument("--self-check", action="store_true",
                   help="木が揃う前の自己検査: K6 と種類の許可表だけ(指し先・命令・流し直し・命令の一覧は、木が揃ってから)")
    return p


def main(argv=None, out=None, err=None):
    out = out or sys.stdout
    err = err or sys.stderr
    args = build_parser().parse_args(argv)
    if not Path(args.root).is_dir():
        print("usage: --root is not a directory", file=err)
        return EXIT_USAGE
    result = run_checks(args.root, args.allow_fill_in, args.self_check)
    if args.json:
        render_json(result, out)
    else:
        render_text(result, out, err)
    return exit_code(result)


def fix_stdio():
    """標準出力・標準エラー・標準入力を UTF-8 に固定する(改行は \\n)。OS の既定に頼らない。"""
    for stream, kw in ((sys.stdout, {"newline": "\n"}), (sys.stderr, {"newline": "\n"}), (sys.stdin, {})):
        try:
            stream.reconfigure(encoding="utf-8", errors="replace", **kw)
        except (AttributeError, ValueError, OSError):
            pass


if __name__ == "__main__":
    fix_stdio()
    sys.exit(main())
