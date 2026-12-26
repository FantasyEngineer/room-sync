# room-sync

口令登录 + 房间实时同步 + 文件互传的小站。零第三方依赖，只要 Node.js 18 以上。

## 界面预览

登录页——口令由服务端环境变量提供，猜错进不去：

![登录页](docs/screenshot-login.png)

主页面——上面填房间号，两台电脑填同一个号，下面输入框里的内容实时互通；右边是这个房间的同步历史，点「恢复」可以回滚到任意一版；下面一块是文件互传：

![主页面](docs/screenshot-app.png)

## 功能

- **口令登录**：进站先验口令，口令由环境变量 `APP_PASSWORD` 提供（代码里不留默认值，未设置则拒绝启动），验证通过后发一个签名会话 Cookie（HttpOnly，默认 7 天），不登录访问任何接口都是 401。
- **房间同步**：填房间号，两台设备填同一个号，下面的大输入框内容实时互通（SSE 推送，停止输入约 1.2 秒落一条历史）。
- **同步历史**：右侧列出该房间的历史版本（时间 / 字数 / 前 80 字预览），点「恢复」把那一版写回输入框并同步给所有在线设备；「清空历史」清掉整间房的历史。
- **清空当前内容**：一键把输入框清空并同步，清空前的内容会先补进历史，不会丢。
- **文件互传**：拖拽或点选上传（同名覆盖）、列表、下载、删除，全部要登录态；下载地址里不再带 token。
- 数据落磁盘：文本与历史在 `data/state.json`，文件在 `files/`，重启不丢。

## 目录结构

```
room-sync/
├─ server.js            服务端（Node 内置模块，零依赖）
├─ package.json
├─ public/
│  ├─ login.html        口令页
│  ├─ login.js
│  ├─ app.html          主页面
│  ├─ app.js
│  └─ style.css         两个页面共用
├─ data/               运行时生成：state.json、secret.key
├─ files/              运行时生成：上传的文件
├─ docs/               界面截图
└─ deploy/
   ├─ room-sync.service systemd 单元
   ├─ rs.sh             一键安装 + 运维菜单脚本
   ├─ install-http.sh   只做安装的最小脚本（rs.sh 已覆盖）
   └─ Caddyfile         TLS 反代示例
```

## 快速开始

口令是必填项，先设环境变量再启动：

```bash
cd room-sync
APP_PASSWORD='你的口令' node server.js
# 打开 http://127.0.0.1:8787
```

Windows 下直接双击 `start.bat`，它会提示你输入口令；也可以在命令行里：

```bat
set APP_PASSWORD=你的口令
start.bat
```

改端口：

```bash
APP_PASSWORD='你的口令' PORT=9000 node server.js
```

不设 `APP_PASSWORD` 直接运行会报错退出，不会退化到任何内置口令。

## 环境变量

| 变量 | 默认值 | 说明 |
|---|---|---|
| `PORT` | `8787` | 监听端口 |
| `HOST` | `0.0.0.0` | 监听地址，反代场景建议设 `127.0.0.1` |
| `APP_PASSWORD` | 无（**必填**） | 访问口令，未设置直接拒绝启动，建议 12 位以上 |
| `SESSION_DAYS` | `7` | 登录态有效天数 |
| `COOKIE_SECURE` | 关 | 走 HTTPS 时设 `1`，Cookie 带 Secure |
| `MAX_UPLOAD_MB` | `2048` | 单文件上限（MB） |

## 部署（Linux + systemd，纯 HTTP）

前提：一台 Linux 服务器、有 root 权限、能对外开放一个 TCP 端口（下面用 `8787`）。

### 一键部署（推荐）

服务器上以 root 执行这一条：

```bash
curl -fsSL https://raw.githubusercontent.com/FantasyEngineer/room-sync/main/deploy/rs.sh -o /rs.sh \
  && chmod +x /rs.sh && ln -sf /rs.sh /usr/local/bin/rs && rs install
```

它会自动完成整套流程：

1. 检测 Node.js，没有或低于 18 就从 NodeSource 装 20；
2. 拉最新代码到 `/opt/room-sync`；
3. 建 `roomsync` 用户和 `data/`、`files/` 目录；
4. 生成 16 位随机口令写入 `/etc/room-sync.env`（权限 600）；
5. 装 systemd 单元并启动、设开机自启；
6. 放行 firewalld 端口；
7. 本机自测 `GET / → 302`、`GET /api/files → 401`，最后打印访问地址和口令。

装完输入 `rs` 就能打开管理菜单：

