#!/usr/bin/env bash
# room-sync 纯 HTTP 一键部署（Linux + systemd）
# 用法：curl -fsSL https://raw.githubusercontent.com/FantasyEngineer/room-sync/main/deploy/install-http.sh | bash
set -uo pipefail

APP_DIR=/opt/room-sync
PORT="${PORT:-8787}"
TARBALL="https://github.com/FantasyEngineer/room-sync/archive/refs/heads/main.tar.gz"

say() { printf '\n===== %s =====\n' "$1"; }

say "1/6 检查 / 安装 Node.js（需 >= 18）"
need_node=1
if command -v node >/dev/null 2>&1; then
  major=$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)
  if [ "${major:-0}" -ge 18 ] 2>/dev/null; then need_node=0; fi
fi
if [ "$need_node" -eq 1 ]; then
  if command -v dnf >/dev/null 2>&1; then
    curl -fsSL https://rpm.nodesource.com/setup_20.x | bash -
    dnf install -y nodejs
  elif command -v apt-get >/dev/null 2>&1; then
    curl -fsSL https://deb.nodesource.com/setup_20.x | bash -
    apt-get install -y nodejs
  else
    echo "未识别的包管理器，请手动安装 Node.js >= 18" >&2
    exit 1
  fi
fi
node -v || { echo "Node.js 安装失败" >&2; exit 1; }

say "2/6 拉取代码到 $APP_DIR"
mkdir -p "$APP_DIR"
curl -fsSL "$TARBALL" | tar xz --strip-components=1 -C "$APP_DIR" || { echo "代码下载失败" >&2; exit 1; }
ls -1 "$APP_DIR"

say "3/6 创建运行用户与数据目录"
id roomsync >/dev/null 2>&1 || useradd -r -s /sbin/nologin roomsync
mkdir -p "$APP_DIR/data" "$APP_DIR/files"
chown -R roomsync:roomsync "$APP_DIR"

say "4/6 写配置 /etc/room-sync.env"
if [ -f /etc/room-sync.env ]; then
  echo "检测到已有配置，保留原口令"
else
  PW=$(head -c 32 /dev/urandom | base64 | tr -dc 'A-Za-z0-9' | head -c 16)
  cat > /etc/room-sync.env <<EOF
APP_PASSWORD=${PW}
HOST=0.0.0.0
PORT=${PORT}
EOF
  chmod 600 /etc/room-sync.env
  echo "已生成随机口令并写入 /etc/room-sync.env"
fi

say "5/6 安装并启动 systemd 服务"
cp "$APP_DIR/deploy/room-sync.service" /etc/systemd/system/
systemctl daemon-reload
systemctl enable room-sync >/dev/null 2>&1
systemctl restart room-sync
sleep 3
echo -n "服务状态: "; systemctl is-active room-sync || true
journalctl -u room-sync -n 8 --no-pager

say "6/6 放行防火墙端口 ${PORT}/tcp"
if systemctl is-active --quiet firewalld 2>/dev/null; then
  firewall-cmd --permanent --add-port=${PORT}/tcp >/dev/null 2>&1 && firewall-cmd --reload >/dev/null 2>&1
  echo "firewalld 已放行 ${PORT}/tcp"
else
  echo "firewalld 未运行，跳过（请注意云厂商安全组 / iptables）"
fi

say "本机自测"
curl -s -o /dev/null -w "  GET /           -> %{http_code}\n" "http://127.0.0.1:${PORT}/"
curl -s -o /dev/null -w "  GET /api/files  -> %{http_code}\n" "http://127.0.0.1:${PORT}/api/files"

say "完成"
IP=$(curl -s --max-time 5 https://ifconfig.me 2>/dev/null || echo "服务器公网IP")
echo "访问地址: http://${IP}:${PORT}"
echo "登录口令: $(grep '^APP_PASSWORD=' /etc/room-sync.env | cut -d= -f2-)"
echo "配置文件: /etc/room-sync.env（改完执行 systemctl restart room-sync）"
echo "注意：云厂商安全组还需放行 ${PORT}/tcp 才能外部访问"
