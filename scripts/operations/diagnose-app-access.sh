#!/usr/bin/env bash
# Diagnose "app.pnlx.trade does not load for me" reports.
#
# Run this on the machine that CANNOT reach the app:
#   bash diagnose-app-access.sh
#
# It changes nothing; it only reads DNS/TLS/HTTP state and prints a summary.
# Share the whole output.

set -uo pipefail

APP_HOST="app.pnlx.trade"
API_HOST="api.pnlx.trade"
PROVER_HOST="prover.pnl.family"

pass() { printf '  \033[32mPASS\033[0m %s\n' "$1"; }
fail() { printf '  \033[31mFAIL\033[0m %s\n' "$1"; }
info() { printf '  ---- %s\n' "$1"; }

echo "=============================================="
echo " PNLX access diagnostic"
echo " date: $(date -u '+%Y-%m-%dT%H:%M:%SZ')  host: $(hostname)"
echo "=============================================="

echo
echo "[1/6] Public egress IP and DNS resolvers in use"
info "public IP: $(curl -sS --max-time 10 https://api.ipify.org 2>/dev/null || echo 'unavailable')"
if command -v scutil >/dev/null 2>&1; then
  scutil --dns 2>/dev/null | grep -E '^\s+nameserver' | sort -u | sed 's/^/  ---- /'
elif [ -f /etc/resolv.conf ]; then
  grep -E '^nameserver' /etc/resolv.conf | sed 's/^/  ---- /'
fi

echo
echo "[2/6] DNS resolution"
for h in "$APP_HOST" "$API_HOST" "$PROVER_HOST"; do
  ips="$(getent hosts "$h" 2>/dev/null | awk '{print $1}' | tr '\n' ' ')"
  [ -z "$ips" ] && ips="$(dig +short A "$h" 2>/dev/null | grep -E '^[0-9]' | tr '\n' ' ')"
  if [ -n "$ips" ]; then pass "$h -> $ips"; else fail "$h did NOT resolve"; fi
done
info "compare against a known-good resolver (1.1.1.1):"
for h in "$APP_HOST" "$API_HOST"; do
  if command -v dig >/dev/null 2>&1; then
    info "  $h via 1.1.1.1: $(dig +short A "$h" @1.1.1.1 2>/dev/null | tr '\n' ' ')"
  fi
done

echo
echo "[3/6] TCP + TLS reachability"
for h in "$APP_HOST" "$API_HOST"; do
  if curl -sS -o /dev/null --max-time 20 "https://$h/" 2>/dev/null; then
    pass "$h reachable over HTTPS"
  else
    fail "$h NOT reachable over HTTPS (curl exit $?)"
  fi
done
if command -v openssl >/dev/null 2>&1; then
  cert="$(echo | openssl s_client -connect "$APP_HOST:443" -servername "$APP_HOST" 2>/dev/null \
          | openssl x509 -noout -issuer -dates 2>/dev/null | tr '\n' ' ')"
  [ -n "$cert" ] && info "frontend cert: $cert" || fail "could not read frontend certificate"
fi

echo
echo "[4/6] End-to-end HTTP status and latency"
probe() {
  local url="$1" label="$2"
  local out
  out="$(curl -sS -o /dev/null -w '%{http_code} %{time_namelookup} %{time_connect} %{time_appconnect} %{time_total}' \
        --max-time 30 "$url" 2>/dev/null)"
  local code; code="$(echo "$out" | awk '{print $1}')"
  if [ "$code" = "200" ]; then
    pass "$label HTTP $code  (dns=$(echo "$out" | awk '{print $2}')s connect=$(echo "$out" | awk '{print $3}')s tls=$(echo "$out" | awk '{print $4}')s total=$(echo "$out" | awk '{print $5}')s)"
  else
    fail "$label returned HTTP '${code:-none}'"
  fi
}
probe "https://$APP_HOST/"                          "frontend /            "
probe "https://$API_HOST/health"                    "api /health           "
probe "https://$APP_HOST/api/prover/health"         "prover proxy          "

echo
echo "[5/6] Streaming endpoint (the live price feed the UI needs)"
sse="$(curl -sS --max-time 12 -N "https://$API_HOST/markets/marks/stream?marketId=xlm-usd-perp" 2>/dev/null | head -4)"
if printf '%s' "$sse" | grep -q 'event: mark'; then
  pass "live mark stream delivered data"
  printf '%s\n' "$sse" | sed 's/^/  ---- /'
else
  fail "live mark stream delivered NO data within 12s"
  printf '%s\n' "$sse" | sed 's/^/  ---- /'
fi

echo
echo "[6/6] Proxy / VPN / interception check"
info "env proxies: http_proxy='${http_proxy:-}' https_proxy='${https_proxy:-}' ALL_PROXY='${ALL_PROXY:-}'"
if [ -f /etc/hosts ] && grep -qE "pnlx\.trade|pnl\.family" /etc/hosts 2>/dev/null; then
  fail "/etc/hosts contains an override for a PNLX host:"
  grep -E "pnlx\.trade|pnl\.family" /etc/hosts | sed 's/^/  ---- /'
else
  pass "no /etc/hosts override for PNLX hosts"
fi
if command -v scutil >/dev/null 2>&1; then
  scutil --proxy 2>/dev/null | grep -iE "enabled|server|port" | sed 's/^/  ---- /'
fi

echo
echo "=============================================="
echo " Done. If [2] or [6] failed, the problem is DNS or"
echo " local interception. If [3]/[4] failed but DNS is"
echo " fine, send this whole output."
echo "=============================================="
