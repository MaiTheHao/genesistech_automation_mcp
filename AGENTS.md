# Deploy Workspace — Control Plane cấu hình-driven (SMRC/SMRS, Tomcat 10.x)

Repo dùng chung chứa **config + MCP server vận hành** cho các cluster/node SMRC/SMRS. Repo là
**node-agnostic**: mọi thông tin cluster/node nằm trong `config/`, không hardcode tên node, IP,
username hay secret thật vào `AGENTS.md`, `README.md`, skill hay tài liệu. `config/clusters/` và
`config/nodes/` là **private/gitignored**; template synthetic nằm ở `config/examples/`.

## Quy tắc bắt buộc

- **Lấy dữ liệu node qua MCP**, không đoán: `inventory` → `validate` → `health`.
- **Secret chỉ trong env**: thứ tự ưu tiên **process env > `config/.env` > `.env`**. Config chỉ
  tham chiếu tên biến env; không commit `.env`, `config/.env`, `local/` hay secret.
- **Node `access: "ro"` là readonly**: tool ghi (`service`, `deploy`, `set_log_levels`,
  `app_config`) bắt buộc `allow_write: true`; chỉ bật khi người dùng yêu cầu rõ ràng.
  `dry_run: true` không ghi, không restart.
- **Đọc trước khi thay đổi**: `health`/`logs`/`get_log_levels` trước; thay đổi qua MCP để có backup
  (`deploy.backupDir/<stamp>`, log-levels backup drop-in).
- Không tự chạy `mvn`/`catalina.sh`/`ssh`/`scp` thay tool; không tự kill process lạ giữ port.

## Quy trình dùng MCP

- **Đọc/tra cứu:** `inventory` (`cluster?`, `node?`, `format?`), `validate` (`cluster?`),
  `health` (`mode: "status"|"verify"`, `format?`), `logs` (`source: "app"|"journal"`, `preset?`,
  `lines?`, `max_chars?`, `grep?`, `file?`).
- **SMRS/SMRSIOT chuyên biệt:** `smrsiot` (`action: "telemetry"|"devices"|"config"|"diag_w1"|
  "diag_i2c"`, `natural_id?`, `bus?`, `files?`, `context?`) và `smrc` (`action: "telemetry_status"|
  "context_config"|"rate_limit_probe"`, `context?`, `key?`, `path?`, `count?`, `lines?`).
- **Ghi (mutating):** `service` (`action: "start"|"stop"|"restart"`), `deploy`, `set_log_levels`,
  `app_config` (`action: "pull_smrsiot"|"push_smrsiot"|"set_smrc_context"`). Luôn `dry_run` trước.
- **Resources:** `genesistech://inventory`, `genesistech://node/{cluster}/{id}`, `genesistech://schemas/cluster`, `genesistech://schemas/node`.
- **Prompts:** `safe-deploy`, `triage-node`, `adjust-log-levels`, `diagnose-smrsiot`.
- **Lỗi:** tool trả JSON `{ error: { code, message, hint?, retryWith?, details? } }` (`isError: true`); đọc `hint`/`retryWith`, không đoán mò.

## Skill routing

- Vận hành/deploy/status/logs/log-levels/SMRS-SMRSIOT: `.agents/skills/cicd/SKILL.md` (skill `cicd`).
- Thêm/sửa cluster, node, connection, sudo, deploy.war/config, logging, secret:
  `.agents/skills/node-config/SKILL.md` (skill `node-config`).

## Tài liệu kiến trúc & cài đặt

Xem `docs/README.md` (index tài liệu: kiến trúc, MCP protocol, cài đặt, CLI) và `README.md` (quickstart).
