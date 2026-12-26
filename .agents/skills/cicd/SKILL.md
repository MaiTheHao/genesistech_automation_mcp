---
name: cicd
description: Vận hành cluster/node SMRC/SMRS (Tomcat) qua MCP tools của GenesisTech Deploy Control Plane: inventory/validate/health/logs/get_log_levels, chuyên biệt SMRS/SMRSIOT (smrsiot, smrc), mutating service/deploy/set_log_levels/app_config (dry-run + allow-write), resources và prompts. Dùng khi cần kiểm tra node, deploy/redeploy, xem log, đổi log level, chẩn đoán SMRS/SMRSIOT. Thêm/sửa cluster/node/secret: dùng skill node-config.
---

# CICD — vận hành cluster/node qua MCP

Skill này node-agnostic: **không hardcode tên node/IP/user/password** vào lệnh, docs hay skill;
mọi thông tin node lấy qua tool MCP. Node nào, cluster nào, trạng thái gì → hỏi `inventory`,
`validate`, `health`.

Cấu hình cluster/node/secret mới → skill `node-config` (`.agents/skills/node-config/SKILL.md`).
CLI fallback khi không có MCP client → `docs/cli-reference.md`.

## 1. Nguyên tắc gọi tool

- Tham số snake_case; chọn node bằng `node` + `cluster?` (khử nhập nhằng khi trùng id giữa cluster).
- Tool **read-only** trả dữ liệu; tool **mutating** có `dry_run`, `allow_write`, `timeout_seconds` và tự backup.
- `dry_run: true` lập kế hoạch, không gọi transport ghi, không build/restart.
- Node `access: "ro"` bắt buộc `allow_write: true` cho mọi tool ghi — chỉ bật khi người dùng yêu cầu rõ ràng.
- Structured error: `{ error: { code, message, hint?, retryWith?, details? } }` (`isError: true`); đọc `hint`/`retryWith`, không đoán mò.
- Không tự chạy `mvn`/`catalina.sh`/`ssh`/`scp` thay tool trừ khi debug contract; không tự kill
  process lạ đang giữ port.

## 2. Tools read-only (7)

| Tool | Tham số | Chức năng |
| --- | --- | --- |
| `inventory` | `cluster?`, `node?`, `format?: "summary"\|"full"` | Liệt kê cluster/node, config public (secret lược bỏ, cờ `secrets.authResolved`/`sudoResolved`) |
| `validate` | `cluster?` | Validate config/schema toàn bộ hoặc theo cluster |
| `health` | `cluster?`, `node?`, `mode?: "status"\|"verify"`, `format?` | `status` = service + probe; `verify` = kết nối/service/thư mục/log engine/probe |
| `logs` | `node`, `cluster?`, `source?: "app"\|"journal"`, `preset?`, `lines?`, `max_chars?`, `grep?`, `file?` | Đọc log app hoặc systemd journal; `preset` `smrsiot_telemetry`/`smrc_telemetry`; `grep` regex; `file` danh sách file |
| `get_log_levels` | `node`, `cluster?` | Xem engine + log level hiện tại |
| `smrsiot` | `node`, `cluster?`, `action`, `natural_id?`, `bus?`, `files?`, `context?` | Chẩn đoán SMRSIOT: `telemetry`, `devices`, `config`, `diag_w1`, `diag_i2c` |
| `smrc` | `node`, `cluster?`, `action`, `context?`, `key?`, `path?`, `count?`, `lines?` | Kiểm tra SMRS: `telemetry_status`, `context_config`, `rate_limit_probe` |

## 3. Tools mutating (4) — backup + dry-run

| Tool | Tham số | Chức năng |
| --- | --- | --- |
| `service` | `node`, `cluster?`, `action: "start"\|"stop"\|"restart"`, `timeout_seconds?`, `dry_run?`, `allow_write?` | Điều khiển service Tomcat |
| `deploy` | `node`, `cluster?`, `app?`, `artifact?`, `context?`, `with_config?`, `build?`, `no_build?`, `with_tests?`, `timeout_seconds?`, `dry_run?`, `allow_write?` | Deploy WAR/app (chọn `app`, override `artifact`/`context`, build maven) |
| `set_log_levels` | `node`, `cluster?`, `preset?`, `set?: string[]`, `no_restart?`, `dry_run?`, `allow_write?`, `timeout_seconds?` | Áp preset `dev\|staging\|prod` hoặc `set` dạng `["KEY=VALUE"]` |
| `app_config` | `node`, `cluster?`, `action: "pull_smrsiot"\|"push_smrsiot"\|"set_smrc_context"`, `files?`, `context?`, `set?`, `no_restart?`, `dry_run?`, `allow_write?`, `timeout_seconds?` | Kéo/đẩy config SMRSIOT hoặc đặt context SMRS (`set` dạng `["KEY=VALUE"]`) |

