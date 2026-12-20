"""Synthetic acceptance fixtures for the NOT APPLIED editorial-href proposal (bd pibot-0xpf.9).

Run:  python3 -I docs/proposals/editorial-href-check/test_ref.py [path/to/module.py]
With no argument it checks ref.py next to this file. Pass another module path (e.g. the
reference block extracted from an older proposal revision) to compare. No network, no live
fetch: all URLs are example.org placeholders and all children are local shell stubs.
Exits 0 only if every fixture passes; prints each failing fixture.
"""
import importlib.util
import os
import sys
import tempfile

sys.dont_write_bytecode = True

HERE = os.path.dirname(os.path.abspath(__file__))
path = sys.argv[1] if len(sys.argv) > 1 else os.path.join(HERE, "ref.py")
spec = importlib.util.spec_from_file_location("ref_under_test", path)
ref = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ref)

EXPECTED = "https://example.org/expected"
WRONG = "https://example.org/wrong"
OTHER = "https://example.org/other"
SOURCE = "https://example.org/source"
SIG = "https://t.me/example_channel"

results = []


def case(name, cond):
    results.append((name, bool(cond)))


def u16(s):
    return len(s.encode("utf-16-le")) // 2


def ent(text, label, url, nth=0):
    """text_link entity on the nth occurrence of label, with Telegram (UTF-16) offsets."""
    i = -1
    for _ in range(nth + 1):
        i = text.index(label, i + 1)
    return {"type": "text_link", "offset": u16(text[:i]), "length": u16(label), "url": url}


def check(*args):
    """ref.check, but a crash is recorded as a failed fixture (a crash is not a controlled verdict)."""
    try:
        return ref.check(*args)
    except Exception as e:  # noqa: BLE001
        results.append((f"check() raised {type(e).__name__}: {e}", False))
        return [f"crash: {e}"]


def kinds(fails):
    return {f.split(":", 1)[0] for f in fails}


# ---- wrapper and JSON exit contract -------------------------------------------
def child(d, name, body):
    p = os.path.join(d, name)
    with open(p, "w") as f:
        f.write("#!/bin/sh\n" + body + "\n")
    os.chmod(p, 0o755)
    return p


d = tempfile.mkdtemp(prefix="href-proposal-")
ok_c, bad_c = child(d, "ok", "exit 0"), child(d, "bad", "exit 1")
jbad = child(d, "jbad", "echo '{\"ok\": false}'; exit 0")
jok = child(d, "jok", "echo '{\"ok\": true}'; exit 0")
case("wrapper: both children exit 1 -> blocked", ref.full_check([([bad_c], False), ([bad_c], False)]) == 1)
case("wrapper: missing checker -> blocked", ref.full_check([([ok_c], False), ([os.path.join(d, "nope")], False)]) == 2)
case("wrapper: --json ok:false with exit 0 -> blocked", ref.full_check([([jbad], True)]) == 1)
case("wrapper: all children pass -> 0", ref.full_check([([ok_c], False), ([jok], True)]) == 0)
case("link_check exit matches ok", ref.link_check_exit({"ok": False}) == 1 and ref.link_check_exit({"ok": True}) == 0)

# ---- canonical heading forms, non-BMP spans -------------------------------------
for heading in ("Смотрите также", "**Смотрите также**", "**Смотрите также:**", "__Смотрите также__", "*Смотрите также*"):
    draft = f"Текст 🧪 поста\n\n{heading}\n- [Первая 𝔸 статья]({EXPECTED})\n- [Вторая]({OTHER})\n"
    text = "Текст 🧪 поста\n\nСмотрите также\n- Первая 𝔸 статья\n- Вторая\n"
    good = [ent(text, "Первая 𝔸 статья", EXPECTED), ent(text, "Вторая", OTHER)]
    case(f"[{heading}] valid passes", check(draft, text, good) == [])
    case(f"[{heading}] wrong href fails",
         "wrong_href" in kinds(check(draft, text, [ent(text, "Первая 𝔸 статья", WRONG), ent(text, "Вторая", OTHER)])))
    case(f"[{heading}] swapped hrefs fail as misassigned",
         sum(f.startswith("misassigned") for f in check(draft, text, [ent(text, "Первая 𝔸 статья", OTHER), ent(text, "Вторая", EXPECTED)])) == 2)
    case(f"[{heading}] missing link fails", "missing" in kinds(check(draft, text, [ent(text, "Вторая", OTHER)])))
    pyoff = [{"type": "text_link", "offset": text.index("Первая"), "length": len("Первая 𝔸 статья"), "url": EXPECTED}, ent(text, "Вторая", OTHER)]
    case(f"[{heading}] python-index offsets fail", check(draft, text, pyoff) != [])
