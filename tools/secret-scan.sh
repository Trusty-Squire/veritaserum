#!/usr/bin/env bash
# secret-scan.sh — block real credentials from entering the repo.
#
# Veritaserum is published on npm. A key pasted into a fixture or committed by
# accident is exposed the moment the repo is public. This guard is the
# mechanical gate against that: a fast, dependency-free CI job that fails red
# if a credential-shaped string lands in a tracked file.
#
# It scans git-tracked text files for credential-shaped strings (common key
# prefixes + generic secret=hex assignments + JWTs), with an allowlist for
# obvious synthetic placeholders. Dependency-free: bash + grep.
#
# Usage:
#   tools/secret-scan.sh                # scan the Git index
#   tools/secret-scan.sh --staged       # scan only staged changes (pre-commit)
#   tools/secret-scan.sh file1 file2    # scan specific files
#
# Exit 0 = clean, 1 = matches, 2 = scan error.

set -euo pipefail
cd "$(git rev-parse --show-toplevel)"

# --- patterns: credential shapes worth blocking -----------------------------
# Each is an ERE. Kept intentionally tight so false positives stay rare —
# a noisy guard gets ignored (the way the old workspace-wide lint was).
PATTERNS=(
  'sk-ant-[A-Za-z0-9_-]{20,}'                       # Anthropic
  'sk-or-v1-[A-Za-z0-9]{20,}'                        # OpenRouter
  'sk-proj-[A-Za-z0-9_-]{20,}'                       # OpenAI project key
  'sk-[A-Za-z0-9]{32,}'                              # generic OpenAI-style
  'gh[pousr]_[A-Za-z0-9]{36,}'                       # GitHub PAT / OAuth / refresh
  'gsk_[A-Za-z0-9]{40,}'                             # Groq
  'sntrys_[A-Za-z0-9_=]{30,}'                         # Sentry
  're_[A-Za-z0-9]{20,}'                              # Resend
  'xox[baprs]-[A-Za-z0-9-]{10,}'                     # Slack
  'AKIA[0-9A-Z]{16}'                                 # AWS access key id
  'eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}'  # JWT
  # generic: a secret-ish name assigned a 20+ char hex/base62 literal
  "(secret|api[_-]?key|app[_-]?key|app[_-]?secret|client[_-]?secret|password|access[_-]?token|admin[_-]?key)['\"]?[[:space:]]*[:=][[:space:]]*['\"][0-9a-fA-F]{20,}['\"]"
)

# --- allowlist: lines containing any of these are obviously-synthetic --------
# Case-insensitive substring match on the matched line.
ALLOW='example|redacted|placeholder|dummy|fake|sample|changeme|your[_-]?(key|token|secret)|xxxxxxxx|deadbeef|0000000000|1234567890|abcdef0123|abcdefghij|abc123def456|test[_-]?(key|token|secret)|a{20,}|<[a-z_]+>|EXAMPLE'

# Capture names and object IDs in one Git operation so each blob comes from
# the same index snapshot as its path. Explicit paths use the working tree.
scratch=$(mktemp -d)
trap 'rm -f -- "$scratch/paths" "$scratch/blob" "$scratch/matches"; rmdir -- "$scratch"' EXIT
mode=files
if [ "${1:-}" = "--staged" ]; then
  mode=staged
  git diff --cached --raw -z --no-renames --no-abbrev --diff-filter=ACMT > "$scratch/paths" || exit 2
elif [ "$#" -eq 0 ]; then
  mode=index
  git ls-files --stage -z > "$scratch/paths" || exit 2
else
  printf '%s\0' "$@" > "$scratch/paths"
fi

SKIP_RE='^(tools/secret-scan\.sh|pnpm-lock\.yaml|.*\.(png|jpg|jpeg|gif|webp|ico|pdf|woff2?|ttf|min\.js|map))$'
combined=$(IFS='|'; printf '%s' "${PATTERNS[*]}")
hits=0
scanned=0

scan_error() {
  printf 'secret-scan: cannot scan %q\n' "$1" >&2
  exit 2
}

while IFS= read -r -d '' record; do
  case "$mode" in
    staged)
      read -r _ perm _ oid _ <<< "$record"
      IFS= read -r -d '' f || scan_error "staged path record"
      ;;
    index)
      f=${record#*$'\t'}
      read -r perm oid stage <<< "${record%%$'\t'*}"
      [ "$stage" = 0 ] || scan_error "$f (unmerged index entry)"
      ;;
    files) f=$record ;;
  esac
  [[ "$f" =~ $SKIP_RE ]] && continue

  if [ "$mode" = files ]; then
    [ -f "$f" ] || scan_error "$f"
    input=$f
  else
    [[ "$perm" = 100* ]] || continue
    git cat-file blob "$oid" > "$scratch/blob" || scan_error "$f"
    input=$scratch/blob
  fi

  # Binary and empty inputs do not enter the text scan.
  if grep -Iq . -- "$input"; then
    scanned=$((scanned + 1))
  elif [ "$?" -eq 1 ]; then
    continue
  else
    scan_error "$f"
  fi

  if grep -nEI "$combined" -- "$input" > "$scratch/matches"; then
    while IFS= read -r match; do
      if printf '%s\n' "${match#*:}" | grep -iE "$ALLOW" > /dev/null; then
        continue
      elif [ "$?" -ne 1 ]; then
        scan_error "$f"
      fi
      printf 'secret-scan: credential-shaped value at %q:%s\n' "$f" "${match%%:*}" >&2
      hits=$((hits + 1))
    done < "$scratch/matches"
  elif [ "$?" -ne 1 ]; then
    scan_error "$f"
  fi
done < "$scratch/paths"

if [ "$hits" -gt 0 ]; then
  printf 'secret-scan: %s match(es) in %s text file(s) scanned.\n' "$hits" "$scanned" >&2
  exit 1
fi

printf 'secret-scan: clean (%s text file(s) scanned)\n' "$scanned"
