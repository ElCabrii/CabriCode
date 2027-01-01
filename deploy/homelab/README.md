# CabriCode Homelab Stack (Control Plane + Dedicated Agent Box + Proxmox T3OS Sandboxes)

Minimal 3-node local setup for running CabriCode Cloud reachable from anywhere (including your phone)
with isolated agent boxes and local CI, without tying up a Windows workstation.

## Architecture

1. **Control Plane (e.g., spare low-power laptop with 12 GB RAM)**
   - Runs `deploy/docker-compose.yml` with `COMPOSE_PROFILES=cloudflared` (zero open router ports,
     works behind home NAT, built-in laptop battery acts as a UPS for Postgres).
   - Never runs autonomous coding agents.
2. **Primary Always-On Agent Worker (e.g., dedicated Linux box / ROG Ally Z1 Extreme)**
   - Keeps its existing Linux install with T3OS-style keep-awake, raised `inotify` limits, and zram.
   - Runs `cabricode` linked to your Control Plane + native harness sync (`cabricode harness sync`) +
     `act` for pre-push local CI.
3. **Disposable Sandboxes & Ephemeral CI (e.g., desktop with Proxmox VE)**
   - Runs `pingdotgg/t3os` inside snapshotted Proxmox VMs (instant rollback if an agent breaks the OS).
   - Kept away from your home network by the Proxmox firewall, which you have to turn on (step 3).

---

## Step 1 — Control Plane (`CabriCode Cloud` behind Cloudflare Tunnel)

On your always-on Control Plane Linux machine (Ubuntu Server / Debian + Docker + Compose):

```bash
git clone https://github.com/ElCabrii/CabriCode.git
cd CabriCode/deploy
cp .env.example .env
chmod 600 .env
```

Fill in `deploy/.env`:

```dotenv
CLOUD_DOMAIN=cloud.example.com
CABRICODE_ADMIN_DOMAIN=admin.example.com
TUNNEL_BASE_DOMAIN=example.com

POSTGRES_PASSWORD=<openssl rand -hex 32>
BETTER_AUTH_SECRET=<openssl rand -hex 32>
CABRICODE_BOOTSTRAP_SECRET=<openssl rand -hex 32>

COMPOSE_PROFILES=cloudflared
CLOUDFLARE_TUNNEL_TOKEN=<token from Cloudflare Zero Trust -> Tunnels>
CABRICODE_TRUST_PROXY=true
CABRICODE_ALLOW_PUBLIC_SIGNUP=false
```

In Cloudflare Zero Trust → **Networks → Tunnels**, add routes in this exact order:

| Hostname            | Path                                                                  | Service             |
| :------------------ | :-------------------------------------------------------------------- | :------------------ |
| `cloud.example.com` | `^/(api\|v1\|v2\|cabricode/issue)/\|^/\.well-known/oauth-\|^/health$` | `http://cloud:8080` |
| `cloud.example.com` | _(empty)_                                                             | `http://web:8080`   |
| `admin.example.com` | `^/(api/auth\|v1)/`                                                   | `http://cloud:8080` |
| `admin.example.com` | _(empty)_                                                             | `http://admin:8080` |
| `*.example.com`     | _(empty)_                                                             | `http://cloud:8080` |

Verify DNS has proxied CNAMEs for `cloud`, `admin`, and `*` pointing to `<tunnel-id>.cfargotunnel.com`,
turn on **Always Use HTTPS**, then start the stack. This downloads the published images, or builds them if
there are none:

```bash
docker compose up -d
```

1. Open `https://cloud.example.com/setup` and create your superadmin + organization.
2. Enable **2FA** immediately under account **Security** (required hygiene for a public hostname).
3. Back up the database every night. Add this line with `crontab -e`:

```cron
0 4 * * * $HOME/CabriCode/deploy/backup.sh >> $HOME/cabricode-backup.log 2>&1
```

