#!/usr/bin/env bash
# room-sync 一体化脚本：安装 / 更新 / 日常管理
#
# 一条龙安装（全新机器，自动装 Node、拉代码、建服务、开防火墙）：
#   curl -fsSL https://raw.githubusercontent.com/FantasyEngineer/room-sync/main/deploy/rs.sh -o /rs.sh \
#     && chmod +x /rs.sh && ln -sf /rs.sh /usr/local/bin/rs && rs install
#
# 之后随时输入 rs 打开菜单。也支持非交互：
#   rs install | rs update | rs status | rs start | rs stop | rs restart
#   rs show-password | rs password 新口令 | rs logout-all | rs menu
set -uo pipefail

APP_DIR=/opt/room-sync
ENV_FILE=/etc/room-sync.env
SERVICE=room-sync
UNIT=/etc/systemd/system/room-sync.service
PORT_DEFAULT=8787
TARBALL="https://github.com/FantasyEngineer/room-sync/archive/refs/heads/main.tar.gz"

line() { printf '%s\n' "----------------------------------------"; }
say()  { printf '\n===== %s =====\n' "$1"; }

need_root() {
  if [ "$(id -u)" -ne 0 ]; then
    echo "需要 root 权限，请用 sudo 执行" >&2
    exit 1
  fi
}

installed() { [ -f "$ENV_FILE" ] && [ -f "$UNIT" ]; }
is_active() { systemctl is-active --quiet "$SERVICE" 2>/dev/null; }

status_word() {
  if ! installed; then echo "未安装"
  elif is_active; then echo "运行中"
  else echo "已停止"; fi
}

get_pw()  { grep -m1 '^APP_PASSWORD=' "$ENV_FILE" 2>/dev/null | cut -d= -f2-; }
get_var() { grep -m1 "^$1=" "$ENV_FILE" 2>/dev/null | cut -d= -f2-; }

pub_ip() { curl -s --max-time 5 https://ifconfig.me 2>/dev/null || echo "<服务器公网IP>"; }

# ---------- Node ----------
ensure_node() {
  local major=0
  if command -v node >/dev/null 2>&1; then
    major=$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)
  fi
  if [ "${major:-0}" -ge 18 ] 2>/dev/null; then
    echo "已安装 Node.js $(node -v)，跳过安装"
    return 0
  fi
  echo "未检测到 Node.js >= 18，开始安装 ..."
  if command -v dnf >/dev/null 2>&1; then
    curl -fsSL https://rpm.nodesource.com/setup_20.x | bash -
    dnf install -y nodejs
  elif command -v apt-get >/dev/null 2>&1; then
    curl -fsSL https://deb.nodesource.com/setup_20.x | bash -
    apt-get install -y nodejs
  else
    echo "未识别的包管理器，请手动安装 Node.js >= 18 后重试" >&2
    return 1
  fi
  command -v node >/dev/null 2>&1 || { echo "Node.js 安装失败" >&2; return 1; }
  echo "Node.js 已就绪: $(node -v)"
}

# ---------- 代码 ----------
fetch_code() {
  local tmp src item b
  tmp=$(mktemp -d) || return 1
  echo "下载代码: $TARBALL"
  if ! curl -fsSL "$TARBALL" | tar xz -C "$tmp"; then
    echo "代码下载失败（检查外网 / GitHub 连通性）" >&2
    rm -rf "$tmp"; return 1
  fi
  src=$(find "$tmp" -maxdepth 1 -mindepth 1 -type d | head -n1)
  [ -n "$src" ] || { echo "压缩包结构异常" >&2; rm -rf "$tmp"; return 1; }

  mkdir -p "$APP_DIR"
  # 合并覆盖代码；压缩包里没有 data/ 与 files/，因此历史记录、上传文件不会被碰
  cp -a "$src/." "$APP_DIR/" || { echo "复制代码失败" >&2; rm -rf "$tmp"; return 1; }
  rm -rf "$tmp"
  echo "代码已就位: $APP_DIR"
}

write_env() {
  local pw port
  if [ -f "$ENV_FILE" ]; then
    echo "检测到已有配置，保留原口令"
    grep -q '^PORT=' "$ENV_FILE" || echo "PORT=$PORT_DEFAULT" >> "$ENV_FILE"
    grep -q '^HOST=' "$ENV_FILE" || echo "HOST=0.0.0.0" >> "$ENV_FILE"
    chmod 600 "$ENV_FILE"
    return 0
  fi
  pw=$(head -c 32 /dev/urandom | base64 | tr -dc 'A-Za-z0-9' | head -c 16)
  port="$PORT_DEFAULT"
  cat > "$ENV_FILE" <<EOF
APP_PASSWORD=${pw}
HOST=0.0.0.0
PORT=${port}
EOF
  chmod 600 "$ENV_FILE"
  echo "已生成 16 位随机口令并写入 $ENV_FILE"
}

install_unit() {
  cp "$APP_DIR/deploy/room-sync.service" "$UNIT" || return 1
  systemctl daemon-reload
  systemctl enable "$SERVICE" >/dev/null 2>&1
}

