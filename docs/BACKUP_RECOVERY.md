# 数据库与图片备份恢复手册

## 备份内容

`scripts/backup.mjs` 为一次调查数据目录创建一致性快照：

1. 对运行中的 SQLite 执行 WAL checkpoint；
2. 用 `VACUUM INTO` 生成独立数据库快照；
3. 复制 `uploads/` 与 `queries/` 下的原始/派生图片；
4. 为每个备份文件计算大小与 SHA-256，写入 `manifest.json`。

备份**不包含**：

- `data/bootstrap.json` 的明文管理员密码；
- `data/worker-config.json` 的 Bearer token；
- Windows 模型与虚拟环境。

数据库包含用户密码哈希、worker token 哈希、位置与调查内容，因此备份本身仍属敏感数据，应加密保存。

## 创建备份

```bash
node scripts/backup.mjs \
  --data-dir ./data \
  --output ./backups
```

成功后生成：

```text
backups/tidetrace-backup-YYYYMMDDTHHMMSSZ/
├── database.sqlite
├── uploads/
├── queries/
└── manifest.json
```

建议把备份复制到另一块磁盘或受控对象存储，并保留至少两份不同时间点。单盘备份不能防止整盘故障。

## 验证与恢复

恢复到不存在或为空的目录：

```bash
node scripts/restore.mjs \
  --backup ./backups/tidetrace-backup-YYYYMMDDTHHMMSSZ \
  --target ./data-restored
```

恢复脚本会先：

- 验证 `manifest.json` 格式；
- 防止清单路径越界；
- 检查每个文件存在、大小一致、SHA-256 一致。

任一文件校验失败时不会开始复制。

随后将数据库、`uploads/`、`queries/` 复制到目标目录，并写入 `restore-manifest.json`。

## 切换步骤

安全切换建议：

1. 停止 TideTrace 服务，确认没有写入；
2. 再创建一份当前数据备份，保留回滚点；
3. 用 `restore.mjs` 恢复到新的空目录；
4. 校验：

```bash
node -e "import('node:sqlite').then(({DatabaseSync})=>{const d=new DatabaseSync(process.argv[1]); console.log(d.prepare('PRAGMA integrity_check').get()); d.close()})" ./data-restored/tidetrace.sqlite
```

5. 将 `TIDETRACE_DATA_DIR` 指向恢复目录并启动服务；
6. 检查 `/api/health`、登录、随机打开三张原图、检查一个统计数字能回到物品详情和修订历史；
7. 观察无异常后再移除或归档旧目录。

不要把恢复结果直接覆盖到正在运行且非空的数据目录；脚本也会拒绝该操作以避免误覆盖。

## 凭据处理

- 管理员密码哈希与 worker token 哈希保存在数据库，恢复后原账号和 Windows Worker token 继续有效。
- 若 Windows 端 `worker-config.json` 丢失，可在服务器通过受信任操作重新生成/轮换 token，再分发新配置。
- 不要将备份目录、bootstrap 或 worker config 放入 Git、公开网盘或聊天。

## 自动化覆盖

端到端测试会创建小型数据库与图片、执行备份、验证 manifest、恢复到临时空目录，并运行 `PRAGMA integrity_check`。这验证脚本逻辑，不替代组织的异地备份与恢复演练。
