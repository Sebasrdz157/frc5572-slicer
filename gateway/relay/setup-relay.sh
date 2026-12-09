#!/bin/bash
# 5572 print relay: a small cloud server (Oracle Cloud free tier, Ubuntu 24.04)
# that gives the Pi a public address without Tailscale's own servers, which the
# district filter blocks. Everything runs over port 443. See README.md here.
#
#   Headscale  your own Tailscale coordination server  https://<hs host>
#              + its built-in relay (DERP) for when direct connections fail
#   Tailscale  joins this server to that private network, so it can reach the Pi
#   Caddy      HTTPS certificates; serves Headscale, and the public slicer
#              address https://<print host>/api/* -> Pi:8787
#
# Usage (as root, from this folder):
#   ./setup-relay.sh install <hs host> <print host>   e.g. hs.frc5572.org print.frc5572.org
#   ./setup-relay.sh link-pi                          after the Pi has joined
#   ./setup-relay.sh pi-key                           a new one-time key for the Pi
#   ./setup-relay.sh status
set -euo pipefail

HEADSCALE_VERSION=0.29.8
CONF=/etc/frc5572-relay.conf
ACL=/etc/headscale/acl.hujson
die() { echo "ERROR: $*" >&2; exit 1; }
say() { echo; echo "== $*"; }
[ "$(id -u)" = 0 ] || die "run with sudo"

user_id() { headscale users list -o json | jq -r --arg n "$1" '.[]? | select(.name == $n) | .id'; }
ensure_user() { [ -n "$(user_id "$1")" ] || headscale users create "$1" >/dev/null; }
new_key() {   # one-time key, valid for $2 (e.g. 1h)
  headscale preauthkeys create --user "$(user_id "$1")" --expiration "$2" -o json | jq -r '.key'
}

write_caddyfile() {   # $1 = where /api/* goes: "PI_IP" or empty while the Pi isn't linked
  local api
  if [ -n "$1" ]; then
    api="reverse_proxy $1:8787"
  else
    api="respond \`{\"error\":\"The print relay is up, but the Pi isn't connected to it yet.\"}\` 503"
  fi
  cat > /etc/caddy/Caddyfile <<EOF
# Written by setup-relay.sh. Re-run it rather than editing by hand.

http://$HS_HOST {
	handle /generate_204 {
		respond 204
	}
	handle * {
		redir https://{host}{uri}
	}
}

$HS_HOST {
	reverse_proxy 127.0.0.1:8080 {
		header_up True-Client-IP {remote_host}
		header_up X-Real-IP {remote_host}
	}
}