open_firewall() {
  local port; port="$(get_var PORT)"; port="${port:-$PORT_DEFAULT}"
  if systemctl is-active --quiet firewalld 2>/dev/null; then
    firewall-cmd --permanent --add-port="${port}/tcp" >/dev/null 2>&1
    firewall-cmd --reload >/dev/null 2>&1
    echo "firewalld 已放行 ${port}/tcp"
  else
    echo "firewalld 未运行，跳过（注意云厂商安全组 / iptables）"
  fi
}

selftest() {
  local port; port="$(get_var PORT)"; port="${port:-$PORT_DEFAULT}"
  curl -s -o /dev/null -w "  GET /           -> %{http_code}\n" "http://127.0.0.1:${port}/"
  curl -s -o /dev/null -w "  GET /api/files  -> %{http_code}\n" "http://127.0.0.1:${port}/api/files"
}

# ---------- 安装 ----------
do_install() {
  need_root
  say "1/6 检查 / 安装 Node.js（需 >= 18）"
  ensure_node || exit 1

  say "2/6 拉取代码到 $APP_DIR"
  fetch_code || exit 1

  say "3/6 创建运行用户与数据目录"
  id roomsync >/dev/null 2>&1 || useradd -r -s /sbin/nologin roomsync
  mkdir -p "$APP_DIR/data" "$APP_DIR/files"
  chown -R roomsync:roomsync "$APP_DIR"

  say "4/6 写配置 $ENV_FILE"
  write_env

  say "5/6 安装并启动 systemd 服务"
  install_unit || { echo "写入 systemd 单元失败" >&2; exit 1; }
  systemctl restart "$SERVICE"
  sleep 3
  echo -n "服务状态: "; systemctl is-active "$SERVICE" || true
  journalctl -u "$SERVICE" -n 8 --no-pager 2>/dev/null

  say "6/6 放行防火墙端口"
  open_firewall

  say "本机自测"
  selftest

  say "完成"
  local port; port="$(get_var PORT)"; port="${port:-$PORT_DEFAULT}"
  echo "访问地址: http://$(pub_ip):${port}"
  echo "登录口令: $(get_pw)"
  echo "配置文件: $ENV_FILE"
  echo "管理菜单: 输入 rs"
  echo "注意：云厂商安全组还需放行 ${port}/tcp 才能外部访问"
}

# ---------- 更新 ----------
do_update() {
  need_root
  if ! installed; then
    echo "尚未安装，改为执行完整安装"
    do_install; return
  fi
  say "1/3 检查 Node.js"
  ensure_node || exit 1
  say "2/3 拉取最新代码（保留 data/ files/ 与口令）"
  fetch_code || exit 1
  chown -R roomsync:roomsync "$APP_DIR"
  say "3/3 重建 systemd 单元并重启"
  install_unit
  systemctl restart "$SERVICE"
  sleep 3
  echo -n "服务状态: "; systemctl is-active "$SERVICE" || true
  journalctl -u "$SERVICE" -n 8 --no-pager 2>/dev/null
  selftest
  echo "口令未变: $(get_pw)"
}

# ---------- 单向操作 ----------
view_password() {
  local pw; pw="$(get_pw)"
  if [ -z "$pw" ]; then echo "未在 $ENV_FILE 中找到 APP_PASSWORD"; return 1; fi
  echo "当前登录口令: $pw"
  echo "（${#pw} 位）"
}

set_password() {
  local pw1="$1" pw2 c tmp
  if [ -z "$pw1" ]; then
    read -rp "请输入新口令（至少 8 位，建议 12 位以上）: " pw1
    [ -z "$pw1" ] && { echo "口令不能为空，已取消"; return; }
    if [ "${#pw1}" -lt 8 ]; then
      read -rp "长度不足 8 位，仍要继续？[y/N] " c
      [[ "$c" =~ ^[Yy]$ ]] || { echo "已取消"; return; }
    fi
    read -rp "再输一次确认: " pw2
    [ "$pw1" != "$pw2" ] && { echo "两次输入不一致，已取消"; return; }
  elif [ "${#pw1}" -lt 8 ]; then
    echo "口令少于 8 位：$pw1（仍已写入，建议尽快改长）"
  fi

  cp -a "$ENV_FILE" "${ENV_FILE}.bak.$(date +%Y%m%d%H%M%S)"
  tmp="$(mktemp)"
  { grep -v '^APP_PASSWORD=' "$ENV_FILE" 2>/dev/null; printf 'APP_PASSWORD=%s\n' "$pw1"; } > "$tmp"
  cat "$tmp" > "$ENV_FILE" && rm -f "$tmp"
  chmod 600 "$ENV_FILE"

  systemctl restart "$SERVICE"; sleep 2
  if is_active; then
    echo "口令已更新，服务: $(status_word)"
    echo "新口令: $pw1"
    echo "提示：已登录的浏览器不会掉线，要全部踢下线执行 rs logout-all"
  else
    echo "服务启动失败，请查看：journalctl -u $SERVICE -n 50 --no-pager"
  fi
}

