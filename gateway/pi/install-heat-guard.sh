#!/bin/bash
# Install the heat guard (see heat-guard for what it does). Safe to run again.
#
#   cd ~/frc5572-slicer/gateway/pi && sudo ./install-heat-guard.sh
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
[ "$(id -u)" = 0 ] || { echo "Run it with sudo: sudo ./install-heat-guard.sh"; exit 1; }

install -m 755 "$here/heat-guard" /usr/local/sbin/heat-guard
install -m 644 "$here/heat-guard.service" "$here/heat-guard.timer" /etc/systemd/system/

if [ ! -e /etc/default/heat-guard ]; then
  cat > /etc/default/heat-guard <<'EOF'
# Read by /usr/local/sbin/heat-guard every minute; changes apply at the next check.
WARN_C=75          # log a warning from this temperature (C)
CRIT_C=85          # emergency temperature (C)
CRIT_MINUTES=3     # minutes in a row at CRIT_C before stopping USB prints and shutting down
GW_CONFIG=/home/pi/frc5572-slicer/gateway/config.json
EOF
fi

systemctl daemon-reload
systemctl enable --now heat-guard.timer >/dev/null
echo "Heat guard installed. It checks every minute."
echo
/usr/local/sbin/heat-guard --status
echo
echo "Try it safely (no cancelling, no shutdown):"
echo "  echo 90000 > /tmp/fake-temp"
echo "  for i in 1 2 3; do sudo HEAT_GUARD_TEMP_FILE=/tmp/fake-temp HEAT_GUARD_STATE_DIR=/tmp/hg HEAT_GUARD_DRY_RUN=1 heat-guard; done"
echo "Warnings and actions: journalctl -t heat-guard"