# Public address for the slicer. Only the gateway API goes through; nothing else on the Pi.
$PRINT_HOST {
	@api path /api/*
	handle @api {
		$api
	}
	handle {
		respond "5572 print relay" 404
	}
}
EOF
  caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile >/dev/null 2>&1 || die "Caddyfile didn't validate: caddy validate --config /etc/caddy/Caddyfile"
  systemctl reload caddy 2>/dev/null || systemctl restart caddy
}

open_port() {   # $1 proto, $2 port. Oracle's Ubuntu images block ports with iptables rules.
  if command -v ufw >/dev/null && ufw status | grep -q 'Status: active'; then
    ufw allow "$2/$1" >/dev/null
  else
    iptables -C INPUT -p "$1" --dport "$2" -j ACCEPT 2>/dev/null || iptables -I INPUT -p "$1" --dport "$2" -j ACCEPT
  fi
}

cmd_install() {
  HS_HOST=${1:-}; PRINT_HOST=${2:-}
  [ -n "$HS_HOST" ] && [ -n "$PRINT_HOST" ] || die "usage: $0 install <hs host> <print host>"
  grep -qi ubuntu /etc/os-release || echo "WARNING: written for Ubuntu 24.04; continuing anyway"
  ARCH=$(dpkg --print-architecture)
  case "$ARCH" in amd64|arm64) ;; *) die "unsupported architecture $ARCH";; esac

  say "1. Packages and automatic security updates"
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -q
  apt-get install -y -q curl jq caddy unattended-upgrades iptables-persistent >/dev/null
  dpkg-reconfigure -f noninteractive unattended-upgrades
  echo "   Done."

  say "2. Checking DNS points here"
  IP=$(curl -fsS4 https://ipv4.icanhazip.com | tr -d '[:space:]')
  echo "   This server's public IP: $IP"
  for h in "$HS_HOST" "$PRINT_HOST"; do
    got=$(getent ahostsv4 "$h" | awk 'NR==1 {print $1}')
    [ "$got" = "$IP" ] || die "$h points to '${got:-nothing}', not $IP. Add an A record ($h -> $IP, DNS only / grey cloud) and wait a few minutes."
    echo "   $h -> $IP"
  done
  printf 'HS_HOST=%s\nPRINT_HOST=%s\nPUBLIC_IP=%s\n' "$HS_HOST" "$PRINT_HOST" "$IP" > "$CONF"

  say "3. SSH and firewall"
  echo 'PasswordAuthentication no' > /etc/ssh/sshd_config.d/10-no-passwords.conf
  echo 'KbdInteractiveAuthentication no' >> /etc/ssh/sshd_config.d/10-no-passwords.conf
  systemctl reload ssh 2>/dev/null || systemctl reload sshd
  open_port tcp 80     # HTTPS certificates (Let's Encrypt) and redirect
  open_port tcp 443    # Headscale, relay, public address
  open_port udp 3478   # STUN: helps direct connections; optional
  command -v netfilter-persistent >/dev/null && netfilter-persistent save >/dev/null 2>&1 || true
  echo "   SSH keys only. Open: 80/tcp, 443/tcp, 3478/udp (also open these in Oracle's Security List)."

  say "4. Headscale $HEADSCALE_VERSION"
  if ! headscale version 2>/dev/null | grep -q "$HEADSCALE_VERSION"; then
    tmp=$(mktemp -d)
    deb="headscale_${HEADSCALE_VERSION}_linux_${ARCH}.deb"
    base="https://github.com/juanfont/headscale/releases/download/v${HEADSCALE_VERSION}"
    curl -fsSL -o "$tmp/$deb" "$base/$deb"
    curl -fsSL -o "$tmp/checksums.txt" "$base/checksums.txt"
    (cd "$tmp" && grep " $deb\$" checksums.txt | sha256sum -c --quiet) || die "checksum mismatch for $deb"
    apt-get install -y -q "$tmp/$deb" >/dev/null
    rm -rf "$tmp"
  fi
  echo "   $(headscale version 2>/dev/null | head -1)"

  say "5. Headscale settings"
  ex=/usr/share/doc/headscale/examples/config-example.yaml
  if [ -f "$ex" ]; then cp "$ex" /etc/headscale/config.yaml
  elif [ -f "$ex.gz" ]; then zcat "$ex.gz" > /etc/headscale/config.yaml
  else curl -fsSL -o /etc/headscale/config.yaml "https://raw.githubusercontent.com/juanfont/headscale/v${HEADSCALE_VERSION}/config-example.yaml"
  fi
  sed -i \
    -e "s#^server_url: .*#server_url: https://$HS_HOST#" \
    -e 's#^trusted_proxies: \[\]#trusted_proxies: ["127.0.0.1/32"]#' \
    -e '/^derp:/,/^disable_check_updates:/ {
          s#^    enabled: false#    enabled: true#
          s#^    ipv4: .*#    ipv4: '"$IP"'#
          /^    ipv6: /d
          s#^  urls:$#  urls: []#
          /controlplane\.tailscale\.com\/derpmap/d
          s#^  auto_update_enabled: true#  auto_update_enabled: false#
        }' \
    -e 's#^disable_check_updates: false#disable_check_updates: true#' \
    -e "/^policy:/,/^## DNS/ s#^  path: \"\"#  path: $ACL#" \
    -e 's#^  base_domain: example.com#  base_domain: tailnet.internal#' \
    -e '/^taildrop:/,/^[a-z]/ s#^  enabled: true#  enabled: false#' \
    /etc/headscale/config.yaml
  for want in "server_url: https://$HS_HOST" "    enabled: true" "    ipv4: $IP" "  urls: []" "  path: $ACL" "  base_domain: tailnet.internal"; do
    grep -qxF "$want" /etc/headscale/config.yaml || die "couldn't set '$want' in /etc/headscale/config.yaml (example config changed?)"
  done
  # Placeholder until the users exist (Headscale checks user names in the policy
  # at startup); step 7 replaces it with the real rules.
  [ -s "$ACL" ] || echo '{ "acls": [ { "action": "accept", "src": ["*"], "dst": ["*:*"] } ] }' > "$ACL"
  chown root:headscale "$ACL" 2>/dev/null || true; chmod 640 "$ACL"
  headscale configtest >/dev/null || die "headscale configtest failed: run 'sudo headscale configtest' to see why"
  # configtest runs as root and creates the database and DERP key as root;
  # the service runs as the headscale user and must own them.
  chown -R headscale:headscale /var/lib/headscale
  systemctl enable headscale >/dev/null 2>&1
  systemctl restart headscale
  echo "   Done."

  say "6. Caddy (HTTPS certificates)"
  write_caddyfile ""
  for i in $(seq 1 30); do
    curl -fsS "https://$HS_HOST/health" >/dev/null 2>&1 && break
    [ "$i" = 30 ] && die "https://$HS_HOST/health isn't answering. Check ports 80/443 in Oracle's Security List, then: journalctl -u caddy -n 50"
    sleep 3
  done
  echo "   https://$HS_HOST is up with a valid certificate."

  say "7. Access rules"
  ensure_user relay; ensure_user printpi
  # Only this relay may reach the Pi, and only the gateway (8787) and SSH (22).
  # Nothing may reach the relay over the private network.
  cat > "$ACL.new" <<'EOF'
// Written by setup-relay.sh. After changes: sudo headscale policy check --file /etc/headscale/acl.hujson && sudo systemctl reload headscale
{
  "acls": [
    { "action": "accept", "src": ["relay@"], "dst": ["printpi@:8787,22"] }
  ]
}
EOF
  headscale policy check --file "$ACL.new" || die "the access rules didn't pass 'headscale policy check' (left in $ACL.new)"
  mv "$ACL.new" "$ACL"; chown root:headscale "$ACL" 2>/dev/null || true; chmod 640 "$ACL"
  systemctl reload headscale
  echo "   relay -> printpi:8787 (gateway) and :22 (SSH). Everything else blocked."

  say "8. Joining this server to the private network"
  command -v tailscale >/dev/null || curl -fsSL https://tailscale.com/install.sh | sh >/dev/null
  if ! tailscale status >/dev/null 2>&1; then
    tailscale up --login-server "https://$HS_HOST" --authkey "$(new_key relay 1h)" --hostname relay --accept-dns=false
  fi
  echo "   relay is $(tailscale ip -4)"

  cmd_pi_key
}

cmd_pi_key() {
  [ -r "$CONF" ] && . "$CONF" || die "run install first"
  say "Key for the Pi (works once, for 24 hours)"
  key=$(new_key printpi 24h)
  cat <<EOF

   On the Pi:
     cd ~/frc5572-slicer && git pull
     sudo gateway/pi/join-relay.sh https://$HS_HOST
   and paste this key when it asks:

     $key

   Then back here:  sudo ./setup-relay.sh link-pi
EOF
}

cmd_link_pi() {
  [ -r "$CONF" ] && . "$CONF" || die "run install first"
  say "Finding the Pi"
  PI_IP=$(headscale nodes list -o json | jq -r '.[]? | select(.user.name == "printpi") | .ip_addresses[]' | grep -m1 '^100\.' || true)
  [ -n "$PI_IP" ] || die "the Pi hasn't joined yet. On the Pi: sudo gateway/pi/join-relay.sh https://$HS_HOST"
  echo "   printpi is $PI_IP"
  systemctl reload headscale
  write_caddyfile "$PI_IP"
  printf 'PI_IP=%s\n' "$PI_IP" >> "$CONF"
  sleep 2
  say "Testing the public address"
  if out=$(curl -fsS "https://$PRINT_HOST/api/health"); then
    echo "   https://$PRINT_HOST/api/health -> $out"
    echo
    echo "   Put https://$PRINT_HOST in the slicer (Printers -> Account -> Gateway address)."
  else
    echo "   No answer yet. Check on the Pi: systemctl status print-gateway, and sudo ufw status (8787 on tailscale0)."
  fi
}

cmd_status() {
  [ -r "$CONF" ] && . "$CONF" || die "run install first"
  echo "Headscale: $(systemctl is-active headscale)   Caddy: $(systemctl is-active caddy)"
  headscale nodes list
  curl -fsS "https://$PRINT_HOST/api/health" && echo || echo "public address not answering"
}

case "${1:-}" in
  install) shift; cmd_install "$@" ;;
  link-pi) cmd_link_pi ;;
  pi-key)  cmd_pi_key ;;
  status)  cmd_status ;;
  *) sed -n '2,20p' "$0"; exit 1 ;;
esac
