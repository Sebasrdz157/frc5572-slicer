#!/bin/bash
# Move the Pi from Tailscale's servers (blocked by the district filter) to the
# team's own relay server (gateway/relay/). Run on the Pi's own keyboard, or
# over SSH from home: this drops any SSH session that goes through Tailscale.
#
#   sudo gateway/pi/join-relay.sh https://hs.frc5572.org
#   (paste the key printed by "setup-relay.sh install" or "setup-relay.sh pi-key")
set -euo pipefail
HS=${1:-}
GW=/home/pi/frc5572-slicer/gateway
die() { echo "ERROR: $*" >&2; exit 1; }
[ "$(id -u)" = 0 ] || die "run with sudo"
[[ "$HS" == https://* ]] || die "usage: sudo $0 https://<hs host>"
command -v tailscale >/dev/null || die "Tailscale isn't installed"
command -v ufw >/dev/null && ufw status | grep -q 'Status: active' || die "turn on the firewall first (README: Pi security checklist)"
curl -fsS "$HS/health" >/dev/null || die "can't reach $HS/health. Is the Pi online, and is the relay set up?"

read -rsp "Key from the relay (input hidden): " KEY; echo
[ -n "$KEY" ] || die "no key given"

echo "== Leaving Tailscale's servers (turns off the old Funnel address)"
tailscale serve reset 2>/dev/null || true
tailscale logout 2>/dev/null || true

echo "== Joining the team relay"
# --accept-dns=false: keep the Pi's normal DNS, so the guest Wi-Fi's accept page still works
tailscale up --login-server "$HS" --authkey "$KEY" --hostname printpi --accept-dns=false --reset
unset KEY
PI_IP=$(tailscale ip -4)
echo "   printpi is $PI_IP"

echo "== Letting the relay reach the gateway"
# The gateway listens on every interface, but the firewall only lets port 8787
# in from the private network (tailscale0), and the relay's access rules only
# let the relay server itself through.
ufw allow in on tailscale0 to any port 8787 proto tcp comment 'print relay -> gateway' >/dev/null
node -e '
  const fs = require("fs"), f = process.argv[1];
  const c = JSON.parse(fs.readFileSync(f, "utf8"));
  if (c.host !== "0.0.0.0") { c.host = "0.0.0.0"; fs.writeFileSync(f, JSON.stringify(c, null, 2) + "\n"); console.log("   gateway now listens for the relay (firewall-limited)"); }
' "$GW/config.json"
chmod 600 "$GW/config.json"
systemctl restart print-gateway
sleep 2
curl -fsS http://127.0.0.1:8787/api/health >/dev/null && echo "   gateway is running" || echo "   WARNING: gateway didn't answer; journalctl -u print-gateway -n 30"

cat <<EOF

Done. On the relay server:  sudo ./setup-relay.sh link-pi

SSH from home now goes through the relay (it no longer works over Tailscale.com):
  ssh -J ubuntu@<relay public IP> pi@$PI_IP
EOF
