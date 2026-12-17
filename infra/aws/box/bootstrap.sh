#!/bin/bash
# Sets up and starts Morse's backend on its box. Safe to run again: the first
# start runs it from user data, and deploy.sh runs it (Session Manager) after
# every change. Needs REGION; reads everything else from Parameter Store.
set -euo pipefail
exec > >(tee -a /var/log/morse-bootstrap.log) 2>&1
echo "== bootstrap $(date -u +%FT%TZ)"

: "${REGION:?set REGION}"
DIR=/srv/morse
COMPOSE_VERSION=v5.8.1
COMPOSE_SHA256=e169103deb35aa6633a78eca0a2a0658275d573dd689a33c839c71badfa00cce
param() { aws ssm get-parameter --region "$REGION" --name "$1" --query Parameter.Value --output text; }

# ---- Docker and Compose (pinned, checked) --------------------------------------
if ! command -v docker >/dev/null; then dnf install -y docker; fi
systemctl enable --now docker
plugin=/usr/local/lib/docker/cli-plugins/docker-compose
if [ ! -x "$plugin" ] || [ "$(sha256sum "$plugin" | cut -d' ' -f1)" != "$COMPOSE_SHA256" ]; then
  mkdir -p "$(dirname "$plugin")"
  curl -fsSL --retry 5 -o /tmp/docker-compose "https://github.com/docker/compose/releases/download/$COMPOSE_VERSION/docker-compose-linux-aarch64"
  echo "$COMPOSE_SHA256  /tmp/docker-compose" | sha256sum -c -
  install -m 0755 /tmp/docker-compose "$plugin"
fi

# ---- 2 GB of swap: a spike in the functions doesn't take Postgres down --------
if ! swapon --show | grep -q /swapfile; then
  [ -f /swapfile ] || { fallocate -l 2G /swapfile; chmod 600 /swapfile; mkswap /swapfile; }
  swapon /swapfile
  grep -q '^/swapfile' /etc/fstab || echo '/swapfile none swap defaults 0 0' >> /etc/fstab
fi

# ---- The database's own disk at /data ------------------------------------------
vol=$(param /morse/backend/config/data-volume)
dev="/dev/disk/by-id/nvme-Amazon_Elastic_Block_Store_${vol/-/}"
for _ in $(seq 1 60); do [ -e "$dev" ] && break; sleep 5; done
[ -e "$dev" ] || { echo "the data volume $vol never appeared"; exit 1; }
blkid "$dev" >/dev/null 2>&1 || mkfs.xfs -L morse-data "$dev"
uuid=$(blkid -s UUID -o value "$dev")
mkdir -p /data
grep -q "$uuid" /etc/fstab || echo "UUID=$uuid /data xfs defaults,nofail 0 2" >> /etc/fstab
mountpoint -q /data || mount /data
mkdir -p /data/postgres

# ---- The settings and secrets, into .env (root only) ----------------------------
# CloudFront is made after the box, so its address may not exist yet.
for _ in $(seq 1 120); do
  aws ssm get-parameter --region "$REGION" --name /morse/backend/config/public-url >/dev/null 2>&1 && break
  echo "waiting for CloudFront's address..."; sleep 15
done
env_file="$DIR/.env"
tmp=$(mktemp "$DIR/.env.XXXXXX")
chmod 600 "$tmp"
{
  echo "AWS_REGION=$REGION"
  echo "PUBLIC_URL=$(param /morse/backend/config/public-url)"
  echo "SITE_URL=$(param /morse/backend/config/site-url)"
  echo "MAIL_FROM=$(param /morse/backend/config/mail-from)"
  echo "SMTP_HOST=$(param /morse/backend/config/smtp-host)"
  # Every SecureString under /morse/backend/secret/, NAME_IN_CAPS=value.
  aws ssm get-parameters-by-path --region "$REGION" --path /morse/backend/secret/ --with-decryption \
    --query 'Parameters[].[Name,Value]' --output text |
    while IFS=$'\t' read -r name value; do
      key=$(basename "$name" | tr 'a-z-' 'A-Z_')
      case "$value" in *$'\n'*|*'"'*|*'$'*) echo "secret $key has a character .env can't hold" >&2; exit 1;; esac
      printf '%s=%s\n' "$key" "$value"
    done
} > "$tmp"
# Google and GitHub sign-in: on only with both their id and secret.
for p in GOOGLE GITHUB; do
  if grep -q "^${p}_CLIENT_ID=." "$tmp" && grep -q "^${p}_CLIENT_SECRET=." "$tmp"; then echo "${p}_ENABLED=true" >> "$tmp"; else echo "${p}_ENABLED=false" >> "$tmp"; fi
done
for k in POSTGRES_PASSWORD JWT_SECRET ANON_KEY SERVICE_ROLE_KEY; do
  grep -q "^$k=." "$tmp" || { echo "missing secret $k"; rm -f "$tmp"; exit 1; }
done
mv "$tmp" "$env_file"

# ---- Start, then bring the database's tables up to date --------------------------
cd "$DIR"
docker compose pull --quiet
docker compose up -d --remove-orphans --wait --wait-timeout 300
bash "$DIR/migrate.sh"
# PostgREST reads the tables at start; tell it they may have changed.
docker compose exec -T db psql -U postgres -v ON_ERROR_STOP=1 -c "notify pgrst, 'reload schema';" >/dev/null

# ---- Nightly database dump to S3 (kept 30 days), besides the daily disk snapshot
install -m 0755 "$DIR/backup.sh" /usr/local/bin/morse-backup
cat > /etc/systemd/system/morse-backup.service <<EOF
[Unit]
Description=Dump Morse's database to S3
[Service]
Type=oneshot
Environment=REGION=$REGION
ExecStart=/usr/local/bin/morse-backup
EOF
cat > /etc/systemd/system/morse-backup.timer <<'EOF'
[Unit]
Description=Dump Morse's database to S3 every night
[Timer]
OnCalendar=*-*-* 09:30:00 UTC
Persistent=true
[Install]
WantedBy=timers.target
EOF
systemctl daemon-reload
systemctl enable --now morse-backup.timer

echo "== ready: $(docker compose ps --format '{{.Service}}={{.State}}' | tr '\n' ' ')"