case("no canonical heading -> missing_canon", check("no heading [a](https://x)", "a", [])[0].startswith("missing_canon"))

# ---- review finding 2: binding to the rendered related section and exact span -----
draft2 = f"Тело поста.\n\n**Смотрите также**\n[Related]({EXPECTED})\n\n**Источники**\n[Source]({SOURCE})\n"
text2 = "Тело поста. Related 🧪 тут.\n\nСмотрите также\nRelated\n\nИсточники\nSource\n"
repro2 = [ent(text2, "Related", EXPECTED, 0), ent(text2, "Related", WRONG, 1), ent(text2, "Source", SOURCE)]
case("repro: expected href only in BODY, wrong href in section -> fails",
     "wrong_href" in kinds(check(draft2, text2, repro2)))
valid2 = [ent(text2, "Related", OTHER, 0), ent(text2, "Related", EXPECTED, 1), ent(text2, "Source", SOURCE)]
case("same layout, expected href in section (body link differs) -> passes", check(draft2, text2, valid2) == [])
case("correct href only elsewhere (Источники), none in section -> fails",
     "missing" in kinds(check(draft2, text2, [ent(text2, "Related", EXPECTED, 0), ent(text2, "Source", EXPECTED)])))

draft_dup = f"**Смотрите также**\n- [Related]({EXPECTED})\n\n**Источники**\n- [Source]({SOURCE})\n"
text_dup = "Смотрите также\n- Related\n- Related\n\nИсточники\n- Source\n"
case("duplicate label in section with conflicting extra href -> fails",
     check(draft_dup, text_dup, [ent(text_dup, "Related", EXPECTED, 0), ent(text_dup, "Related", WRONG, 1)]) != [])
case("duplicate label in section, wrong one first -> fails",
     check(draft_dup, text_dup, [ent(text_dup, "Related", WRONG, 0), ent(text_dup, "Related", EXPECTED, 1)]) != [])

draft_two = f"Смотрите также\n- [Обзор 🦉]({EXPECTED})\n- [Обзор 🦉]({OTHER})\n"
text_two = "Смотрите также\n- Обзор 🦉\n- Обзор 🦉\n"
case("expected duplicate labels with distinct hrefs, in order -> passes",
     check(draft_two, text_two, [ent(text_two, "Обзор 🦉", EXPECTED, 0), ent(text_two, "Обзор 🦉", OTHER, 1)]) == [])
case("expected duplicate labels, hrefs swapped -> fails",
     "misassigned" in kinds(check(draft_two, text_two, [ent(text_two, "Обзор 🦉", OTHER, 0), ent(text_two, "Обзор 🦉", EXPECTED, 1)])))

# multiple separate TextUrl spans
draft_sp = f"Смотрите также\n- [Первая 𝔸 статья]({EXPECTED})\n- [Вторая]({OTHER})\n"
text_sp = "Смотрите также\n- Первая 𝔸 статья\n- Вторая\n"
lab = "Первая 𝔸 статья"
i = text_sp.index(lab)
head, tail = "Первая 𝔸 ", "статья"
split_same = [{"type": "text_link", "offset": u16(text_sp[:i]), "length": u16(head), "url": EXPECTED},
              {"type": "text_link", "offset": u16(text_sp[:i]) + u16(head), "length": u16(tail), "url": EXPECTED},
              ent(text_sp, "Вторая", OTHER)]
