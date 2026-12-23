"""キットの検査(その 1): 秘密と固有の値の走査。

標準ライブラリだけ・読むだけ(木を書き換えない)・--root の外を読まない(--corpus に書いた path を除く)。

  python3 tools/scan-public.py                 K1 K2 K4 を木の全ファイルに当てる
  python3 tools/scan-public.py --deny FILE     K3 を足す(社内の語の一覧を外から渡す)
  python3 tools/scan-public.py --corpus FILE   K5 を足す(照らす相手の一覧を外から渡す)
  python3 tools/scan-public.py --git           K9 を足す(全 blob・名前・commit の文・作者と committer・ref の名前)

共通: --root DIR(既定 = 今の dir)・--json
出力: 1 件 1 行(タブ区切り)  K の番号・path・行・当たった形の名前・当たった文字列(頭の 4 字だけ)
      最後に K ごとの件数の 1 行。
終了コード: 0 = 0 件 / 10 = 1 件以上 / 2 = 使い方の誤り / 3 = 読めない物・測れない物が在る
            (1 件以上と 3 が重なる時は 10。対象が 0 件の木は 3)

K5 は、空白と改行を除いた文字の並びで 30 字以上 同じ物のうち、(a) ASCII でない字を 12 字以上 含む物と、(b) 160 字以上の物を数える。
ASCII だけの短い並び(コードと正規表現の決まり文句)と、同じ字が 8 種類に満たない並び(区切り線)は数えない。
K2 は、<名前> の形の置き換えの印の直後に続く path を相対 path として扱い、数えない(シェルの > の直後の path は数える)。

許可表(tools/allowlist.txt)の [notice-readme] の節に 1 行ずつ書いた URL(発行者のサイトと、公式の配り元)は、
NOTICE と README.md の中でだけ許す(許すのは、その節に書いた URL だけ)。ほかのファイルに同じ URL やドメインが出れば K2 の当たり。
節の外の許可表の行は、全部のファイルで許す。許可表が無い・読めない・形が違う時は、測れない(終了コード 3)。
K4 の例外は値まで: worker/wrangler.jsonc の compatibility_date の値・spec/platform-facts.md の表の最後の列(確かめた日)・
CHANGELOG.md の版の見出しの日付だけ。LICENSE は公式の原文のままなので、ファイルごと例外。
"""

from __future__ import annotations

import argparse
import bisect
import ipaddress
import json
import math
import os
import re
import subprocess
import sys
import unicodedata
from collections import namedtuple
from pathlib import Path

EXIT_OK = 0
EXIT_FOUND = 10
EXIT_USAGE = 2
EXIT_UNREADABLE = 3

MAX_FILE_BYTES = 16 * 1024 * 1024
MAX_GIT_BYTES = 256 * 1024 * 1024
MAX_K5_CHARS = 40 * 1024 * 1024
K5_WINDOW = 30
K5_MIN_DISTINCT = 8
K5_NONASCII_MIN = 12   # 30 字以上の並びが数えられる条件(a): ASCII でない字(日本語の文)をこれだけ含む
K5_LONG_ANY = 160      # 条件(b): この長さ以上なら、字の種類を問わず数える
GIT_PER_COMMIT_LIMIT = 500

Finding = namedtuple("Finding", "k path line form hit")


class UsageError(Exception):
    pass


class Unmeasured(Exception):
    pass


def _j(*parts):
    return "".join(parts)


def norm(text):
    return unicodedata.normalize("NFKC", text)


def mask(text):
    """当たった文字列は、頭の 4 字だけ出して残りを伏せる。"""
    text = text.strip()
    if len(text) <= 4:
        return text
    return text[:4] + "…(" + str(len(text)) + ")"


def mask_in(text, start, end):
    """text の中の [start, end) だけを伏せた文字列(名前に当たった時の表示用)。"""
    return text[:start] + mask(text[start:end]) + text[end:]


# ---------------------------------------------------------------- 許可表

def _boundary_ok(tail, n):
    """tail の頭の n 字が URL・path の頭の部分として終わっているか(続きが同じ名前の一部でないか)。"""
    nxt = tail[n:n + 1]
    if nxt == "" or nxt in "/?#":
        return True
    if nxt == ".":
        return not tail[n + 1:n + 2].isalnum()
    return not (nxt.isalnum() or nxt in "-_")


SCOPED_SECTION = "[notice-readme]"
ALLOWLIST_REL = "tools/allowlist.txt"


class Allowlist:
    def __init__(self, entries):
        self.domains = []
        self.prefixes = []
        self.site_hosts = []
        self.bare_prefixes = []
        self.scoped = []
        section = None
        seen_sections = set()
        for raw in entries:
            e = norm(raw.strip())
            if not e or e.startswith("#"):
                continue
            if e.startswith("["):
                if e != SCOPED_SECTION or e in seen_sections:
                    raise Unmeasured("allowlist: section " + e)
                section = e
                seen_sections.add(e)
                continue
            if section == SCOPED_SECTION:
                m = _URL.fullmatch(e)
                if (not m or m.group(1).lower() not in ("http", "https") or "@" in m.group(2)
                        or not m.group(2).split("/")[0] or e.lower().rstrip("/") in self.scoped):
                    raise Unmeasured("allowlist: scoped entry form")
                self.scoped.append(e.lower().rstrip("/"))
                continue
            if "://" in e:
                self.prefixes.append(e.lower())
            else:
                self.domains.append(e.lower().strip("."))

    def allows_host(self, host):
        host = host.lower().rstrip(".")
        for d in self.domains:
            if host == d or host.endswith("." + d):
                return True
        return False

    def extended(self, urls):
        """[notice-readme] の節の URL を足した写しを返す(NOTICE と README.md の中だけで使う)。"""
        out = Allowlist([])
        out.domains = list(self.domains)
        out.prefixes = list(self.prefixes)
        for u in urls:
            u = u.lower().rstrip("/")
            out.prefixes.append(u)
            body = u.split("://", 1)[1]
            out.bare_prefixes.append(body)
            if "/" not in body.split("?", 1)[0].split("#", 1)[0]:
                out.site_hosts.append(body.split("?", 1)[0].split("#", 1)[0].split(":")[0])
        return out

    def allows_bare(self, host, line, start):
        """scheme の無い書き方(ドメインだけ・ドメイン+path)を許すか。line の start から host が始まる。"""
        if self.allows_host(host):
            return True
        if host.lower() in self.site_hosts:
            return True
        tail = line[start:].lower()
        return any(tail.startswith(b) and _boundary_ok(tail, len(b)) for b in self.bare_prefixes)

    def allows_url(self, url, host):
        low = url.lower()
        for p in self.prefixes:
            if low.startswith(p):
                nxt = low[len(p):len(p) + 1]
                if p.endswith("/") or nxt in ("", "/", "?", "#"):
                    return True
        return self.allows_host(host)


