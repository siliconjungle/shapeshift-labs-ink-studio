#!/usr/bin/env bash
# radbroru-mbk: set every cache / temp variable to the configured drive (bash / Git Bash).
#   source scripts/setup_env.sh          # variables stay set in this shell
#   source scripts/setup_env.sh --check  # also run all checks
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"; SKILL="$(dirname "$HERE")"
CFG="${MBK_CONFIG:-$SKILL/config.json}"
[ -f "$CFG" ] || { cp "$SKILL/config.example.json" "$CFG"; echo "[mbk] created $CFG from config.example.json - replace every placeholder path (F:/path/to/...) in it"; return 1 2>/dev/null || exit 1; }
DRIVE="$(grep -o '"required_drive": *"[A-Za-z]' "$CFG" | tail -c 2 | tr 'A-Z' 'a-z')"; DRIVE="${DRIVE:-f}"
case "$DRIVE" in c|d) echo "required_drive ${DRIVE^^}: is not allowed (C: and D: can never be used)." >&2; return 1 2>/dev/null || exit 1;; esac
[ -d "${DRIVE^^}:/" ] || [ -d "/$DRIVE" ] || { echo "Drive ${DRIVE^^}: is not connected. Plug the drive in. Do NOT fall back to C:, D: or another drive." >&2; return 1 2>/dev/null || exit 1; }
PY="$(grep -o '"kimodo_python": *"[^"]*"' "$CFG" | sed 's/.*: *"//; s/"$//')"
[ -f "$PY" ] || { echo "kimodo_python not found: $PY" >&2; return 1 2>/dev/null || exit 1; }
export MBK_CONFIG="$CFG" PYTHONDONTWRITEBYTECODE=1
eval "$("$PY" -B "$HERE/mbk_env.py" --format sh)"
echo "[mbk] cache variables set (HF_HOME=$HF_HOME, TEMP=$TEMP)"
[ "$1" = "--check" ] && "$PY" -B "$HERE/mbk_env.py" --check
true
