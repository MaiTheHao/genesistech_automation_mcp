# Deploy Workspace — Control Plane cấu hình-driven (SMRC/SMRS, Tomcat 10.x)

Repo dùng chung chứa **config + tool vận hành** cho các cluster/node SMRC/SMRS. Repo là
**node-agnostic**: mọi thông tin cluster/node nằm trong `config/`; `AGENTS.md`, `README.md`,
`.agents/skills/**` và tài liệu `setup/**` không chứa tên node, IP, username hay secret thật.

## Rules — bắt buộc

- **Node data chỉ nằm trong `config/`** (`config/clusters/<cluster>.json`,
  `config/nodes/<cluster>/<node>.json`, `config/nodes/<cluster>/files/<node>/...`).
  **`config/clusters/` và `config/nodes/` là private/gitignored** (không publish); template
  synthetic tracked nằm ở `config/examples/`. Không hardcode tên node/IP/user/password thật vào
  docs, skill, comment hay test; ví dụ minh họa chỉ dùng placeholder synthetic
  (`example-cluster`, `example-node`, `192.0.2.x`, `user`).
- **Lấy thông tin node qua tool**, không đoán:
  `npm run genesistech -- list --json`, `show <selector> --json`, `node-info <selector> --json`,
  `validate --json`. Output đã lược bỏ secret và có cờ `secrets.authResolved` / `sudoResolved`.
- **Secret chỉ nằm trong env**: thứ tự ưu tiên **process env > `config/.env` > `.env` (repo root)**.
  Cả `config/.env` và `.env` đều gitignored. Config chỉ tham chiếu **tên biến** env (vd
  `connection.auth.passwordEnv`); không ghi password plaintext vào config/docs/skill.
  Không commit `.env`, `config/.env`, `local/`, secret.
- **Node `access: "ro"` là readonly:** mọi lệnh ghi (`deploy`, `start/stop/restart`,
  `log-levels --preset/--set`) bắt buộc `--allow-write`; chỉ bật khi người dùng yêu cầu rõ ràng.
  `--dry-run` không ghi và không restart.
- **Đọc trạng thái trước khi thay đổi:** `status`, `verify`, `logs` trước; thay đổi qua tool để
  có backup (`deploy.backupDir/<stamp>`, `log-levels` backup drop-in vào `<stamp>/systemd-dropin`).
- Không tự chạy `mvn` / `catalina.sh` / `ssh` / `scp` thay tool trừ khi debug contract; không
  tự kill process lạ đang giữ port.
- Trước khi sửa file cấu hình node/cluster: đọc schema trong `contracts/` và chạy `validate`.

## Workspace layout

```text
.
├── AGENTS.md                       # Hướng dẫn chung (file này)
├── README.md                       # Tổng quan repo + quickstart + MCP/Docker
├── Dockerfile                      # Image chạy MCP stdio / CLI (Node 24 + ssh, sshpass, curl, unzip, tar)
├── .dockerignore
├── INSTALLATION/                   # Manual quick setup: HUMAN.md, AGENT.md, MCP.md, README.md
├── config/
│   ├── .env.example                # Template env generic (không có secret thật)
│   ├── examples/                   # Template synthetic tracked (cluster + node ssh/local/key)
│   ├── clusters/                   # PRIVATE/gitignored: <cluster>.json (genesistech.cluster/v1)
│   └── nodes/                      # PRIVATE/gitignored: <cluster>/<node>.json (genesistech.node/v2)
│       └── <cluster>/files/<node>/...  # file config đẩy lên node (config.properties, setup.json...)
├── contracts/
│   ├── cluster.schema.json
│   └── node.schema.json
├── artifacts/                      # WAR artifacts; đường dẫn khai báo ở deploy.war (chung hoặc riêng)
├── src/
│   ├── cli.ts                      # CLI entry: npm run genesistech -- <command> ... | node src/cli.ts
│   ├── mcp.ts                      # MCP stdio server: node src/mcp.ts
│   └── modules/                    # config, transport, runtime, verify, build, deploy, logs, loglevels, mcp
├── test/
├── setup/                          # Template/tài liệu dùng chung: tomcat, database, docker, e2e, frontend
├── .agents/skills/
│   ├── node-config/SKILL.md        # Cấu hình cluster/node/secret
│   └── cicd/SKILL.md               # Dùng tool: deploy/status/logs/log-levels/CLI/MCP
└── local/                          # Runtime local (Tomcat, secret, legacy state) — gitignored
```

## Tool & cấu hình

- CLI: chạy từ repo root bằng Node 24: `npm run genesistech -- <command> [args]` (hoặc `node src/cli.ts`).
  `--help` in usage chung.
- MCP: `node src/mcp.ts` (hoặc `npm run mcp`), newline-delimited JSON-RPC 2.0 qua stdio; cùng
  service với CLI; tool list: `list_clusters`, `list_nodes`, `get_node`, `validate_config`,
  `verify_node`, `node_status`, `service_control`, `deploy_node`, `get_logs`, `get_log_levels`,
  `set_log_levels`. Agent dùng bằng cách cấu hình MCP client spawn `node src/mcp.ts` (hoặc
  `docker run --rm -i ... genesistech-deploy-mcp`); chi tiết + Dockerfile xem `README.md`.
- Selector: `<node>` hoặc `<cluster>/<node>`; `--cluster <id>` để lọc/khử nhập nhằng.
- Config node yêu cầu `deploy.war` (đường dẫn tương đối theo repo root hoặc absolute; dùng chung
  được cho nhiều node), `connection` (`local` hoặc `ssh`), `tomcat`, `logging`.
- Env precedence: **process env > `config/.env` > `.env`**. Thiếu secret không fail
  validate/list/show; transport báo lỗi rõ khi cần. `config/.env.example` là template generic.

## Skill routing

- **Cấu hình/thêm/sửa cluster, node, connection, sudo, deploy.war/config, build, logging, secret:**
  đọc `.agents/skills/node-config/SKILL.md` (skill `node-config`).
- **Vận hành/deploy/status/service/logs/log-levels, CLI options, MCP:** đọc
  `.agents/skills/cicd/SKILL.md` (skill `cicd`).
- Cả hai skill đều node-agnostic; khi cần dữ liệu node thật luôn hỏi tool (`list --json`,
  `node-info`, `show`).

## Lệnh tra cứu nhanh

```bash
npm run genesistech -- validate
npm run genesistech -- clusters --json
npm run genesistech -- list --json
npm run genesistech -- node-info <selector> --json     # luôn JSON
npm run genesistech -- show <selector> --json
npm run genesistech -- deploy <selector> --dry-run
npm run genesistech -- status <selector>
npm run genesistech -- logs <selector> --lines 120
npm run genesistech -- log-levels <selector> --show
node src/mcp.ts                                 # MCP stdio server
```

## Setup dùng chung (`setup/**`)

- Tomcat 10.x template + jar bắt buộc: `setup/tomcat/README.md`, `setup/tomcat/dependencies.md`.
- MariaDB + migration/schema/seeds: `setup/docker/compose.yml`, `setup/database/`.
- E2E stack: `setup/e2e/BOOTSTRAP.md`, `setup/e2e/manual.md`.
- Static JS import checker: `setup/frontend/check_js_imports.mjs`.
