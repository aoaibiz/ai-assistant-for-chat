"""公開の検査の道具(scan-public.py・check-kit.py)の自己試験。

使い方: python3 -B tools/self-test.py
  終了コード 0 = 全部 合格 / 1 = 不合格が在る

一時の置き場に小さな木と道具の写しを作り、道具を別の process で流して、許すべき物を許し、
落とすべき物を落とすかを見ます。キットの木には何も書きません。

照らす事:
  - 許可表の [notice-readme] の節の URL は NOTICE と README.md の中だけで許す。
    任意の URL は NOTICE でも README.md でも落とす。節の URL もほかのファイルでは落とす。
  - 許可表が無い・読めない・壊れている時は合格にせず、測れない(終了コード 3)。
  - 日付の例外は値まで: worker/wrangler.jsonc の compatibility_date の値・spec/platform-facts.md の表の最後の欄・
    CHANGELOG.md の版の見出しの日付だけ。同じファイルのほかの日付と、ほかのファイルの日付は落とす。
  - Markdown のリンクの形: 角かっこの直後の丸かっこは URL・相対 path・節の印だけ。
  - 壊した版(上の照らしを 1 つずつ外した道具)では、この試験のどれかが落ちる。

この file の中の URL と日付は、検査に当たらないよう、流す時に組み立てます。
"""
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

TOOLS = Path(__file__).resolve().parent
SCAN = "scan-public.py"
CHECK = "check-kit.py"
ALLOW = "allowlist.txt"


def _url(host):
    return "https" + ":/" + "/" + host


def _date(month_day):
    return "20" + "26-" + month_day


LISTED_HOST = "listed-publisher" + ".net"
ANY_URL = _url("unlisted-site" + ".net/page")
LISTED_URL = _url(LISTED_HOST)
OK_DATE = "20" + "30-01-12"


def make_tools(base, allow_text=None, patch=None):
    """道具の写しを base/tools に置く。allow_text は許可表の中身(None は今の許可表の頭に試験の節を付けた物)。
    patch は (file の名前, 置き換える前, 置き換えた後) の組の並び(壊した版を作る時)。"""
    tools = Path(base) / "tools"
    tools.mkdir(parents=True)
    for name in (SCAN, CHECK):
        shutil.copyfile(TOOLS / name, tools / name)
    if allow_text is None:
        lines = (TOOLS / ALLOW).read_text(encoding="utf-8").splitlines()
        cut = next((i for i, l in enumerate(lines) if l.strip().startswith("[")), len(lines))
        allow_text = "\n".join(lines[:cut] + ["[notice-readme]", LISTED_URL]) + "\n"
    if allow_text is not False:
        (tools / ALLOW).write_bytes(allow_text if isinstance(allow_text, bytes) else allow_text.encode("utf-8"))
    for name, old, new in patch or ():
        src = (tools / name).read_text(encoding="utf-8")
        if src.count(old) != 1:
            raise AssertionError("壊す所が 1 か所に決まりません: " + name)
        (tools / name).write_text(src.replace(old, new), encoding="utf-8", newline="\n")
    return tools


def make_tree(base, files):
    root = Path(base) / "tree"
    root.mkdir(parents=True)
    for rel, text in files.items():
        p = root / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(text.encode("utf-8"))
    return root


def run_tool(tools, name, root, *extra):
    env = {k: v for k, v in os.environ.items() if k.upper() in ("PATH", "SYSTEMROOT", "TEMP", "TMP", "TMPDIR", "HOME", "USERPROFILE")}
    env["PYTHONIOENCODING"] = "utf-8"
    r = subprocess.run([sys.executable, "-I", "-B", str(Path(tools) / name), "--root", str(root), *extra],
                       capture_output=True, env=env, timeout=120)
    return r.returncode, r.stdout.decode("utf-8", "replace")


# 1 つの場面 = (名前, 木の file, 道具, 期待する終了コード, 許可表)
SCAN_CASES = [
    ("NOTICE の任意の URL は不合格", {"NOTICE": "site " + ANY_URL + "\n"}, 10, None),
    ("README.md の任意の URL は不合格", {"README.md": "# a\n\n" + ANY_URL + "\n"}, 10, None),
    ("節の URL は NOTICE で合格", {"NOTICE": "site " + LISTED_URL + "\n"}, 0, None),
    ("節の URL は README.md で合格", {"README.md": "# a\n\n" + LISTED_URL + "\n"}, 0, None),
    ("節の URL もほかのファイルでは不合格", {"docs/a.md": "# a\n\n" + LISTED_URL + "\n"}, 10, None),
    ("許可表が無い時は測れない", {"NOTICE": "site " + LISTED_URL + "\n"}, 3, False),
    ("許可表が読めない(UTF-8 でない)時は測れない", {"NOTICE": "a\n"}, 3, b"\xff\xfe\x00["),
    ("許可表の知らない節は測れない", {"NOTICE": "a\n"}, 3, "[other]\n" + LISTED_URL + "\n"),
    ("許可表の節の行が URL でない時は測れない", {"NOTICE": "a\n"}, 3, "[notice-readme]\n" + LISTED_HOST + "\n"),
    ("許可表の節の行に @ が在る時は測れない", {"NOTICE": "a\n"}, 3, "[notice-readme]\n" + _url("a@" + LISTED_HOST) + "\n"),
    ("wrangler の compatibility_date の値は合格",
     {"worker/wrangler.jsonc": '{\n  "compatibility_date": "' + _date("01-02") + '",\n}\n'}, 0, None),
    ("wrangler のほかの日付は不合格",
     {"worker/wrangler.jsonc": '{\n  // ' + _date("01-02") + '\n  "compatibility_date": "' + _date("01-02") + '",\n}\n'}, 10, None),
    ("platform-facts の表の最後の欄の日付は合格",
     {"spec/platform-facts.md": "| 事実 | 出どころ | 確かめた日 |\n|---|---|---|\n| a | b | " + _date("01-03") + " |\n"}, 0, None),
    ("platform-facts のほかの欄の日付は不合格",
     {"spec/platform-facts.md": "| 事実 | 出どころ | 確かめた日 |\n|---|---|---|\n| " + _date("01-03") + " | b | c |\n"}, 10, None),
    ("CHANGELOG の版の見出しの日付は合格", {"CHANGELOG.md": "# 変更\n\n## 1.0.0 - " + _date("01-04") + "\n"}, 0, None),
    ("CHANGELOG の本文の日付は不合格",
     {"CHANGELOG.md": "# 変更\n\n## 1.0.0 - " + _date("01-04") + "\n\n- " + _date("01-05") + " に直した\n"}, 10, None),
    ("ほかのファイルの日付は不合格", {"docs/a.md": "# a\n\n" + _date("01-06") + "\n"}, 10, None),
    ("2030 年の日付はどこでも合格", {"docs/a.md": "# a\n\n" + OK_DATE + "\n"}, 0, None),
]

