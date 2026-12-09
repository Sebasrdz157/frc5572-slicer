# 5572 print relay (Oracle Cloud + Headscale)

The district's web filter blocks Tailscale's own servers, so Tailscale Funnel
can't give the Pi a public address from the school guest Wi-Fi. This relay
replaces those servers with a small free cloud server the team controls.
Everything goes over port 443, like ordinary HTTPS.

```
5572 Slicer ──HTTPS──► print.frc5572.org ─┐
                                          │  Oracle Cloud server (free tier)
                                          │    Caddy      certificates, public address
                                          │    Headscale  own Tailscale coordination server + relay
Pi (school guest Wi-Fi) ──443 outward─────┘    Tailscale  private link to the Pi
```

- Only `https://print…/api/*` is public, and it goes only to the gateway on the Pi.
- The private network's rules let the relay reach the Pi's gateway (8787) and SSH (22), nothing else.
- The server accepts SSH keys only, installs security updates automatically, and opens only 80, 443 and 3478.

You'll need:
- someone who can add two DNS records to `frc5572.org` in the team's Cloudflare account
- about an hour

## 1. Oracle Cloud account

1. Sign up at [cloud.oracle.com](https://cloud.oracle.com) (Free Tier). They ask for a card to verify you; Always Free resources aren't charged.
2. **Home region** is permanent. Pick one near you, for example *US South (Dallas)*.
3. *Recommended:* **Billing → Upgrade to Pay As You Go.** Oracle may reclaim Always Free servers that sit almost idle for a week, and this relay is mostly idle. A Pay As You Go account isn't reclaimed and is still free within the Always Free limits. Then set a budget alert of $1 (**Billing → Budgets**) so you'd hear about any charge.

## 2. The server

**Compute → Instances → Create instance:**

| Setting | Choose |
|---|---|
| Image | **Canonical Ubuntu 24.04** |
| Shape | **VM.Standard.A1.Flex**, 1 OCPU, 6 GB (Always Free). If it says "out of capacity", use **VM.Standard.E2.1.Micro** (also Always Free). |
| Networking | Keep the default new network; **Assign a public IPv4 address**: yes |
| SSH keys | **Paste public key**: the contents of `C:\Users\<you>\.ssh\id_ed25519.pub` on your PC (`Get-Content $env:USERPROFILE\.ssh\id_ed25519.pub`). Add every mentor PC that should manage it. |

Write down the **Public IP address** once it's running.

**Open the ports:** on the instance page, click the subnet, then **Security Lists → Default Security List → Add Ingress Rules**. Add three rules, all with source `0.0.0.0/0`:

| Protocol | Destination port | Why |
|---|---|---|
| TCP | 80 | HTTPS certificates |
| TCP | 443 | Everything else |
| UDP | 3478 | Helps direct connections (optional) |

## 3. DNS

In the team's Cloudflare account, open `frc5572.org` → **DNS → Add record**. Add two records:

| Type | Name | IPv4 address | Proxy status |
|---|---|---|---|
| A | `hs` | the server's public IP | **DNS only** (grey cloud) |
| A | `print` | the server's public IP | **DNS only** (grey cloud) |

**DNS only** matters: Headscale doesn't work through Cloudflare's proxy.

## 4. Set up the server

From your PC:
```powershell
ssh ubuntu@<public IP>
```
Then on the server:
```bash
git clone https://github.com/Sebasrdz157/frc5572-slicer.git
cd frc5572-slicer/gateway/relay
sudo ./setup-relay.sh install hs.frc5572.org print.frc5572.org
```
It takes a few minutes. It:
- checks that DNS points to this server
- locks down SSH and opens the ports
- installs Headscale (checksum-verified) and Caddy
- gets HTTPS certificates
- sets the access rules
- joins the server to the private network

At the end it prints a **one-time key for the Pi**, valid for 24 hours. `sudo ./setup-relay.sh pi-key` makes a new one.

## 5. Move the Pi over

The Pi needs internet: guest Wi-Fi, home Wi-Fi or a phone hotspot. Use the Pi's own keyboard and monitor, because the old Tailscale SSH connection drops during this step.
```bash
cd ~/frc5572-slicer && git pull
sudo gateway/pi/join-relay.sh https://hs.frc5572.org
```
Paste the key when it asks.

The script:
- turns off the old Funnel address and leaves Tailscale's servers
- joins the relay
- lets only the private network reach the gateway's port in the firewall
- restarts the gateway

## 6. Connect the two

On the server:
```bash
sudo ./setup-relay.sh link-pi
```
It finds the Pi, points `https://print.frc5572.org` at it and tests it. ✅ `{"ok":true,...}`

In the slicer: **Printers → Account → Gateway address** = `https://print.frc5572.org`.

## Day to day

| Task | Command |
|---|---|
| Is it all working? | `sudo ./setup-relay.sh status` (on the server) |
| SSH to the Pi from anywhere | `ssh -J ubuntu@<public IP> pi@<Pi's 100.x address>` (your key must be on both) |
| Logs | `journalctl -u headscale -n 50`, `journalctl -u caddy -n 50` |
| Server's IP changed | Update the two DNS records, then `sudo ./setup-relay.sh install …` again |

## If something fails

- **`… points to 'nothing'`:** the DNS records aren't there yet, or are still proxied (orange cloud). Fix them and wait a few minutes.
- **`/health isn't answering`:** ports 80/443 aren't open in the Oracle Security List (section 2).
- **The Pi can't reach `https://hs.frc5572.org/health` at school:** the district filter blocks that address too. Ask IT to allow `hs.frc5572.org` and `print.frc5572.org`, which is a much smaller request than all of Tailscale. Or use a phone hotspot or LTE for the Pi.
