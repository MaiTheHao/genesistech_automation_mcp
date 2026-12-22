---
name: cicd
description: Vận hành control plane cấu hình-driven cho các cluster/node SMRC/SMRS (Tomcat): validate/list/show/node-info, verify, deploy WAR (dry-run/build/with-config), status/start/stop/restart service, đọc/grep/follow/fetch/journal log, xem/áp log level qua systemd drop-in; dùng CLI `npm run genesistech -- ...` hoặc MCP stdio `node src/mcp.ts`. Dùng khi cần deploy/redeploy node, kiểm tra app sống, xem/cào/stream log, đổi log level, hoặc tra cứu node/config. Thêm/sửa cluster/node/connection/secret: dùng skill node-config.
---

# CICD — vận hành cluster/node bằng tool

Tool chạy từ repo root (Node.js 24, TypeScript, **zero runtime deps**), đọc toàn bộ node từ
`config/`. Skill này node-agnostic: **không hardcode tên node/IP/user/password** trong lệnh,
docs hay skill; luôn dùng `<selector>` (`<node>` hoặc `<cluster>/<node>`) và lấy thông tin node
qua `list --json`, `show`, `node-info`.

Cấu hình cluster/node/secret mới → xem skill `node-config` (`.agents/skills/node-config/SKILL.md`).

## 1. Gọi tool

```bash
node src/cli.ts --help          # usage chung
npm run genesistech -- <command> [args] [options]
```

- Selector: `<node>` hoặc `<cluster>/<node>`; thêm `--cluster <id>` để lọc/khử nhập nhằng khi
  trùng id giữa các cluster.
- Exit code: `0` thành công, `1` lỗi (in ra stderr).
- `--json` (các lệnh hỗ trợ) in JSON để phân tích; `node-info` **luôn** trả JSON:
  có selector → `PublicNode`; không selector → `{ "nodes": PublicNode[] }` (lọc theo `--cluster`).
  `list --json` → `{ "clusters": [...], "nodes": PublicNode[] }`; `validate --json` →
  `{ "ok", "errors", "clusters", "nodes" }`.
- `loglevels` là alias của `log-levels`.
- Không tự chạy `mvn`/`catalina.sh`/`ssh`/`scp` thay tool trừ khi debug contract; không tự kill
  process lạ đang giữ port.

## 2. Lệnh

| Việc cần làm | Lệnh |
| --- | --- |
| Liệt kê cluster/node | `npm run genesistech -- list [--cluster <id>] [--json]` |
| Liệt kê cluster | `npm run genesistech -- clusters [--json]` |
| Xem config public của node (secret lược bỏ) | `npm run genesistech -- show <selector> [--cluster <id>] [--json]` |
| Thông tin node dạng JSON | `npm run genesistech -- node-info [selector] [--cluster <id>]` |
| Validate config/schema | `npm run genesistech -- validate [--cluster <id>] [--json]` |
| Kiểm tra kết nối/service/thư mục/log engine/probe | `npm run genesistech -- verify <selector> \| --cluster <id> [--json]` |
| Trạng thái service + probe | `npm run genesistech -- status <selector> \| --cluster <id> [--json]` |
| Start / stop / restart service | `npm run genesistech -- start\|stop\|restart <selector> [--cluster <id>] [--timeout <s>] [--allow-write] [--dry-run]` |
| Deploy WAR | `npm run genesistech -- deploy <selector> [--cluster <id>] [--artifact <path>] [--context <name>] [--with-config] [--no-build] [--with-tests] [--timeout <s>] [--dry-run] [--allow-write]` |
| Xem log | `npm run genesistech -- logs <selector> [--cluster <id>] [--lines <N>] [--grep <regex>] [--follow] [--fetch <dir>] [--journal [N]] [--file <a,b>]` |
| Xem/áp log level | `npm run genesistech -- log-levels <selector> [--cluster <id>] [--show] [--preset dev\|staging\|prod] [--set KEY=VALUE]... [--no-restart] [--dry-run] [--allow-write]` |