def read_text_lines(path, what):
    try:
        data = Path(path).read_bytes()
        return data.decode("utf-8").splitlines()
    except (OSError, UnicodeDecodeError) as exc:
        raise Unmeasured(what + ": " + type(exc).__name__) from None


def scoped_declaration_lines(lines):
    """許可表の中で、[notice-readme] の節に在る行の番号(1 から)。"""
    out = set()
    inside = False
    for no, raw in enumerate(lines, 1):
        e = norm(raw.strip())
        if e.startswith("["):
            inside = e == SCOPED_SECTION
            continue
        if inside and e and not e.startswith("#"):
            out.add(no)
    return out


def load_allowlist(path=None):
    p = Path(path) if path else Path(__file__).resolve().with_name("allowlist.txt")
    return Allowlist(read_text_lines(p, "allowlist"))


# ---------------------------------------------------------------- K1

_P = [
    ("aws_access_key", r"(?<![A-Za-z0-9])(?:AKIA|ASIA|AGPA|AIDA|AROA|ANPA)[0-9A-Z]{16}(?![A-Za-z0-9])"),
    ("github_token", r"(?<![A-Za-z0-9_])(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{22,})"),
    ("gitlab_token", r"(?<![A-Za-z0-9_-])glpat-[A-Za-z0-9_-]{20,}"),
    ("api_key_sk", r"(?<![A-Za-z0-9_])sk-[A-Za-z0-9_-]{20,}"),
    ("slack_token", r"(?<![A-Za-z0-9])(?:xox[abprs]-[A-Za-z0-9-]{10,}|xapp-[0-9]-[A-Za-z0-9-]{10,})"),
    ("webhook_url", _j(r"(?:hooks\.sl", r"ack\.com/services/|disc", r"ord(?:app)?\.com/api/webhooks/)[A-Za-z0-9/_-]{10,}")),
    ("bot_token", r"(?<![A-Za-z0-9_-])[MNO][A-Za-z0-9_-]{23,27}\.[A-Za-z0-9_-]{6}\.[A-Za-z0-9_-]{27,}"),
    ("google_api_key", r"(?<![A-Za-z0-9_-])AIza[0-9A-Za-z_-]{35}"),
    ("payment_key", r"(?<![A-Za-z0-9])[spr]k_(?:live|test)_[0-9A-Za-z]{16,}"),
    ("mail_api_key", r"(?<![A-Za-z0-9])SG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}"),
    ("package_token", r"(?<![A-Za-z0-9_])(?:npm|hf)_[A-Za-z0-9]{30,}"),
    ("jwt", r"(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}"),
    ("chat_bot_token", r"(?<![0-9])[0-9]{8,10}:[A-Za-z0-9_-]{35}(?![A-Za-z0-9_-])"),
    ("bearer_token", r"(?i:bearer)\s+[A-Za-z0-9._~+/=-]{24,}"),
    ("ssh_public_key", r"ssh-(?:rsa|ed25519|dss)\s+AAAA[0-9A-Za-z+/=]{20,}"),
    ("url_credentials", r"(?<![A-Za-z0-9+.-])[A-Za-z][A-Za-z0-9+.-]*://[^\s/@:]+:[^\s/@]+@"),
    ("pem_head", _j("-----", r"BEGIN ", r"[A-Z0-9 ]{3,40}", "-----")),
]
TOKEN_PATTERNS = [(name, re.compile(pat, re.I if name != "api_key_sk" else 0)) for name, pat in _P]

_ASSIGN = re.compile(
    r"(?<![A-Za-z0-9])[A-Za-z0-9_-]*(?:api[_-]?key|secret|token|passwd|password|credential|private[_-]?key|access[_-]?key)"
    r"[A-Za-z0-9_-]*[\"']?\s*[:=]\s*[\"']?([A-Za-z0-9/+_.=-]{12,})",
    re.I,
)
_RUN = re.compile(r"[A-Za-z0-9+/_=-]{32,}")
_HEXRUN = re.compile(r"[0-9A-Fa-f]{32,}")
_FINGERPRINT_FIELD = re.compile(r"\"[^\"\n]*(?:sha256|fingerprint)\"\s*:\s*\"([^\"\n]*)\"", re.I)


def entropy(s):
    if not s:
        return 0.0
    n = len(s)
    counts = {}
    for ch in s:
        counts[ch] = counts.get(ch, 0) + 1
    return -sum(c / n * math.log2(c / n) for c in counts.values())


def _classes(s):
    return sum((
        any(c.islower() for c in s),
        any(c.isupper() for c in s),
        any(c.isdigit() for c in s),
    ))


def _overlaps(spans, a, b):
    return any(a < e and s < b for s, e in spans)


