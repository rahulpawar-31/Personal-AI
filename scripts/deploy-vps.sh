#!/usr/bin/env bash
set -euo pipefail
revision="${1:-}"
[[ "$revision" =~ ^[a-f0-9]{40}$ ]] || { echo 'Invalid deployment revision'; exit 1; }
repository="${DEVOS_REPOSITORY_DIR:-/var/www/personal-ai}"
release_root="${DEVOS_RELEASE_ROOT:-/var/www/devos-releases}"
shared_env="${DEVOS_SHARED_ENV:-$repository/.env}"
health_url="${DEVOS_HEALTH_URL:-http://127.0.0.1:3001/api/ready}"
[[ -f "$shared_env" ]] || { echo 'Missing shared environment file'; exit 1; }
mkdir -p "$release_root"
mkdir "$release_root/.deploy-lock" || { echo 'Another deployment is active'; exit 1; }
stage=''
config=''
switched=0
previous="$(readlink "$release_root/current" || true)"
previous="${previous:-$repository}"
previous_revision="$(cat "$previous/.revision" 2>/dev/null || printf 'legacy')"

activate() {
  DEVOS_RELEASE_DIR="$1" DEVOS_REVISION="$2" DEVOS_SHARED_ENV="$shared_env" NODE_ENV=production \
    pm2 startOrReload "$config" --update-env
}
ready() {
  local expected="$1"
  local attempts="${DEVOS_HEALTH_ATTEMPTS:-20}"
  for ((i=0; i<attempts; i++)); do
    if curl --fail --silent --show-error --connect-timeout 2 --max-time 3 "$health_url" 2>/dev/null \
      | EXPECTED_REVISION="$expected" node -e 'let text=""; process.stdin.on("data",c=>text+=c); process.stdin.on("end",()=>{try{const d=JSON.parse(text);process.exit(d.ok===true&&d.revision===process.env.EXPECTED_REVISION?0:1)}catch{process.exit(1)}})'; then return 0; fi
    sleep 1
  done
  return 1
}
cleanup() {
  local code=$?
  trap - EXIT
  if [[ "$code" -ne 0 && "$switched" -eq 1 ]]; then
    echo 'Deployment health check failed; restoring previous release'
    if activate "$previous" "$previous_revision"; then
      pm2 save || echo 'Rollback restored but PM2 persistence failed; operator action required'
      if [[ "$previous_revision" == legacy ]]; then
        curl --fail --silent --show-error --max-time 5 "${health_url%/api/ready}/api/webhook/info" >/dev/null 2>&1 || echo 'Previous process restored; verify its health manually'
      elif ! ready "$previous_revision"; then echo 'Rollback activated but health is unconfirmed; operator action required'; fi
    else echo 'Rollback activation failed; operator action required'; fi
  fi
  [[ -z "$stage" || ! -d "$stage" ]] || rm -rf -- "$stage"
  [[ -z "$config" ]] || rm -f -- "$config"
  rmdir "$release_root/.deploy-lock"
  exit "$code"
}
trap cleanup EXIT

git -C "$repository" fetch --no-tags origin "$revision"
[[ "$(git -C "$repository" rev-parse "$revision^{commit}")" == "$revision" ]] || exit 1
stage="$(mktemp -d "$release_root/.stage-XXXXXXXX")"
git -C "$repository" archive "$revision" | tar -x -C "$stage"
HUSKY=0 npm ci --prefix "$stage"
npm ci --prefix "$stage/server"
npm ci --include=dev --prefix "$stage/client"
npm run build --prefix "$stage"
ln -s "$shared_env" "$stage/.env"
printf '%s\n' "$revision" > "$stage/.revision"
release="$release_root/$revision-$(date +%s)-$$"
mv "$stage" "$release"
stage=''
config="$(mktemp "$release_root/.pm2-XXXXXXXX.cjs")"
cat > "$config" <<'CONFIG'
module.exports = { apps: [{ name: 'devos-agent', cwd: process.env.DEVOS_RELEASE_DIR,
  script: 'server/index.js', node_args: ['--env-file=' + process.env.DEVOS_SHARED_ENV],
  env: { NODE_ENV: 'production', DEVOS_REVISION: process.env.DEVOS_REVISION } }] };
CONFIG
switched=1
activate "$release" "$revision"
ready "$revision"
pm2 save
ln -s "$release" "$release_root/.next-current-$$"
node -e 'require("node:fs").renameSync(process.argv[1], process.argv[2])' "$release_root/.next-current-$$" "$release_root/current"
echo "Deployment healthy at exact revision $revision"