### Options deploy

| Option | Ý nghĩa |
| --- | --- |
| `--dry-run` | Lập kế hoạch và in ra; không gọi transport ghi, không build/restart. |
| `--with-config` | Upload/cài thêm `deploy.config[]` (file config local → target trên node). |
| `--artifact <path>` | Dùng WAR chỉ định (đường dẫn local, tương đối repo root hoặc absolute) thay vì `deploy.war`. |
| `--context <name>` | Ghi đè context Tomcat (mặc định `deploy.context`, thường `ROOT`). |
| `--no-build` | Với node `deploy.build.type=maven`: bỏ qua bước build, dùng WAR có sẵn. |
| `--with-tests` | Build kèm verify/tests (theo `verifyArgs`). |
| `--timeout <s>` | Timeout chờ service/probe sẵn sàng. |
| `--allow-write` | Cho phép ghi trên node `access: "ro"`. |

Quy trình deploy gợi ý:

```bash
npm run genesistech -- node-info <selector> --json
npm run genesistech -- validate --json
npm run genesistech -- deploy <selector> --dry-run
npm run genesistech -- deploy <selector> --with-config
npm run genesistech -- status <selector>
```

Khi deploy thật, tool backup WAR/config cũ trên node vào `deploy.backupDir/<stamp>` rồi mới
stop service, cài WAR/config, start lại và chờ probe. Thiếu secret env → transport báo lỗi rõ;
kiểm tra `secrets.authResolved`/`secrets.sudoResolved` trong `node-info`/`show`.

### Options logs / log-levels

- `logs`: `--lines <N>` (số dòng cuối), `--grep <regex>` (lọc), `--follow` (stream, Ctrl+C),
  `--fetch <dir>` (tải log về local), `--journal [N]` (systemd journal), `--file <a,b>` (chỉ định
  file log; mặc định theo `logging.files` của node).
- `log-levels`: `--show` (engine + level hiện tại; mặc định khi không có preset/set),
  `--preset dev|staging|prod` (ghi đủ bộ key theo preset),
  `--set KEY=VALUE` (lặp được), `--no-restart` (ghi drop-in nhưng không restart),
  `--dry-run` (không ghi/không restart), `--allow-write` (nếu node readonly).

## 3. Log level — contract & an toàn

- Node khai báo `logging.engine` (`log4j2|logback|unknown`) và `logging.runtimeConfigurable`.
  - `log4j2` + `runtimeConfigurable: true`: tool đọc/ghi systemd drop-in (`logging.dropIn`) và
    restart service; backup drop-in cũ vào `<backupDir>/<stamp>/systemd-dropin`.
  - `logback`/`runtimeConfigurable: false`: level hardcode trong cấu hình WAR → tool **từ chối**
    ghi (`--preset`/`--set`), chỉ xem được.
- Tool tự detect engine từ WAR thực tế: `--show` cảnh báo nếu khác contract; `--preset`/`--set`
  **từ chối** nếu engine thực tế khác `logging.engine` (sửa contract hoặc nâng cấp WAR trước).
- Keys log4j2 phổ biến (node `logging.keys`): `ROOT_LOG_LEVEL`, `APP_LOG_LEVEL`,
  `APM_LOG_LEVEL` (chỉ `OFF|TRACE`), `SQL_LOG_LEVEL`, `SQL_BIND_LEVEL`,
  `HIBERNATE_STAT_LEVEL`, `HTTP_LOG_LEVEL`, `HTTP_WIRE_LOG_LEVEL`.
  Giá trị: `OFF|FATAL|ERROR|WARN|INFO|DEBUG|TRACE|ALL`.
- Không bật SQL/bind/HTTP wire/trace/headers ở prod (phình log, lộ secret/payload).
- Log đọc qua sudo theo `tomcat.sudoMode`; logback console thường đi vào journald
  (`logs <selector> --journal N`).