def k1_hits(line, exempt_spans, names=False):
    hits = []
    for name, rx in TOKEN_PATTERNS:
        for m in rx.finditer(line):
            hits.append((name, m.start(), m.end()))
    for m in _ASSIGN.finditer(line):
        val = m.group(1)
        if (any(c.isdigit() for c in val) and any(c.isalpha() for c in val)
                and entropy(val) >= 3.0 and "..." not in val):
            hits.append(("secret_assignment", m.start(1), m.end(1)))
    for m in _HEXRUN.finditer(line):
        a, b = m.span()
        if not _overlaps(exempt_spans, a, b):
            hits.append(("long_hex", a, b))
    if names:
        return hits
    for m in _RUN.finditer(line):
        a, b = m.span()
        tok = m.group(0)
        if _overlaps(exempt_spans, a, b) or _HEXRUN.fullmatch(tok):
            continue
        seps = sum(tok.count(c) for c in "-_/+=")
        if (_classes(tok) >= 3 and seps / len(tok) < 0.13 and entropy(tok) >= 4.0
                and not _identifier_like(tok)):
            hits.append(("high_entropy", a, b))
    return hits


_WORDLIKE = re.compile(r"[a-z]+|[A-Z]+|[A-Z][a-z]+|[0-9]+")


def _identifier_like(tok):
    """語を区切り文字でつないだだけの並び(kebab の名前・path)か。"""
    segs = [x for x in re.split(r"[-_/+=]+", tok) if x]
    if len(segs) < 3:
        return False
    wordlike = sum(1 for x in segs if _WORDLIKE.fullmatch(x))
    return wordlike / len(segs) >= 0.7


def fingerprint_spans(line):
    return [m.span(1) for m in _FINGERPRINT_FIELD.finditer(line)]


# ---------------------------------------------------------------- K2

_URL = re.compile(r"(?<![A-Za-z0-9+.-])([A-Za-z][A-Za-z0-9+.-]*)://([^\s<>\"'`)\]}|\\]*)")
_EMAIL = re.compile(r"(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+")
_IPV4 = re.compile(r"(?<![0-9A-Za-z.])((?:\d{1,3}\.){3}\d{1,3})(?![0-9A-Za-z]|\.[0-9])")
_IPV6 = re.compile(r"(?<![0-9A-Za-z:])((?:[0-9A-Fa-f]{0,4}:){2,7}[0-9A-Fa-f]{0,4})(?![0-9A-Za-z:])")
_DIGITS_ID = re.compile(r"(?<![0-9])[0-9]{17,20}(?![0-9])")
_TLDS = ("com", "net", "org", "io", "jp", "dev", "app", "ai", "xyz", "cloud", "online", "site", "tech", "biz", "info", "edu", "gov")
_DOMAIN = re.compile(
    r"(?<![A-Za-z0-9_@./:-])((?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+(?:" + "|".join(_TLDS) + r"))(?![A-Za-z0-9_-])",
    re.I,
)
_SEG = r"[A-Za-z0-9_.$@%+~-]+"
_NOT_BEFORE = r"(?<![\w.\\/:<$%*}~-])"
_POSIX_ABS = re.compile(_NOT_BEFORE + r"((?:/" + _SEG + r"){2,})")
_POSIX_ROOT = re.compile(
    _NOT_BEFORE + r"(/(?:home|users|root|tmp|var|etc|mnt|volumes|opt|usr|srv|media|run|private|library))(?![A-Za-z0-9_.-])",
    re.I,
)
_HOME_TILDE = re.compile(r"(?<![\w~])(~(?:[A-Za-z_][A-Za-z0-9_-]*)?[/\\])")
_HOME_ENV = re.compile(
    r"(\$\{?(?:HOME|USERPROFILE|HOMEPATH|HOMEDRIVE|APPDATA|LOCALAPPDATA|TMPDIR|TEMP|TMP)\}?(?![A-Za-z0-9_])"
    r"|%(?:USERPROFILE|HOMEPATH|HOMEDRIVE|APPDATA|LOCALAPPDATA|TEMP|TMP|SYSTEMROOT|PROGRAMFILES|PROGRAMDATA|WINDIR)%"
    r"|\$env:(?:USERPROFILE|HOME|APPDATA|LOCALAPPDATA|TEMP|TMP))",
    re.I,
)
_DRIVE = re.compile(r"(?<![A-Za-z0-9])([A-Za-z]:[\\/])")
_UNC = re.compile(r"(?<![\\\w])(\\{2,4}(?:[?.]\\{1,2}|[A-Za-z0-9_.$-]+\\{1,2}[A-Za-z0-9_.$-]+))")
_SLASH_SHARE = re.compile(r"(?<![:/\w<])(//[A-Za-z0-9_.-]+/[A-Za-z0-9_.$-]+)")
_NFS = re.compile(r"(?<![A-Za-z0-9._@/-])([A-Za-z][A-Za-z0-9._-]*[A-Za-z0-9]:(?:/" + _SEG + r"){2,})")
_PLACEHOLDER_PATH = re.compile(r"(<[A-Za-z][A-Za-z0-9_-]+>)((?:/" + _SEG + r")+/?)")
HTML_TAGS = frozenset(
    "code pre kbd samp var em strong span div li td th tr ul ol br hr sub sup small mark del ins img tt abbr cite dfn "
    "nav main body head html link meta form input label table tbody thead section article header footer aside figure button".split()
)
_STRING_LITERAL = re.compile(r"\"(?:[^\"\\\n]|\\.)*\"|'(?:[^'\\\n]|\\.)*'")

DOC_NETS = [ipaddress.ip_network(n) for n in ("192.0.2.0/24", "198.51.100.0/24", "203.0.113.0/24", "2001:db8::/32")]
NOREPLY_DOMAINS = (_j("users.noreply.", "gi", "thub", ".com"), _j("noreply.", "gi", "thub", ".com"))


def is_code_name(relpath):
    base = relpath.rsplit("/", 1)[-1]
    return base.endswith((".py", ".cmd")) or base == "coa"


def _mask_spans(line, spans):
    chars = list(line)
    for a, b in spans:
        for i in range(a, min(b, len(chars))):
            chars[i] = " "
    return "".join(chars)


def _ip_ok(text):
    try:
        ip = ipaddress.ip_address(text)
    except ValueError:
        return None
    return any(ip in net for net in DOC_NETS if net.version == ip.version)


