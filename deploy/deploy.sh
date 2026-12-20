#!/usr/bin/env bash
# Deploy /root/esign → CT 112 (esign.tristan.center) di Proxmox 10.0.32.36.
set -euo pipefail
SRC="$(cd "$(dirname "$0")/.." && pwd)"
SSH_KEY="${SSH_KEY:-$HOME/.ssh/id_ed25519_pve}"
PVE="${PVE:-root@10.0.32.36}"
CT="${CT:-112}"
TGZ="/tmp/opencode/esign-deploy.tgz"
REMOTE=/opt/esign

echo "==> paket kode"
mkdir -p /tmp/opencode
tar -czf "$TGZ" -C "$SRC" --exclude='./data' --exclude='./.env' --exclude='./.git' --exclude='./node_modules' \
  package.json server.js lib public deploy

echo "==> kirim ke CT $CT"
scp -q -i "$SSH_KEY" -o StrictHostKeyChecking=no "$TGZ" "$PVE:/tmp/esign-deploy.tgz"
ssh -i "$SSH_KEY" -o StrictHostKeyChecking=no "$PVE" "pct push $CT /tmp/esign-deploy.tgz /tmp/esign-deploy.tgz"

echo "==> ekstrak & pasang"
ssh -i "$SSH_KEY" -o StrictHostKeyChecking=no "$PVE" "pct exec $CT -- bash -lc '
  set -e
  mkdir -p $REMOTE
  tar -xzf /tmp/esign-deploy.tgz -C $REMOTE
  mkdir -p $REMOTE/data
  id -u esign >/dev/null 2>&1 || useradd --system --home $REMOTE --shell /usr/sbin/nologin esign
  chown -R esign:esign $REMOTE
  cd $REMOTE && npm install --omit=dev --no-audit --no-fund 2>&1 | tail -3
  cp deploy/esign.service /etc/systemd/system/esign.service
  systemctl daemon-reload
'"

if [ -f "$SRC/.env" ]; then
  echo "==> .env"
  scp -q -i "$SSH_KEY" -o StrictHostKeyChecking=no "$SRC/.env" "$PVE:/tmp/esign.env"
  ssh -i "$SSH_KEY" -o StrictHostKeyChecking=no "$PVE" "pct push $CT /tmp/esign.env $REMOTE/.env.prod"
  ssh -i "$SSH_KEY" -o StrictHostKeyChecking=no "$PVE" "pct exec $CT -- bash -lc '
    [ -f $REMOTE/.env ] || mv $REMOTE/.env.prod $REMOTE/.env
    rm -f $REMOTE/.env.prod
    chown esign:esign $REMOTE/.env; chmod 600 $REMOTE/.env
  '"
else
  echo "!! .env tidak ditemukan di $SRC — server akan menolak login."
fi

echo "==> restart & health check"
ssh -i "$SSH_KEY" -o StrictHostKeyChecking=no "$PVE" "pct exec $CT -- bash -lc '
  systemctl enable esign >/dev/null 2>&1
  systemctl restart esign
  sleep 2
  systemctl is-active esign
  curl -fsS http://127.0.0.1:3000/health
'"
echo "==> selesai"