Quy trình deploy an toàn:

1. `inventory` (node/cluster) → `validate` → `health` (`mode: "verify"`).
2. `deploy` với `dry_run: true` → kiểm tra plan (artifact, context, config, build).
3. `deploy` thật (thêm `with_config: true` nếu cần đẩy config); tool backup WAR/config cũ vào
   `deploy.backupDir/<stamp>` rồi stop → cài → start → chờ probe.
4. `health` (`mode: "status"`) + `logs` xác nhận app sống; `app_config` (`dry_run` trước) nếu đẩy config runtime.

Thiếu secret env → transport báo lỗi rõ; kiểm tra `secrets.authResolved`/`secrets.sudoResolved`
trong `inventory`.

## 4. SMRS / SMRSIOT chuyên biệt

- **SMRSIOT** (`smrsiot`): `telemetry` (`natural_id?`, `context?`), `devices` (`bus?`, `natural_id?`),
  `config` (`files?`, `context?`), `diag_w1`/`diag_i2c` (bus 1-Wire/I2C, `bus?`, `natural_id?`);
  log telemetry: `logs` `preset: "smrsiot_telemetry"`; config: `app_config` `pull_smrsiot`/`push_smrsiot` (`files?`).
- **SMRS** (`smrc`): `telemetry_status` (`context?`), `context_config` (`context?`, `key?`, `path?`),
  `rate_limit_probe` (`count?`, `lines?`); log telemetry: `logs` `preset: "smrc_telemetry"`;
  đặt context: `app_config` `set_smrc_context` (`context?`, `set?`).
- Chẩn đoán lỗi nhanh: `health` → `logs` (`grep`/`max_chars`) → `smrsiot`/`smrc` → sửa qua `app_config`/`set_log_levels` (luôn `dry_run` trước).

## 5. Log level — contract & an toàn

- Node khai báo `logging.engine` (`log4j2|logback|unknown`) và `logging.runtimeConfigurable`:
  - `log4j2` + `runtimeConfigurable: true`: tool đọc/ghi systemd drop-in (`logging.dropIn`) và
    restart service; backup drop-in cũ vào `<backupDir>/<stamp>/systemd-dropin`.
  - `logback`/`runtimeConfigurable: false`: level hardcode trong cấu hình WAR → tool **từ chối**
    ghi (`preset`/`set`), chỉ xem được.
- Tool tự detect engine từ WAR thực tế: `get_log_levels` cảnh báo nếu khác contract;
  `set_log_levels` **từ chối** nếu engine thực tế khác `logging.engine` (sửa contract hoặc nâng cấp
  WAR trước).
- Keys log4j2 phổ biến (node `logging.keys`): `ROOT_LOG_LEVEL`, `APP_LOG_LEVEL`,
  `APM_LOG_LEVEL` (chỉ `OFF|TRACE`), `SQL_LOG_LEVEL`, `SQL_BIND_LEVEL`,
  `HIBERNATE_STAT_LEVEL`, `HTTP_LOG_LEVEL`, `HTTP_WIRE_LOG_LEVEL`.
  Giá trị: `OFF|FATAL|ERROR|WARN|INFO|DEBUG|TRACE|ALL`.
- Không bật SQL/bind/HTTP wire/trace/headers ở prod (phình log, lộ secret/payload).
- `no_restart: true` ghi drop-in nhưng không restart; mặc định `get_log_levels` khi thiếu
  `preset`/`set`.
- Log đọc qua sudo theo `tomcat.sudoMode`; logback console thường đi vào journald
  (`logs` với `source: "journal"`).

## 6. Resources, prompts, an toàn & tra cứu config

- Resources: `genesistech://inventory`, `genesistech://node/{cluster}/{id}`, `genesistech://schemas/cluster`, `genesistech://schemas/node`.
- Prompts: `safe-deploy`, `triage-node`, `adjust-log-levels`, `diagnose-smrsiot`.
- **Đọc trước khi ghi:** `health`/`logs`/`get_log_levels` trước; thay đổi qua MCP để có backup.
- **Secret:** chỉ nằm trong process env / `config/.env` / `.env` (gitignored); không commit, không
  in ra log/docs; env precedence: process env > `config/.env` > `.env`.
- **Node data chỉ trong `config/`:** không hardcode tên/IP/user/password; lấy từ `inventory`.
- Schema config: resource `genesistech://schemas/cluster`, `genesistech://schemas/node` (và
  `contracts/cluster.schema.json`, `contracts/node.schema.json`).
- Thêm/sửa cluster/node/connection/sudo/deploy/build/logging/secret: skill `node-config`.
- Không sửa config/source ngoài phạm vi yêu cầu; không kill process lạ đang giữ port (báo PID + trạng thái).