def k2_hits(line, allow, relpath, allow_noreply=False):
    hits = []
    spans = []
    for m in _URL.finditer(line):
        scheme = m.group(1).lower()
        rest = m.group(2).rstrip(".,;:!?*")
        end = m.start(2) + len(rest)
        url = scheme + "://" + rest
        auth = re.split(r"[/?#]", rest, maxsplit=1)[0]
        hostport = auth.rsplit("@", 1)[-1]
        if hostport.startswith("["):
            host = hostport[1:].split("]", 1)[0]
        else:
            host = hostport.split(":")[0]
        host = host.lower().rstrip(".")
        spans.append((m.start(), end))
        if scheme == "file" or not host:
            hits.append(("file_url", m.start(), end))
        elif _ip_ok(host) is True:
            continue
        elif allow.allows_url(url, host):
            continue
        elif _ip_ok(host) is False:
            hits.append(("ip_not_allowed", m.start(), end))
        else:
            hits.append(("url_not_allowed", m.start(), end))
    rest_line = _mask_spans(line, spans)
    espans = []
    for m in _EMAIL.finditer(rest_line):
        espans.append(m.span())
        domain = m.group(0).rsplit("@", 1)[-1].lower()
        if allow_noreply and domain in NOREPLY_DOMAINS:
            continue
        hits.append(("email_form", m.start(), m.end()))
    rest_line = _mask_spans(rest_line, espans)

    for m in _IPV4.finditer(rest_line):
        parts = m.group(1).split(".")
        if all(0 <= int(p) <= 255 for p in parts) and not _ip_ok(m.group(1)):
            hits.append(("ip_not_allowed", m.start(1), m.end(1)))
    for m in _IPV6.finditer(rest_line):
        text = m.group(1)
        try:
            ipaddress.IPv6Address(text)
        except ValueError:
            continue
        if len(text) >= 7 and _ip_ok(text) is False:
            hits.append(("ip_not_allowed", m.start(1), m.end(1)))

    hexspans = [m.span() for m in _HEXRUN.finditer(rest_line)]
    for m in _DIGITS_ID.finditer(rest_line):
        if not _overlaps(hexspans, m.start(), m.end()):
            hits.append(("digits_17_20", m.start(), m.end()))

    if is_code_name(relpath):
        literal_text = " ".join(t[1:-1] for t in _STRING_LITERAL.findall(rest_line))
        for m in _DOMAIN.finditer(literal_text):
            if not allow.allows_host(m.group(1)):
                hits.append(("domain_not_allowed", 0, 0, m.group(1)))
    else:
        for m in _DOMAIN.finditer(rest_line):
            if not allow.allows_bare(m.group(1), rest_line, m.start(1)):
                hits.append(("domain_not_allowed", m.start(1), m.end(1)))

    # <work>/<名前>-0001/x の形の置き換えの印の直後の path は、相対 path として数えない(シェルの > の直後は数える)
    path_line = rest_line
    holes = [m.span(2) for m in _PLACEHOLDER_PATH.finditer(rest_line) if m.group(1)[1:-1].lower() not in HTML_TAGS]
    if holes:
        path_line = _mask_spans(rest_line, holes)
    for rx, form in (
        (_POSIX_ABS, "path_posix_abs"), (_POSIX_ROOT, "path_posix_abs"),
        (_HOME_TILDE, "path_home_shortcut"), (_HOME_ENV, "path_home_shortcut"),
        (_DRIVE, "path_drive_letter"), (_UNC, "path_unc_share"),
        (_SLASH_SHARE, "path_unc_share"), (_NFS, "path_nfs_share"),
    ):
        for m in rx.finditer(path_line):
            hits.append((form, m.start(1), m.end(1)))
    return hits


# ---------------------------------------------------------------- K4

_M = r"(?:0?[1-9]|1[0-2])"
_D = r"(?:0?[1-9]|[12][0-9]|3[01])"
_Y = r"([12][0-9]{3})"
_DATE_ISO = re.compile(r"(?<![0-9])" + _Y + r"[-/.]" + _M + r"[-/.]" + _D + r"(?![0-9])")
_DATE_JA = re.compile(r"(?<![0-9])" + _Y + r"\s*年\s*" + _M + r"\s*月(?:\s*" + _D + r"\s*日)?")
_DATE_COMPACT = re.compile(r"(?<![0-9A-Za-z])((?:19|20)[0-9]{2})(?:0[1-9]|1[0-2])(?:0[1-9]|[12][0-9]|3[01])(?=$|[^0-9A-Za-z]|T[0-9]{4})")
_MONTHS = r"(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)"
_DATE_EN_MDY = re.compile(r"(?<![A-Za-z])" + _MONTHS + r"\.?\s+" + _D + r"(?:st|nd|rd|th)?,?\s+" + _Y + r"(?![0-9])", re.I)
_DATE_EN_DMY = re.compile(r"(?<![0-9])" + _D + r"(?:st|nd|rd|th)?\s+" + _MONTHS + r"\.?,?\s+" + _Y + r"(?![0-9])", re.I)
_DATE_ERA = re.compile(r"(?:令和|平成|昭和|大正|明治)\s*(?:[0-9]{1,2}|元)\s*年\s*" + _M + r"\s*月")
K4_EXEMPT = ("LICENSE",)
NOTICE_SCOPE = ("NOTICE", "README.md")
# 値まで絞った K4 の例外: ファイルごとに、日付を置いてよい行の形と、その中の値の位置(group 1)。
_ISO_DAY = r"([0-9]{4}-[0-9]{2}-[0-9]{2})"
K4_VALUE_EXEMPT = {
    "worker/wrangler.jsonc": re.compile(r'^\s*"compatibility_date"\s*:\s*"' + _ISO_DAY + r'"\s*,?\s*$'),
    "spec/platform-facts.md": re.compile(r"^\|.*\|\s*" + _ISO_DAY + r"\s*\|\s*$"),
    "CHANGELOG.md": re.compile(r"^## [0-9]+\.[0-9]+\.[0-9]+ - " + _ISO_DAY + r"\s*$"),
}


def k4_value_span(relpath, line):
    rx = K4_VALUE_EXEMPT.get(relpath)
    m = rx.match(line) if rx else None
    return m.span(1) if m else None