## 4. An toàn — bắt buộc

- **Node `access: "ro"` là readonly:** mọi lệnh ghi (`deploy`, `start/stop/restart`,
  `log-levels --preset/--set`) yêu cầu `--allow-write`. Chỉ thêm `--allow-write` khi người dùng
  yêu cầu rõ ràng; `--dry-run` không ghi.
- **Đọc trước khi ghi:** dùng `verify`/`status`/`logs`/`log-levels --show` để biết trạng thái
  hiện tại; thay đổi qua tool để có backup (`deploy.backupDir/<stamp>`).
- **Secret:** chỉ nằm trong process env / `config/.env` / `.env` (gitignored); không commit,
  không in ra log/docs; không hardcode vào skill/config example. Env precedence:
  process env > `config/.env` > `.env`.
- **Node data chỉ trong `config/`:** muốn biết node nào, dùng `list`/`show`/`node-info`.
- Không sửa config/source ngoài phạm vi yêu cầu; không kill process lạ đang giữ port (báo PID +
  trạng thái cho người dùng).

## 5. MCP server

`src/mcp.ts` expose cùng bộ service qua **newline-delimited JSON-RPC 2.0 stdio**, zero deps,
không ghi log phi-protocol ra stdout.

```bash
node src/mcp.ts        # hoặc: npm run mcp
```

- Protocol: `initialize`, `notifications/initialized`, `ping`, `tools/list`, `tools/call`.
- Tham số tool dùng snake_case theo JSON schema từ `tools/list` (vd `selector`, `cluster`,
  `dry_run`, `allow_write`, `timeout_seconds`, `with_config`, `no_build`, `with_tests`,
  `preset`, `set`, `no_restart`). `get_logs` chỉ đọc/tải nội dung hoặc journal; stream
  `--follow` và `--fetch` là CLI-only.
- Tools (`tools/list` trả JSON schema tham số):

| Tool | Chức năng |
| --- | --- |
| `list_clusters` | Liệt kê cluster |
| `list_nodes` | Liệt kê node (lọc theo cluster) |
| `get_node` | Chi tiết public của node |
| `validate_config` | Validate config/schema |
| `verify_node` | Kiểm tra kết nối/service/dir/log engine/probe |
| `node_status` | Trạng thái service + probe |
| `service_control` | start / stop / restart service |
| `deploy_node` | Deploy WAR (hỗ trợ dry-run/with-config/...) |
| `get_logs` | Đọc/tải/journal log |
| `get_log_levels` | Xem log level hiện tại |
| `set_log_levels` | Áp preset/--set log level |

Ví dụ cấu hình MCP client generic:

```json
{
  "mcpServers": {
    "genesistech-deploy": {
      "command": "node",
      "args": ["<repo-root>/src/mcp.ts"],
      "cwd": "<repo-root>"
    }
  }
}
```

OpenCode (`opencode.jsonc`): dùng object `"mcp"` với `"type": "local"`,
`"command": ["node", "<repo-root>/src/mcp.ts"]`, `"enabled": true`.

Container hóa (stdio): build `Dockerfile` → `docker build -t genesistech-deploy-mcp .`; client
chạy `docker run --rm -i --network host -v <repo>/config:/app/config:ro -v <repo>/artifacts:/app/artifacts:ro -v $HOME/.ssh:/home/node/.ssh genesistech-deploy-mcp`.
Nhớ `-i`, không dùng `-t`; chi tiết mount/SSH agent/giới hạn local node + maven xem `README.md`.

Lỗi protocol (method lạ, params sai) trả JSON-RPC error; lỗi nghiệp vụ trả
`content: [{ type: "text", text: ... }]` kèm `isError: true`.

## 6. Tra cứu config

- Schema: `contracts/cluster.schema.json`, `contracts/node.schema.json`.
- Hướng dẫn thêm/sửa cluster/node/connection/sudo/deploy/build/logging/secret:
  skill `node-config`.
