"""Reference implementation for the editorial preflight / rendered-href proposal (bd pibot-0xpf.9).

STATUS: NOT APPLIED. Activation is blocked on the private-workflow owner. This is not the
private runtime code (full_check.py, link_check.py, post_render_check.py); it was written
from the curated findings only and is exercised by synthetic fixtures in test_ref.py.
Nothing here fetches, edits or publishes.
"""
import json
import re
import subprocess
import sys

# ---- 1. wrapper: child failure or missing checker blocks submit -------------
EXIT_OK, EXIT_FAIL, EXIT_ERROR = 0, 1, 2


def run_child(argv, expect_json=False):
    """Return (status, detail). status in {"ok","fail","error"}."""
    try:
        r = subprocess.run(argv, capture_output=True, text=True, timeout=300)
    except (FileNotFoundError, PermissionError) as e:
        return "error", f"checker missing: {argv[0]}: {e}"
    except subprocess.TimeoutExpired:
        return "error", f"checker timed out: {argv[0]}"
    if expect_json:
        try:
            ok = json.loads(r.stdout).get("ok")
        except (ValueError, AttributeError):
            return "error", f"{argv[0]}: unparseable JSON (exit {r.returncode})"
        if ok is not True or r.returncode != 0:
            return ("fail" if r.returncode in (0, 1) else "error"), f"{argv[0]}: ok={ok!r} exit={r.returncode}"
        return "ok", ""
    if r.returncode == 0:
        return "ok", ""
    return ("fail" if r.returncode == 1 else "error"), f"{argv[0]} exited {r.returncode}"


def full_check(children):
    worst = EXIT_OK
    for argv, expect_json in children:
        status, detail = run_child(argv, expect_json)
        if status != "ok":
            print(f"BLOCK: {detail}", file=sys.stderr)
            worst = max(worst, EXIT_ERROR if status == "error" else EXIT_FAIL)
    return worst  # caller: sys.exit(full_check(...)); submit only on 0


# ---- 2. link_check --json exit contract --------------------------------------
def link_check_exit(report):
    return EXIT_OK if report.get("ok") is True else EXIT_FAIL


# ---- 3. rendered label -> href validation, bound to the related section -------
CANON_TITLE = "Смотрите также"
# Plain section names that end the related section even without formatting. Formatted
# (bold/italic/underscore) or `#` headings of any name also end it; see heading_title().
KNOWN_SECTIONS = ("Источники", "Источник", "Ссылки", "Литература", "Sources", "References")

_WRAP = r"(?:\*\*|__|\*|_)"
_HEADING_LINE = re.compile(
    rf"^[ \t]*(?:#{{1,6}}[ \t]+)?({_WRAP})?[ \t]*([^\[\]()*_#\n]+?)[ \t]*:?[ \t]*\1?[ \t]*:?[ \t]*$"
)
_RULE_LINE = re.compile(r"^[ \t]*(?:[-*_—–][ \t]*){3,}$")
MD_LINK = re.compile(r"\[([^\]]+)\]\((\S+?)\)")
LINK_TYPES = ("text_link", "TextUrl", "MessageEntityTextUrl")


def heading_title(line):
    """Return the heading title if `line` is a section heading, else None.

    A heading is a whole line with no link: a `#` heading, a whole-line emphasised title
    (**x**, __x__, *x*, _x_), or a plain line equal to CANON_TITLE or a KNOWN_SECTIONS name.
    A bold *linked* label such as `**[Label](url)**` contains a link and is never a heading.
    """
    m = _HEADING_LINE.match(line)
    if not m:
        return None
    title = m.group(2).strip()
    is_hash = line.lstrip().startswith("#")
    wrapped = bool(m.group(1))
    if is_hash or wrapped or title in KNOWN_SECTIONS or title == CANON_TITLE:
        return title
    return None


def _strip_md(label):
    return re.sub(r"\*\*|__|(?<!\w)[*_]|[*_](?!\w)", "", label).strip()


def expected_section(draft):
    """Parse the draft. Returns None if no canonical heading, else
    (links, end_marker) where links is [(label, href), ...] in order and end_marker is
    ("heading", title) | ("rule", None) | ("eof", None)."""
    lines = draft.split("\n")
    start = next((i for i, l in enumerate(lines) if heading_title(l) == CANON_TITLE), None)
    if start is None:
        return None
    end_marker = ("eof", None)
    body = []
    for line in lines[start + 1:]:
        title = heading_title(line)
        if title is not None:
            end_marker = ("heading", title)
            break
        if _RULE_LINE.match(line):
            end_marker = ("rule", None)
            break
        body.append(line)
    links = [(_strip_md(label), href) for label, href in MD_LINK.findall("\n".join(body))]
    return links, end_marker


def _u16(s):
    return len(s.encode("utf-16-le")) // 2


