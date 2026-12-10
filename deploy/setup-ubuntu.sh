#!/usr/bin/env bash
# One-time server setup for Ubuntu 22.04 / 24.04. Run as root:   bash setup-ubuntu.sh
# Installs Node 22, ffmpeg, PM2 and Caddy, makes an unprivileged "bluebee" user, and turns on the firewall.
set -euo pipefail

if [ "$(id -u)" -ne 0 ]; then echo "Run this as root (sudo bash setup-ubuntu.sh)"; exit 1; fi

APP_USER=bluebee
APP_DIR=/opt/bluebee
DATA_DIR=/var/lib/bluebee
export DEBIAN_FRONTEND=noninteractive

apt-get update
apt-get -y upgrade
apt-get install -y git curl ca-certificates gnupg ufw ffmpeg fail2ban unattended-upgrades \
  debian-keyring debian-archive-keyring apt-transport-https

# Node.js 22
curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
apt-get install -y nodejs
npm install -g pm2

# Caddy (HTTPS reverse proxy)
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | gpg --dearmor --yes -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' | tee /etc/apt/sources.list.d/caddy-stable.list >/dev/null
chmod o+r /usr/share/keyrings/caddy-stable-archive-keyring.gpg /etc/apt/sources.list.d/caddy-stable.list
apt-get update
apt-get install -y caddy

# App user + folders (code in /opt/bluebee, data + temp files in /var/lib/bluebee)
id -u "$APP_USER" >/dev/null 2>&1 || useradd --system --create-home --shell /bin/bash "$APP_USER"
mkdir -p "$APP_DIR" "$DATA_DIR/tmp" /var/backups/bluebee
chown -R "$APP_USER":"$APP_USER" "$APP_DIR" "$DATA_DIR" /var/backups/bluebee
chmod 700 "$DATA_DIR"

# Firewall: SSH + web only. (Port 3000 stays closed: only Caddy on this machine talks to it.)
ufw default deny incoming
ufw default allow outgoing
ufw allow OpenSSH
ufw allow 80/tcp
ufw allow 443/tcp
ufw --force enable

systemctl enable --now fail2ban
echo
echo "Server is ready. Next: follow DEPLOY-VPS.md from step 3 (upload the project to $APP_DIR)."
