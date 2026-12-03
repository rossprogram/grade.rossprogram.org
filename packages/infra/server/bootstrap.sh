#!/bin/bash
# First boot of the grade.rossprogram.org host (Amazon Linux 2023, arm64).
# Runs as root from EC2 user data; the GRADE_* variables are set before it.
# Installs pinned Node and Caddy (checksums verified), writes systemd units,
# and leaves the app to scripts in packages/infra/deploy-app.ts.
set -euxo pipefail

NODE_VERSION=v24.23.0
NODE_SHA256=2887a787e600588c0bac69748f8544b5627aff1e6957634225e6f59940297d7b
CADDY_VERSION=2.11.9
CADDY_SHA512=9e5e76d7888542924de2c25353ae87c5f77e2a22c5b1198633cae13688922282e05383d142599205c88d8d80eee5e967d291214d7abce4835329a191b20dd6e0

dnf install -y jq tar xz libcap

# ── Node ──────────────────────────────────────────────────────────────────
cd /tmp
curl -fsSLO "https://nodejs.org/dist/${NODE_VERSION}/node-${NODE_VERSION}-linux-arm64.tar.xz"
echo "${NODE_SHA256}  node-${NODE_VERSION}-linux-arm64.tar.xz" | sha256sum -c -
mkdir -p /opt/node && tar -xJf "node-${NODE_VERSION}-linux-arm64.tar.xz" -C /opt/node --strip-components=1
ln -sf /opt/node/bin/node /usr/local/bin/node
ln -sf /opt/node/bin/npm /usr/local/bin/npm
ln -sf /opt/node/bin/npx /usr/local/bin/npx

# ── Caddy (TLS from Let's Encrypt, reverse proxy) ─────────────────────────
curl -fsSLO "https://github.com/caddyserver/caddy/releases/download/v${CADDY_VERSION}/caddy_${CADDY_VERSION}_linux_arm64.tar.gz"
echo "${CADDY_SHA512}  caddy_${CADDY_VERSION}_linux_arm64.tar.gz" | sha512sum -c -
tar -xzf "caddy_${CADDY_VERSION}_linux_arm64.tar.gz" caddy && install -m 0755 caddy /usr/local/bin/caddy
setcap cap_net_bind_service=+ep /usr/local/bin/caddy
id caddy >/dev/null 2>&1 || useradd --system --home /var/lib/caddy --create-home --shell /sbin/nologin caddy
mkdir -p /etc/caddy
cat > /etc/caddy/Caddyfile <<EOF
{
	email ross@rossprogram.org
}

${GRADE_DOMAIN} {
	encode zstd gzip
	header {
		Strict-Transport-Security "max-age=31536000"
		X-Content-Type-Options "nosniff"
		X-Frame-Options "DENY"
		Referrer-Policy "same-origin"
		-Server
	}
	reverse_proxy 127.0.0.1:3000
}
EOF
cat > /etc/systemd/system/caddy.service <<'EOF'
[Unit]
Description=Caddy (TLS and reverse proxy for grade)
After=network-online.target
Wants=network-online.target

[Service]
User=caddy
Group=caddy
ExecStart=/usr/local/bin/caddy run --environ --config /etc/caddy/Caddyfile
ExecReload=/usr/local/bin/caddy reload --config /etc/caddy/Caddyfile --force
Restart=on-failure
AmbientCapabilities=CAP_NET_BIND_SERVICE
NoNewPrivileges=true
ProtectSystem=full
PrivateTmp=true

[Install]
WantedBy=multi-user.target
EOF

# ── App user, directories, database CA ───────────────────────────────────
id grade >/dev/null 2>&1 || useradd --system --home /opt/grade --create-home --shell /sbin/nologin grade
mkdir -p /opt/grade/releases /etc/grade
curl -fsSL https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem -o /etc/grade/rds-ca.pem

