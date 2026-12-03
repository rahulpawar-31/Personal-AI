# DevOS VPS Deploy — Git + GitHub Actions (Quick Reference)

Copy-paste commands, in order, with a plain-English note under each one. Run VPS commands after `ssh root@<IP>` — check your terminal prompt says `root@...#` before pasting anything there. Steps marked **(Mac)** run in a separate, plain Mac terminal instead.

Replace `<IP>` with the current server IP everywhere below (currently `65.20.66.12`, Vultr Mumbai). Repo: `rahulpawar-31/Personal-AI` (public — no deploy key needed to clone).

**Read this before Step 8 if you're migrating off Render with existing users:** `ENCRYPTION_SECRET` and (ideally) `JWT_SECRET` must be copied **exactly** from Render's current environment variables, not regenerated. `ENCRYPTION_SECRET` in particular decrypts every already-stored Google/GitHub/Slack/Notion/Trello/Todoist token in the database — generate a fresh one and all of it becomes permanently undecryptable. `JWT_SECRET` is lower-stakes (a fresh one just logs everyone out).

**Also read before deploying:** this box has no domain/HTTPS yet (IP-only). Google OAuth (Sign in with Google, Gmail, Calendar) may be rejected by Google over plain HTTP — the rest of the app works fine either way. Add a domain + Step 13 (HTTPS) when ready.

---

## Step 1 — SSH in
```bash
ssh root@<IP>
```

## Step 2 — Base install
```bash
apt update && apt upgrade -y
```
```bash
curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
apt-get install -y nodejs
node -v
```
Node 22 — matches this repo's CI (`.github/workflows/ci.yml`).
```bash
apt install -y nginx
npm install -g pm2
apt install -y certbot python3-certbot-nginx
```
Nginx (reverse proxy), PM2 (keeps the app running forever), Certbot (free HTTPS, later — Step 13). **No local Postgres** — this deploy keeps using the existing hosted Postgres (Neon) via `DATABASE_URL`, same as the Render API does today.

## Step 3 — Firewall
```bash
ufw allow 22/tcp
ufw allow 80/tcp
ufw allow 443/tcp
ufw enable
ufw status verbose
```
Opens exactly 3 doors: SSH (22), HTTP (80), HTTPS (443, for later). **If the site is ever unreachable later, check this first.**

## Step 4 — App directory
```bash
mkdir -p /var/www
```
The app must live here, **not** in `/root` — Nginx runs as `www-data` and can never read files inside `/root`.

## Step 5 — Clone the repo
```bash
cd /var/www
git clone https://github.com/rahulpawar-31/Personal-AI.git personal-ai
cd personal-ai
ls
```
The repo is public, so no deploy key is needed for this direction (VPS → GitHub, read-only clone). You'll still need a key for the *other* direction — GitHub Actions logging *into* this VPS to deploy — that's Step 14.

**Deploy the branch with the security fixes:** until `security-hardening-and-phase2-fixes` is merged into `main`, check it out explicitly:
```bash
git checkout security-hardening-and-phase2-fixes
```
Once that PR is merged, future deploys (including the GitHub Actions workflow in Step 14) just track `main` as usual.

## Step 6 — `.env` (settings/secrets file)

Goes at the **repo root** (`/var/www/personal-ai/.env`), matching this repo's existing dev convention (`server/package.json`'s dev script loads `../.env` relative to `server/`).

```bash
cd /var/www/personal-ai

JWT_SECRET=$(openssl rand -hex 32)   # or paste Render's current value — see note above

cat > .env << EOF
NODE_ENV=production
PUBLIC_URL=http://<IP>
PORT=3001

DATABASE_URL="<paste your existing Neon DATABASE_URL here, as set on Render>"
ENCRYPTION_SECRET="<paste EXACTLY from Render — do not generate fresh, see note above>"
JWT_SECRET="${JWT_SECRET}"

GOOGLE_CLIENT_ID="<paste from Render>"
GOOGLE_CLIENT_SECRET="<paste from Render>"

OWNER_USERNAME="<your admin account's username — required, the server refuses to start in production without it>"
GITHUB_WEBHOOK_SECRET="<paste from Render, optional>"
EOF

chmod 600 .env
```
`.env` is git-ignored — it lives only on the server and future `git pull`s will never touch it. Per-user integration keys (Gemini/Groq/Notion/GitHub/Slack/Trello/Todoist) live in the database already, not here — nothing to migrate for those.