def k4_hits(line):
    hits = []
    for rx, form in (
        (_DATE_ISO, "date_iso"), (_DATE_JA, "date_ja"), (_DATE_COMPACT, "date_compact"),
        (_DATE_EN_MDY, "date_en"), (_DATE_EN_DMY, "date_en"),
    ):
        for m in rx.finditer(line):
            if m.group(1) != "2030":
                hits.append((form, m.start(), m.end()))
    for m in _DATE_ERA.finditer(line):
        hits.append(("date_era", m.start(), m.end()))
    return hits


# ---------------------------------------------------------------- K3

class Deny:
    def __init__(self, entries):
        self.entries = entries

    def hits(self, line_norm):
        out = []
        folded = line_norm.casefold()
        for kind, matcher, lineno in self.entries:
            if kind == "plain":
                pos = folded.find(matcher)
                while pos >= 0:
                    out.append(("deny_plain@" + str(lineno), pos, pos + len(matcher), folded[pos:pos + len(matcher)]))
                    pos = folded.find(matcher, pos + len(matcher))
            elif kind == "word":
                for m in matcher.finditer(folded):
                    out.append(("deny_word@" + str(lineno), m.start(), m.end(), folded[m.start():m.end()]))
            else:
                for m in matcher.finditer(line_norm):
                    if m.end() > m.start():
                        out.append(("deny_regex@" + str(lineno), m.start(), m.end()))
        return out


def load_deny(path):
    lines = read_text_lines(path, "deny")
    entries = []
    for i, raw in enumerate(lines, 1):
        t = raw.strip()
        if not t or t.startswith("#"):
            continue
        if t.startswith("w:"):
            term = norm(t[2:].strip()).casefold()
            if not term:
                raise UsageError("deny line " + str(i) + ": empty word")
            entries.append(("word", re.compile(r"(?<![A-Za-z0-9])" + re.escape(term) + r"(?![A-Za-z0-9])"), i))
        elif t.startswith("re:"):
            try:
                entries.append(("regex", re.compile(t[3:].strip(), re.I), i))
            except re.error as exc:
                raise UsageError("deny line " + str(i) + ": bad regex (" + str(exc) + ")") from None
        else:
            entries.append(("plain", norm(t).casefold(), i))
    if not entries:
        raise Unmeasured("deny: no entries")
    return Deny(entries)


def readme_table_lines(lines):
    """README の「入口の読ませ方」の表の行(K3 の当たりを外す)。"""
    exempt = set()
    inside = False
    for i, raw in enumerate(lines, 1):
        s = raw.strip()
        if "入口の読ませ方" in s:
            inside = True
            continue
        if inside and s.startswith("#"):
            inside = False
        if inside and s.startswith("|"):
            exempt.add(i)
    return exempt


# ---------------------------------------------------------------- K5

class K5Index:
    def __init__(self):
        self.docs = []        # (label, is_git, text, line_offsets)
        self.windows = {}     # hash -> [(doc index, offset)]
        self.total = 0

    def add(self, label, lines, is_git=False):
        parts = []
        starts = []
        pos = 0
        for i, raw in enumerate(lines, 1):
            s = "".join(norm(raw).casefold().split())
            if s:
                starts.append((pos, i))
                parts.append(s)
                pos += len(s)
        text = "".join(parts)
        self.total += len(text)
        if self.total > MAX_K5_CHARS:
            raise Unmeasured("corpus: tree too large")
        idx = len(self.docs)
        self.docs.append((label, is_git, text, [p for p, _ in starts], [n for _, n in starts]))
        for off in range(0, len(text) - K5_WINDOW + 1):
            self.windows.setdefault(hash(text[off:off + K5_WINDOW]), []).append((idx, off))

    def line_of(self, idx, off):
        _, _, _, poss, nums = self.docs[idx]
        k = bisect.bisect_right(poss, off) - 1
        return nums[max(k, 0)]

    def match(self, corpus_no, corpus_name, s):
        """corpus の 1 つの文字列 s を流し、(doc index, 始まり, 長さ, corpus 名) の組を返す。"""
        runs = {}
        n = len(s)
        i = 0
        while i <= n - K5_WINDOW:
            cands = self.windows.get(hash(s[i:i + K5_WINDOW]))
            if cands:
                w = s[i:i + K5_WINDOW]
                for idx, off in cands:
                    if self.docs[idx][2][off:off + K5_WINDOW] != w:
                        continue
                    diag = (idx, off - i)
                    run = runs.get(diag)
                    if run and run[1] == i - 1:
                        runs[diag] = (run[0], i)
                    else:
                        if run:
                            yield (idx, run[0] + diag[1], run[1] - run[0] + K5_WINDOW, corpus_no, corpus_name)
                        runs[diag] = (i, i)
            i += 1
        for (idx, d), (a, b) in runs.items():
            yield (idx, a + d, b - a + K5_WINDOW, corpus_no, corpus_name)


def k5_counts(seg):
    """30 字以上の同じ並びを、1 件に数えるか。(a) ASCII でない字を 12 字以上 含む物、(b) 160 字以上の物。"""
    if len(seg) >= K5_LONG_ANY:
        return True
    return sum(1 for c in seg if ord(c) > 127) >= K5_NONASCII_MIN


CORPUS_EXT = {
    ".md", ".txt", ".py", ".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx", ".json", ".jsonl", ".toml", ".yml", ".yaml",
    ".sh", ".bash", ".cmd", ".html", ".css", ".diff", ".ini", ".cfg", ".rst",
}


