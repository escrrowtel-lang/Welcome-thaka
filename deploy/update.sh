#!/usr/bin/env bash
# Updates Welcome Thaka on the VPS in one command:
#   git pull -> npm install -> tests -> restart -> health check.
# If tests fail, the service is NOT restarted, so the running bot keeps working.
#
# Usage:  bash /opt/welcome-thaka/deploy/update.sh
set -euo pipefail

APP_DIR="${APP_DIR:-/opt/welcome-thaka}"
SERVICE="${SERVICE:-welcome-thaka}"
HEALTH_URL="${HEALTH_URL:-http://127.0.0.1:8787/health}"

cd "$APP_DIR"
BRANCH="$(git branch --show-current)"
echo "==> Branch: $BRANCH"

echo "==> Pulling latest code"
git fetch --quiet origin
git pull --ff-only origin "$BRANCH"

echo "==> Installing dependencies"
npm install --omit=dev --no-audit --no-fund

echo "==> Running tests"
if ! npm test > /tmp/welcome-thaka-test.log 2>&1; then
  echo "Tests FAILED. Service not restarted. Log: /tmp/welcome-thaka-test.log"
  tail -n 30 /tmp/welcome-thaka-test.log
  exit 1
fi
grep -E "^# (pass|fail)" /tmp/welcome-thaka-test.log || true

echo "==> Restarting $SERVICE"
sudo systemctl restart "$SERVICE"

echo "==> Waiting for health check"
for _ in $(seq 1 15); do
  if curl -fsS "$HEALTH_URL" > /dev/null 2>&1; then
    curl -fsS "$HEALTH_URL"
    echo
    echo "==> Update complete."
    exit 0
  fi
  sleep 2
done

echo "Health check did not pass. Check logs: sudo journalctl -u $SERVICE -n 50 --no-pager"
exit 1