LINK_CASES = [
    ("相対 path・節の印・URL のリンクは合格",
     {"docs/a.md": "# a\n\n[b](b.md) [c](../c.md#x) [d](#d) [e](" + LISTED_URL + ")\n", "docs/b.md": "# b\n"}, 0),
    ("角かっこの直後の日本語の丸かっこは不合格", {"docs/a.md": "# a\n\n[設定](の手順)\n"}, 10),
    ("角かっこの直後の空の丸かっこは不合格", {"docs/a.md": "# a\n\n[設定]()\n"}, 10),
    ("インラインのコードの中は見ない", {"docs/a.md": "# a\n\n`[設定](の手順)`\n"}, 0),
    ("コードの塊の中は見ない", {"docs/a.md": "# a\n\n```\n[設定](の手順)\n```\n"}, 0),
]

# 壊した版: (名前, 道具の file, 置き換える前, 置き換えた後)
BROKEN = [
    ("NOTICE と README.md の URL を全部許す版", SCAN,
     "allow = self.notice_allow if (notice_scope and self.notice_allow is not None) else self.allow",
     "allow = _AllowAll() if notice_scope else self.allow"),
    ("節の URL をどのファイルでも許す版", SCAN,
     "allow = self.notice_allow if (notice_scope and self.notice_allow is not None) else self.allow",
     "allow = self.notice_allow if self.notice_allow is not None else self.allow"),
    ("許可表が無い時に空の表で進める版", SCAN,
     '    return Allowlist(read_text_lines(p, "allowlist"))',
     '    return Allowlist(read_text_lines(p, "allowlist") if p.exists() else [])'),
    ("知らない節を読み飛ばす版", SCAN,
     "                if e != SCOPED_SECTION or e in seen_sections:\n                    raise Unmeasured(\"allowlist: section \" + e)",
     "                if e != SCOPED_SECTION or e in seen_sections:\n                    section = None\n                    continue"),
    ("日付の例外をファイルごとに戻した版", SCAN,
     'K4_EXEMPT = ("LICENSE",)',
     'K4_EXEMPT = ("LICENSE", "worker/wrangler.jsonc", "spec/platform-facts.md", "CHANGELOG.md")'),
    ("リンクの形の検査を外した版", CHECK,
     "            check_link_forms(tree, rel, findings)",
     "            pass"),
]

_ALLOW_ALL = "\n\nclass _AllowAll:\n    def __getattr__(self, name):\n        return lambda *a, **k: True\n"


def mismatches(patch=None):
    """全部の場面を流し、期待と違った場面の名前の並びを返す。"""
    bad = []
    with tempfile.TemporaryDirectory(prefix="aafc-selftest-") as base:
        for i, (name, files, want, allow) in enumerate(SCAN_CASES):
            d = Path(base) / ("s%02d" % i)
            tools = make_tools(d, allow, patch)
            rc, _out = run_tool(tools, SCAN, make_tree(d, files))
            if rc != want:
                bad.append("%s(期待 %d・実際 %d)" % (name, want, rc))
        for i, (name, files, want) in enumerate(LINK_CASES):
            d = Path(base) / ("l%02d" % i)
            tools = make_tools(d, None, patch)
            rc, _out = run_tool(tools, CHECK, make_tree(d, files), "--self-check")
            if rc != want:
                bad.append("%s(期待 %d・実際 %d)" % (name, want, rc))
    return bad


class ToolSelfTest(unittest.TestCase):
    def test_today(self):
        """今の道具は、全部の場面で期待どおり。"""
        self.assertEqual(mismatches(), [])

    def test_broken_versions_fail(self):
        """壊した版は、どれも少なくとも 1 つの場面で期待と違う(この試験が赤になる)。"""
        for name, tool, old, new in BROKEN:
            with self.subTest(name):
                patch = [(tool, old, new)]
                if "_AllowAll()" in new:
                    patch.append((tool, "\n\ndef read_text_lines(", _ALLOW_ALL + "\n\ndef read_text_lines("))
                self.assertNotEqual(mismatches(patch), [], name)


if __name__ == "__main__":
    unittest.main(verbosity=2)
