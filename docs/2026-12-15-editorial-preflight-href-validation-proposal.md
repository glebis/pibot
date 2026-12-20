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
| `post_render_check.check` | parses the draft's canonical section from a plain, `**bold**`, `__bold__`, `*italic*` or `_italic_` `Смотрите также` heading (colon optional) up to the **next section heading in any supported form** — `#` heading, a whole-line emphasised title, a plain known section name (`Источники`, `Ссылки`, `Литература`, `Sources`, `References`, colon optional) — or a `---` rule. A bold *linked* label (`**[x](u)**`) is never a heading. In the rendered text it locates the single standalone `Смотрите также` line and the matching end line, and validates **only link entities inside that UTF-16 span**. Each expected `[label](href)` binds, in order, to the next occurrence of that exact label in the section; the link entities on it must tile exactly that label span and all carry exactly that href. Failures: `missing_canon`, `missing`, `wrong_href`, `misassigned`, `span_mismatch`, `unexpected_link` (an extra link inside the section), `straddling_link`, `invalid_entity` (offset/length not an int, negative, zero-length, past the end, or splitting a surrogate pair: fail closed), `missing_rendered_section`, `ambiguous_rendered_section`, `missing_rendered_section_end`. |

## Reference implementation and executable fixtures

Both live in this worktree so they can be rerun independently (still NOT APPLIED):

- `docs/proposals/editorial-href-check/ref.py` — drop-in logic for the script owner (wrapper,
  JSON exit contract, section-bound label→href/span check). Integration into the real scripts
  (argument parsing, the `fetch` call, child paths) is left to the owner.
- `docs/proposals/editorial-href-check/test_ref.py` — synthetic fixtures. Run
  `python3 -I docs/proposals/editorial-href-check/test_ref.py [module.py]`; exit 0 only when every
  fixture passes. Local shell stubs stand in for the children. No network: all URLs are `example.org` / `t.me` placeholders.

### Review round 2 (20 Dec 2026)

The first revision (8b35c9d) embedded the reference here and checked it only in a scratch
directory. Review found two defects in it, both reproduced by the fixtures:

1. **Global label→URLs map.** It collected every rendered link in the message, so an expected
   href on `Related` in the **body** satisfied the requirement while the `Related` inside
   `Смотрите также` pointed to a wrong href. The check returned `[]`. The check is now bound to
   the rendered related section and to the exact occurrence and span of each label.
2. **Section absorbed `Источники`.** The end-of-section rule stopped only at `#` or bold
   headings, so a plain `Источники` (also `*…*`, `_…_`, `__…__`, `Источники:`) pulled the source
   links into the related requirements. A valid post whose source is a naked URL failed with `missing: 'Source'`.

Fixtures on the 8b35c9d reference (block extracted from the doc): **49/69 pass, exit 1**. The
failures include both repros, duplicate/conflicting labels, split spans, the invalid-offset cases
(two of which crash the old code) and the heading variants. On the current `ref.py`: **67/67 pass, exit 0**.

Covered: plain/bold/italic/underscore canonical headings; non-BMP text before and inside labels;
the body-href repro; a correct href found only in another section; a duplicate label with a
conflicting extra href; expected duplicate labels in order and swapped; one label split
across two link spans (same href passes, mixed or partial coverage fails); invalid offsets
failing closed; eight `Источники` heading forms with a naked-URL source; a signature after
`Источники` or a `---` rule; and a bold linked label inside the section that must not cut it short.

Known limits: a signature or other links placed directly after the related links, with no heading or
rule between them, are counted as part of the section, and the extra link fails as
`unexpected_link`. The end of the rendered section is found by the draft's next heading title,
so a renderer that drops or rewrites that heading fails closed with `missing_rendered_section_end`.

## Activation (not done; owner decision)

1. The private-workflow owner applies the patch to the three runtime scripts.
2. They run `editorial-href-check/test_ref.py` (and equivalents for the real scripts) against the patched code (with mocked children and no live fetch).
3. They check the editorial instruction that invokes `full_check.py` gates submit on exit `0`.
4. Live verification on a real post is a separate, owner-authorized step. Passing source
   fixtures does not prove a production repair.