## Step 7 — Install, build

```bash
cd /var/www/personal-ai
npm install
npm install --prefix server
npm install --include=dev --prefix client
```
`--include=dev` on the client matters — Vite (the build tool) is a devDependency.
```bash
npm run build
```
Builds the React client into `client/dist`, which the Express server serves as static files alongside the API.

## Step 8 — Run it with PM2
```bash
cd /var/www/personal-ai
pm2 start server/index.js --name devos-agent --node-args="--env-file=.env"
pm2 save
pm2 startup
```
If it prints one more command at the end, run that too. `--env-file` is Node's native flag (no `dotenv` package in this repo) — matches how `server/package.json`'s dev script already loads env vars, just pointed at the production `.env` instead.

Quick check before moving on:
```bash
pm2 status
curl -I http://localhost:3001
```
Should show `online` and `HTTP/1.1 200 OK` (or 304).

## Step 9 — Nginx
```bash
cat > /etc/nginx/sites-available/devos << 'EOF'
server {
    listen 80;
    listen [::]:80;
    server_name <IP>;
    client_max_body_size 20M;

    location / {
        proxy_pass http://localhost:3001;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection 'upgrade';
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_cache_bypass $http_upgrade;
    }
}
EOF

rm -f /etc/nginx/sites-enabled/default
ln -s /etc/nginx/sites-available/devos /etc/nginx/sites-enabled/
nginx -t
systemctl reload nginx
curl -I http://127.0.0.1/
```
**Removing `sites-enabled/default` matters** — a fresh Ubuntu install still has it enabled and can silently intercept requests, making it look like your config isn't working when it actually is.

At this point `http://<IP>` should load the app from a browser.

## Step 10 — Domain + HTTPS (later, once you have a domain)

Skip this until you have a domain pointed at `<IP>` via an `A` record. Then:
```bash
sed -i 's/server_name <IP>;/server_name yourdomain.com;/' /etc/nginx/sites-available/devos
nginx -t && systemctl reload nginx
certbot --nginx -d yourdomain.com
```
After this, set `PUBLIC_URL=https://yourdomain.com` in `.env` and restart (`pm2 restart devos-agent`) — cookies switch to `Secure` automatically once `PUBLIC_URL` starts with `https://` (see `server/lib/env.js`). Also update the Google Cloud Console OAuth client's authorized redirect URI to `https://yourdomain.com/api/auth/google/callback`.

## Step 11 — Wire up GitHub Actions (one-time)

The workflow file `.github/workflows/deploy-vps.yml` (added in this same change) SSHes in and runs `git pull && npm install (×3) && npm run build && pm2 reload`.

```bash
# on the VPS — generate a login key for GitHub Actions to use
ssh-keygen -t ed25519 -f ~/.ssh/gha_deploy -N "" -C "github-actions@devos"
cat ~/.ssh/gha_deploy.pub >> ~/.ssh/authorized_keys
```

Then, from a **Mac terminal**, set 3 GitHub Actions secrets on `rahulpawar-31/Personal-AI` (Settings → Secrets and variables → Actions, or via `gh secret set`):
- `VPS_HOST` — the current IP (`65.20.66.12`)
- `VPS_USER` — `root`
- `VPS_SSH_KEY` — the **private** half of the key just generated. Move it without ever displaying it:
  ```bash
  ssh root@<IP> "cat ~/.ssh/gha_deploy" | gh secret set VPS_SSH_KEY -R rahulpawar-31/Personal-AI
  ```

**Test it:** GitHub repo → **Actions** tab → **"Deploy to VPS"** → **"Run workflow"** → pick the branch → green **"Run workflow"** button. Watch it go green (~2-3 min). Then confirm `http://<IP>` still loads.

## How to verify the site is really running on your server
```bash
# on the VPS
tail -f /var/log/nginx/access.log
```
Reload the site in your browser — a new log line should appear instantly.

---

