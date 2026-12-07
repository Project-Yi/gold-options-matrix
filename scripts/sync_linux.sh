#!/usr/bin/env bash
set -euo pipefail

# Gold Options Matrix - Linux Server Post-Close Sync Script
# Fetches SHFE + CME post-close option data and pushes to GitHub,
# which automatically triggers GitHub Pages deployment (~15s).

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
LOCK_FILE="/tmp/gold_options_matrix_sync.lock"

exec 9>"${LOCK_FILE}"
if ! flock -n 9; then
  echo "[INFO] Another sync process is already running; exiting."
  exit 0
fi

cd "${REPO_DIR}"
export PATH="${HOME}/miniconda3/bin:/usr/local/bin:/usr/bin:/bin:${PATH:-}"

# Optional local environment file (gitignored), e.g. for http_proxy / https_proxy in cron
if [[ -f "${REPO_DIR}/.sync_env" ]]; then
  set -a
  # shellcheck disable=SC1091
  source "${REPO_DIR}/.sync_env"
  set +a
fi

echo "=== [$(TZ=Asia/Shanghai date '+%Y-%m-%d %H:%M:%S CST')] Sync Start ==="

# 1. Sync latest main branch (including any GitHub Actions commits)
git pull --rebase --autostash origin main

# 2. Choose virtualenv Python if available, otherwise system python3
if [[ -x "${REPO_DIR}/.venv/bin/python" ]]; then
  PY_BIN="${REPO_DIR}/.venv/bin/python"
else
  PY_BIN="python3"
fi

# 3. Run post-close-only pipeline (SHFE + CME + K-lines)
"${PY_BIN}" scripts/fetch_data.py --cme-days 4

# 4. Stage data & auto-prefixed CME archives, commit & push if changed
git add -A data/cme_uploads/
git add -u data/
git add data/dashboard.json data/history_shfe.json data/history_cme.json

if git diff --staged --quiet; then
  echo "[INFO] No data changes to push."
else
  TS="$(TZ=Asia/Shanghai date '+%Y-%m-%d %H:%M CST')"
  git commit -m "chore(sync): auto-update gold options data (${TS})"
  git push origin main
  echo "[OK] Pushed updated data -> GitHub Pages will refresh automatically in ~15s."
fi
echo "=== Sync Done ==="
