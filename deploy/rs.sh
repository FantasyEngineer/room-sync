#!/usr/bin/env bash
# room-sync 日常管理菜单
# 用法：bash /rs.sh    或直接输入 rs
set -uo pipefail

ENV_FILE=/etc/room-sync.env
SERVICE=room-sync
APP_DIR=/opt/room-sync
PORT_DEFAULT=8787

if [ "$(id -u)" -ne 0 ]; then
  echo "需要 root 权限，请用：sudo bash /rs.sh"
  exit 1
fi

if [ ! -f "$ENV_FILE" ]; then
  echo "找不到 $ENV_FILE，room-sync 可能还没安装。"
  exit 1
fi

get_pw()  { grep -m1 '^APP_PASSWORD=' "$ENV_FILE" 2>/dev/null | cut -d= -f2-; }
get_var() { grep -m1 "^$1=" "$ENV_FILE" 2>/dev/null | cut -d= -f2-; }
is_active() { systemctl is-active --quiet "$SERVICE"; }
status_word() { if is_active; then echo "运行中"; else echo "已停止"; fi; }
line() { printf '%s\n' "----------------------------------------"; }

view_password() {
  local pw; pw="$(get_pw)"
  if [ -z "$pw" ]; then
    echo "未在 $ENV_FILE 中找到 APP_PASSWORD"
    return
  fi
  echo "当前登录口令: $pw"
  echo "（${#pw} 位）"
}

change_password() {
  local pw1 pw2 c tmp
  read -rp "请输入新口令（至少 8 位，建议 12 位以上）: " pw1
  [ -z "$pw1" ] && { echo "口令不能为空，已取消"; return; }
  if [ "${#pw1}" -lt 8 ]; then
    read -rp "长度不足 8 位，仍要继续？[y/N] " c
    [[ "$c" =~ ^[Yy]$ ]] || { echo "已取消"; return; }
  fi
  read -rp "再输一次确认: " pw2
  [ "$pw1" != "$pw2" ] && { echo "两次输入不一致，已取消"; return; }

  cp -a "$ENV_FILE" "${ENV_FILE}.bak.$(date +%Y%m%d%H%M%S)"
  tmp="$(mktemp)"
  { grep -v '^APP_PASSWORD=' "$ENV_FILE" 2>/dev/null; printf 'APP_PASSWORD=%s\n' "$pw1"; } > "$tmp"
  cat "$tmp" > "$ENV_FILE" && rm -f "$tmp"
  chmod 600 "$ENV_FILE"

  systemctl restart "$SERVICE"
  sleep 2
  if is_active; then
    echo "口令已更新，服务: $(status_word)"
    echo "新口令: $pw1"
    echo "提示：已登录的浏览器不会掉线，需要全部踢下线请选择 6"
  else
    echo "服务启动失败，请查看：journalctl -u $SERVICE -n 50 --no-pager"
  fi
}

stop_service() {
  systemctl stop "$SERVICE"
  echo "服务: $(status_word)"
}

start_service() {
  systemctl start "$SERVICE"
  sleep 1
  echo "服务: $(status_word)"
}

restart_service() {
  systemctl restart "$SERVICE"
  sleep 2
  echo "服务: $(status_word)"
  journalctl -u "$SERVICE" -n 6 --no-pager 2>/dev/null
}

show_status() {
  local p ip
  echo "服务状态: $(status_word)"
  if systemctl is-enabled --quiet "$SERVICE"; then echo "开机自启: 已启用"; else echo "开机自启: 未启用"; fi
  p="$(get_var PORT)"; p="${p:-$PORT_DEFAULT}"
  ip="$(curl -s --max-time 5 https://ifconfig.me 2>/dev/null || echo '<服务器IP>')"
  echo "访问地址: http://${ip}:${p}"
  echo "配置文件: $ENV_FILE（权限 $(stat -c '%a' "$ENV_FILE" 2>/dev/null || echo '?')）"
  echo "数据目录: $APP_DIR/data  $(du -sh "$APP_DIR/data" 2>/dev/null | cut -f1)"
  echo "文件目录: $APP_DIR/files  $(du -sh "$APP_DIR/files" 2>/dev/null | cut -f1)"
  echo "--- 最近 10 行日志 ---"
  journalctl -u "$SERVICE" -n 10 --no-pager 2>/dev/null
}

force_logout() {
  local c
  read -rp "这会让所有已登录设备立即掉线，确定？[y/N] " c
  [[ "$c" =~ ^[Yy]$ ]] || { echo "已取消"; return; }
  rm -f "$APP_DIR/data/secret.key"
  systemctl restart "$SERVICE"
  sleep 2
  echo "会话密钥已重建，所有旧登录态立即失效，服务: $(status_word)"
}

while true; do
  line
  echo " room-sync 管理    服务: $(status_word)"
  line
  echo " 1) 修改登录口令"
  echo " 2) 查看当前口令"
  echo " 3) 停止服务"
  echo " 4) 重启服务"
  echo " 5) 查看状态与日志"
  echo " 6) 强制所有设备下线（重建会话密钥）"
  echo " 7) 启动服务"
  echo " 0) 退出"
  line
  read -rp "请选择: " choice || break
  case "$choice" in
    1) change_password ;;
    2) view_password ;;
    3) stop_service ;;
    4) restart_service ;;
    5) show_status ;;
    6) force_logout ;;
    7) start_service ;;
    0|q|Q) echo "已退出"; break ;;
    "") ;;
    *) echo "无效选项: $choice" ;;
  esac
  echo
  read -rp "按回车返回菜单..." _ || break
done
