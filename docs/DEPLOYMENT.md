# 部署说明

本文说明如何把 TideTrace 部署到一台带 HTTPS 域名的 Linux 服务器。仓库中的 `deploy/` 只是经过审阅后手动采用的示例，**不会自动修改 Nginx、systemd、防火墙或现有站点**。

## 1. 前置条件

- 64 位 Linux，建议至少 2 vCPU / 2 GB RAM；
- Node.js 22.5+，推荐 Node.js 24（需要内置 `node:sqlite`）；
- 一个已解析到服务器的域名；
- 可用的 TLS 证书；
- 本机可用磁盘空间足以容纳原图与备份（每张原图最大 25 MiB）。

确认 Node 支持 SQLite：

```bash
node -p "process.version + ' sqlite=' + typeof require('node:sqlite').DatabaseSync"
```

## 2. 安装目录与专用用户

示例路径：

```bash
sudo useradd --system --home /var/lib/tidetrace --shell /usr/sbin/nologin tidetrace
sudo install -d -o root -g root -m 0755 /srv/tidetrace/app
sudo install -d -o tidetrace -g tidetrace -m 0700 /var/lib/tidetrace
sudo install -d -o root -g tidetrace -m 0750 /etc/tidetrace
```

将仓库源代码复制到 `/srv/tidetrace/app`，不要复制本地 `data/`、`backups/`、`work/`、`windows_tool/.venv` 或模型。源码目录对服务账号只读即可。

## 3. 首次初始化

在安装目录以服务账号初始化：

```bash
cd /srv/tidetrace/app
sudo -u tidetrace env TIDETRACE_DATA_DIR=/var/lib/tidetrace node scripts/setup.mjs
```

脚本输出不包含密码或 token。需要管理员登录时，由有权限的运维人员直接在本机读取：

```bash
sudo -u tidetrace sh -c 'cat /var/lib/tidetrace/bootstrap.json'
```

不要把该内容贴进聊天、工单或 Git。`worker-config.json` 通过受信任通道传到 Windows 计算端，并把 `serverUrl` 改为 HTTPS 域名。

## 4. 环境变量

```bash
sudo install -o root -g tidetrace -m 0640 \
  deploy/tidetrace.env.example /etc/tidetrace/tidetrace.env
```

按实际路径调整 `TIDETRACE_DATA_DIR`。配置中不应出现管理员密码、Worker token、TLS 私钥或其他秘密。

## 5. systemd

先核对 `deploy/tidetrace.service` 中的：

- 源码路径 `/srv/tidetrace/app`；
- Node 路径 `/usr/bin/node`（用 `command -v node` 确认）；
- 用户/组 `tidetrace`；
- `MemoryMax=900M` 是否符合主机预算；
- `TIDETRACE_DATA_DIR` 与 `StateDirectory=tidetrace` 一致。

确认后由运维人员手动安装：

```bash
sudo install -m 0644 deploy/tidetrace.service /etc/systemd/system/tidetrace.service
sudo systemctl daemon-reload
sudo systemctl enable --now tidetrace
sudo systemctl status tidetrace
journalctl -u tidetrace -n 80 --no-pager
```

## 6. HTTPS 反向代理

复制 `deploy/nginx-tidetrace.conf` 到独立站点文件后，必须替换：

- `tidetrace.example.org`；
- `ssl_certificate` 与 `ssl_certificate_key` 路径；
- 如 Node 端口变化，修改 upstream。

检查后再重载：

```bash
sudo nginx -t
sudo systemctl reload nginx
```

### SSE 配置为何关键

以下两个接口是长连接：

- `/api/worker/events`：Windows Worker 接收嵌入任务；
- `/api/projects/:id/events`：浏览器接收上传、任务、Worker 与审核更新。

代理必须：

- 使用 HTTP/1.1 并清除逐跳 `Connection`；
- `proxy_buffering off`、`proxy_cache off`；
- `gzip off`；
- 将读写超时延长到至少数分钟（示例为 1 小时）；
- 不使用会缓冲或切断长响应的 CDN 规则。

服务端也会返回 `X-Accel-Buffering: no` 并每 15 秒发送心跳。若代理仍缓冲，表现为任务一直 queued 或 Worker 列表延迟更新。

## 7. 防火墙与 TLS

- 对公网只开放 80/443，Node 的 `8787` 保持绑定 `127.0.0.1`；
- 使用组织认可的证书签发方式；
- 代理需传 `X-Forwarded-Proto https`，这样会话 Cookie 带 `Secure`；
- 不要关闭服务端 CSP、`X-Frame-Options` 或 `nosniff` 安全头。

## 8. 上线核验

无需查看秘密即可检查：

```bash
curl -fsS https://tidetrace.example.org/api/health
curl -I https://tidetrace.example.org/
curl -i https://tidetrace.example.org/api/projects
```

预期：

- `/api/health` 返回 `ok: true`、版本、活动模型与 Node 版本；
- 首页返回 HTML 与安全头；
- 未登录 `/api/projects` 返回 401；
- 浏览器可安装 PWA，刷新深链接可回到 SPA。

SSE 可用匿名健康检查之外的已登录/Worker 客户端验证：

1. 启动 Windows Worker，页面“协作与导出”中出现在线连接；
2. 上传一张小图，不刷新页面，任务状态应通过项目 SSE 更新；
3. 观察 Nginx 日志无 502/504 或长连接被截断。

## 9. 更新与回滚

1. 更新前运行 `scripts/backup.mjs` 并复制到另一存储；
2. 在临时目录解压/检查新版本并运行 `npm test`；
3. 替换代码目录时保留私有数据目录；
4. 重启服务并检查 `/api/health` 与登录；
5. 异常时停止服务，把 `TIDETRACE_DATA_DIR` 指回已验证备份的恢复目录。

SQLite schema 当前为版本 1；未来若引入迁移，必须先在备份副本上验证升级与回退。

## 10. 本开发服务器状态

本项目开发所在的 2 核 4 GB 服务器根盘空间不足 300 MiB，因此没有在此服务器启用上述服务、安装 Nginx 配置、开放端口或下载模型。部署示例需在资源充足的目标主机上由运维人员审阅后执行。
