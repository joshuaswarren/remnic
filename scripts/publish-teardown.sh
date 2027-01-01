#!/usr/bin/env bash
# publish-teardown.sh — the one-step publish workflow for weekly raw-receipt teardowns.
#
# Usage:
#   scripts/publish-teardown.sh [--check | --no-push] teardowns/YYYY-MM-DD-<slug>.md
#   scripts/publish-teardown.sh --new <slug> [--date YYYY-MM-DD]
#
# What one publish step does:
#   1. validates the teardown against the teardowns/TEMPLATE.md contract:
#        required H2 sections present and non-empty — Claim, Scope,
#        Audit log (primary sources), Method, Receipts,
#        honest_negative_results, Reproduce; no leftover HTML comments; a
#        real date in the filename; the H1 number matches this file's index
#        row, or is unused in the README if it has no row yet;
#        at least one referenced repro script under scripts/repro-teardown-*
#        exists and is executable; Receipts carries a link or measured table;
#        every relative link points at a file that exists;
#   2. adds the teardown's row to the teardowns/README.md index (idempotent);
#   3. commits only the teardown, its repro script(s), its evidence files and
#      the index on a non-main branch, pushes that branch, and opens the PR
#      with gh. Evidence is every teardowns/<name>.* file, every file the
#      teardown links to, and all of a linked file's subdirectory.
#
# Flags:
#   --check      validate and print the plan; do not touch files or git
#   --no-push    validate, update the index, commit locally; do not push or open a PR
#   --new SLUG   scaffold teardowns/<date>-<slug>.md from teardowns/TEMPLATE.md
#                (default date: today, UTC; override with --date YYYY-MM-DD)
#   -h, --help   show this help
#
# Seams:
#   REMNIC_TEARDOWN_BASE_BRANCH  base branch for the PR (default: main)
#   REMNIC_PUBLISH_SKIP_PR=1     push the branch but do not open the PR
#
# Exit status reflects validation/git failures only. A missing or
# unauthenticated gh skips the PR step loudly (the branch is still pushed)
# instead of failing, the same way the repro scripts skip missing tooling.

set -euo pipefail

usage() {
  awk 'NR == 1 { next } !/^#/ { exit } { sub(/^# ?/, ""); print }' "${BASH_SOURCE[0]}"
}

say() { printf '[publish] %s\n' "$*"; }
die() { printf '[publish] FAIL: %s\n' "$*" >&2; exit 1; }

MODE=publish
NEW_SLUG=""
DATE="$(date -u +%F)"
FILE_ARG=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --check) MODE=check ;;
    --no-push) MODE=no-push ;;
    --new)
      [[ $# -ge 2 ]] || die "--new needs a slug"
      NEW_SLUG="$2"
      MODE=new
      shift
      ;;
    --date)
      [[ $# -ge 2 ]] || die "--date needs YYYY-MM-DD"
      DATE="$2"
      shift
      ;;
    -h|--help) usage; exit 0 ;;
    -*) die "unknown flag: $1 (try --help)" ;;
    *)
      [[ -z "$FILE_ARG" ]] || die "only one teardown file per run"
      FILE_ARG="$1"
      ;;
  esac
  shift
done

# Make a relative file argument absolute while we still know the caller's cwd,
# so the script also works when invoked from a subdirectory (or via a symlink
# to this script).
if [[ -n "$FILE_ARG" && "$FILE_ARG" != /* && -e "$FILE_ARG" ]]; then
  FILE_ARG="$(cd "$(dirname "$FILE_ARG")" && pwd)/$(basename "$FILE_ARG")"
fi

ROOT="$(git rev-parse --show-toplevel 2>/dev/null)" || die "not inside a git worktree"
cd "$ROOT"

TEMPLATE="teardowns/TEMPLATE.md"
README="teardowns/README.md"
BASE_BRANCH="${REMNIC_TEARDOWN_BASE_BRANCH:-main}"

[[ -f "$README" ]] || die "missing $README"
grep -q '^## Index' "$README" || die "$README has no '## Index' section"

check_date() {
  local d="$1"
  [[ "$d" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}$ ]] || return 1
  [[ "$(date -u -d "$d" +%F 2>/dev/null || true)" == "$d" ]]
}

# Numbers taken by the Index table or reserved by a "Teardown #N:" candidate line.
used_teardown_numbers() {
  awk '
    /^Teardown #[0-9]+:/ { n = $2; gsub(/[^0-9]/, "", n); print n }
    /^## Index/ { in_index = 1 }
    in_index && /^## / && !/^## Index/ { in_index = 0 }
    in_index && /^\|/ {
      cell = $0
      sub(/^\| */, "", cell)
      sub(/ *\|.*/, "", cell)
      if (cell ~ /^[0-9]+$/) print cell
    }
  ' "$README"
}