def _line_spans(text):
    """Yield (line, start_u16, end_u16) for each line of the rendered text."""
    pos = 0
    for line in text.split("\n"):
        n = _u16(line)
        yield line, pos, pos + n
        pos += n + 1


def rendered_section(text, end_marker):
    """Return (start_u16, end_u16) of the rendered related-links body, or a failure string."""
    def is_canon(line):
        return line.strip().rstrip(":").strip() == CANON_TITLE

    spans = list(_line_spans(text))
    starts = [i for i, (line, _, _) in enumerate(spans) if is_canon(line)]
    if not starts:
        return "missing_rendered_section: no rendered 'Смотрите также' heading line"
    if len(starts) > 1:
        return "ambiguous_rendered_section: 'Смотрите также' heading line appears more than once"
    i0 = starts[0]
    body_start = spans[i0][2] + 1 if i0 + 1 < len(spans) else spans[i0][2]
    kind, title = end_marker
    if kind == "eof":
        return body_start, _u16(text)
    for line, s, _ in spans[i0 + 1:]:
        if kind == "heading" and line.strip().rstrip(":").strip() == title:
            return body_start, s
        if kind == "rule" and _RULE_LINE.match(line):
            return body_start, s
    return f"missing_rendered_section_end: draft section ends at {title or 'a rule'!r} but rendered text has no such line"


def _valid_entity(text_u16, e):
    off, length = e.get("offset"), e.get("length")
    if not isinstance(off, int) or not isinstance(length, int) or isinstance(off, bool) or isinstance(length, bool):
        return False
    if off < 0 or length <= 0 or off + length > len(text_u16) // 2:
        return False
    # a span boundary must not split a surrogate pair
    for b in (off, off + length):
        if 0 < b < len(text_u16) // 2:
            unit = int.from_bytes(text_u16[b * 2:b * 2 + 2], "little")
            if 0xDC00 <= unit <= 0xDFFF:
                return False
    return isinstance(e.get("url"), str)


def _find_u16(text, needle, start_u16, end_u16):
    """All UTF-16 offsets where `needle` occurs fully inside [start_u16, end_u16)."""
    out, n = [], _u16(needle)
    i = text.find(needle)
    while i != -1:
        off = _u16(text[:i])
        if off >= start_u16 and off + n <= end_u16:
            out.append(off)
        i = text.find(needle, i + 1)
    return out


def check(draft, text, entities):
    """Validate that each canonical related link renders as a text link on that exact label
    span, inside the rendered related section, pointing at that exact href. Returns failures."""
    parsed = expected_section(draft)
    if parsed is None:
        return ["missing_canon: no 'Смотрите также' heading in draft"]
    exp, end_marker = parsed
    fails = []
    if not exp:
        fails.append("missing_canon: canonical section has no links")

    text_u16 = text.encode("utf-16-le")
    links = [e for e in entities if e.get("type") in LINK_TYPES]
    bad = [e for e in links if not _valid_entity(text_u16, e)]
    if bad:  # fail closed: a link we cannot place could be anywhere, including the section
        fails.extend(f"invalid_entity: {e!r}" for e in bad)
        return fails
    sec = rendered_section(text, end_marker)
    if isinstance(sec, str):
        return fails + [sec]
    s0, s1 = sec

    in_sec, used = [], set()
    for idx, e in enumerate(links):
        a, b = e["offset"], e["offset"] + e["length"]
        if a < s1 and b > s0 and not (a >= s0 and b <= s1):
            fails.append(f"straddling_link: entity at {a}..{b} crosses the related-section boundary")
            used.add(idx)
        elif a >= s0 and b <= s1:
            in_sec.append(idx)

    exp_hrefs = {h for _, h in exp}
    cursor = s0
    for label, href in exp:
        n = _u16(label)
        cands = []
        for off in _find_u16(text, label, cursor, s1):
            cover = [i for i in in_sec if i not in used and links[i]["offset"] < off + n and links[i]["offset"] + links[i]["length"] > off]
            if cover:
                cands.append((off, cover))
                break
        if not cands:
            fails.append(f"missing: {label!r} has no rendered link in the related section")
            continue
        off, cover = cands[0]
        used.update(cover)
        cursor = off + n
        cover.sort(key=lambda i: links[i]["offset"])
        # the covering spans must tile exactly [off, off+n): no gaps, no overhang
        pos, tiled = off, True
        for i in cover:
            if links[i]["offset"] != pos:
                tiled = False
                break
            pos += links[i]["length"]
        if not tiled or pos != off + n:
            fails.append(f"span_mismatch: {label!r} link spans do not cover exactly the label")
            continue
        urls = sorted({links[i]["url"] for i in cover})
        if urls != [href]:
            kind = "misassigned" if any(u in exp_hrefs and u != href for u in urls) else "wrong_href"
            fails.append(f"{kind}: {label!r} -> {urls} expected {href}")
    for i in in_sec:
        if i not in used:
            fails.append(f"unexpected_link: extra rendered link in related section -> {links[i]['url']}")
    return fails
