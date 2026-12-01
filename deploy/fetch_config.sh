#!/bin/bash
set -euo pipefail

# Fetches versioned category & hook config files directly from GitHub
# into the local ./config directory without touching local secrets
# (settings.json, config.json, Caddyfile) or test.json.
#
# Usage:
#   ./fetch_config.sh [target_dir]
#   BRANCH=main GITHUB_TOKEN=... ./fetch_config.sh

REPO="${REPO:-holgerengels/synx}"
BRANCH="${BRANCH:-main}"
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
TARGET_DIR="${1:-$SCRIPT_DIR/config}"

FILES=(
    "students.json"
    "teachers.json"
    "fachnetz.json"
    "asv-untis.js"
)

BASE_URL="https://raw.githubusercontent.com/${REPO}/${BRANCH}/config"
TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

mkdir -p "$TARGET_DIR"

CURL_OPTS=(-fsSL)
if [ -n "${GITHUB_TOKEN:-}" ]; then
    CURL_OPTS+=(-H "Authorization: Bearer ${GITHUB_TOKEN}")
fi

validate_json() {
    local file="$1"
    if command -v jq >/dev/null 2>&1; then
        jq empty "$file" >/dev/null
    elif command -v node >/dev/null 2>&1; then
        node -e "JSON.parse(require('fs').readFileSync(process.argv[1], 'utf8'))" "$file"
    elif command -v python3 >/dev/null 2>&1; then
        python3 -m json.tool "$file" >/dev/null
    fi
}

echo "Fetching config from ${REPO}@${BRANCH} -> ${TARGET_DIR}"

CHANGED=0
for file in "${FILES[@]}"; do
    url="${BASE_URL}/${file}"
    tmp_file="${TMP_DIR}/${file}"
    dest_file="${TARGET_DIR}/${file}"

    curl "${CURL_OPTS[@]}" "$url" -o "$tmp_file"

    if [[ "$file" == *.json ]]; then
        if ! validate_json "$tmp_file"; then
            echo "ERROR: Downloaded ${file} is not valid JSON — aborting." >&2
            exit 1
        fi
    fi

    if [ -f "$dest_file" ] && cmp -s "$tmp_file" "$dest_file"; then
        echo "  [unchanged] ${file}"
    else
        mv "$tmp_file" "$dest_file"
        echo "  [updated]   ${file}"
        CHANGED=$((CHANGED + 1))
    fi
done

if [ "$CHANGED" -gt 0 ]; then
    echo "Done (${CHANGED} file(s) updated). Restart the app container to apply changes:"
    echo "  docker compose restart app"
else
    echo "Done (all files already up to date)."
fi