```
 1) 修改登录口令          6) 强制所有设备下线（重建会话密钥）
 2) 查看当前口令          7) 启动服务
 3) 停止服务              8) 安装 / 修复安装（自动装 Node、拉代码、建服务）
 4) 重启服务              9) 更新到最新代码（保留数据与口令）
 5) 查看状态与日志        0) 退出
```

也支持不进菜单直接用：

```bash
rs status              # 端口、访问地址、配置文件、目录占用、最近 10 行日志
rs update              # 只更新代码，data/、files/ 和口令原样保留
rs password 新口令      # 改口令（自动备份旧配置并重启）
rs show-password       # 忘了就看这里
rs logout-all          # 删会话密钥重建，所有已登录设备立即掉线
rs restart             # 重启
rs help                # 看所有命令
```

两点说明：

- **`rs install` 是幂等的**。已经装过再跑一次只是把代码更新到最新、重启服务，`/etc/room-sync.env` 存在就沿用原口令。想用自己的口令，按下面第 3 步先写好配置文件再装。
- 改动会保留数据。升级只覆盖代码文件，压缩包里没有 `data/`、`files/`，这两个目录不会被碰。

> 刚从仓库更新过的话，`raw.githubusercontent.com` 有几十分钟的 CDN 缓存，可能取到旧脚本。要拿最新版就走 tarball：
> ```bash
> curl -fsSL https://github.com/FantasyEngineer/room-sync/archive/refs/heads/main.tar.gz \
>   | tar xz -O --wildcards '*/deploy/rs.sh' > /rs.sh && chmod +x /rs.sh
> ```

### 手动逐步部署

想自己一步步来、看清楚每步在干什么，按下面六步走。

#### 1. 装 Node.js（要 ≥ 18）

```bash
# Ubuntu / Debian
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt install -y nodejs

# RHEL / Rocky / Oracle Linux
curl -fsSL https://rpm.nodesource.com/setup_22.x | sudo bash -
sudo dnf install -y nodejs

node -v   # 确认 >= v18
```

#### 2. 放代码、建运行用户

```bash
sudo mkdir -p /opt/room-sync

# 方式一：从本机上传
sudo scp -r ./room-sync/. root@服务器IP:/opt/room-sync/

# 方式二：服务器上直接拉
sudo git clone https://github.com/FantasyEngineer/room-sync.git /opt/room-sync

sudo useradd -r -s /usr/sbin/nologin roomsync
sudo mkdir -p /opt/room-sync/data /opt/room-sync/files
sudo chown -R roomsync:roomsync /opt/room-sync
```

#### 3. 写配置文件（口令必填）

```bash
sudo tee /etc/room-sync.env >/dev/null <<'EOF'
APP_PASSWORD=换成你的强口令
HOST=0.0.0.0
PORT=8787
EOF
sudo chmod 600 /etc/room-sync.env
```

两点必须注意：

- `HOST=0.0.0.0` 是纯 HTTP 直连的前提。单元文件里不写死监听地址，全靠这个文件；
- **纯 HTTP 下不要设 `COOKIE_SECURE=1`**。那是 HTTPS 专用，开了之后浏览器在 HTTP 页面不会回传 Cookie，表现为「输对口令也一直跳回登录页」。

#### 4. 装成系统服务

```bash
sudo cp /opt/room-sync/deploy/room-sync.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now room-sync
sudo systemctl status room-sync --no-pager
sudo journalctl -u room-sync -f
```

日志里出现这两行就算起来了：

```
room-sync 已启动: http://0.0.0.0:8787
口令: 已从 APP_PASSWORD 读取（N 位）
```

#### 5. 放行端口（最容易漏的一步）

```bash
# Ubuntu（ufw）
sudo ufw allow 8787/tcp

# RHEL / Rocky / Oracle Linux（firewalld）
sudo firewall-cmd --permanent --add-port=8787/tcp && sudo firewall-cmd --reload
```

云服务器还要在控制台的**安全组 / 安全列表**里加一条入站规则（TCP 8787）。Oracle Linux 镜像自带一条兜底 REJECT 规则，只开 firewalld 仍可能被 iptables 拦掉，需要补一条：

```bash
sudo iptables -I INPUT -p tcp --dport 8787 -j ACCEPT
sudo service iptables save        # 或 sudo netfilter-persistent save
```

#### 6. 验证

```bash
curl -I http://服务器IP:8787/                    # 期望 302，Location: /login
curl -s -o /dev/null -w '%{http_code}\n' http://服务器IP:8787/api/files   # 期望 401
```

浏览器打开 `http://服务器IP:8787`，输入口令即可进入。

### 日常运维

用 `rs` 菜单最省事（改口令、看口令、停、重启、看状态、强制下线、更新代码都在里面）。下面是不用脚本时的手工命令：

