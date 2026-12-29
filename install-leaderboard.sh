#!/usr/bin/env bash
# Lightsail에 리더보드 API + Caddy 라우트 설치
set -euo pipefail

APP_DIR=/opt/bathroom-climb-leaderboard
DATA_DIR=/var/lib/bathroom-climb
SERVICE=/etc/systemd/system/bathroom-climb-leaderboard.service
CADDY=/etc/caddy/Caddyfile

sudo mkdir -p "$APP_DIR" "$DATA_DIR"
SRC_DIR="$(cd "$(dirname "$0")" && pwd)"
if [[ -f "$SRC_DIR/leaderboard-server.mjs" ]]; then
  sudo cp "$SRC_DIR/leaderboard-server.mjs" "$APP_DIR/leaderboard-server.mjs"
elif [[ -f /opt/bathroom-climb-leaderboard/leaderboard-server.mjs ]]; then
  echo "using existing $APP_DIR/leaderboard-server.mjs"
else
  echo "leaderboard-server.mjs not found" >&2
  exit 1
fi
sudo chown -R ubuntu:ubuntu "$DATA_DIR" "$APP_DIR"

sudo tee "$SERVICE" >/dev/null <<EOF
[Unit]
Description=Bathroom Climb daily leaderboard API
After=network.target

[Service]
Type=simple
User=ubuntu
WorkingDirectory=$APP_DIR
Environment=LEADERBOARD_PORT=3847
Environment=LEADERBOARD_HOST=127.0.0.1
Environment=LEADERBOARD_DATA=$DATA_DIR
ExecStart=/usr/bin/node $APP_DIR/leaderboard-server.mjs
Restart=always
RestartSec=2

[Install]
WantedBy=multi-user.target
EOF

# Ensure Node exists
if ! command -v node >/dev/null 2>&1; then
  curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
  sudo apt-get install -y nodejs
fi

# Patch Caddyfile: replace simple game site block with API + static
if grep -q 'game.naeilstock.com' "$CADDY"; then
  sudo cp "$CADDY" "$CADDY.bak.$(date +%s)"
  # Remove existing game.naeilstock.com block(s) then append new one
  sudo python3 - <<'PY'
from pathlib import Path
p = Path('/etc/caddy/Caddyfile')
text = p.read_text()
out = []
i = 0
lines = text.splitlines(True)
while i < len(lines):
    if lines[i].strip().startswith('game.naeilstock.com'):
        # skip until matching closing brace at column 0
        depth = 0
        while i < len(lines):
            depth += lines[i].count('{')
            depth -= lines[i].count('}')
            i += 1
            if depth <= 0:
                break
        continue
    out.append(lines[i])
    i += 1
block = '''
game.naeilstock.com {
\thandle /api/leaderboard* {
\t\treverse_proxy 127.0.0.1:3847
\t}
\thandle {
\t\troot * /var/www/game.naeilstock.com
\t\tencode gzip
\t\ttry_files {path} /index.html
\t\tfile_server
\t}
}
'''
p.write_text(''.join(out).rstrip() + '\n' + block + '\n')
print('Caddyfile updated')
PY
else
  sudo tee -a "$CADDY" >/dev/null <<'EOF'

game.naeilstock.com {
	handle /api/leaderboard* {
		reverse_proxy 127.0.0.1:3847
	}
	handle {
		root * /var/www/game.naeilstock.com
		encode gzip
		try_files {path} /index.html
		file_server
	}
}
EOF
fi

sudo systemctl daemon-reload
sudo systemctl enable bathroom-climb-leaderboard
sudo systemctl restart bathroom-climb-leaderboard
sudo caddy validate --config "$CADDY"
sudo systemctl reload caddy
curl -fsS http://127.0.0.1:3847/health
echo
echo LEADERBOARD_OK