next_teardown_number() {
  used_teardown_numbers | awk '$1 + 0 > max { max = $1 + 0 } END { print max + 1 }'
}

# Prints the existing Index row for a teardown file basename, if any.
find_index_row() {
  awk -v f="$1" '
    /^## Index/ { in_index = 1 }
    in_index && /^## / && !/^## Index/ { in_index = 0 }
    in_index && /^\|/ && index($0, "](./" f ")") { print $0 }
  ' "$README"
}

# ---------------------------------------------------------------------------
# --new: scaffold the week's file from the template
# ---------------------------------------------------------------------------
if [[ "$MODE" == "new" ]]; then
  [[ -n "$NEW_SLUG" ]] || die "--new needs a slug"
  [[ "$NEW_SLUG" =~ ^[a-z0-9]+(-[a-z0-9]+)*$ ]] \
    || die "slug must be lowercase kebab-case (got: $NEW_SLUG)"
  check_date "$DATE" || die "--date must be a real YYYY-MM-DD date (got: $DATE)"
  [[ -f "$TEMPLATE" ]] || die "missing $TEMPLATE"

  new_rel="teardowns/${DATE}-${NEW_SLUG}.md"
  [[ ! -e "$new_rel" ]] || die "$new_rel already exists"

  teardown_n="$(next_teardown_number)"
  sed -e "s/{{N}}/${teardown_n}/g" \
      -e "s/{{YYYY-MM-DD}}/${DATE}/g" \
      -e "s/{{slug}}/${NEW_SLUG}/g" \
      "$TEMPLATE" > "$new_rel"

  say "scaffolded $new_rel (teardown #${teardown_n})"
  say "fill every section, add scripts/repro-teardown-${teardown_n}-${NEW_SLUG}.sh, then:"
  say "  scripts/publish-teardown.sh $new_rel"
  exit 0
fi

# ---------------------------------------------------------------------------
# Resolve and name-check the teardown file
# ---------------------------------------------------------------------------
[[ -n "$FILE_ARG" ]] || die "usage: scripts/publish-teardown.sh [--check|--no-push] teardowns/YYYY-MM-DD-<slug>.md (or --new <slug>)"
[[ -f "$FILE_ARG" ]] || die "file not found: $FILE_ARG"

