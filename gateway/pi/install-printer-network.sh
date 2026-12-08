#!/bin/bash
# One-radio printer Wi-Fi for the 5572 print gateway Pi (gateway/README.md, step 2).
#
# The built-in radio keeps its normal job (wlan0 joins the guest or home Wi-Fi)
# and also hosts a private network, "5572-printers", for the K1C, AD5M Pro and A1.
#
#   cd ~/frc5572-slicer/gateway/pi && sudo ./install-printer-network.sh
#   sudo reboot
#
# Nothing on the live network changes until the reboot, so an SSH session over
# Wi-Fi won't drop halfway through. Safe to run again.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
[ "$(id -u)" = 0 ] || { echo "Run it with sudo: sudo ./install-printer-network.sh"; exit 1; }
command -v nmcli >/dev/null || { echo "Needs NetworkManager (standard on Raspberry Pi OS Bookworm and newer)."; exit 1; }
command -v iw >/dev/null || apt-get install -y iw
[ -e /sys/class/net/wlan0 ] || { echo "No wlan0 Wi-Fi interface found."; exit 1; }

echo
echo "== 1. Can this Wi-Fi chip be a client and an access point at once?"
combos=$(iw list | grep -A8 'valid interface combinations' || true)
echo "$combos" | sed 's/^/   /'
if ! echo "$combos" | grep -Eq 'managed.*AP|AP.*managed'; then
  echo "   No: this chip can't do both. Use a second Wi-Fi adapter or a travel router instead."
  exit 1
fi
echo "   Yes."

echo
echo "== 2. Where does this Pi get internet?"
echo "   1) Wi-Fi (guest or home Wi-Fi). The printer network follows its channel."
echo "   2) Something else (LTE modem, Ethernet). The radio is all the printers'."
read -rp "   Choose 1 or 2 [1]: " choice
if [ "${choice:-1}" = 2 ]; then MODE=fixed; else MODE=follow; fi
cat > /etc/default/printer-ap <<EOF
# Read by /usr/local/sbin/printer-ap-sync. Change, then: sudo systemctl start printer-ap-sync
MODE=$MODE     # follow = internet over wlan0; fixed = internet another way
CHANNEL=6         # printer network channel in fixed mode (1, 6 or 11)
EOF
echo "   Saved /etc/default/printer-ap (MODE=$MODE)."

echo
echo "== 3. Printer network"
if nmcli -t -f NAME connection show | grep -qx printers; then
  echo "   'printers' already exists; keeping its name and password, moving it to uap0."
  nmcli connection modify printers connection.interface-name uap0 connection.autoconnect no \
    802-11-wireless.mode ap 802-11-wireless.band bg
else
  read -rp "   Network name [5572-printers]: " ssid
  ssid=${ssid:-5572-printers}
  while true; do
    read -rsp "   Password (12+ characters; the printers need it, nobody else): " psk; echo
    read -rsp "   Same password again: " psk2; echo
    [ "$psk" = "$psk2" ] && [ ${#psk} -ge 12 ] && [ ${#psk} -le 63 ] && break
    echo "   They didn't match, or it isn't 12-63 characters. Try again."
  done
  nmcli connection add type wifi ifname uap0 con-name printers autoconnect no ssid "$ssid" \
    802-11-wireless.mode ap 802-11-wireless.band bg 802-11-wireless.channel 6 \
    ipv4.method shared ipv4.addresses 10.55.72.1/24 ipv6.method disabled \
    wifi-sec.key-mgmt wpa-psk wifi-sec.proto rsn wifi-sec.pairwise ccmp wifi-sec.group ccmp \
    wifi-sec.pmf disable wifi-sec.psk "$psk" >/dev/null
  unset psk psk2
  echo "   Created '$ssid' at 10.55.72.1 (WPA2)."
fi

echo
echo "== 4. Uplink Wi-Fi connections"
while IFS=: read -r uuid type; do
  [ "$type" = 802-11-wireless ] || continue
  name=$(nmcli -g connection.id connection show "$uuid")
  [ "$name" = printers ] && continue
  [ "$(nmcli -g 802-11-wireless.mode connection show "$uuid")" = ap ] && continue
  # Keep client connections on wlan0 so NetworkManager never tries them on uap0
  nmcli connection modify "$uuid" connection.interface-name wlan0
  if [ "$MODE" = follow ]; then
    # The A1 only does 2.4 GHz, and the printer network shares the uplink's channel
    nmcli connection modify "$uuid" 802-11-wireless.band bg
    echo "   '$name': wlan0 only, 2.4 GHz"
  else
    # The radio belongs to the printers now; joining another Wi-Fi would fight over the channel
    nmcli connection modify "$uuid" connection.autoconnect no
    echo "   '$name': won't connect automatically any more (internet comes another way)"
  fi
done < <(nmcli -t -f UUID,TYPE connection show)

echo
echo "== 5. Firewall"
if command -v ufw >/dev/null && ufw status | grep -q 'Status: active'; then
  ufw allow in on uap0 to any port 67 proto udp comment 'printer Wi-Fi DHCP' >/dev/null
  ufw allow in on uap0 to any port 53 comment 'printer Wi-Fi DNS' >/dev/null
  echo "   Printers may ask the Pi for an address (DHCP) and names (DNS). Nothing else."
  if grep -q '^DEFAULT_FORWARD_POLICY="DROP"' /etc/default/ufw; then
    echo "   Printers can't reach the internet through the Pi (forwarding is blocked)."
  else
    echo "   WARNING: ufw forwarding isn't DROP, so printers could reach the internet."
    echo "   Set DEFAULT_FORWARD_POLICY=\"DROP\" in /etc/default/ufw, then: sudo ufw reload"
  fi
else
  echo "   ufw isn't active. Turn it on first (README, Pi security checklist)."
fi

echo
echo "== 6. Installing"
install -m 755 "$here/printer-ap-iface" "$here/printer-ap-sync" /usr/local/sbin/
install -m 644 "$here/printer-ap-iface.service" "$here/printer-ap-sync.service" "$here/printer-ap-sync.timer" /etc/systemd/system/
install -m 755 "$here/90-printer-ap" /etc/NetworkManager/dispatcher.d/
rm -f /var/lib/printer-ap/disabled /var/lib/printer-ap/failures
systemctl daemon-reload
systemctl enable printer-ap-iface.service printer-ap-sync.timer >/dev/null
echo "   Done."

cat <<'EOF'

Now reboot:  sudo reboot

About 2 minutes after it's back:
  journalctl -t printer-ap        what the printer network did
  nmcli device                    wlan0 = uplink, uap0 = printers
  iw dev                          both on the same channel

If the Pi doesn't come back online within ~5 minutes: the safety net turns the
printer network off after 3 failed tries, so wait a little longer. To undo it
all: sudo systemctl disable --now printer-ap-sync.timer printer-ap-iface.service,
then sudo reboot.
EOF