## Mistakes worth remembering
1. `/root` blocks Nginx from reading files there later — always use `/var/www/`.
2. `ENCRYPTION_SECRET` must be copied from Render exactly, never regenerated, if you have existing stored user credentials — see the note at the top.
3. This app has no `dotenv` package — production env loading is Node's native `--env-file` flag, pointed at the repo-root `.env`.
4. Fresh Ubuntu's default Nginx site can silently swallow requests — remove it (Step 9).
5. Google OAuth needs HTTPS (except localhost) — expect it to be flaky or rejected until Step 10 is done.
6. Destroying/rebuilding the VPS does **not** automatically update DNS — once you have a domain, the A record needs a manual update too.

## Initial owner provisioning

Public registration is disabled in production and whenever `OWNER_USERNAME` is set.
Existing accounts keep working. On a new install, run this in the trusted server
terminal after installing dependencies (Render Shell or the VPS):

```bash
read -s -r -p 'Owner password (12+ characters): ' owner_password
printf '%s' "$owner_password" | node --env-file=.env server/scripts/provision-owner.js --password-stdin
unset owner_password
```

The password travels over stdin and is hashed before storage. The command refuses
to overwrite an existing account. Set `OWNER_EMAIL` in the environment before
provisioning if Google sign-in should match the owner's verified email.
Render must set `NODE_ENV=production` (declared in `render.yaml`); the VPS workflow
sets it explicitly when reloading PM2. Vercel hosts static files and proxies API
requests to Render; if used as a Node host it must also set `NODE_ENV=production`.

Database TLS verifies both the trusted certificate chain and hostname by default.
`sslmode` URL parameters cannot disable this. Set `DATABASE_CA_FILE` to a trusted
PEM CA bundle (or `DATABASE_CA_CERT` to PEM contents) for a private database CA;
existing `sslrootcert` URL paths are also supported. Self-signed/untrusted remote
certificates fail closed. `DATABASE_SSL=false` is accepted only outside production
for `localhost`, `127.0.0.1` or `::1`; do not use it for a remote database.

## Immutable deployment workflow (#453)

The GitHub workflow now requires an explicit 40-character main-branch commit SHA
with a completed successful **push** run of `CI`. Dispatch it from main. It uses
the `production` GitHub Environment: configure required reviewers and restrict
that environment to main in repository settings before enabling deployments.
The workflow has contents/actions read permission only, uses pinned checkout,
and never runs `git pull` or selects a moving branch on the VPS.

Add `VPS_KNOWN_HOSTS` alongside the existing host/user/key secrets. Obtain the
host's SSH public key/fingerprint through a trusted server console and verify it
out of band. Supply its complete known_hosts entry; do not trust a fresh
`ssh-keyscan` result without verification. Native SSH requires that exact host
identity and aborts on a mismatch. The workflow currently uses SSH port 22.

The server keeps its repository at `/var/www/personal-ai` and its protected `.env`
there. Each deployment fetches the approved commit, archives it into a fresh
release under `/var/www/devos-releases`, installs the lockfiles, builds, and
starts/reloads PM2 with that release's absolute working directory and
`NODE_ENV=production`. The env file is shared by symlink, outside version control.
A deployment lock serializes server-side changes. Dependencies/build failure
leave the running release alone. `/api/ready` must confirm database readiness
and the exact `DEVOS_REVISION` before `current` changes atomically.

An activation/health failure restores the previous release through PM2 and checks
its readiness. First-rollout rollback can fall back to the existing repository
process and its old webhook health endpoint. A failed/unconfirmed rollback emits
an explicit operator-action message and a failing workflow; never treat that as
success. Releases are retained for inspection; prune old releases only after
confirming the current and rollback targets. Shared database migrations are not
rolled back: these changes are additive, and future destructive migrations need
an explicit compatibility/backup plan. A shared-environment change also affects
rollback and must remain compatible with the prior binary.

Automated synthetic tests cover exact approval, rejection, release activation,
version health checks and rollback using mocked Git/npm/PM2/HTTP commands.
Actionlint validates workflow syntax. No real staging or production deployment,
SSH identity change, environment protection change or rollback drill was run in
this code session; those operational acceptance checks remain for an authorized
operator. Revisions predating the new deployment script/readiness endpoint are
not supported as new deployment targets.

Deployment refinements: the shared environment file is attached only after
installation/build, so dependency installation cannot read it from the release.
Successful activation and rollback persist the selected process with `pm2 save`.