def load_corpus(listfile):
    """corpus の一覧から (番号, 表示名, 文字列) の組を返す。読めない物は problems に積む。"""
    base = Path(listfile).resolve().parent
    entries = []
    for raw in read_text_lines(listfile, "corpus"):
        t = raw.strip()
        if not t or t.startswith("#"):
            continue
        p = Path(os.path.expanduser(t))
        entries.append((t, p if p.is_absolute() else base / p))
    if not entries:
        raise Unmeasured("corpus: no entries")
    docs = []
    problems = []
    for no, (t, p) in enumerate(entries, 1):
        name = "corpus[" + str(no) + "]"
        if p.is_symlink():
            problems.append((name, "symlink"))
            continue
        if p.is_dir():
            for dirpath, dirnames, filenames in os.walk(p, followlinks=False,
                                                         onerror=lambda e: problems.append((name, "unreadable_dir"))):
                dirnames[:] = sorted(d for d in dirnames if d not in (".git", "node_modules", "__pycache__")
                                     and not os.path.islink(os.path.join(dirpath, d)))
                for fn in sorted(filenames):
                    fp = Path(dirpath) / fn
                    if fp.suffix.lower() not in CORPUS_EXT or fp.is_symlink():
                        continue
                    _read_corpus_file(fp, name + ":" + fn, docs, problems)
        elif p.is_file():
            _read_corpus_file(p, name + ":" + p.name, docs, problems)
        else:
            problems.append((name, "not_found"))
    return docs, problems


def _read_corpus_file(fp, label, docs, problems):
    try:
        with open(fp, "rb") as f:
            data = f.read(MAX_FILE_BYTES + 1)
    except OSError as exc:
        problems.append((label, type(exc).__name__))
        return
    if len(data) > MAX_FILE_BYTES:
        problems.append((label, "too_large"))
        return
    if b"\0" in data:
        return
    docs.append((label, data.decode("utf-8", errors="replace")))


# ---------------------------------------------------------------- 走査の本体

def split_lines(text):
    return text.replace("\r\n", "\n").replace("\r", "\n").split("\n")


def decode(data):
    if b"\0" in data:
        runs = re.findall(rb"[\x20-\x7e]{8,}", data)
        return "\n".join(r.decode("ascii") for r in runs), True
    try:
        return data.decode("utf-8").lstrip("﻿"), False
    except UnicodeDecodeError:
        return data.decode("latin-1"), False


class Scanner:
    def __init__(self, allow, deny=None, k5=None):
        self.allow = allow
        self.deny = deny
        self.k5 = k5
        self.notice_allow = allow.extended(allow.scoped) if allow.scoped else None

    def scan_text(self, label, text, relpath, git=False, allow_noreply=False, k4_exempt=None, notice_scope=None):
        """1 つの文書(file の中身・commit の文 など)に K1 K2 K4(と K3)を当てる。"""
        out = []
        lines = split_lines(text)
        is_json = relpath.endswith((".json", ".jsonl"))
        if k4_exempt is None:
            k4_exempt = relpath in K4_EXEMPT
        if notice_scope is None:
            notice_scope = relpath in NOTICE_SCOPE
        allow = self.notice_allow if (notice_scope and self.notice_allow is not None) else self.allow
        table = readme_table_lines(lines) if relpath == "README.md" else set()
        declared = scoped_declaration_lines(lines) if relpath == ALLOWLIST_REL else set()
        for no, raw in enumerate(lines, 1):
            line = norm(raw)
            if not line.strip():
                continue
            spans = fingerprint_spans(line) if is_json else []
            found = [("K1", h) for h in k1_hits(line, spans)]
            # 許可表の [notice-readme] の節の行は、その URL を書く場所なので、節の URL を許す。
            line_allow = self.notice_allow if (no in declared and self.notice_allow is not None) else allow
            found += [("K2", h) for h in k2_hits(line, line_allow, relpath, allow_noreply)]
            if not k4_exempt:
                keep = k4_value_span(relpath, line)
                found += [("K4", h) for h in k4_hits(line)
                          if keep is None or not (keep[0] <= h[1] and h[2] <= keep[1])]
            if self.deny is not None and no not in table:
                found += [("K3", h) for h in self.deny.hits(line)]
            for k, h in dedupe(found):
                shown = h[3] if len(h) > 3 else line[h[1]:h[2]]
                out.append(_finding(k, label, no, h[0], shown, git))
        if self.k5 is not None:
            self.k5.add(label, lines, is_git=git)
        return out

    def name_hits(self, name):
        """file の名前・ref の名前にも、同じ検査を当てる。(K, 当たりの組, 正規化した名前) の並びを返す。"""
        line = norm(name)
        found = [("K1", h) for h in k1_hits(line, [], names=True)]
        found += [("K2", h) for h in k2_hits(line, self.allow, "name", False)]
        found += [("K4", h) for h in k4_hits(line)]
        if self.deny is not None:
            found += [("K3", h) for h in self.deny.hits(line)]
        return line, found


GENERIC_FORMS = ("high_entropy", "long_hex")


def dedupe(found):
    """同じ K の当たりを整理する。特定の形があれば、同じ所の一般の形(乱雑さ・長い hex)は捨てる。
    別の当たりの範囲に入っている当たりも捨てる(広い方・先に定義した方を残す)。"""
    def span(h):
        return h[1], h[2]

    specific = [(k, h) for k, h in found if h[0] not in GENERIC_FORMS and h[2] > h[1]]
    pool = []
    for k, h in found:
        if h[0] in GENERIC_FORMS and any(k == k2 and span(h)[0] < span(h2)[1] and span(h2)[0] < span(h)[1]
                                         for k2, h2 in specific):
            continue
        pool.append((k, h))
    keep = []
    for i, (k, h) in enumerate(pool):
        a, b = span(h)
        inside = False
        if b > a:
            for j, (k2, h2) in enumerate(pool):
                a2, b2 = span(h2)
                if i == j or k2 != k or b2 <= a2:
                    continue
                if a2 <= a and b <= b2 and ((a2, b2) != (a, b) or j < i):
                    inside = True
                    break
        if not inside:
            keep.append((k, h))
    return keep


def _finding(k, label, no, form, shown, git):
    if git:
        return Finding("K9", label, no, k + ":" + form, mask(shown))
    return Finding(k, label, no, form, mask(shown))


def name_findings(scanner, rel):
    line, found = scanner.name_hits(rel)
    out = []
    for k, h in dedupe(found):
        shown = h[3] if len(h) > 3 else line[h[1]:h[2]]
        out.append(Finding(k, rel, 0, "name:" + h[0], mask(shown)))
    return out


