# 5572 print gateway

A small Node.js server that runs on a Raspberry Pi next to the printers. The
slicer's **Printers** and **Send to printer** buttons talk to it; it talks to
each printer in that printer's own way.

```
5572 Slicer (GitHub Pages)
   │  HTTPS + team sign-in (login.frc5572.org)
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
- *Optional:* a **second Wi-Fi adapter** (USB, about $15) or a **travel router** (about $25), only if the one-radio printer network in step 2 turns out unreliable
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
3. **Fan and heat guard.** Wire a 5 V fan to pins 4 (5 V) and 6 (GND). As a backup
   in case it fails, install the heat guard (once the repo is cloned in step 5):
   ```bash
   cd ~/frc5572-slicer/gateway/pi && sudo ./install-heat-guard.sh
   ```
   It checks every minute. At 75 °C it logs a warning. After 3 minutes at 85 °C it
   cancels any USB (OctoPrint) print, turns that printer's heaters off and shuts the
   Pi down, so the printer isn't left hot with no one controlling it. Check with
   `heat-guard --status`; see warnings with `journalctl -t heat-guard`; change the
   limits in `/etc/default/heat-guard`.

### 2. Printer Wi-Fi network (for the K1C, AD5M Pro and A1)
The printers get their own private Wi-Fi, hosted by the Pi. They can't reach the
internet or the school network, and the Pi only lets them ask it for an address.

**One radio (no extra hardware).** The Pi's built-in Wi-Fi keeps joining the
guest or home Wi-Fi as `wlan0` and also hosts the printer network as `uap0`.
One radio can only use one channel, so the printer network follows the guest
Wi-Fi's channel (2.4 GHz only, which the A1 needs anyway). It pauses while the
guest Wi-Fi is down, and the printers rejoin by themselves when it's back.
```bash
cd ~/frc5572-slicer/gateway/pi
sudo ./install-printer-network.sh     # asks a few questions; changes nothing live
sudo reboot
```
After the reboot, `journalctl -t printer-ap` shows what it did. If starting the
printer network ever knocks the Pi off the uplink three times in a row, it
turns itself off so the Pi stays reachable. With an LTE modem or Ethernet for
internet, pick option 2 in the installer and the radio is all the printers'.

**If one radio turns out flaky:** plug a travel router into the Pi's Ethernet
port and let it host `5572-printers` instead, or add a USB Wi-Fi adapter.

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
- **Guest Wi-Fi:** `sudo nmcli dev wifi connect "GUEST-SSID" ifname wlan0`, then `sudo nmcli con modify "GUEST-SSID" 802-11-wireless.band bg` (2.4 GHz, for the printer network). The accept page still needs handling; see above.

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
openssl rand -hex 24          # run once per person; see "Access tokens" below
nano config.json              # printer addresses, serials, access codes, API keys
npm test                      # self-test with pretend printers
node server.js                # try it; Ctrl+C to stop
```
`config.json` holds the access codes and everyone's tokens, so it's ignored by git and
should never be committed.

#### Access tokens
Until team sign-in (step 7) is set up, each person gets **their own** token.
Then the log shows who sent or cancelled each print, and you can remove one
person without changing anyone else's. In `config.json`:
```json
"tokens": [
  { "name": "Sebastian", "token": "<openssl rand -hex 24>" },
  { "name": "Alex",      "token": "<openssl rand -hex 24>" },
  { "name": "Lab TV",    "token": "<openssl rand -hex 24>", "access": "view" }
]
```
- `"access": "view"` can watch printers and cameras but can't send, pause or cancel.
  Leave it out (or use `"print"`) for people who print.
- Give each token to its owner privately (in person or a direct message), never in a group chat.
- To remove someone: delete their line, then `sudo systemctl restart print-gateway`.
- Students type the token in the slicer under **Printers → Account**. It's forgotten
  when the browser closes unless they tick **Remember on this computer**. Tell
  them to leave that off on shared school computers.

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
> **At school, use the relay instead.** The district filter blocks Tailscale's servers, so Funnel only works on
> networks that allow it (home, a phone hotspot, LTE). For the school guest Wi-Fi, set up the team's own relay
> on a free Oracle Cloud server: [relay/README.md](relay/README.md). It gives the address `https://print.frc5572.org`.

Funnel gives the gateway a permanent public HTTPS address such as
`https://printpi.tail1234.ts.net`, with no domain to buy. The Pi dials out to
Tailscale, so it works behind LTE or guest Wi-Fi. Students don't install
anything; the address is public and team sign-in protects it. Encryption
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

### 7. Team sign-in (Auth0), later
Students sign in with their team Google account, the same `login.frc5572.org`
used by the Parts Tracker and Inventory Tracker. What each person may do comes
from their Google group, so nobody shares a password or token.

Someone with admin access to the team's Auth0 tenant does this once:

1. **Applications → APIs → Create API.** Name `Print gateway`, identifier
   `https://printers.frc5572.org`, signing algorithm RS256.
   - **Settings:** turn on **Enable RBAC** and **Add Permissions in the Access Token**.
   - **Permissions:** add `view:printers` (see printers and cameras) and
     `print:printers` (send, pause, resume, cancel).
