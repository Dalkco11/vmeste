#!/usr/bin/env bash
# Деплой «Вместе» на VDS: ./deploy/deploy.sh [домен]
# Повторный запуск безопасен: обновляет код и перезапускает только сервис vmeste.
set -euo pipefail

DOMAIN="${1:-vmeste.20tps.bond}"
HOST="${VDS_HOST:-vds}"
SSH="ssh -i $HOME/.ssh/claude_ed25519 -o BatchMode=yes"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"

echo "==> код → $HOST:/opt/vmeste"
$SSH "$HOST" 'mkdir -p /opt/vmeste'
rsync -az --delete --chown=root:root -e "$SSH" \
  --exclude data --exclude node_modules --exclude env --exclude .claude \
  --exclude .git --exclude .github --exclude ios --exclude '*.ipa' \
  "$ROOT/" "$HOST:/opt/vmeste/"

$SSH "$HOST" DOMAIN="$DOMAIN" bash -s <<'REMOTE'
set -euo pipefail
cd /opt/vmeste

id vmeste >/dev/null 2>&1 || useradd --system --home /opt/vmeste --shell /usr/sbin/nologin vmeste
mkdir -p data/media data/tmp data/.cache
chown -R vmeste:vmeste data
chmod 755 data data/media

if [ ! -x /usr/local/bin/yt-dlp ]; then
  echo "==> yt-dlp"
  curl -fsSL -o /usr/local/bin/yt-dlp https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp
  chmod 755 /usr/local/bin/yt-dlp
fi

echo "==> firewall: процессы vmeste не могут открывать соединения во внутреннюю сеть/localhost"
# (yt-dlp и web-push ходят только наружу; DNS через локальный резолвер разрешён)
VUID=$(id -u vmeste)
nft -f - <<NFT
table inet vmeste_egress
delete table inet vmeste_egress
table inet vmeste_egress {
  chain out {
    type filter hook output priority 0; policy accept;
    meta skuid $VUID ct state new udp dport 53 accept
    meta skuid $VUID ct state new tcp dport 53 accept
    meta skuid $VUID ct state new ip daddr 127.0.0.1 tcp dport 8081 accept
    meta skuid $VUID ct state new ip daddr { 0.0.0.0/8, 10.0.0.0/8, 100.64.0.0/10, 127.0.0.0/8, 169.254.0.0/16, 172.16.0.0/12, 192.168.0.0/16, 224.0.0.0/4 } reject
    meta skuid $VUID ct state new ip6 daddr { ::1/128, fc00::/7, fe80::/10 } reject
  }
}
NFT
mkdir -p /etc/nftables.d
nft list table inet vmeste_egress > /etc/nftables.d/vmeste.nft
cat > /etc/systemd/system/vmeste-egress.service <<'UNIT'
[Unit]
Description=Vmeste egress firewall rules
Before=vmeste.service
[Service]
Type=oneshot
ExecStart=/bin/sh -c 'nft list table inet vmeste_egress >/dev/null 2>&1 && nft delete table inet vmeste_egress; nft -f /etc/nftables.d/vmeste.nft'
RemainAfterExit=yes
[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable vmeste-egress >/dev/null 2>&1

echo "==> npm"
cd server && npm ci --omit=dev --no-audit --no-fund --silent && cd ..

if [ ! -f env ]; then
  printf 'VAPID_SUBJECT=https://%s\n' "$DOMAIN" > env
fi

cp deploy/vmeste.service /etc/systemd/system/vmeste.service
mkdir -p data/tgapi data/tgapi-tmp && chown vmeste:vmeste data/tgapi data/tgapi-tmp
# локальный Bot API (видео до 2 ГБ) — только если заведены ключи /etc/vmeste-tgapi.env
if [ -f /etc/vmeste-tgapi.env ]; then
  cp deploy/vmeste-tgapi.service /etc/systemd/system/vmeste-tgapi.service
  systemctl daemon-reload
  systemctl enable --now vmeste-tgapi >/dev/null 2>&1
  systemctl restart vmeste-tgapi
fi
systemctl daemon-reload
systemctl enable --now vmeste
systemctl restart vmeste

CONF=/etc/nginx/sites-available/vmeste
if [ ! -f "/etc/letsencrypt/live/$DOMAIN/fullchain.pem" ]; then
  echo "==> сертификат для $DOMAIN"
  mkdir -p /var/www/vmeste-acme
  cat > "$CONF" <<EOF
server {
    listen 80;
    listen [::]:80;
    server_name $DOMAIN;
    location ^~ /.well-known/acme-challenge/ { root /var/www/vmeste-acme; }
    location / { return 404; }
}
EOF
  ln -sf "$CONF" /etc/nginx/sites-enabled/vmeste
  nginx -t && systemctl reload nginx
  certbot certonly --webroot -w /var/www/vmeste-acme -d "$DOMAIN" \
    --non-interactive --agree-tos --register-unsafely-without-email \
    --deploy-hook "systemctl reload nginx"
fi

sed "s/__DOMAIN__/$DOMAIN/g" deploy/nginx.conf.tpl > "$CONF"
ln -sf "$CONF" /etc/nginx/sites-enabled/vmeste
nginx -t && systemctl reload nginx

sleep 3
systemctl is-active vmeste
curl -fsS "https://$DOMAIN/api/health" && echo
REMOTE

echo "==> готово: https://$DOMAIN"