def walk_tree(root):
    files = []
    problems = []

    def onerror(exc):
        problems.append(("(directory)", type(exc).__name__))

    for dirpath, dirnames, filenames in os.walk(root, topdown=True, onerror=onerror, followlinks=False):
        keep = []
        for d in sorted(dirnames):
            if d == ".git":
                continue
            full = os.path.join(dirpath, d)
            if os.path.islink(full):
                problems.append((rel_of(root, full), "symlink"))
                continue
            keep.append(d)
        dirnames[:] = keep
        for fn in sorted(filenames):
            full = os.path.join(dirpath, fn)
            rel = rel_of(root, full)
            if os.path.islink(full):
                problems.append((rel, "symlink"))
            elif not os.path.isfile(full):
                problems.append((rel, "not_regular"))
            else:
                files.append((rel, full))
    return files, problems


def rel_of(root, full):
    return os.path.relpath(full, root).replace(os.sep, "/")


def read_file(full):
    with open(full, "rb") as f:
        data = f.read(MAX_FILE_BYTES + 1)
    if len(data) > MAX_FILE_BYTES:
        raise OSError("too_large")
    return data


# ---------------------------------------------------------------- git (K9)

def _git(root, args, input_bytes=None):
    env = dict(os.environ)
    env.update({"GIT_TERMINAL_PROMPT": "0", "GIT_OPTIONAL_LOCKS": "0", "GIT_PAGER": "cat", "LC_ALL": "C"})
    try:
        r = subprocess.run(
            ["git", "--no-pager", "-c", "core.fsmonitor=false", "-C", str(root)] + args,
            input=input_bytes, capture_output=True, env=env, timeout=300, check=False,
        )
    except (OSError, subprocess.TimeoutExpired) as exc:
        raise Unmeasured("git: " + type(exc).__name__) from None
    if r.returncode != 0:
        raise Unmeasured("git: " + args[0] + " failed")
    return r.stdout


def _git_objects(root, shas):
    """cat-file --batch の出力を (sha, 型, 中身) の並びにして返す。"""
    if not shas:
        return []
    data = _git(root, ["cat-file", "--batch"], ("\n".join(shas) + "\n").encode("ascii"))
    if len(data) > MAX_GIT_BYTES:
        raise Unmeasured("git: objects too large")
    out = []
    pos = 0
    for sha in shas:
        nl = data.find(b"\n", pos)
        head = data[pos:nl].split() if nl >= 0 else []
        if len(head) < 3 or head[1] == b"missing":
            raise Unmeasured("git: unreadable object")
        size = int(head[2])
        out.append((sha, head[1].decode("ascii"), data[nl + 1:nl + 1 + size]))
        pos = nl + 1 + size + 1
    return out


def scan_git(root, scanner, info):
    """全 commit の全 blob・名前・commit の文・作者と committer・ref の名前を調べる。"""
    out = []
    _git(root, ["rev-parse", "--git-dir"])
    commits = _git(root, ["rev-list", "--all"]).decode("ascii", "replace").split()
    info["commits"] = len(commits)
    if len(commits) != 1:
        out.append(Finding("K9", "git", 0, "commit_count_not_1", str(len(commits))))
    refs = _git(root, ["for-each-ref", "--format=%(refname)"]).decode("utf-8", "replace").splitlines()
    for ref in refs:
        out += _git_name_findings(scanner, "git-ref", ref)

    listing = _git(root, ["rev-list", "--all", "--objects"]).decode("utf-8", "replace").splitlines()
    shas = []
    paths = {}
    for ln in listing:
        sha, _, name = ln.partition(" ")
        if re.fullmatch(r"[0-9a-f]{40,64}", sha):
            shas.append(sha)
            if name:
                paths.setdefault(sha, set()).add(name)
    if len(commits) <= GIT_PER_COMMIT_LIMIT:
        for c in commits:
            for ent in _git(root, ["ls-tree", "-r", "-z", c]).split(b"\0"):
                meta, _, p = ent.partition(b"\t")
                fields = meta.split()
                if len(fields) >= 3 and fields[1] == b"blob":
                    paths.setdefault(fields[2].decode("ascii"), set()).add(p.decode("utf-8", "replace"))

    named = set()
    for sha, typ, body in _git_objects(root, shas):
        short = sha[:8]
        if typ == "blob":
            plist = sorted(paths.get(sha, set())) or ["(no-name)"]
            flagged = False
            for p in plist:
                if p not in named:
                    named.add(p)
                    found = _git_name_findings(scanner, "git-path", p)
                    flagged = flagged or bool(found)
                    out += found
            text, _binary = decode(body)
            where = "(name-flagged)" if flagged else plist[0]
            out += scanner.scan_text("git-blob:" + short + ":" + where, text, plist[0], git=True,
                                     k4_exempt=all(p in K4_EXEMPT for p in plist),
                                     notice_scope=all(p in NOTICE_SCOPE for p in plist))
        elif typ == "commit":
            out += _scan_commit(scanner, short, body)
        elif typ == "tag":
            text, _ = decode(body)
            out += scanner.scan_text("git-tag:" + short, text, "tag-message", git=True, allow_noreply=True)
    return out


def _git_name_findings(scanner, kind, name):
    line, found = scanner.name_hits(name)
    out = []
    for k, h in dedupe(found):
        shown = h[3] if len(h) > 3 else line[h[1]:h[2]]
        out.append(Finding("K9", kind + ":" + mask_in(line, h[1], h[2]) if len(h) <= 3 else kind + ":" + mask(shown),
                           0, k + ":" + h[0], mask(shown)))
    return out


def _scan_commit(scanner, short, body):
    out = []
    text, _ = decode(body)
    head, _, message = text.partition("\n\n")
    for ln in head.splitlines():
        key, _, rest = ln.partition(" ")
        if key in ("author", "committer"):
            m = re.match(r"(.*?)\s*<([^>]*)>", rest)
            who, mail = (m.group(1), m.group(2)) if m else (rest, "")
            out += scanner.scan_text("git-commit:" + short + ":" + key, who, "identity", git=True, k4_exempt=False)
            if mail and mail.rsplit("@", 1)[-1].lower() not in NOREPLY_DOMAINS:
                out.append(Finding("K9", "git-commit:" + short + ":" + key, 1, "identity_email_not_noreply", mask(mail)))
    out += scanner.scan_text("git-commit:" + short + ":message", message, "commit-message", git=True,
                             allow_noreply=True, k4_exempt=False)
    return out