do_stop()     { systemctl stop "$SERVICE";    echo "服务: $(status_word)"; }
do_start()    { systemctl start "$SERVICE"; sleep 1; echo "服务: $(status_word)"; }
do_restart()  { systemctl restart "$SERVICE"; sleep 2; echo "服务: $(status_word)"; journalctl -u "$SERVICE" -n 6 --no-pager 2>/dev/null; }

do_logout_all() {
  local c
  if [ "${1:-}" != "-y" ]; then
    read -rp "这会让所有已登录设备立即掉线，确定？[y/N] " c
    [[ "$c" =~ ^[Yy]$ ]] || { echo "已取消"; return; }
  fi
  rm -f "$APP_DIR/data/secret.key"
  systemctl restart "$SERVICE"; sleep 2
  echo "会话密钥已重建，所有旧登录态立即失效，服务: $(status_word)"
}

show_status() {
  local p host ip listen perm
  p="$(get_var PORT)"; p="${p:-$PORT_DEFAULT}"
  host="$(get_var HOST)"; host="${host:-0.0.0.0}"
  ip="$(pub_ip)"
  if ss -ltn 2>/dev/null | grep -q ":${p} "; then listen="已监听"; else listen="未监听"; fi
  perm="$(stat -c '%a' "$ENV_FILE" 2>/dev/null || echo '无')"
  echo "服务状态 : $(status_word)"
  if systemctl is-enabled --quiet "$SERVICE" 2>/dev/null; then echo "开机自启 : 已启用"; else echo "开机自启 : 未启用"; fi
  echo "监听端口 : ${p}（${listen}）"
  echo "绑定地址 : ${host}"
  echo "访问地址 : http://${ip}:${p}"
  echo "本机地址 : http://127.0.0.1:${p}"
  echo "配置文件 : ${ENV_FILE}（权限 ${perm}）"
  echo "代码目录 : ${APP_DIR}"
  echo "数据目录 : ${APP_DIR}/data  $(du -sh "$APP_DIR/data" 2>/dev/null | cut -f1)"
  echo "文件目录 : ${APP_DIR}/files $(du -sh "$APP_DIR/files" 2>/dev/null | cut -f1)"
  echo "运行用户 : roomsync      Node: $(node -v 2>/dev/null || echo '未安装')"
  echo "--- 最近 10 行日志 ---"
  journalctl -u "$SERVICE" -n 10 --no-pager 2>/dev/null
}

# ---------- 菜单 ----------
menu() {
  local choice
  while true; do
    line
    echo " room-sync 一体化管理    服务: $(status_word)"
    line
    echo " 1) 修改登录口令"
    echo " 2) 查看当前口令"
    echo " 3) 停止服务"
    echo " 4) 重启服务"
    echo " 5) 查看状态与日志"
    echo " 6) 强制所有设备下线（重建会话密钥）"
    echo " 7) 启动服务"
    echo " 8) 安装 / 修复安装（自动装 Node、拉代码、建服务）"
    echo " 9) 更新到最新代码（保留数据与口令）"
    echo " 0) 退出"
    line
    read -rp "请选择: " choice || break
    case "$choice" in
      1) set_password "" ;;
      2) view_password ;;
      3) do_stop ;;
      4) do_restart ;;
      5) show_status ;;
      6) do_logout_all ;;
      7) do_start ;;
      8) do_install ;;
      9) do_update ;;
      0|q|Q) echo "已退出"; break ;;
      "") ;;
      *) echo "无效选项: $choice" ;;
    esac
    echo
    read -rp "按回车返回菜单..." _ || break
  done
}

# ---------- 入口 ----------
cmd="${1:-}"
case "$cmd" in
  install)        do_install ;;
  update|upgrade) do_update ;;
  status)         show_status ;;
  start)          need_root; do_start ;;
  stop)           need_root; do_stop ;;
  restart)        need_root; do_restart ;;
  show-password)  view_password ;;
  password)       need_root; installed || { echo "尚未安装"; exit 1; }; set_password "${2:-}" ;;
  logout-all)     need_root; installed || { echo "尚未安装"; exit 1; }; do_logout_all "-y" ;;
  menu)           need_root; menu ;;
  "" )
    if [ ! -t 0 ]; then
      # 管道方式执行（如 curl ... | bash）：没有交互终端，直接走安装
      do_install
    elif ! installed; then
      echo "检测到尚未安装，开始一键安装 ..."
      do_install
      echo
      read -rp "按回车进入管理菜单..." _ || exit 0
      menu
    else
      menu
    fi
    ;;
  -h|--help|help)
    sed -n '2,13p' "$0" 2>/dev/null | sed 's/^# \{0,1\}//'
    echo
    echo "可用命令: install | update | status | start | stop | restart | show-password | password [新口令] | logout-all | menu"
    ;;
  *) echo "未知命令: $cmd（试试 rs help）"; exit 1 ;;
esac