case "$FILE_ARG" in
  "$ROOT"/*) rel="${FILE_ARG#"$ROOT"/}" ;;
  /*) die "teardown file must live under teardowns/ in this repo: $FILE_ARG" ;;
  *) rel="$FILE_ARG" ;;
esac
rel="${rel#./}"

name_re='^teardowns/([0-9]{4}-[0-9]{2}-[0-9]{2})-([a-z0-9]+(-[a-z0-9]+)*)\.md$'
[[ "$rel" =~ $name_re ]] \
  || die "teardown file must be named teardowns/YYYY-MM-DD-<slug>.md (lowercase kebab slug): $rel"

tdate="${BASH_REMATCH[1]}"
tslug="${BASH_REMATCH[2]}"
basename_file="$(basename "$rel")"

errors=()

check_date "$tdate" || errors+=("filename date is not a real calendar date: $tdate")

# ---------------------------------------------------------------------------
# Validate the teardown body against the TEMPLATE.md contract
# ---------------------------------------------------------------------------
if grep -q '<!--' "$rel"; then
  errors+=("still contains HTML comments — remove the template guidance before publishing")
fi
if grep -q '{{' "$rel"; then
  errors+=("still contains unfilled {{placeholder}} markers — fill the template form first")
fi

# H1: "# Teardown #<N> — <title>"
h1="$(awk 'NF { print; exit }' "$rel")"
# Alternation, not a bracket: bash 5.3 never matches a multibyte dash inside [...].
h1_re='^# Teardown #([1-9][0-9]*) (—|-) (.*)$'
teardown_n=""
title=""
if [[ "$h1" =~ $h1_re ]]; then
  teardown_n="${BASH_REMATCH[1]}"
  title="${BASH_REMATCH[3]}"
else
  errors+=("first line must be '# Teardown #<N> — <title>' (got: $h1)")
fi

# Required H2 sections, present and non-empty.
section_report="$(awk '
  /^## / {
    heading = substr($0, 4)
    sub(/[ \t]+$/, "", heading)
    key = ""
    if (heading == "Claim") key = "Claim"
    else if (heading == "Scope") key = "Scope"
    else if (heading ~ /^Audit log/) key = "Audit log"
    else if (heading == "Method") key = "Method"
    else if (heading == "Receipts") key = "Receipts"
    else if (heading == "honest_negative_results") key = "honest_negative_results"
    else if (heading == "Reproduce") key = "Reproduce"
    current = key
    if (key != "") { seen[key] = 1; content[key] = 0 }
    next
  }
  {
    if (current != "" && $0 ~ /[^ \t]/) content[current] = 1
  }
  END {
    split("Claim|Scope|Audit log|Method|Receipts|honest_negative_results|Reproduce", keys, "|")
    for (i = 1; i <= 7; i++) {
      k = keys[i]
      if (!(k in seen)) printf "%s\tmissing\tmissing\n", k
      else printf "%s\tpresent\t%s\n", k, (content[k] ? "filled" : "empty")
    }
  }
' "$rel")"

while IFS=$'\t' read -r key present filled; do
  if [[ "$present" != "present" ]]; then
    if [[ "$key" == "honest_negative_results" ]]; then
      errors+=("missing required section '## honest_negative_results' (exact heading)")
    else
      errors+=("missing required section '## $key'")
    fi
  elif [[ "$filled" != "filled" ]]; then
    errors+=("required section has no content: '## $key'")
  fi
done <<< "$section_report"

# Receipts must carry something receipt-shaped: a link, an issue/PR ref, or a table.
receipts_body="$(awk '
  /^## Receipts/ { in_sec = 1; next }
  in_sec && /^## / { exit }
  in_sec { print }
' "$rel")"
if [[ -n "$receipts_body" ]] \
  && ! grep -qE 'https?://|#[0-9]+|\]\(|^\|' <<< "$receipts_body"; then
  errors+=("Receipts section has no receipt: link an issue/PR, add a markdown link, or include a measured table")
fi

# Repro script: at least one referenced script exists and is executable.
mapfile -t repro_refs < <(grep -oE 'scripts/repro-teardown-[A-Za-z0-9._-]+\.(sh|py)' "$rel" | sort -u)
if [[ ${#repro_refs[@]} -eq 0 ]]; then
  errors+=("Reproduce must reference a repro script matching scripts/repro-teardown-<n>-<slug>.sh|.py")
else
  for s in "${repro_refs[@]}"; do
    if [[ ! -f "$s" ]]; then
      errors+=("referenced repro script does not exist: $s")
    elif [[ ! -x "$s" ]]; then
      errors+=("referenced repro script is not executable: $s (run: chmod +x $s)")
    fi
  done
fi

# Evidence: files named after the teardown, files it links to, and helpers named
# after its repro scripts. A linked file in a subdirectory brings the directory.
evidence=()
for f in "${rel%.md}".* "${repro_refs[@]/%.*/.*}"; do
  for match in $f; do
    [[ -f "$match" ]] && evidence+=("$match")
  done