# ---------------------------------------------------------------- 実行

def run_scan(root, deny_path=None, corpus_path=None, use_git=False, allow_path=None):
    result = {"findings": [], "unreadable": [], "unmeasured": [], "files": 0,
              "commits": None, "enabled": ["K1", "K2", "K4"]}
    allow = load_allowlist(allow_path)
    deny = None
    if deny_path:
        try:
            deny = load_deny(deny_path)
            result["enabled"].append("K3")
        except Unmeasured as exc:
            result["unmeasured"].append(("K3", str(exc)))
    k5 = None
    corpus_docs = []
    if corpus_path:
        try:
            corpus_docs, problems = load_corpus(corpus_path)
            result["unreadable"] += list(problems)
            if not corpus_docs:
                raise Unmeasured("corpus: nothing readable")
            k5 = K5Index()
            result["enabled"].append("K5")
        except Unmeasured as exc:
            result["unmeasured"].append(("K5", str(exc)))
    scanner = Scanner(allow, deny, k5)

    files, problems = walk_tree(root)
    result["unreadable"] += problems
    result["files"] = len(files)
    findings = result["findings"]
    for rel, full in files:
        try:
            data = read_file(full)
        except OSError as exc:
            result["unreadable"].append((rel, "too_large" if str(exc) == "too_large" else type(exc).__name__))
            continue
        text, _binary = decode(data)
        findings += name_findings(scanner, rel)
        findings += scanner.scan_text(rel, text, rel)

    if use_git:
        result["enabled"].append("K9")
        info = {}
        try:
            findings += scan_git(root, scanner, info)
        except Unmeasured as exc:
            result["unmeasured"].append(("K9", str(exc)))
        result["commits"] = info.get("commits")

    if k5 is not None:
        try:
            for no, (label, s) in enumerate(corpus_docs, 1):
                norm_s = "".join(norm(s).casefold().split())
                for idx, off, length, _cno, _cname in k5.match(no, label, norm_s):
                    dlabel, is_git, text, _p, _n = k5.docs[idx]
                    seg = text[off:off + length]
                    if len(set(seg)) < K5_MIN_DISTINCT:
                        continue  # 区切り線のような、同じ字の繰り返しだけの並びは文ではない
                    if not k5_counts(seg):
                        continue  # ASCII だけの短い並び(コードと正規表現の決まり文句)は数えない
                    form = "corpus_match@" + label.split(":", 1)[0] + "(" + str(length) + ")"
                    findings.append(Finding("K9" if is_git else "K5", dlabel, k5.line_of(idx, off),
                                            ("K5:" + form) if is_git else form, mask(text[off:off + length])))
        except Unmeasured as exc:
            result["unmeasured"].append(("K5", str(exc)))
    if result["files"] == 0:
        result["unmeasured"].append(("tree", "no files to scan"))
    findings.sort(key=lambda f: (f.path, f.line, f.k, f.form, f.hit))
    return result


def counts_of(result):
    counts = {}
    for k in ("K1", "K2", "K3", "K4", "K5", "K9"):
        if k in result["enabled"]:
            counts[k] = sum(1 for f in result["findings"] if f.k == k)
        else:
            counts[k] = None
    return counts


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
    parts = [k + "=" + ("-" if v is None else str(v)) for k, v in counts_of(result).items()]
    parts.append("files=" + str(result["files"]))
    if result["commits"] is not None:
        parts.append("commits=" + str(result["commits"]))
    if result["unreadable"]:
        parts.append("unreadable=" + str(len(result["unreadable"])))
    if result["unmeasured"]:
        parts.append("unmeasured=" + str(len(result["unmeasured"])))
    print(" ".join(parts), file=out)


def render_json(result, out):
    payload = {
        "tool": "scan-public",
        "files": result["files"],
        "findings": [f._asdict() for f in result["findings"]],
        "counts": counts_of(result),
        "commits": result["commits"],
        "unreadable": [{"path": a, "reason": b} for a, b in result["unreadable"]],
        "unmeasured": [{"what": a, "reason": b} for a, b in result["unmeasured"]],
        "exit": exit_code(result),
    }
    print(json.dumps(payload, ensure_ascii=False, sort_keys=True), file=out)


def build_parser():
    p = argparse.ArgumentParser(prog="scan-public.py", allow_abbrev=False,
                                description="K1 K2 K4 を木の全ファイルに当てる(読むだけ)。")
    p.add_argument("--root", default=".", metavar="DIR", help="走査する木(既定 = 今の dir)")
    p.add_argument("--json", action="store_true", help="機械が読む形で出す")
    p.add_argument("--deny", metavar="FILE", help="K3: 社内の語の一覧(無印=部分一致 / w:=語 / re:=正規表現)")
    p.add_argument("--corpus", metavar="FILE", help="K5: 照らす相手の path の一覧(30 字以上で日本語の文を含む同じ並びと、160 字以上の同じ並びを当たりにする)")
    p.add_argument("--git", action="store_true", help="K9: git の全 blob・名前・commit の文・作者と committer・ref の名前")
    return p


def main(argv=None, out=None, err=None):
    out = out or sys.stdout
    err = err or sys.stderr
    args = build_parser().parse_args(argv)
    root = Path(args.root)
    if not root.is_dir():
        print("usage: --root is not a directory", file=err)
        return EXIT_USAGE
    try:
        result = run_scan(root, args.deny, args.corpus, args.git)
    except UsageError as exc:
        print("usage: " + str(exc), file=err)
        return EXIT_USAGE
    except Unmeasured as exc:
        print("unmeasured\t" + str(exc), file=err)
        return EXIT_UNREADABLE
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
