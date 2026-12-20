#!/usr/bin/env bash
# Membuat Cloudflare Tunnel + DNS untuk esign.tristan.center.
# CF_API_TOKEN dibaca dari /root/mailserver/.cf.env (tidak dicetak).
set -euo pipefail

CF_ENV="/root/mailserver/.cf.env"
[ -f "$CF_ENV" ] && . "$CF_ENV"
: "${CF_API_TOKEN:?CF_API_TOKEN belum diisi}"
API="https://api.cloudflare.com/client/v4"
AUTH="Authorization: Bearer ${CF_API_TOKEN}"
ZONE_NAME="tristan.center"
TUNNEL_NAME="tristan-esign"
FQDN="esign.tristan.center"
SERVICE="http://127.0.0.1:3000"
OUT="/root/esign/esign-tunnel.json"

jget() { python3 -c 'import json,sys;d=json.load(sys.stdin);print(eval(sys.argv[1]))' "$1"; }

echo "[1/5] verifikasi token"
curl -fsS -H "$AUTH" "$API/user/tokens/verify" | jget "d['success']" >/dev/null

echo "[2/5] zona"
ZJSON=$(curl -fsS -H "$AUTH" "$API/zones?name=${ZONE_NAME}")
ZONE_ID=$(echo "$ZJSON" | jget "d['result'][0]['id']")
ACCOUNT_ID=$(echo "$ZJSON" | jget "d['result'][0]['account']['id']")
echo "    zone=${ZONE_ID:0:8}… account=${ACCOUNT_ID:0:8}…"

echo "[3/5] tunnel"
LIST=$(curl -fsS -H "$AUTH" "$API/accounts/${ACCOUNT_ID}/cfd_tunnel?name=${TUNNEL_NAME}&is_deleted=false")
TID=$(echo "$LIST" | jget "next((t['id'] for t in d['result'] if t['name']=='${TUNNEL_NAME}'),'')")
if [ -z "$TID" ]; then
  CJ=$(curl -fsS -X POST -H "$AUTH" -H 'content-type: application/json' \
    -d "{\"name\":\"${TUNNEL_NAME}\",\"config_src\":\"cloudflare\"}" \
    "$API/accounts/${ACCOUNT_ID}/cfd_tunnel")
  TID=$(echo "$CJ" | jget "d['result']['id']")
fi
echo "    tunnel=${TID}"

echo "[4/5] ingress"
curl -fsS -X PUT -H "$AUTH" -H 'content-type: application/json' \
  -d "{\"config\":{\"ingress\":[{\"hostname\":\"${FQDN}\",\"service\":\"${SERVICE}\"},{\"service\":\"http_status:404\"}]}}" \
  "$API/accounts/${ACCOUNT_ID}/cfd_tunnel/${TID}/configurations" | jget "d['success']" >/dev/null

echo "[5/5] DNS"
CONTENT="${TID}.cfargotunnel.com"
RECS=$(curl -fsS -H "$AUTH" "$API/zones/${ZONE_ID}/dns_records?name=${FQDN}")
RID=$(echo "$RECS" | jget "next((r['id'] for r in d['result'] if r['name']=='${FQDN}'),'')")
BODY="{\"type\":\"CNAME\",\"name\":\"${FQDN}\",\"content\":\"${CONTENT}\",\"proxied\":true,\"ttl\":1}"
if [ -z "$RID" ]; then
  DNSJ=$(curl -fsS -X POST -H "$AUTH" -H 'content-type: application/json' -d "$BODY" "$API/zones/${ZONE_ID}/dns_records")
else
  DNSJ=$(curl -fsS -X PUT -H "$AUTH" -H 'content-type: application/json' -d "$BODY" "$API/zones/${ZONE_ID}/dns_records/${RID}")
fi
RID=$(echo "$DNSJ" | jget "d['result']['id']")

TOKEN=$(curl -fsS -H "$AUTH" "$API/accounts/${ACCOUNT_ID}/cfd_tunnel/${TID}/token" | jget "d['result']")

python3 - "$OUT" <<PY
import json,sys
json.dump({
  "domain": "esign.tristan.center",
  "vmid": 112,
  "ct_ip": "172.72.4.218",
  "service": "http://127.0.0.1:3000",
  "zone_id": "$ZONE_ID",
  "account_id": "$ACCOUNT_ID",
  "tunnel_id": "$TID",
  "tunnel_name": "$TUNNEL_NAME",
  "tunnel_token": "$TOKEN",
  "dns_record_id": "$RID"
}, open(sys.argv[1],"w"), indent=2)
PY
chmod 600 "$OUT"
echo "SELESAI: https://${FQDN} → ${SERVICE}"
