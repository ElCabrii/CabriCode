# Docker sandbox provisioner

Runs CabriCode's [cloud sandboxes](../../../docs/user/self-hosting.md#let-your-team-launch-sandboxes) as containers on a machine of yours, such as a ROG Ally or an i5-7500 desktop. Each person gets a container with a home of their own, and nothing of the host's files, logins, or subscriptions.

It needs Docker with Compose, and a public `https://` address that leads to it. It has no packages to install.

## Set it up

1. In `admin.<domain>`, open **Sandboxes** → **Create template**. Enter the address the provisioner will have, for example `https://sandboxes.example.com`, CPU cores, and memory. Leave the image empty for CabriCode's own. Copy the signing secret, which is shown once.
2. On the sandbox host:

   ```bash
   cd CabriCode/deploy/homelab/sandbox-provisioner
   cp .env.example .env && chmod 600 .env   # then fill in SANDBOX_WEBHOOK_SECRET
   docker compose up -d --build
   curl http://127.0.0.1:8787/health        # {"ok":true}
   ```

3. Lead the address to `http://127.0.0.1:8787`, for example with a `cloudflared` tunnel that runs on this host. CabriCode refuses addresses in a private network. Don't put a login in front: every request is signed, and the provisioner checks it.
4. [Close off your home network](#close-off-your-home-network), and then launch a sandbox from **Settings → Sharing & access → Cloud sandboxes**. Choose **Open** once it is there.

To tie the provisioner to one organization, set `SANDBOX_ORG_ID` in `.env` to the organization's id. It then answers `403` to every request for another one. If sandboxes run already, `docker inspect -f '{{index .Config.Labels "cabricode.sandbox.org_id"}}' cabricode-sbx-<id>` prints the id. Left empty, the signature alone decides.

Every template has its own secret, and a provisioner knows one. For a second template, copy this folder, give its `.env` another `PORT`, and start it with `docker compose -p <name> up -d`. Before that, delete `driver_opts` and add `external: true` under `networks.sandboxes` in the copy, so that both share the network.

## The image

Without an image in the template or in `SANDBOX_DEFAULT_IMAGE`, sandboxes run `ghcr.io/elcabrii/cabricode-sandbox:latest`, which comes with each release. It has `cabricode`, git, Node, and the command line tools of Claude, Codex, Copilot, and OpenCode. When it starts, it:

1. clones the repository, if the member chose one, to `~/projects/github.com/<owner>/<name>` and adds it as a project. A clone from an earlier sandbox is brought to the branch that the member chose, unless it has uncommitted changes,
2. links itself to the account of whoever launched it, with a token that works for one machine,
3. serves. The member then chooses **Open** in CabriCode.

If the repository could not be cloned, has no such branch, or stayed as it was, CabriCode says so beside the sandbox.

Docker keeps the image it pulled first. After you [upgrade CabriCode](../../../docs/user/self-hosting.md#upgrade), get the new one on the sandbox host as well. Sandboxes that you launch from then on use it:

```bash
docker pull ghcr.io/elcabrii/cabricode-sandbox:latest
docker image prune   # removes the old one once no sandbox runs it
```

It is for x86-64. To build it yourself, for example for another processor, run this in the root of the CabriCode repository, and set `SANDBOX_DEFAULT_IMAGE=cabricode-sandbox:latest` in `.env`:

```bash
docker build -f deploy/homelab/sandbox-provisioner/sandbox/Dockerfile -t cabricode-sandbox .
```

To add your own tools, start from it:

```dockerfile
FROM ghcr.io/elcabrii/cabricode-sandbox:latest
USER root
RUN apt-get update && apt-get install -y python3 && rm -rf /var/lib/apt/lists/*
USER sandbox
```

A local image is used as it is. One that is missing is pulled, and CabriCode shows the sandbox as starting meanwhile. Any other image has to:

- have a user that isn't root, and a `/home/sandbox` that belongs to it. A new volume takes over that owner. Without the folder, the home belongs to root and the user can't write to it.
- hold its tools outside `/home/sandbox`, because the volume covers what the image has there after the first launch.
- keep running, and [link itself](../../../docs/user/self-hosting.md#let-a-sandbox-link-itself) if members should open it in CabriCode. Without capabilities, `sudo` and `apt` don't work in it.

It finds these variables:

| Variable                                                   | What it holds                                                             |
| :--------------------------------------------------------- | :------------------------------------------------------------------------ |
| `CABRICODE_SANDBOX_ENROLLMENT_TOKEN`                       | What it links itself with                                                 |
| `CABRICODE_SANDBOX_CLOUD_URL`                              | Your CabriCode server                                                     |
| `CABRICODE_SANDBOX_INSTANCE_ID`, `CABRICODE_SANDBOX_LABEL` | Which sandbox it is                                                       |
| `CABRICODE_SANDBOX_REPO_URL`, `CABRICODE_SANDBOX_BRANCH`   | What to clone, if the member chose it. The provisioner doesn't.           |
| The template's environment defaults                        | As you set them                                                           |
| Your organization's secrets, such as `NPM_TOKEN`           | Only if the template gets them                                            |
| The member's account API keys, such as `ANTHROPIC_API_KEY` | Only the keys of whoever launched it, unless they chose to leave them out |

### Private repositories

CabriCode's image signs in to git over `https://` with a token from one of these variables:

- `GIT_TOKEN`, for the host of the repository that the sandbox was launched with, such as your GitLab or GitHub Enterprise server.
- `GITHUB_TOKEN`, for `github.com` when there is no `GIT_TOKEN` for it.

No other host gets either. To cover everyone, save one as [a secret of your organization](../../../docs/user/self-hosting.md#give-sandboxes-your-organizations-secrets) and let the template have it. Everyone who launches from that template can then read whatever the token opens. To use their own, members [save it in their account](../../../docs/user/team.md#save-ai-provider-keys-for-sandboxes). A sign-in that someone keeps in their home, for example in `~/.git-credentials`, works too.

If a sandbox stays **Not linked to your account yet**, `docker logs cabricode-sbx-<id>` says why.

## Limit the network

If a template lists the **Domains it may reach**, its sandboxes get a network of their own without a way out, and a small proxy beside them that lets only those names through. The provisioner then reports that it enforces the limit.

- It needs Docker 28 or later, and `SANDBOX_PROXY_IMAGE`, which `docker-compose.yml` sets to the provisioner's own image. Without it, such a sandbox is refused and never started open.
- Tools have to use `HTTPS_PROXY`, which git, curl, npm, pnpm, Node, and the common agents do. Git over SSH does not work, and neither does anything that isn't HTTP or HTTPS.
- List what the agents need, such as `api.anthropic.com` or `api.openai.com`, with the sign-in pages of a provider if people log in there. `docker logs cabricode-sbxproxy-<id>` names every domain that was refused.
- The proxy checks names and never looks inside encrypted traffic. Data can still leave through a domain that you allow.
- The sandbox can't reach your home network, the internet, or a DNS server by itself. The proxy is under [the rules below](#close-off-your-home-network) like any sandbox, so set them as well.

## What each person keeps

- **Logins.** `/home/sandbox` is a Docker volume, `cabricode-sbx-user-<hash>`, whose name follows from the organization and the person. Claude, Codex, Antigravity, and git logins made in one sandbox are there in the next, and no other person's sandbox gets that volume. Stopping a sandbox never deletes it.
- **API keys and secrets.** CabriCode sends the keys from a member's account, and your organization's secrets if the template gets them, with the signed launch request. They reach Docker in a file that only the provisioner can read and that is deleted as soon as the container starts, never on a command line or in a log.
- **To keep neither,** turn off **Keep each person's files from one sandbox to the next** (`persistentUserVolume`) or **Give it the provider keys of whoever launches it** (`injectRequesterCredentials`) in the template. Both are on by default. Members can also leave out their keys for one sandbox.
- **To erase someone's home,** find it with `docker volume ls --filter name=cabricode-sbx-user-` and, while none of their sandboxes runs, `docker volume rm` it. `docker inspect -f '{{json .Mounts}}' cabricode-sbx-<id>` shows whose is whose while one does.

Threads and clones are in the home as well, so they are back in the person's next sandbox. CabriCode's image lets one sandbox at a time use them. A second one at the same moment starts with its own, which go away with it. With an image of your own that doesn't do this, set the template's limit per person to 1.

## Share the hardware and nothing else

Someone with **Operate** or **Admin** access to the host itself works as your user there, with your files and logins. To share only the hardware:

1. In `admin.<domain>`, turn on **Enforce sandbox-only sharing** under **Organizations → Settings**. CabriCode then refuses Operate and Admin grants on **every** machine, sandboxes included, and those that exist stop working. Dispatch rules reach an org-owned machine only for whoever it belongs to. **Connect**, which is read-only, can still be granted.
2. Have people launch from your template instead. Each one works in their own container, on their own logins and keys, linked to their own account. Nobody can be given Operate or Admin access to someone else's sandbox either.

## Close off your home network

Sandboxes can't reach each other, but without a [list of domains](#limit-the-network) Docker lets them reach your network. Block that on the host. The first address is your router, for DNS:

```bash
for net in 10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 169.254.0.0/16 100.64.0.0/10; do
  sudo iptables -I DOCKER-USER -i cabricode-sbx0 -d "$net" -j DROP
done
sudo iptables -I DOCKER-USER -i cabricode-sbx0 -d 192.168.1.1 -p udp --dport 53 -j ACCEPT
sudo iptables -I DOCKER-USER -i cabricode-sbx0 -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
# The host itself
sudo iptables -I INPUT -i cabricode-sbx0 -j DROP
sudo iptables -I INPUT -i cabricode-sbx0 -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
```

Save them with `iptables-persistent` or the like, or they are gone after a restart.

## What to know

- The provisioner controls Docker, which is as good as root on the host. Keep its secret safe, and don't run it on your Control Plane.
- Containers share the host's kernel. For people you don't trust, run this in a VM, such as one from [Step 3](../README.md#step-3--disposable-t3os-sandboxes--local-ci-on-proxmox-i5-7500).
- Whoever may use Docker on the host can read a running sandbox's keys and every home.
- Each container has all capabilities dropped, no way to gain privileges, at most 256 processes, and the template's CPU cores and memory, or else 2 cores and 4 GB. **Disk size and region are ignored.**
- An API key with a line break can't be passed on, and neither can one under a name such as `PATH`, `LD_PRELOAD`, or `NODE_OPTIONS`. The launch then fails, and `docker compose logs provisioner` names the variable.
- Browser tabs inside CabriCode don't work in a sandbox: the image has no browser.
- If a container ends by itself, CabriCode shows it as running until it is stopped or times out.
- A sandbox that was stopped or failed can't be started again by a copy of its request: the provisioner answers `409`. It keeps that in memory for 10 minutes, and forgets it when it restarts.
- After **Rotate secret**, change `.env` and run `docker compose up -d`.

## Test it

```bash
node --test 'deploy/homelab/sandbox-provisioner/**/*.test.ts'
```
