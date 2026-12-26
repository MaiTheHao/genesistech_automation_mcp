# Architecture

## Repo Directory Layout

```text
.
├── AGENTS.md                       # Hướng dẫn agent vận hành qua MCP (node-agnostic)
├── README.md                       # Tổng quan repo + quickstart + index tài liệu
├── docs/                           # Tài liệu kiến trúc, MCP protocol, cài đặt, Docker, CLI
├── Dockerfile                      # Image chạy MCP stdio / CLI (Node 24 + ssh, sshpass, curl, unzip, tar)
├── .dockerignore
├── config/
│   ├── .env.example                # Template env generic (tracked; copy sang config/.env gitignored)
│   ├── examples/                   # Template synthetic tracked (cluster + node ssh/local/key)
│   ├── clusters/                   # PRIVATE/gitignored: <cluster>.json (genesistech.cluster/v1)
│   └── nodes/                      # PRIVATE/gitignored: <cluster>/<node>.json (genesistech.node/v2)
│       └── <cluster>/files/<node>/...  # file config đẩy lên node (config.properties, setup.json...)
├── contracts/
│   ├── cluster.schema.json
│   └── node.schema.json
├── artifacts/                      # WAR artifacts; đường dẫn khai báo ở deploy.war (chung hoặc riêng)
├── src/
│   ├── cli.ts                      # CLI entry (npm run genesistech -- <command> ...)
│   ├── mcp.ts                      # MCP stdio server entry
│   └── modules/                    # config, transport, runtime, verify, build, deploy, logs, loglevels, mcp
├── test/
├── setup/                          # Template/tài liệu dùng chung: tomcat, database, docker, e2e, frontend
│   ├── tomcat/
│   ├── database/
│   ├── docker/
│   ├── e2e/
│   └── frontend/
├── .agents/skills/
│   ├── node-config/SKILL.md        # Cấu hình cluster/node/secret
│   └── cicd/SKILL.md               # Dùng tool: deploy/status/logs/log-levels/CLI/MCP
└── local/                          # Runtime/local state (Tomcat local, secret, legacy) — gitignored
```

## Kiến trúc Control Plane

Control plane là hệ thống cấu hình-driven, node-agnostic. Tất cả thông tin cluster/node nằm trong `config/`, không hardcode trong code hay docs.

### Sơ đồ luồng vận hành

1. **CLI** (`src/cli.ts`) — giao diện dòng lệnh cho người/script/shell. Chạy qua `npm run genesistech -- <command>`.
2. **MCP stdio server** (`src/mcp.ts`) — cùng một bộ service bên dưới, dùng cho agent qua stdin/stdout newline-delimited JSON-RPC 2.0.
3. **Config deep-merge**: `genesistech.cluster/v1`defaults được deep-merge dưới mỗi `genesistech.node/v2`. Object merge áp dụng: đối tượng con bị sâu mời, số/string/boolean/tuple bị node ghi đè toàn bộ. Mỗi cluster độc lập.
4. **Node config** bao gồm:
   - `connection` (`local`/`ssh` với auth password/key, sudo rules)
   - `deploy` (`war`, `build.type`, `config[]` cho file config đẩy lên node)
   - `logging` (engine, runtimeConfigurable, drop-in systemd, keys)
   - `apps[]` — danh sách ứng dụng có thể deploy trên node này (cho hybrid multi-app node)
   - `probes` — health check paths
5. **`apps[].war`** — đường dẫn WAR (tương đối repo root hoặc absolute). Một node có thể deploy nhiều ứng dụng thông qua `apps[]`.
6. **`apps[].configDir`** — thư mục chứa file cấu hình riêng cho ứng dụng (cho hybrid multi-app node, các file này đẩy lên `configDir` của Tomcat).
7. **Contracts** (`contracts/cluster.schema.json`, `contracts/node.schema.json`) — xác định schema cho cluster/node JSON. Chỉ dùng để validate, không chứa giá trị thật.
8. **`setup/**`** — các template tài liệu dùng chung:
   - `setup/tomcat/` — Tomcat 10.x template + jar bắt buộc
   - `setup/database/` — MariaDB + migration/schema/seeds
   - `setup/docker/` — docker compose cho development/test
   - `setup/e2e/` — BOOTRAP.md, manual.md cho E2E test
   - `setup/frontend/` — static JS import checker

### Config Deep-Merge ( ví dụ )

- `cluster defaults` (`genesistech.cluster/v1`) cung cấp `tomcat`, `deploy.backupDir`, `logging`...
- `node config` (`genesistech.node/v2`) ghi đè các field cụ thể như `connection`, `deploy.war`, `logging.appName`, `apps[]`, `probes[]`.
- Mảng `apps[]` và `config[]` trong deploy: object merge áp dụng trên mỗi phần tử.

### Hybrid Multi-App Node

Một node có thể phục vụ nhiều ứng dụng cùng lúc:

```json
{
  "apiVersion": "genesistech.node/v2",
  "id": "example-node",
  "apps": [
    { "name": "app-a", "context": "a", "logSystem": "log4j2" },
    { "name": "app-b", "context": "b", "logSystem": "log4j2", "configDir": "/etc/tomcat10/myconfig" }
  ],
  "deploy": {
    "war": "artifacts/app.war",
    "config": [
      { "source": "config/nodes/example-cluster/files/example-node/app-a.properties", "target": "/etc/example-app-a/config.properties" }
    ]
  }
}
```

- `apps[].configDir` là tùy chọn: chỉ khai báo khi ứng dụng cần thư mục config riêng biệt ngoài `deploy.config[]` chung.
- Các file config trong `config[]` được đẩy lên `tomcat.catalinaBase/configDir` hoặc đường dẫn tuyệt đối trên node.

---

## Contracts

| File | Mô tả |
| --- | --- |
| `contracts/cluster.schema.json` | Schema cho `genesistech.cluster/v1` — xác định `id`, `description`, `defaults` |
| `contracts/node.schema.json` | Schema cho `genesistech.node/v2` — xác định `connection`, `deploy`, `logging`, `apps`, `probes` |

Validate bằng: `npm run genesistech -- validate --json`

---

## `setup/**` Pointers

| Thư mục | Mô tả |
| --- | --- |
| `setup/tomcat/` | Tomcat 10.x template, dependencies.md |
| `setup/database/` | MariaDB compose, migration/schema, seeds |
| `setup/docker/` | Docker compose cho dev/test |
| `setup/e2e/` | BOOTRAP.md, manual.md |
| `setup/frontend/` | Static JS import checker (`check_js_imports.mjs`) |