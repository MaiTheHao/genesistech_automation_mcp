# CLI Reference

Tổng quan lệnh & cờ `npm run genesistech -- ...` cho control plane Genesistech Deploy.

Cùng một bộ service với MCP stdio (`src/mcp.ts`); CLI là giao diện cho người/script/shell.

## Cách gọi

```bash
npm run genesistech -- <command> [args]
# hoặc
node src/cli.ts <command> [args]
```

## Danh sách lệnh

### `list`

Liệt kê cluster hoặc node.

```bash
npm run genesistech -- list --json                           # list tất cả cluster + node (JSON, secret redacted)
npm run genesistech -- list --cluster <id> --json           # lọc theo cluster_id
npm run genesistech -- list <selector>                       # list node theo selector (tóm tắt)
```

### `clusters`

```bash
npm run genesistech -- clusters --json                       # danh sách cluster (JSON, secret redacted)
npm run genesistech -- clusters                              # tóm tắt cluster
```

### `show / node-info`

```bash
npm run genesistech -- show <selector> --json                # JSON public (secret redacted), kém secrets.authResolved/secrets.sudoResolved
npm run genesistech -- node-info <selector> --json           # tương đương show, luôn trả JSON
```

`<selector>` là `<node>` hoặc `<cluster>/<node>`. Thêm `--cluster <id>` khi cần lọc/khử nhập nhằng.

### `validate`

Validate config toàn bộ cluster/node theo schema.

```bash
npm run genesistech -- validate --json                       # kết quả toàn cục, `ok: true` khi hợp lệ
npm run genesistech -- validate                              # tóm tắt (in ra stdout)
```

Kết quả JSON: `{ ok, errors, clusters, nodes }`. `errors` là mảng lỗi schema (thiếu field, id trùng lặp...). Nếu `ok: false` → sửa config rồi validate lại.

### `verify`

Kết nối, kiểm tra service, dirs, log engine, probe trên node.

```bash
npm run genesistech -- verify <selector> --json
```

### `status`

Xem trạng thái hiện tại của node (service Tomcat chạy/kết thúc, log level hiện tại).

```bash
npm run genesistech -- status <selector> --json
```

### `start` / `stop` / `restart`

Kontrol service Tomcat trên node.

```bash
npm run genesistech -- start <selector>          # khởi động service Tomcat
npm run genesistech -- stop <selector>           # dừng service Tomcat
npm run genesistech -- restart <selector> [--timeout 180] [--allow-write] # khởi động lại
  --timeout 180      # timeout giây (default 180)
  --allow-write      # bắt buộc cho node access=ro, chỉ bật khi yêu cầu rõ ràng
```

### `deploy`

Deploy WAR lên node. Quy trình: backup WAR/config cũ vào `deploy.backupDir/<stamp>` → stop Tomcat → install WAR mới → start Tomcat.

```bash
npm run genesistech -- deploy <selector> --dry-run    # xem kế hoạch, không ghi, không restart
npm run genesistech -- deploy <selector> --with-config # deploy kèm config file (từ deploy.config[])
npm run genesistech -- deploy <selector>               # deploy thực sự (ghi + restart)
```

Các cờ bổ trợ:
- `--dry-run`: chỉ xem kế hoạch, không thực hiện ghi và không restart service.
- `--with-config`: kèm theo copy file config từ `deploy.config[]` lên node trước khi install WAR.

### `logs`

Lấy log từ node Tomcat.

```bash
npm run genesistech -- logs <selector> --lines 120 [--grep ERROR] [--follow] [--fetch ./logs] [--journal 80] [--file a.log,b.log]
```

Các cờ:
- `--lines N`: số dòng log lấy (mặc định 120).
- `--grep PATTERN`: lọc dòng chứa PATTERN (chỉ hiển thị, không ảnh hưởng đến luồng).
- `--follow`: theo dõi log theo dạng tail -f (chuẩn stdout/stderr).
- `--fetch ./logs`: fetch file log từ node về local (dùng với node SSH).
- `--journal N`: đọc journalctl N dòng (nếu log engine dùng systemd journal).
- `--file a.log,b.log`: liệt kê file log tách (catalina.out, catalina.{date}.log...).

### `log-levels`

Xem/đặt log level cho app/node.

```bash
npm run genesistech -- log-levels <selector> --show           # xem log level hiện tại
npm run genesistech -- log-levels <selector> --preset dev|staging|prod # preset đổi log level
npm run genesistech -- log-levels <selector> --set APP_LOG_LEVEL=INFO [--no-restart] [--dry-run] [--allow-write]
```

Các cờ:
- `--show`: chỉ xem mức log level hiện tại.
- `--preset dev|staging|prod`: đổi log level theo preset (dev=DEBUG, staging=INFO, prod=WARN).
- `--set KEY=VALUE`: đặt thủ công key log level (ví dụ `APP_LOG_LEVEL=INFO`).
- `--no-restart`: không restart Tomcat sau khi thay đổi (chỉ cập nhật config, dùng cho dev).
- `--dry-run`: không áp dụng thay đổi, chỉ xem kế hoạch.
- `--allow-write`: bắt buộc cho node `access: "ro"`, chỉ bật khi người dùng yêu cầu rõ ràng.

---

## Bảng tóm tắt cờ toàn cờ

| Cờ | Mô tả | Áp dụng cho lệnh |
| --- | --- | --- |
| `--allow-write` | Bắt buộc cho node `access: "ro"` khi thực hiện ghi | `start/stop/restart/deploy/set_log_levels` |
| `--dry-run` | Xem kế hoạch, không ghi/restart | `deploy` |
| `--with-config` | Kèm file config deploy | `deploy` |
| `--no-restart` | Chỉ cập nhật config, không restart | `set_log_levels` |
| `--timeout N` | Timeout giây cho start/stop/restart | `restart` |
| `--cluster <id>` | Lọc theo cluster_id | hầu hết (list/show/validate/...) |
| `--preset` | Preset dev/staging/prod | `log-levels` |

---

## Ví dụ nhanh

```bash
# 1. Kiểm tra config hợp lệ
npm run genesistech -- validate --json

# 2. Liệt kê cluster/node
npm run genesistech -- list --json

# 3. Xem status node
npm run genesistech -- status example-cluster/example-node --json

# 4. Deploy dry-run (không ghi)
npm run genesistech -- deploy example-cluster/example-node --dry-run

# 5. Đặt log level INFO
npm run genesistech -- log-levels example-cluster/example-node --set APP_LOG_LEVEL=INFO

# 6. Xem log tail 50 dòng
npm run genesistech -- logs example-cluster/example-node --lines 50 --grep ERROR

# 7. Khởi động lại node
npm run genesistech -- restart example-cluster/example-node --timeout 120 --allow-write
```