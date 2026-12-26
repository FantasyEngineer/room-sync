# room-sync

口令登录 + 房间实时同步 + 文件互传的小站。零第三方依赖，只要 Node.js 18 以上。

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
└─ deploy/
   ├─ room-sync.service systemd 单元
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

## 部署（Linux + systemd + Caddy HTTPS）

```bash
# 1. 拷到服务器
scp -r room-sync root@your-server:/opt/room-sync

# 2. 建用户并授权
useradd -r -s /usr/sbin/nologin roomsync
mkdir -p /opt/room-sync/files /opt/room-sync/data
chown -R roomsync:roomsync /opt/room-sync

# 3. 写口令文件（口令不写进 systemd 单元，也不写进代码）
echo 'APP_PASSWORD=换成你的强口令' > /etc/room-sync.env
chmod 600 /etc/room-sync.env

# 4. 起服务
cp /opt/room-sync/deploy/room-sync.service /etc/systemd/system/
systemctl daemon-reload && systemctl enable --now room-sync
journalctl -u room-sync -f
```

`deploy/Caddyfile` 里是反代示例，把域名换成你自己的，Caddy 会自动申请证书。前面挂了 TLS 后记得给服务加 `COOKIE_SECURE=1`，并把 `HOST` 收回 `127.0.0.1`，只让反代对外。

不想上 TLS 也行，但口令和文件内容都会明文过网，公网暴露时不建议。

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