| 动作 | 命令 |
|---|---|
| 改口令 / 改端口 | 编辑 `/etc/room-sync.env` 后 `sudo systemctl restart room-sync` |
| 看日志 | `sudo journalctl -u room-sync -n 200 --no-pager` |
| 备份数据 | `sudo tar czf ~/room-sync-$(date +%F).tgz -C /opt room-sync/data room-sync/files` |
| 升级代码 | 覆盖代码文件后 `sudo systemctl restart room-sync`，`data/`、`files/` 不受影响 |
| 停止服务 | `sudo systemctl stop room-sync` |

需要备份的只有两个目录：`/opt/room-sync/data`（房间文本、历史、会话密钥）和 `/opt/room-sync/files`（上传的文件）。代码可以随时从仓库重新拉，这两个才是数据。

#### 忘了口令怎么办

不用重装，口令只存在 `/etc/room-sync.env` 里：

```bash
sudo grep APP_PASSWORD /etc/room-sync.env   # 直接看
sudo rs show-password                       # 或者用脚本看
```

改口令有个容易踩的点：**口令只在登录那一刻校验，登录后靠 Cookie 里的签名**（签名密钥是 `data/secret.key`）。所以改完口令，已经登录的浏览器不会掉线。要立刻踢掉所有设备，删掉密钥再重启：

```bash
sudo rs logout-all
# 等价手工操作
sudo rm -f /opt/room-sync/data/secret.key && sudo systemctl restart room-sync
```

### Windows 本机长期跑

```powershell
# 口令写进当前用户环境变量，重启后依然有效
setx APP_PASSWORD "你的口令"

# 开机自动启动（登录时拉起，路径换成你的实际路径）
schtasks /create /tn "room-sync" /tr "cmd /c C:\Users\hou\Doubao\chats\2026-12-26\new-chat-1\room-sync\start.bat" /sc onlogon /rl highest
```

不想用计划任务的话，装个 `nssm` 把 `node server.js` 注册成 Windows 服务也行，但要注意把 `APP_PASSWORD` 写进服务环境变量。

### 纯 HTTP 的风险（务必读一下）

没有 TLS，口令、房间内容、上传的文件全部明文过网，同一网络里抓包就能看到。所以：

- 只在家里、公司内网、或已经连了 VPN 的环境用；
- 一定要跨公网用时，更稳的做法是不直接暴露端口：服务器上把 `HOST` 改回 `127.0.0.1`，本机执行 `ssh -L 8787:127.0.0.1:8787 user@服务器IP`，然后浏览器开 `http://127.0.0.1:8787`，流量全程走 SSH 加密；
- 以后要正经对外，再在前面加一层 Caddy 上 HTTPS，`deploy/Caddyfile` 里留了反代示例。

## 接口一览

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/api/login` | `{password}` → 下发会话 Cookie |
| POST | `/api/logout` | 清 Cookie |
| GET | `/api/files` | 文件列表 |
| PUT | `/api/files?name=` | 上传（原始 body） |
| GET | `/api/files/download?name=` | 下载 |
| DELETE | `/api/files?name=` | 删除 |
| GET | `/api/sync?room=` | 取房间当前文本与版本号 |
| POST | `/api/sync` | `{room,text,clientId}` 写入并广播 |
| POST | `/api/sync/clear` | 清空当前内容 |
| GET | `/api/stream?room=` | SSE 订阅 |
| GET | `/api/history?room=` | 历史列表 |
| DELETE | `/api/history?room=` | 清空历史 |
| POST | `/api/history/restore` | `{room,id}` 恢复到某一版 |

除 `/api/login` 外全部要求登录态。

## 相对旧版改了什么

- 同步区、文件区全部纳入登录态，`/api/sync`、`/api/stream` 不再是裸接口；会话走 HttpOnly Cookie，下载链接不再把凭证拼在 URL 里。
- 房间号留空不再连到「空房间」，避免互不相干的人串内容。
- 文件名走白名单校验（拒绝 `/ \ .. 控制字符 首尾空格点`），并改用 `?name=` 传参，不在路径里拼名字。
- 上传有体积上限、流式落盘写临时文件再重命名，不会留下半个文件。
- 加了 CSP、`X-Frame-Options: DENY`、`nosniff`、`no-referrer`；口令比较与签名校验都用常量时间比较；登录失败按 IP 限速（10 分钟 8 次）。
- 新增历史版本、恢复、清空历史。

## 注意

- 「清空历史」不可恢复；「删除文件」直接删磁盘，也不可恢复。
- 同名文件直接覆盖，没有版本。
- 多人同时编辑同一房间是「后写覆盖」策略，没有合并，也没有冲突提示。
- 房间号就是暗号，知道口令的人用同一个房间号即可看到内容。