# ── Environment from Secrets Manager (re-run on every start) ──────────────
cat > /etc/grade/settings <<EOF
GRADE_DOMAIN='${GRADE_DOMAIN}'
GRADE_BUCKET='${GRADE_BUCKET}'
GRADE_REGION='${GRADE_REGION}'
GRADE_DB_SECRET='${GRADE_DB_SECRET}'
GRADE_APP_SECRET='${GRADE_APP_SECRET}'
GRADE_ANTHROPIC_SECRET='${GRADE_ANTHROPIC_SECRET}'
GRADE_TEX_FUNCTION='${GRADE_TEX_FUNCTION}'
GRADE_SES_REGION='${GRADE_SES_REGION}'
GRADE_MAIL_FROM='${GRADE_MAIL_FROM}'
EOF
chmod 600 /etc/grade/settings

cat > /usr/local/bin/grade-env <<'EOF'
#!/bin/bash
# Writes /etc/grade/env for the web and worker units. Secrets never touch the AMI or user data.
set -euo pipefail
source /etc/grade/settings
secret() { aws secretsmanager get-secret-value --region "$GRADE_REGION" --secret-id "$1" --query SecretString --output text; }
db=$(secret "$GRADE_DB_SECRET")
user=$(jq -r .username <<<"$db"); pass=$(jq -rj .password <<<"$db" | jq -sRr @uri)
host=$(jq -r .host <<<"$db"); port=$(jq -r .port <<<"$db"); name=$(jq -r '.dbname // "grade"' <<<"$db")
anthropic=$(secret "$GRADE_ANTHROPIC_SECRET")
umask 077
{
  echo "NODE_ENV=production"
  echo "HOST=127.0.0.1"
  echo "PORT=3000"
  echo "PUBLIC_URL=https://${GRADE_DOMAIN}"
  echo "DATABASE_URL=postgres://${user}:${pass}@${host}:${port}/${name}?sslmode=verify-full&sslrootcert=/etc/grade/rds-ca.pem"
  echo "SECRET=$(secret "$GRADE_APP_SECRET")"
  echo "S3_BUCKET=${GRADE_BUCKET}"
  echo "S3_REGION=${GRADE_REGION}"
  echo "MAIL_DRIVER=ses"
  echo "SES_REGION=${GRADE_SES_REGION}"
  echo "MAIL_FROM=${GRADE_MAIL_FROM}"
  echo "TEX_COMPILER=lambda"
  echo "TEX_LAMBDA_FUNCTION=${GRADE_TEX_FUNCTION}"
  echo "TEX_LAMBDA_REGION=${GRADE_REGION}"
  echo "AWS_REGION=${GRADE_REGION}"
  echo "CLIENT_DIST=/opt/grade/current/packages/client/dist"
  if [ -n "$anthropic" ] && [ "$anthropic" != "none" ]; then echo "ANTHROPIC_API_KEY=${anthropic}"; fi
} > /etc/grade/env.new
chown root:grade /etc/grade/env.new && chmod 640 /etc/grade/env.new && mv /etc/grade/env.new /etc/grade/env
EOF
chmod 755 /usr/local/bin/grade-env

# systemd reads EnvironmentFile before ExecStartPre, so the file is written by its own unit first.
cat > /etc/systemd/system/grade-env.service <<'EOF'
[Unit]
Description=grade environment from Secrets Manager
After=network-online.target
Wants=network-online.target

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/usr/local/bin/grade-env
EOF

for svc in web worker; do
  if [ "$svc" = web ]; then entry=packages/server/src/main.ts; else entry=packages/worker/src/main.ts; fi
  cat > /etc/systemd/system/grade-${svc}.service <<EOF
[Unit]
Description=grade ${svc}
After=network-online.target grade-env.service
Wants=network-online.target
Requires=grade-env.service
ConditionPathExists=/opt/grade/current/package.json

[Service]
User=grade
Group=grade
WorkingDirectory=/opt/grade/current
EnvironmentFile=/etc/grade/env
ExecStart=/usr/local/bin/node ${entry}
Restart=always
RestartSec=3
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
PrivateDevices=true
ProtectKernelTunables=true
ProtectControlGroups=true
RestrictSUIDSGID=true
LockPersonality=true

[Install]
WantedBy=multi-user.target
EOF
done

systemctl daemon-reload
systemctl enable --now caddy
systemctl enable grade-web grade-worker
echo "bootstrap done"