done
while IFS= read -r target; do
  target="${target#./}"
  case "$target" in
    ""|/*|*://*|mailto:*) continue ;;
  esac
  if [[ ! -e "teardowns/$target" ]]; then
    errors+=("linked file does not exist: teardowns/$target")
    continue
  fi
  case "$target" in
    .|..|./*|../*|*/../*|*.md)
      # Shared files: already committed ones stay as they are.
      resolved="$(realpath -- "teardowns/$target")"
      if [[ "$resolved" != "$(pwd -P)"/* ]]; then
        errors+=("linked file is outside the repository: teardowns/$target")
      elif ! git cat-file -e "HEAD:${resolved#"$(pwd -P)"/}" 2>/dev/null; then
        evidence+=("$resolved")
      fi
      ;;
    */*) evidence+=("teardowns/${target%%/*}") ;;
    *) evidence+=("teardowns/$target") ;;
  esac
done < <(grep -oE '\]\([^)# ]+' "$rel" | sed 's/^](//' | sort -u)

# ---------------------------------------------------------------------------
# Index row: existing or next
# ---------------------------------------------------------------------------
row="$(find_index_row "$basename_file")"
if [[ -n "$row" ]]; then
  index_action=exists
  existing_n="$(printf '%s' "$row" | awk -F'|' '{ gsub(/ /, "", $2); print $2 }')"
  existing_date="$(printf '%s' "$row" | awk -F'|' '{ gsub(/ /, "", $3); print $3 }')"
  if [[ -n "$teardown_n" && "$teardown_n" != "$existing_n" ]]; then
    errors+=("H1 says teardown #${teardown_n} but the README index lists this file as #${existing_n}")
  fi
  if [[ "$tdate" != "$existing_date" ]]; then
    errors+=("filename date ${tdate} disagrees with README index date ${existing_date}")
  fi
  teardown_n="${teardown_n:-$existing_n}"
else
  index_action=add
  if [[ -n "$teardown_n" ]] && grep -qx -- "$teardown_n" <<< "$(used_teardown_numbers)"; then
    errors+=("teardown #${teardown_n} is already used in ${README}; the next free number is #$(next_teardown_number) (publishing a listed candidate? remove its line first)")
  fi
fi

