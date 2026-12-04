# 5572 print gateway

A small Node.js server that runs on a Raspberry Pi next to the printers. The
slicer's **Printers** and **Send to printer** buttons talk to it; it talks to
each printer in that printer's own way.

```
5572 Slicer (GitHub Pages)
   │  HTTPS + team token
   ▼
Tailscale Funnel   ──►  Raspberry Pi: gateway (port 8787, localhost only)
                            ├── Prusa MK3S+      USB  → OctoPrint on the Pi
                            ├── Creality K1C     Pi's printer Wi-Fi → Moonraker
                            ├── Flashforge AD5M  Pi's printer Wi-Fi → Flashforge LAN API
                            └── Bambu A1         Pi's printer Wi-Fi → MQTT + FTPS (LAN mode)
   uplink to the internet: LTE modem (recommended) or school guest Wi-Fi
```

Nothing on the school network is opened up. The Pi only makes outbound
connections (to Tailscale), and the printers sit on the Pi's own private Wi-Fi.

| Printer | Gateway type | What the printer needs | Status |
|---|---|---|---|
| Prusa MK3S+ | `octoprint` | USB cable to the Pi; OctoPrint installed on the Pi | Standard OctoPrint API |
| Creality K1C | `moonraker` | Root it (Settings → Root in recent firmware), then install Moonraker with the community "Creality Helper Script" | Standard Moonraker API |
| Flashforge AD5M Pro | `flashforge` | LAN-only mode on; note the check code and serial number | Community-documented API: **verify on the printer** |
| Bambu A1 | `bambu` | LAN Only mode on; note the access code and serial number | Community-documented protocol: **verify on the printer** |

Each connector has only been tested against the pretend printers in
`config.mock.json`. Expect to fix small details (field names, file paths) the
first time each real printer is connected; run with `DEBUG=1` to log raw
Flashforge responses.

## Shopping list

- Raspberry Pi 4 or 5 (2 GB+), power supply, 32 GB microSD card
- A **second Wi-Fi adapter** (USB, with a driver built into Linux, about $15) only if the Pi uses Wi-Fi for internet: the Pi's built-in Wi-Fi hosts the printer network and the USB adapter joins the uplink
- **LTE USB modem or hotspot + data-only SIM** (recommended; about $10–20/month). Sending G-code and camera snapshots uses very little data.
- USB webcam for the MK3S+ (the other three have built-in cameras)
- USB cable for the MK3S+

## Why LTE instead of the guest Wi-Fi

The school guest network is off during school hours (8:55–4:25), drops daily
and needs a "click to accept" page. A headless Pi can't click that page, so you'd
need a script to re-accept after every drop, and remote printing would only work
after school. An LTE uplink avoids all three problems. If you do use the guest
Wi-Fi, keep the gateway running anyway; the slicer shows printers as unreachable
while the uplink is down.

## Setup

### 1. Pi basics
1. Flash **Raspberry Pi OS Lite (64-bit)** with Raspberry Pi Imager. In its settings, set a hostname (`printpi`), a user, and turn on SSH.
2. Install Node.js 22 and git:
   ```bash
   curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
   sudo apt install -y nodejs git
   ```

### 2. Printer Wi-Fi network (for the K1C, AD5M Pro and A1)
Create a private access point on the Pi's built-in Wi-Fi (`wlan0`) with NetworkManager:
```bash
sudo nmcli con add type wifi ifname wlan0 con-name printers autoconnect yes ssid 5572-printers \
  802-11-wireless.mode ap 802-11-wireless.band bg ipv4.method shared ipv4.addresses 10.55.72.1/24 \
  wifi-sec.key-mgmt wpa-psk wifi-sec.psk 'CHOOSE-A-LONG-PASSWORD'
sudo nmcli con up printers
```
Join each printer to `5572-printers`, then give each one a fixed address so
`config.json` stays correct. Find their MAC addresses with `ip neigh` and add
reservations (for example `10.55.72.11` K1C, `.12` AD5M Pro, `.14` A1) in
`/etc/NetworkManager/dnsmasq-shared.d/printers.conf`:
```
dhcp-host=AA:BB:CC:DD:EE:01,10.55.72.11
dhcp-host=AA:BB:CC:DD:EE:02,10.55.72.12
dhcp-host=AA:BB:CC:DD:EE:04,10.55.72.14
```
Then `sudo systemctl restart NetworkManager`.

### 3. Uplink
- **LTE modem:** most USB modems show up as a wired network interface and just work. Check with `ip a` and `ping -c3 1.1.1.1`.
- **Guest Wi-Fi with the second adapter (`wlan1`):** `sudo nmcli dev wifi connect "GUEST-SSID" ifname wlan1`. The accept page still needs handling; see above.