case("label split across two TextUrl spans, same href -> passes", check(draft_sp, text_sp, split_same) == [])
split_mixed = [dict(split_same[0]), dict(split_same[1], url=WRONG), split_same[2]]
case("label split across two TextUrl spans, one wrong href -> fails", "wrong_href" in kinds(check(draft_sp, text_sp, split_mixed)))
partial = [split_same[0], split_same[2]]
case("TextUrl covers only part of the label -> fails", check(draft_sp, text_sp, partial) != [])
case("two separate related links, each correct -> passes",
     check(draft_sp, text_sp, [ent(text_sp, lab, EXPECTED), ent(text_sp, "Вторая", OTHER)]) == [])

# invalid offsets fail closed
base = [ent(text_sp, lab, EXPECTED), ent(text_sp, "Вторая", OTHER)]
for name, bad in (("negative offset", {"offset": -1, "length": 3}),
                  ("past end of text", {"offset": u16(text_sp) - 2, "length": 10}),
                  ("zero length", {"offset": 0, "length": 0}),
                  ("splits a surrogate pair", {"offset": u16(text_sp[:text_sp.index("𝔸")]) + 1, "length": 2}),
                  ("non-integer offset", {"offset": "5", "length": 3})):
    e = dict({"type": "text_link", "url": EXPECTED}, **bad)
    case(f"invalid entity ({name}) fails closed", "invalid_entity" in kinds(check(draft_sp, text_sp, base + [e])))

# ---- review finding 3: section ends at every supported next-heading form --------
for src_heading in ("Источники", "Источники:", "**Источники**", "**Источники:**", "*Источники*", "_Источники_", "__Источники__", "## Источники"):
    draft3 = f"Смотрите также\n[Related]({EXPECTED})\n\n{src_heading}\n[Source]({SOURCE})\n"
    text3 = f"Смотрите также\nRelated\n\nИсточники\n{SOURCE}\n"
    ents3 = [ent(text3, "Related", EXPECTED), {"type": "url", "offset": u16(text3[:text3.index(SOURCE)]), "length": u16(SOURCE)}]
    case(f"[{src_heading}] source section with naked URL is not a related requirement -> passes", check(draft3, text3, ents3) == [])
    case(f"[{src_heading}] related wrong href still fails", "wrong_href" in kinds(check(draft3, text3, [dict(ents3[0], url=WRONG), ents3[1]])))

draft_sig = f"**Смотрите также**\n- [Related]({EXPECTED})\n\nИсточники\n- [Source]({SOURCE})\n\n[Канал]({SIG})\n"
text_sig = "Смотрите также\n- Related\n\nИсточники\n- Source\n\nКанал\n"
case("signature link after Источники is not a related requirement",
     check(draft_sig, text_sig, [ent(text_sig, "Related", EXPECTED)]) == [])
draft_rule = f"Смотрите также\n- [Related]({EXPECTED})\n\n---\n[Канал]({SIG})\n"
text_rule = "Смотрите также\n- Related\n\n---\nКанал\n"
case("signature after a --- rule is not a related requirement",
     check(draft_rule, text_rule, [ent(text_rule, "Related", EXPECTED), ent(text_rule, "Канал", SIG)]) == [])

# bold linked labels inside the section must not truncate it
draft_bold = f"**Смотрите также**\n- **[Related]({EXPECTED})**\n- [Вторая]({OTHER})\n\n**Источники**\n- [Source]({SOURCE})\n"
text_bold = "Смотрите также\n- Related\n- Вторая\n\nИсточники\n- Source\n"
case("bold linked label inside section keeps later items required (valid passes)",
     check(draft_bold, text_bold, [ent(text_bold, "Related", EXPECTED), ent(text_bold, "Вторая", OTHER), ent(text_bold, "Source", SOURCE)]) == [])
case("bold linked label inside section keeps later items required (missing second fails)",
     "missing" in kinds(check(draft_bold, text_bold, [ent(text_bold, "Related", EXPECTED), ent(text_bold, "Source", SOURCE)])))

failed = [n for n, ok in results if not ok]
for n in failed:
    print("FAIL:", n)
print(f"{len(results) - len(failed)}/{len(results)} fixtures pass ({os.path.relpath(path)})")
sys.exit(1 if failed else 0)
