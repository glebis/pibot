# Editorial preflight and rendered-href validation — proposal (bd pibot-0xpf.9)

> **STATUS: NOT APPLIED. Activation blocked on the private-workflow owner.**
> The scripts this targets (`full_check.py`, `link_check.py`, `post_render_check.py`) are
> private runtime-only admin scripts outside Git and outside this worktree. They were not
> read, copied, imported or edited here. This document is built only from the curated
> findings in the 15 Dec 2026 handoff brief. Nothing was fetched or edited live, and no
> claim is made about current channel state (the owner's later repair is acknowledged).

## Why there is no host patch

Committed pibot code was checked for a host abstraction that owns these gates:

- `src/core/publication-preflight.ts` (pibot-0xpf.13) is the native-video upload
  permission/lifecycle boundary. It does not run editorial checkers or read rendered entities.
- `src/core/draft-review.ts` (pibot-47lc) is the readable-review + approval lifecycle. It
  does not validate links or entity offsets.
- Nothing tracked calls `full_check`/`link_check`/`post_render_check` or parses Telegram
  `text_link` / `TextUrl` entities.

The brief forbids adding a parallel generic publisher just to have an implementation, so the
fix is specified here for the script owner to apply.

## Findings (from the brief; sources 7 Dec msg 585970, 9 Dec msg 586456)

1. `full_check.py` calls the dedup and link_check children with `subprocess.run` and ignores
   failed return codes. With both children mocked to return 1, the wrapper still exits 0.
2. `link_check.py --json` can print `ok: false` and exit 0.
3. `post_render_check.check(mid, draft, fetch)`:
   - the canonical-section regex only matches an unformatted `Смотрите также` heading, so
     `**Смотрите также**` yields `[]` even when the rendered `TextUrl` points to WRONG while
     the markdown link is EXPECTED;
   - `missing_canon` is computed but never appended to `fails`;
   - entity offsets are compared as Python string indices, but Telegram counts UTF-16 code
     units, so any non-BMP character (emoji, 𝔸) before a link shifts every later span;
   - "a TextUrl exists" is treated as proof, but only label→href equality proves the destination.

## Required contract

| Component | Contract |
|---|---|
| child run | `ok` only when exit is 0 **and** (for `--json`) `ok is True`. Exit 1 / `ok:false` is a check failure. Missing file, permission error, timeout, unparseable JSON or any other exit code is a checker error. |
| `full_check.py` | runs every child, reports every block on stderr, exits `0` pass, `1` a check failed, `2` a checker is missing or broken. The submit step runs **only** on `0`. |
| `link_check.py --json` | exit `0` iff `ok: true`, `1` if `ok: false`, `2` on its own crash. The JSON body and the exit code must never disagree. |
| `post_render_check.check` | extracts the canonical section for plain, `**bold**`, `__bold__`, `*italic*` headings with or without a colon; slices rendered text by UTF-16 offsets; for every expected `[label](href)` requires a rendered link on that exact label with that exact href. Reports `missing_canon`, `missing`, `wrong_href` and `misassigned` (the label carries another expected href) as failures. |

## Reference implementation (proposed patch)

Drop-in logic for the script owner. It was checked against the synthetic fixtures below in a
scratch directory outside the repo (`all reference fixtures pass`). The integration into the
real scripts (argument parsing, the `fetch` call, child paths) is left to the owner.

```python
import json, re, subprocess, sys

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

# ---- 3. rendered label -> href validation ------------------------------------
CANON = re.compile(r"^[ \t]*(?:\*\*|__|\*|_)?[ \t]*Смотрите также[ \t]*:?[ \t]*(?:\*\*|__|\*|_)?[ \t]*:?[ \t]*$", re.M)
MD_LINK = re.compile(r"\[([^\]]+)\]\((\S+?)\)")

def expected_links(draft):
    m = CANON.search(draft)
    if not m:
        return None
    section = draft[m.end():]
    nxt = re.search(r"^\s*(?:#{1,6}\s|\*\*[^*\n]+\*\*\s*:?\s*$)", section, re.M)
    if nxt:
        section = section[:nxt.start()]
    return [(label.strip(), href) for label, href in MD_LINK.findall(section)]

def utf16_slice(text, offset, length):
    b = text.encode("utf-16-le")
    return b[offset * 2:(offset + length) * 2].decode("utf-16-le")

def rendered_links(text, entities):
    out = []
    for e in entities:
        if e.get("type") in ("text_link", "TextUrl", "MessageEntityTextUrl"):
            out.append((utf16_slice(text, e["offset"], e["length"]).strip(), e["url"]))
    return out

def check(draft, text, entities):
    fails = []
    exp = expected_links(draft)
    if exp is None:
        return ["missing_canon: no 'Смотрите также' heading in draft"]
    if not exp:
        fails.append("missing_canon: canonical section has no links")
    got = rendered_links(text, entities)
    by_label = {}
    for label, url in got:
        by_label.setdefault(label, []).append(url)
    exp_hrefs = {h for _, h in exp}
    for label, href in exp:
        urls = by_label.get(label)
        if not urls:
            fails.append(f"missing: {label!r} has no rendered link")
        elif href not in urls:
            kind = "misassigned" if any(u in exp_hrefs for u in urls) else "wrong_href"
            fails.append(f"{kind}: {label!r} -> {urls} expected {href}")
    return fails
```

## Synthetic acceptance fixtures

All URLs are `example.org` placeholders. Each assertion is one acceptance criterion from the brief.

```python
import os, stat, sys, tempfile
sys.path.insert(0, os.path.dirname(__file__))
import ref

def child(dirpath, name, body):
    p = os.path.join(dirpath, name); open(p, "w").write("#!/bin/sh\n" + body + "\n")
    os.chmod(p, 0o755); return p

d = tempfile.mkdtemp()
ok = child(d, "ok", "exit 0"); bad = child(d, "bad", "exit 1")
jbad = child(d, "jbad", "echo '{\"ok\": false}'; exit 0"); jok = child(d, "jok", "echo '{\"ok\": true}'; exit 0")
assert ref.full_check([([bad], False), ([bad], False)]) == 1, "both children fail -> blocked"
assert ref.full_check([([ok], False), ([os.path.join(d, "nope")], False)]) == 2, "missing checker -> blocked"
assert ref.full_check([([jbad], True)]) == 1, "ok:false with exit 0 -> blocked"
assert ref.full_check([([ok], False), ([jok], True)]) == 0
assert ref.link_check_exit({"ok": False}) == 1 and ref.link_check_exit({"ok": True}) == 0

EXPECTED, WRONG, OTHER = "https://example.org/expected", "https://example.org/wrong", "https://example.org/other"
for heading in ("Смотрите также", "**Смотрите также**", "**Смотрите также:**", "__Смотрите также__"):
    draft = f"Текст 🧪 поста\n\n{heading}\n- [Первая 𝔸 статья]({EXPECTED})\n- [Вторая]({OTHER})\n"
    text = "Текст 🧪 поста\n\nСмотрите также\n- Первая 𝔸 статья\n- Вторая\n"
    def ent(label, url):
        i = text.index(label)  # python index; convert to UTF-16 as Telegram does
        off = len(text[:i].encode("utf-16-le")) // 2
        return {"type": "text_link", "offset": off, "length": len(label.encode("utf-16-le")) // 2, "url": url}
    good = [ent("Первая 𝔸 статья", EXPECTED), ent("Вторая", OTHER)]
    assert ref.check(draft, text, good) == [], (heading, ref.check(draft, text, good))
    wrong = [ent("Первая 𝔸 статья", WRONG), ent("Вторая", OTHER)]
    assert any(f.startswith("wrong_href") for f in ref.check(draft, text, wrong)), heading
    swapped = [ent("Первая 𝔸 статья", OTHER), ent("Вторая", EXPECTED)]
    assert sum(f.startswith("misassigned") for f in ref.check(draft, text, swapped)) == 2, heading
    missing = [ent("Вторая", OTHER)]
    assert any(f.startswith("missing:") for f in ref.check(draft, text, missing)), heading
    # Python-index offsets (the reported bug) misplace the span after a non-BMP char
    pyoff = [{"type": "text_link", "offset": text.index("Первая"), "length": len("Первая 𝔸 статья"), "url": EXPECTED}, ent("Вторая", OTHER)]
    assert ref.check(draft, text, pyoff) != [], heading
assert ref.check("no heading [a](https://x)", "a", [])[0].startswith("missing_canon")
print("all reference fixtures pass")
```

Coverage against the brief:

- both children return 1 → wrapper exits 1 (blocked); a missing checker → exits 2 (blocked);
  `--json` `ok:false` with exit 0 → blocked;
- plain, bold, bold-with-colon and `__` headings all find the canonical section;
- labels containing non-BMP text (`𝔸`, after a `🧪` in the body) compare by exact UTF-16 span;
- wrong href, missing link and swapped (misassigned) hrefs each fail; the valid fixture returns `[]`;
- Python-index offsets (the reported bug) are caught as a failure rather than passing silently;
- a draft without the canonical heading reports `missing_canon` instead of dropping it.

## Activation (not done; owner decision)

1. The private-workflow owner applies the patch to the three runtime scripts.
2. They run the fixtures above against the patched scripts (with mocked children and no live fetch).
3. They check the editorial instruction that invokes `full_check.py` gates submit on exit `0`.
4. Live verification on a real post is a separate, owner-authorized step. Passing source
   fixtures does not prove a production repair.
