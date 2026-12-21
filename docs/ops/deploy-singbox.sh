#!/usr/bin/env bash
# VPS 出口节点部署（阿里云轻量 东京 / Ubuntu 24.04，admin 用户 sudo 执行）
# 用法：在 VPS 上用 root 跑一次。可重复执行，已存在的部分会跳过。
#   bash deploy-singbox.sh
# 可选环境变量：SNI（伪装域名，默认 www.microsoft.com）、PORT（默认 443）
set -euo pipefail

SNI="${SNI:-www.microsoft.com}"
PORT="${PORT:-443}"
CONF=/etc/sing-box/config.json

log() { printf '\n[%s] %s\n' "$(date +%H:%M:%S)" "$*"; }

[ "$(id -u)" -eq 0 ] || { echo "need root"; exit 1; }

log "1/9 基础包"
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq curl wget ufw chrony ca-certificates jq >/dev/null

log "2/9 时间同步"
systemctl enable --now chrony >/dev/null 2>&1 || true
chronyc makestep >/dev/null 2>&1 || true

log "3/9 内核参数（BBR + 连接队列）"
cat >/etc/sysctl.d/99-vps-tune.conf <<'EOF'
net.core.default_qdisc=fq
net.ipv4.tcp_congestion_control=bbr
net.core.somaxconn=4096
net.ipv4.tcp_fastopen=3
EOF
sysctl --system >/dev/null

log "4/9 安装 sing-box"
if ! command -v sing-box >/dev/null 2>&1; then
  curl -fsSL https://sing-box.app/install.sh | bash >/dev/null
fi
sing-box version | head -1

log "5/9 生成凭据"
if [ -f "$CONF" ] && jq -e '.inbounds[0].users[0].uuid' "$CONF" >/dev/null 2>&1; then
  UUID=$(jq -r '.inbounds[0].users[0].uuid' "$CONF")
  PRIV=$(jq -r '.inbounds[0].tls.reality.private_key' "$CONF")
  SID=$(jq -r '.inbounds[0].tls.reality.short_id[0]' "$CONF")
  log "    复用已有凭据"
else
  UUID=$(cat /proc/sys/kernel/random/uuid)
  KP=$(sing-box generate reality-keypair)
  PRIV=$(echo "$KP" | awk '/PrivateKey/{print $2}')
  PUB=$(echo "$KP" | awk '/PublicKey/{print $2}')
  SID=$(openssl rand -hex 4)
  mkdir -p /etc/sing-box
  echo "$PUB" >/etc/sing-box/.public_key
fi
if [ -z "${PUB:-}" ] && [ -f /etc/sing-box/.public_key ]; then
  PUB=$(cat /etc/sing-box/.public_key)
fi
[ -n "${PUB:-}" ] || { echo "公钥缺失，删掉 $CONF 和 /etc/sing-box/.public_key 重跑"; exit 1; }
chmod 600 /etc/sing-box/.public_key 2>/dev/null || true

log "6/9 写配置"
mkdir -p /etc/sing-box
cat >"$CONF" <<EOF
{
  "log": { "level": "warn", "timestamp": true },
  "inbounds": [
    {
      "type": "vless",
      "tag": "vless-in",
      "listen": "::",
      "listen_port": $PORT,
      "users": [ { "uuid": "$UUID", "flow": "xtls-rprx-vision" } ],
      "tls": {
        "enabled": true,
        "server_name": "$SNI",
        "reality": {
          "enabled": true,
          "handshake": { "server": "$SNI", "server_port": 443 },
          "private_key": "$PRIV",
          "short_id": [ "$SID" ]
        }
      }
    }
  ],
  "outbounds": [ { "type": "direct", "tag": "direct" } ]
}
EOF
chmod 600 "$CONF"
sing-box check -c "$CONF"

log "7/9 systemd"
systemctl enable sing-box >/dev/null 2>&1 || true
systemctl restart sing-box
sleep 2
systemctl is-active --quiet sing-box || { journalctl -u sing-box -n 30 --no-pager; exit 1; }

log "8/9 防火墙（只开 SSH 和代理端口）"
ufw --force reset >/dev/null
ufw default deny incoming >/dev/null
ufw default allow outgoing >/dev/null
ufw allow 22/tcp >/dev/null
ufw allow "$PORT"/tcp >/dev/null
ufw --force enable >/dev/null
ufw status numbered

log "9/9 输出客户端链接"
IP=$(curl -fsS4 --max-time 8 https://api.ipify.org || curl -fsS4 --max-time 8 ifconfig.me)
echo
echo "============ 复制下面这一行 ============"
echo "vless://${UUID}@${IP}:${PORT}?encryption=none&flow=xtls-rprx-vision&security=reality&sni=${SNI}&fp=chrome&pbk=${PUB}&sid=${SID}&type=tcp#vps-jp"
echo "========================================"
echo
echo "出口 IP: $IP"
echo "核对：该 IP 的国家应为 JP，ASN 应为 45102（Alibaba US Technology）。"