if [[ ${#errors[@]} -gt 0 ]]; then
  for e in "${errors[@]}"; do printf '[publish] FAIL: %s\n' "$e" >&2; done
  exit 1
fi

# Pick the repro script for the index row: the one numbered for this teardown
# when several are referenced, else the first referenced.
repro_script=""
for s in "${repro_refs[@]}"; do
  if [[ "$s" =~ ^scripts/repro-teardown-${teardown_n}- ]]; then
    repro_script="$s"
    break
  fi
done
[[ -n "$repro_script" ]] || repro_script="${repro_refs[0]}"

index_row="| ${teardown_n} | ${tdate} | [${title}](./${basename_file}) | \`${repro_script}\` |"

say "valid: ${rel} (teardown #${teardown_n} — ${title})"
case "$index_action" in
  add) say "index: would add row — ${index_row}" ;;
  exists) say "index: row already present" ;;
esac

if [[ "$MODE" == "check" ]]; then
  say "check passed (no files or git state touched)"
  exit 0
fi

# One teardown per branch: never stack this week's on another week's PR.
branch="$(git symbolic-ref --quiet --short HEAD 2>/dev/null || true)"
own_branch="teardown/${teardown_n}-${tslug}"
if [[ "$branch" == teardown/* && "$branch" != "$own_branch" ]]; then
  die "on ${branch}, which belongs to another teardown; switch to ${BASE_BRANCH} first"
fi

# ---------------------------------------------------------------------------
# Update the README index (append after the last row of the Index table)
# ---------------------------------------------------------------------------
if [[ "$index_action" == "add" ]]; then
  if ! awk '/^## Index/ { f = 1; next } f && /^\|/ { found = 1 } END { exit found ? 0 : 1 }' "$README"; then
    die "$README has a '## Index' section but no table rows to append after"
  fi
  tmp="$(mktemp)"
  trap 'rm -f "$tmp"' EXIT
  awk -v row="$index_row" '
    {
      lines[NR] = $0
      if ($0 ~ /^## Index/) in_index = 1
      else if (in_index && $0 ~ /^## /) in_index = 0
      if (in_index && $0 ~ /^\|/) last = NR
    }
    END {
      for (i = 1; i <= NR; i++) {
        print lines[i]
        if (i == last) print row
      }
    }
  ' "$README" > "$tmp"
  mv "$tmp" "$README"
  trap - EXIT
  say "index: added row to $README"
fi

# ---------------------------------------------------------------------------
# Git: branch, commit, push, PR
# ---------------------------------------------------------------------------
if [[ -z "$branch" || "$branch" == "$BASE_BRANCH" || "$branch" == "main" || "$branch" == "master" ]]; then
  branch="$own_branch"
  if git show-ref --verify --quiet "refs/heads/${branch}"; then
    git switch "$branch"
  else
    git switch -c "$branch"
  fi
  say "on branch ${branch}"
fi

stage_paths=("$rel" "$README" "${repro_refs[@]}" "${evidence[@]}")

git add -- "${stage_paths[@]}"

subject="docs(teardowns): teardown #${teardown_n} — ${title}"
if git diff --cached --quiet -- "${stage_paths[@]}"; then
  say "nothing to commit — teardown content is already committed"
else
  git commit -m "$subject" -- "${stage_paths[@]}"
  say "committed: ${subject}"
fi

if [[ "$MODE" == "no-push" ]]; then
  say "local commit only (--no-push): push with 'git push -u origin ${branch}' and open a PR"
  exit 0
fi

# Compare with the remote base: a local one can be stale or absent.
git fetch --quiet origin "$BASE_BRANCH" || die "cannot fetch ${BASE_BRANCH} from origin; nothing was pushed"
ahead="$(git rev-list --count FETCH_HEAD..HEAD)" || die "cannot compare HEAD with origin/${BASE_BRANCH}"
if [[ "$ahead" == "0" ]]; then
  say "no commits ahead of origin/${BASE_BRANCH} — nothing to push"
  exit 0
fi

git push -u origin "HEAD:refs/heads/${branch}"
say "pushed branch ${branch} to origin"

if [[ "${REMNIC_PUBLISH_SKIP_PR:-0}" == "1" ]]; then
  say "SKIP PR create (REMNIC_PUBLISH_SKIP_PR=1); open a PR from ${branch} against ${BASE_BRANCH}"
  exit 0
fi
if ! command -v gh >/dev/null 2>&1; then
  say "SKIP PR create (gh not installed); open a PR from ${branch} against ${BASE_BRANCH}"
  exit 0
fi
if ! gh auth status >/dev/null 2>&1; then
  say "SKIP PR create (gh not authenticated); open a PR from ${branch} against ${BASE_BRANCH}"
  exit 0
fi

existing_pr="$(gh pr list --head "$branch" --state open --json url --jq '.[0].url // empty' 2>/dev/null || true)"
if [[ -n "$existing_pr" ]]; then
  say "PR already open: ${existing_pr}"
  exit 0
fi

body="$(printf '## What\n\nAdds teardown #%s — %s — as a raw-receipt teardown per `teardowns/TEMPLATE.md`.\n\n- `%s` — required sections: Claim, Scope, Audit log, Method, Receipts, `honest_negative_results`, Reproduce.\n- Repro script: `%s`\n- Index row added to `teardowns/README.md` (teardown #%s).\n\nPublished with `scripts/publish-teardown.sh`.\n' \
  "$teardown_n" "$title" "$rel" "$repro_script" "$teardown_n")"

if pr_url="$(gh pr create --base "$BASE_BRANCH" --head "$branch" --title "$subject" --body "$body" 2>&1)"; then
  say "PR opened: ${pr_url}"
else
  printf '[publish] FAIL: gh pr create failed: %s\n' "$pr_url" >&2
  exit 1
fi
