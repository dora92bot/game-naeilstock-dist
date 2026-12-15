#!/usr/bin/env bash
# Install / refresh live 1v1 duel WebSocket service + Caddy route
set -euo pipefail

APP_DIR=/opt/bathroom-climb-live-duel
SERVICE=/etc/systemd/system/bathroom-climb-live-duel.service
CADDY=/etc/caddy/Caddyfile
SRC_DIR="$(cd "$(dirname "$0")" && pwd)"

sudo mkdir -p "$APP_DIR"
if [[ -f "$SRC_DIR/live-duel-server.mjs" ]]; then
  sudo cp "$SRC_DIR/live-duel-server.mjs" "$APP_DIR/live-duel-server.mjs"
elif [[ -f /tmp/game-dist/live-duel-server.mjs ]]; then
  sudo cp /tmp/game-dist/live-duel-server.mjs "$APP_DIR/live-duel-server.mjs"
else
  echo "live-duel-server.mjs not found" >&2
  exit 1
fi

cd "$APP_DIR"
if [[ ! -d node_modules/ws ]]; then
  sudo npm init -y >/dev/null 2>&1 || true
  sudo npm install ws@8 --omit=dev
fi

sudo tee "$SERVICE" >/dev/null <<EOF
[Unit]
Description=Bathroom Climb live 1v1 duel WebSocket
After=network.target

[Service]
Type=simple
User=ubuntu
WorkingDirectory=$APP_DIR
Environment=LIVE_DUEL_PORT=3848
Environment=LIVE_DUEL_HOST=127.0.0.1
ExecStart=/usr/bin/node $APP_DIR/live-duel-server.mjs
Restart=always
RestartSec=2

[Install]
WantedBy=multi-user.target
EOF

# Ensure Caddy proxies websocket path
if grep -q 'game.naeilstock.com' "$CADDY"; then
  if ! grep -q 'live-duel' "$CADDY"; then
    sudo cp "$CADDY" "$CADDY.bak.live.$(date +%s)"
    sudo python3 - <<'PY'
from pathlib import Path
p = Path('/etc/caddy/Caddyfile')
text = p.read_text()
needle = 'handle /api/leaderboard* {\n\t\treverse_proxy 127.0.0.1:3847\n\t}'
insert = needle + '\n\thandle /api/live-duel* {\n\t\treverse_proxy 127.0.0.1:3848\n\t}'
alt = 'handle /api/leaderboard* {\n\treverse_proxy 127.0.0.1:3847\n}'
alt_ins = alt + '\n\thandle /api/live-duel* {\n\treverse_proxy 127.0.0.1:3848\n}'
if needle in text:
    text = text.replace(needle, insert, 1)
elif alt in text:
    text = text.replace(alt, alt_ins, 1)
else:
    # fallback: after first leaderboard proxy line
    text = text.replace(
        'reverse_proxy 127.0.0.1:3847',
        'reverse_proxy 127.0.0.1:3847\n\t}\n\thandle /api/live-duel* {\n\t\treverse_proxy 127.0.0.1:3848',
        1,
    )
p.write_text(text)
print('Caddy live-duel route added')
PY
  fi
fi

sudo systemctl daemon-reload
sudo systemctl enable bathroom-climb-live-duel
sudo systemctl restart bathroom-climb-live-duel
sudo caddy validate --config "$CADDY"
sudo systemctl reload caddy
curl -fsS http://127.0.0.1:3848/health
echo
echo LIVE_DUEL_OK