### 4. OctoPrint for the MK3S+
Easiest: install with the official script (`OctoPrint` in a Python venv) or use
`docker run -d --device /dev/ttyACM0 -p 127.0.0.1:5000:5000 octoprint/octoprint`.
Connect it to the printer, then copy the API key from **Settings → API** into
`config.json`. For the webcam, OctoPrint's camera stack (or `mjpg-streamer`)
serves `http://127.0.0.1:8080/?action=snapshot`.

### 5. The gateway
```bash
git clone https://github.com/Sebasrdz157/frc5572-slicer.git
cd frc5572-slicer/gateway
npm install --omit=dev
cp config.example.json config.json
openssl rand -hex 24          # paste the output into "tokens" in config.json
nano config.json              # printer addresses, serials, access codes, API keys
npm test                      # self-test with pretend printers
node server.js                # try it; Ctrl+C to stop
```
`config.json` holds the access codes and team token, so it's ignored by git and
should never be committed.

Run it at boot with systemd. Create `/etc/systemd/system/print-gateway.service`
(change `pi` to your user):
```ini
[Unit]
Description=5572 print gateway
After=network-online.target
Wants=network-online.target

[Service]
User=pi
WorkingDirectory=/home/pi/frc5572-slicer/gateway
ExecStart=/usr/bin/node server.js
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
```
```bash
sudo systemctl enable --now print-gateway
journalctl -u print-gateway -f      # logs
```

### 6. Tailscale Funnel (the "reverse proxy")
Funnel gives the gateway a permanent public HTTPS address such as
`https://printpi.tail1234.ts.net`, with no domain to buy. The Pi dials out to
Tailscale, so it works behind LTE or guest Wi-Fi. Students don't install
anything; the address is public and the team token protects it. Encryption
runs all the way to the Pi, so Tailscale can't read the traffic.

1. Make a free account at [tailscale.com](https://tailscale.com).
2. On the Pi:
   ```bash
   curl -fsSL https://tailscale.com/install.sh | sh
   sudo tailscale up          # open the link it prints and approve the Pi
   ```
3. In the Tailscale admin console:
   - **DNS:** turn on **MagicDNS** and **HTTPS Certificates**.
   - **Machines → printpi → ⋯ → Disable key expiry.** Otherwise the Pi drops off after 180 days.
4. Publish the gateway (if it asks to enable Funnel, open the link and allow it):
   ```bash
   sudo tailscale funnel --bg 8787
   tailscale funnel status    # shows the public https://….ts.net address
   ```
5. From any computer: `https://<that address>/api/health` should show `{"ok":true,...}`.

The setting survives reboots. To take the gateway offline: `sudo tailscale funnel --https=443 off`.

Install Tailscale on mentors' computers too, and they can `ssh pi@printpi`
from anywhere, even once the Pi is at school.

*Alternative:* a Cloudflare Tunnel also works, but needs a domain on Cloudflare
(`cloudflared` → public hostname → `http://localhost:8787`).

### 7. Connect the slicer
Open the slicer → **Printers** → **Connection**. Enter the Funnel address
(`https://printpi.….ts.net`) and the team token. Each person does this once
per browser. If the slicer is ever served from another site (for example
inside the Parts Tracker), add that site's address to `allowedOrigins` in
`config.json` and restart the gateway (`sudo systemctl restart print-gateway`).

## Security notes

- Every request except `/api/health` needs the team token. Share it only with
  students allowed to print, and change it in `config.json` (then restart the
  service) if it leaks. You can list several tokens, for example one per
  subteam, and remove one without affecting the others.
- Only origins in `allowedOrigins` (the slicer's GitHub Pages address) can call
  the gateway from a browser.
- The gateway listens on `127.0.0.1` only; it's reachable from outside only
  through the tunnel.
- **Fire safety:** don't start a print remotely unless someone can watch the
  camera and stop the printer. Keep thermal-runaway protection on (it is on
  by default on all four printers).

## Trying it without printers

```bash
npm run mock         # four pretend printers on http://127.0.0.1:8787, token in config.mock.json
node ../scripts/serve.mjs 8080   # the slicer at http://localhost:8080/frc5572-slicer/
```
In the slicer, open **Printers → Connection** and enter `http://127.0.0.1:8787`
with the token `mock-team-token-for-local-testing`.

## API

| Method | Path | |
|---|---|---|
| GET | `/api/health` | No token. `{ ok, printers }` |
| GET | `/api/printers` | `{ printers: [{ id, name, model, camera, status }] }` |
| GET | `/api/printers/:id/status` | One printer |
| POST | `/api/printers/:id/upload?filename=x.gcode&start=1` | Body is the raw file. `start=1` begins printing; refused with 409 if the printer is busy |
| POST | `/api/printers/:id/pause` · `resume` · `cancel` | |
| GET | `/api/printers/:id/snapshot` | One camera frame |

`status` is `{ state, progress (0–1), file, remainingSec, nozzle, bed, message }`
with `state` one of `idle`, `printing`, `paused`, `finished`, `error`, `offline`.