Run `./backup.sh` and then `./backup.sh test` once now, to see that both work. Backups land in
`~/cabricode-backups` and are deleted after 14 days. Copy them to another machine, and keep
`deploy/.env` in a password manager: a backup is of no use without it. More in
[Keep it running](../../docs/user/self-hosting.md#keep-it-running).

---

## Step 2 — Primary Agent Box (ROG Ally / Dedicated Linux)

Get the repository, and run the host setup script. It needs `sudo` for sysctl, logind, and zram, and
you can run it again. It doesn't install CabriCode.

```bash
git clone https://github.com/ElCabrii/CabriCode.git ~/CabriCode
cd ~/CabriCode
sudo T3CODE_RELAY_URL=https://cloud.example.com \
  CABRICODE_ACCEPT_ISSUE_DISPATCH=true \
  bash deploy/homelab/ally-agent-setup.sh
```

Then, as your regular user, install `cabricode`. This script installs Vite+ and the dependencies, and
makes a `cabricode` command in `~/.local/bin` that runs from `~/CabriCode`. It works on any Linux, not
only on T3OS. Once there is a [release](../../docs/user/install.md#command-line), you can install that
instead.

```bash
T3CODE_RELAY_URL=https://cloud.example.com bash deploy/homelab/t3os-postinstall-cabricode.sh
```

Open a new terminal, so that it finds the command, and link the machine:

```bash
export T3CODE_RELAY_URL=https://cloud.example.com
cabricode connect
# Edit ~/.cabricode/harness/AGENTS.md and ~/.cabricode/harness/mcp.json
cabricode harness sync
```

`cabricode connect` also sets up the background service, which starts with the machine and reads both
settings from `~/.cabricode/service.env`. It runs the release with the same version as your checkout.
If it can't download that release, for example because there is none yet, it links the machine all the
same and prints a command that runs the server. Run that command inside `tmux`, so that it keeps running
when you log out:

```bash
tmux new -s cabricode
```

In the `tmux` session:

```bash
export T3CODE_RELAY_URL=https://cloud.example.com
export CABRICODE_ACCEPT_ISSUE_DISPATCH=true   # only if it may take issues from your dispatch rules
# Then the command that `cabricode connect` printed
```

Leave `tmux` with `Ctrl+B`, then `D`. Start the server again after a reboot. Once there is a release, stop it
and run `cabricode connect` again to get the service. More in
[Connect it to your cloud](../../docs/user/install.md#connect-it-to-your-cloud).

`cabricode` automatically keeps your installed harnesses (Claude Code, Codex, Antigravity,
OpenCode, Cursor, Copilot, Kiro, fx) synced every minute while running—and you can run
`cabricode harness link-project` inside any repo to symlink `./.cabricode/AGENTS.md`, skills,
and `.mcp.json` while keeping `git status` clean via `.git/info/exclude`.

---

## Step 3 — Disposable T3OS Sandboxes + Local CI on Proxmox (i5-7500)

1. Install **Proxmox VE** on the desktop.
2. Build a custom `t3os` ISO on your Linux machine (see `pingdotgg/t3os`), upload it to Proxmox ISO
   storage, and create a VM (4 vCPU, 8–12 GB RAM, 64–128 GB disk, virtio NIC).
3. [Close off your home network](#close-off-your-home-network-on-proxmox), and check that it worked.
4. Boot T3OS, SSH in, copy `deploy/homelab/t3os-postinstall-cabricode.sh` there, and run:

```bash
T3CODE_RELAY_URL=https://cloud.example.com \
  bash t3os-postinstall-cabricode.sh
```

Link it as in [step 2](#step-2--primary-agent-box-rog-ally--dedicated-linux).

5. Take a clean Proxmox snapshot (`qm snapshot <VMID> clean-base`). Anytime an agent trashes the
   box, roll back in seconds (`qm rollback <VMID> clean-base`).

### Close off your home network on Proxmox

Agents in these VMs have root without a password, so the firewall outside the VM has to hold them back.
Proxmox ignores a VM's rules until **three** switches are on: the datacenter's, the VM's, and the one
of its network card.

1. Edit the two addresses in `deploy/homelab/proxmox-sandbox-firewall.fw`: your laptop, and your
   router. Copy the file to `/etc/pve/firewall/<VMID>.fw` on the Proxmox host. It turns on the VM's
   switch.
2. On the VM, open **Hardware → Network Device** and tick **Firewall**.
3. Keep an SSH session to the Proxmox host open. In the web interface, open **Datacenter → Firewall →
   Options** and set **Firewall** to **Yes**. It is off by default, and once it is on, the host itself
   only takes connections to its web interface and SSH from your local network. If you lock yourself
   out, run `pve-firewall stop` in the open session.
4. Run `pve-firewall status` on the host. It has to say `enabled/running` and show no error.
5. Prove it. In the VM, try something at home that you know is up, such as the SSH port of the Control
   Plane, and then the internet:

   ```bash
   timeout 5 bash -c '</dev/tcp/192.168.1.10/22' && echo "REACHABLE: the firewall is not working" || echo "blocked"
   curl -sSI https://github.com | head -n 1
   ```

   The first has to print `blocked`, the second an HTTP status. Run the first on your laptop too: there
   it has to print `REACHABLE`, or the test proves nothing.

The file also blocks IPv6, because the devices at home can have public IPv6 addresses. Don't add these
VMs to your Tailscale network: what goes through Tailscale is encrypted, so Proxmox can't filter it.

### Docker sandboxes for your team

To share a machine's hardware without its files and logins, run the
[Docker sandbox provisioner](sandbox-provisioner/README.md) on it. Members launch their own container
from CabriCode, each with a private home that keeps their logins. It links itself to their account.

### Local GitHub CI

- **Pre-push local checks:** Install `nektos/act` + Docker on the Ally or a Proxmox VM and run
  `act pull_request` locally.
- **Self-hosted ephemeral GitHub Actions runner:** Run `actions/runner` with `--ephemeral` inside a
  dedicated firewalled Proxmox VM (or container) for **private repos** (avoid running self-hosted
  runners on untrusted public PRs).

---

## Step 4 — Phone Access & Android APK

- **Instant (PWA):** Open `https://cloud.example.com` on your phone and **Add to Home Screen**.
- **Native Android APK:** Build a standalone APK pointed at your cloud using
  `deploy/homelab/build-android-apk.sh`:

```bash
T3CODE_RELAY_URL=https://cloud.example.com \
  T3CODE_HOSTED_APP_URL=https://cloud.example.com \
  bash deploy/homelab/build-android-apk.sh
```
