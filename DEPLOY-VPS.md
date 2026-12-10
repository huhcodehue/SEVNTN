# Hosting Bluebee on a Contabo VPS (Ubuntu 24.04) - step by step

The same project runs on Vercel (`api/index.js`) and on a VPS (`server.js`). On a VPS there is no 60/300-second limit and no
4.5 MB upload limit. You need: the VPS, a domain (or subdomain) you control, and `bluebee-final.zip` on your computer.

## 1. Order and first login
1. Contabo -> order your VPS, choose the **Ubuntu 24.04** image, set a root password (or add an SSH key), pick a region.
2. Contabo emails the server **IP address** and login once it is ready (can take a few minutes up to a few hours).
3. On your computer open a terminal (Windows: PowerShell; Mac/Linux: Terminal) and run `ssh root@YOUR_IP`. Type `yes` to the fingerprint question, then the password.
   (Phone: the Termius app works the same way.)

## 2. Point your domain at the server (do this first, DNS takes time)
At your domain registrar's DNS page add:

| Type | Name | Value |
|---|---|---|
| A | `app` (gives app.yourdomain.com) or `@` (the bare domain) | YOUR_IP |

If the domain is on **Cloudflare**, set the record to **DNS only** (grey cloud). Check with `ping app.yourdomain.com`: it must show YOUR_IP.

## 3. Get the project onto the server and install the software
**Option A - from GitHub (recommended; updates become `git pull`).** The repo must have `package.json`, `server.js`, `api/`, `public/` at its top level.
On the server, as root:
```bash
apt-get update && apt-get install -y git
git clone https://github.com/YOUR_USER/YOUR_REPO.git /opt/bluebee
```
*Private repo?* Create a token at GitHub -> Settings -> Developer settings -> Personal access tokens -> Fine-grained: select only this repo,
permission **Contents: Read-only**. Then clone with `git clone https://YOUR_TOKEN@github.com/YOUR_USER/YOUR_REPO.git /opt/bluebee`
(the token is saved in that folder's git config; treat it like a password and delete the token on GitHub if you ever stop using the server).
Then install everything:
```bash
bash /opt/bluebee/deploy/setup-ubuntu.sh        # installs Node 22, ffmpeg, PM2, Caddy, firewall (a few minutes); also hands /opt/bluebee to the bluebee user
```

**Option B - from the zip.** On your computer: `scp bluebee-final.zip root@YOUR_IP:/root/`. On the server:
```bash
apt-get update && apt-get install -y unzip
unzip bluebee-final.zip -d /root/
bash /root/bluebee-admin/deploy/setup-ubuntu.sh
cp -r /root/bluebee-admin/. /opt/bluebee/
chown -R bluebee:bluebee /opt/bluebee
```

## 4. Configure
```bash
su - bluebee
cd /opt/bluebee
npm install --omit=dev
cp .env.vps.example .env && chmod 600 .env
npm run hash-password        # type your super-admin password; it prints AUTH_PASSWORD_HASH and AUTH_SECRET
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"    # a new DATA_ENCRYPTION_KEY (fresh start only)
nano .env                    # fill in the values, Ctrl+O Enter to save, Ctrl+X to exit
```
**Moving from Vercel and want to keep all your data?** In `.env` use your Vercel values for `AUTH_EMAIL`, `AUTH_PASSWORD_HASH`, `AUTH_SECRET`,
`TWITTER_ADS_BEARER`, the **same `DATA_ENCRYPTION_KEY`** (it must match or saved X cookies cannot be read), and add
`KV_REST_API_URL` + `KV_REST_API_TOKEN` (Vercel -> Settings -> Environment Variables, click the eye icon) and delete the `DATA_FILE` line.
Everything (publishers, editors, accounts, history) then carries over. **Fresh start instead:** keep `DATA_FILE` and re-add accounts and team.

## 5. Start the app (still as `bluebee`)
```bash
pm2 start ecosystem.config.js
pm2 save
pm2 startup systemd -u bluebee --hp /home/bluebee     # prints ONE command starting with "sudo env PATH=..."
exit                                                  # back to root, then paste and run the printed command
curl http://127.0.0.1:3000/healthz                    # should print {"ok":true}
```
Keep PM2 at **one instance** (already set).

## 6. HTTPS with Caddy (as root)
```bash
nano /etc/caddy/Caddyfile      # delete everything, paste the contents of /opt/bluebee/deploy/Caddyfile, change app.example.com to YOUR domain
systemctl reload caddy
```
Open `https://app.yourdomain.com`. The first load can take a few seconds while the certificate is issued. Sign in as the super admin.

## 7. Check it works
Create a test publisher, add an X account, upload a video. If anything fails: `pm2 logs bluebee` (as `bluebee`).

## 8. Backups
* `crontab -e` as root, add: `0 3 * * * /opt/bluebee/deploy/backup.sh` (daily copy of the data file, kept 14 days). Only matters if you use `DATA_FILE`.
* In the Contabo panel, take a **snapshot** once everything works.
* Keep `DATA_ENCRYPTION_KEY` in a password manager. Without it the saved X cookies are unreadable.

## Updating later
GitHub: push your changes, then on the server as `bluebee`: `cd /opt/bluebee && git pull && npm install --omit=dev && pm2 restart bluebee`.
Zip: unzip the new version over `/opt/bluebee` (keep `.env`), then the same `npm install` / `pm2 restart`.
`.env` and `node_modules` are not in git, so a pull never touches your settings.

---
# Switching to a custom domain later

Nothing in the app or in `.env` contains your domain, so no code changes are needed. People will have to **sign in again** on the new address (logins are tied to the domain); data is not affected.

**VPS:** (1) add the new A record (step 2) and wait for it to resolve; (2) edit `/etc/caddy/Caddyfile`, replace the old domain with the new one; (3) `systemctl reload caddy`.
To forward the old address, add under it: `old.yourdomain.com { redir https://new.yourdomain.com{uri} permanent }`.

**Vercel:** Project -> Settings -> Domains -> Add, enter the domain, and create the DNS records Vercel shows you at your registrar. Vercel issues the certificate itself. The `.vercel.app` address keeps working.

# Troubleshooting
| Problem | Check |
|---|---|
| Site will not load | DNS still pointing elsewhere (`ping`); `ufw status` should allow 80 and 443 |
| Certificate error | A record wrong, or Cloudflare proxy (orange cloud) on; set to DNS only |
| 502 Bad Gateway | App not running: `pm2 status`, `pm2 logs bluebee` |
| Upload rejected | File over `MAX_UPLOAD_MB` (.env) or over Caddy's `max_size` (600MB) |
| Conversion fails | `ffmpeg -version` should work; `FFMPEG_PATH=/usr/bin/ffmpeg` in `.env` |
| Everyone logged out after a restart | `AUTH_SECRET` changed between restarts |