2. **User Management → Roles:** give the permissions to the synced `[GROUP] …`
   roles. For example `view:printers` for every student role, and both
   permissions for Mentors and the subteams that print.
3. **Applications → Create Application → Single Page Application**, named `5572 Slicer`.
   - Allowed Callback URLs, Allowed Logout URLs and Allowed Web Origins:
     `https://sebasrdz157.github.io, http://localhost:8080`
   - **Refresh Token Rotation:** on. The slicer and the login page are on
     different sites, so the browser blocks the usual hidden-frame refresh.
   - **Connections:** Google only, same as the other team apps.
4. Put the application's **Client ID** and the Funnel address in
   `site/js/remote-config.js`, then commit. The client ID isn't secret.
5. On the Pi, add this to `config.json` and restart the gateway
   (`sudo systemctl restart print-gateway`):
   ```json
   "auth0": { "domain": "login.frc5572.org", "audience": "https://printers.frc5572.org" }
   ```

`tokens` can stay as a fallback (for testing or if Auth0 is down) or be removed. The gateway needs at least one of `auth0` or `tokens`.

### 8. Connect the slicer
Open the slicer → **Printers** → **Sign in**. If the gateway address isn't set
in `remote-config.js` yet, open **Account → Gateway address and access token**
and enter it (and your access token, until sign-in is set up). If the slicer is ever served from another site (for example
inside the Parts Tracker), add that site's address to `allowedOrigins` in
`config.json` and to the Auth0 application's URLs, then restart the gateway.

## Security notes

- Every request except `/api/health` needs a sign-in or an access token. The
  gateway checks each sign-in's signature against `login.frc5572.org`'s public
  keys, plus its expiry and audience, so a sign-in for another team app doesn't
  work here. Viewing needs `view:printers`; anything that moves a printer needs
  `print:printers`. Removing someone from the Google group removes their access
  once their current sign-in expires (Auth0's access-token lifetime, 24 h by default).
- The log (`journalctl -u print-gateway`) records who sent, paused or cancelled each print.
- Access tokens are 48 random characters, far too many to guess. Treat each one
  like a password. If one leaks, delete or replace that line in `config.json`
  and restart the service. Wrong tokens are logged as `denied …`.
- Only origins in `allowedOrigins` (the slicer's GitHub Pages address) can call
  the gateway from a browser.
- The gateway listens on `127.0.0.1` only; it's reachable from outside only
  through the tunnel.
- **Fire safety:** don't start a print remotely unless someone can watch the
  camera and stop the printer. Keep thermal-runaway protection on (it is on
  by default on all four printers).

## Pi security checklist
Run these on the Pi after setup, and again after any big change:

| Check | Command | Expect |
|---|---|---|
| Only key logins over SSH | `sudo sshd -T \| grep -i passwordauthentication` | `passwordauthentication no` |
| Firewall on | `sudo ufw status` | `Status: active` |
| Gateway only on localhost | `ss -tlnp \| grep 8787` | `127.0.0.1:8787`, not `0.0.0.0` |
| Only the gateway is public | `tailscale funnel status` | just `proxy http://127.0.0.1:8787` |
| Security updates on | `systemctl is-enabled unattended-upgrades` | `enabled` |
| Secrets not readable by others | `ls -l ~/frc5572-slicer/gateway/config.json` | `-rw-------` (fix: `chmod 600 config.json`) |

**OctoPrint:** once the Pi is at school, don't leave OctoPrint open to the
school network. Allow it only over Tailscale, so only mentors' computers with
Tailscale can open it:
```bash
sudo ufw delete allow from 192.168.0.0/16 to any port 5000
sudo ufw delete allow from 10.0.0.0/8 to any port 5000
sudo ufw allow in on tailscale0 to any port 5000
```
Then open it at `http://printpi:5000` from a computer signed in to Tailscale.
The gateway reaches OctoPrint on `127.0.0.1`, so this doesn't affect printing.

## Trying it without printers

```bash
npm run mock         # four pretend printers on http://127.0.0.1:8787, token in config.mock.json
node ../scripts/serve.mjs 8080   # the slicer at http://localhost:8080/frc5572-slicer/
```
In the slicer, open **Printers → Account → Gateway address and access token**
and enter `http://127.0.0.1:8787` with the token `mock-team-token-for-local-testing` (can print) or
`mock-view-only-token-for-testing` (view only).

## API

| Method | Path | |
|---|---|---|
| GET | `/api/health` | No sign-in. `{ ok, printers }` |
| GET | `/api/me` | `{ email, name, kind, permissions }` |
| GET | `/api/printers` | `{ printers: [{ id, name, model, camera, status }] }` |
| GET | `/api/printers/:id/status` | One printer |
| POST | `/api/printers/:id/upload?filename=x.gcode&start=1` | Body is the raw file. `start=1` begins printing; refused with 409 if the printer is busy |
| POST | `/api/printers/:id/pause` · `resume` · `cancel` | |
| GET | `/api/printers/:id/snapshot` | One camera frame |

`status` is `{ state, progress (0–1), file, remainingSec, nozzle, bed, message }`
with `state` one of `idle`, `printing`, `paused`, `finished`, `error`, `offline`.
