# GenesisTech Deploy — Control Plane cấu hình-driven

Repo dùng chung gồm **config + công cụ vận hành** cho các cluster SMRC/SMRS trên Tomcat 10.x
(Node.js 24 + TypeScript, **zero runtime dependency**). Tool chạy dạng CLI và MCP stdio; mọi
thông tin cluster/node nằm trong `config/`, không hardcode trong tài liệu hay skill.

## Tính năng chính

- **Node-agnostic:** `AGENTS.md`, `README.md`, skill và tài liệu setup không chứa tên node, IP,
  username hay password thật. Muốn biết node nào đang có, hỏi tool:
  `npm run genesistech -- list --json`, `node-info`, `show`.
- **Config tập trung:** cluster defaults ở `config/clusters/<cluster>.json`; node ở
  `config/nodes/<cluster>/<node>.json`; file cấu hình đẩy lên node ở
  `config/nodes/<cluster>/files/<node>/`; schema ở `contracts/`. **`config/clusters/` và
  `config/nodes/` là private/gitignored** — copy template từ `config/examples/`.
- **Transport linh hoạt:** node `local` (không SSH) hoặc `ssh` (auth `password` hoặc `key`),
  sudo rules rõ ràng; secret chỉ lấy từ env/gitignored `.env`.
- **Vận hành:** validate config, verify node, deploy WAR (dry-run/build/with-config), status,
  start/stop/restart service, đọc/grep/follow/fetch journal log, xem/áp log level qua systemd drop-in.
- **CLI + MCP:** cùng một bộ service; MCP server stdio (`node src/mcp.ts`) không phụ thuộc package ngoài.

## Layout

```text
.
├── AGENTS.md                       # Quy ước chung cho agent
├── README.md
├── INSTALLATION/                   # Manual quick setup: HUMAN.md, AGENT.md, MCP.md
├── Dockerfile                      # Image chạy MCP stdio / CLI (Node 24 + ssh, sshpass, curl, unzip, tar)
├── .dockerignore
├── config/
│   ├── .env.example                # Template env generic (không chứa secret thật)
│   ├── examples/                   # Template synthetic tracked (copy sang clusters/ + nodes/)
│   ├── clusters/                   # PRIVATE/gitignored: <cluster>.json (genesistech.cluster/v1 + defaults)
│   └── nodes/                      # PRIVATE/gitignored: <cluster>/<node>.json (genesistech.node/v2)
│       └── <cluster>/files/<node>/...  # config.properties, setup.json, ...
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
├── .agents/skills/
│   ├── node-config/SKILL.md        # Cách thêm/sửa cluster, node, secret
│   └── cicd/SKILL.md               # Cách dùng tool để deploy/status/logs/log-levels/MCP
└── local/                          # Runtime/local state (Tomcat local, secret, legacy) — gitignored
```

## Yêu cầu

- Node.js **>= 24** (tool chạy trực tiếp `.ts`, không cần build; `npm install` chỉ cần cho devDependencies).
- Với SSH: `ssh`, `scp` trên `PATH`; node dùng auth `password` cần thêm `sshpass`.
- Quyền trên node đích: theo `tomcat.sudoMode` (`password` dùng `sudo -S`, `nopasswd` dùng `sudo -n`).

## Quickstart

Manual đầy đủ cho người/agent: [`INSTALLATION/README.md`](INSTALLATION/README.md).

```bash
# Clone mới: copy template config (clusters/ + nodes/ là private, gitignored)
cp config/examples/clusters/example-cluster.json config/clusters/
cp -r config/examples/nodes/example-cluster config/nodes/

# Kiểm tra config/schema toàn bộ cluster/node
npm run genesistech -- validate

# Liệt kê cluster/node và xem thông tin public (secret được lược bỏ, có cờ resolved)
npm run genesistech -- clusters
npm run genesistech -- list --json
npm run genesistech -- node-info <selector> --json
npm run genesistech -- show <selector> --json

# Kế hoạch deploy, không ghi/restart
npm run genesistech -- deploy <selector> --dry-run
```

`<selector>` là `<node>` hoặc `<cluster>/<node>`; thêm `--cluster <id>` khi cần lọc cluster.

### Secret

Copy `config/.env.example` → `config/.env` (hoặc tạo `.env` ở repo root) rồi điền giá trị thật.
`config/.env`, `.env`, `config/clusters/`, `config/nodes/` đều **gitignored** (private dữ liệu
node/cluster). Thứ tự ưu tiên: **process env > `config/.env` > `.env` (repo root)**.
Node config chỉ tham chiếu tên biến env (vd `passwordEnv`); không ghi secret vào file config.

### Cấu hình node/cluster

Xem `.agents/skills/node-config/SKILL.md` và schema trong `contracts/`. Tóm tắt nhanh:

1. Tạo `config/clusters/<cluster>.json` (`apiVersion: "genesistech.cluster/v1"`, `id` trùng tên file,
   `defaults` chứa phần cấu hình dùng chung như `tomcat`, `deploy.backupDir`, `logging`).
   (Hoặc copy template: `cp config/examples/clusters/example-cluster.json config/clusters/`.)
2. Tạo `config/nodes/<cluster>/<node>.json` (`apiVersion: "genesistech.node/v2"`, `id` trùng tên file,
   `connection`, `deploy.war`, `logging`, ...). (Hoặc copy:
   `cp -r config/examples/nodes/example-cluster config/nodes/`.)
3. Chạy `npm run genesistech -- validate --json` và `npm run genesistech -- node-info <selector> --json`.

Cluster `defaults` được deep-merge dưới mỗi node (object merge; array/con số/giá trị bị ghi đè).

### Deploy & vận hành

Xem `.agents/skills/cicd/SKILL.md` cho bảng lệnh đầy đủ. Ví dụ:

```bash
npm run genesistech -- verify <selector>
npm run genesistech -- deploy <selector> --dry-run
npm run genesistech -- deploy <selector> --with-config
npm run genesistech -- status <selector>
npm run genesistech -- logs <selector> --lines 120 --grep ERROR
npm run genesistech -- log-levels <selector> --show
```

Node có `access: "ro"` chỉ cho phép thao tác ghi khi thêm `--allow-write`; chỉ bật khi thực sự
được yêu cầu. Mọi deploy backup dữ liệu cũ vào `deploy.backupDir/<stamp>` trước khi thay.

## MCP server — cách agent dùng

Tool có **2 entry dùng chung một bộ service**:

- CLI: `src/cli.ts` (`npm run genesistech -- <command> ...`) — cho người/script/shell.
- MCP stdio: `src/mcp.ts` (`node src/mcp.ts`) — cho agent; newline-delimited JSON-RPC 2.0 qua
  stdin/stdout, zero deps, stdout chỉ chứa protocol (log lỗi ra stderr).

Agent **không cần gọi CLI**: MCP client spawn `node src/mcp.ts` làm child process, gọi
`initialize` → `tools/list` → `tools/call`. Không mở port, không cần service nền; client tự giữ
vòng đời process. Có thể test tay:

```bash
printf '%s\n' \
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05"}}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}' \
  | node src/mcp.ts
```

Tool exposed (xem `tools/list` để lấy JSON schema tham số):
`list_clusters`, `list_nodes`, `get_node`, `validate_config`, `verify_node`, `node_status`,
`service_control`, `deploy_node`, `get_logs`, `get_log_levels`, `set_log_levels`.

### Cấu hình client local

Client generic (`mcpServers`):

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

OpenCode (`opencode.jsonc` / `~/.config/opencode/opencode.jsonc`, `mcp` object):

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "genesistech-deploy": {
      "type": "local",
      "command": ["node", "<repo-root>/src/mcp.ts"],
      "enabled": true
    }
  }
}
```

Sau khi thêm cấu hình, restart agent/OpenCode; agent sẽ thấy các tool trên và tự gọi khi được yêu
cầu (vd "validate config rồi list node", "xem status", "deploy dry-run").

### Container hóa (Docker, stdio)

`Dockerfile` đóng gói Node 24 + `bash`, `openssh-client`, `sshpass`, `curl`, `unzip`, `tar`.
Code được bake vào image; **`config/`, `artifacts/`, SSH key và secret luôn mount lúc runtime**
(không bake secret vào image layer).

```bash
docker build -t genesistech-deploy-mcp .

# MCP stdio (client dùng đúng lệnh này làm command/args):
docker run --rm -i --network host \
  -v "<repo-root>/config:/app/config:ro" \
  -v "<repo-root>/artifacts:/app/artifacts:ro" \
  -v "$HOME/.ssh:/home/node/.ssh" \
  genesistech-deploy-mcp
```

Client MCP dùng Docker generic:

```json
{
  "mcpServers": {
    "genesistech-deploy": {
      "command": "docker",
      "args": [
        "run", "--rm", "-i", "--network", "host",
        "-v", "<repo-root>/config:/app/config:ro",
        "-v", "<repo-root>/artifacts:/app/artifacts:ro",
        "-v", "<home>/.ssh:/home/node/.ssh",
        "genesistech-deploy-mcp"
      ]
    }
  }
}
```

- Phải có `-i` (giữ stdin); **không dùng `-t`** vì TTY làm hỏng stdio JSON-RPC.
- `--network host` (Linux) để container thấy mạng host/Tailscale tới các node SSH. Nếu dùng SSH
  agent thay vì key file: thêm `-v "$SSH_AUTH_SOCK:/ssh-agent" -e SSH_AUTH_SOCK=/ssh-agent`.
- Config mount read-only đủ cho đọc/SSH/deploy; nếu build maven ghi WAR hoặc cần output khác thì
  mount `artifacts/`/thư mục đó read-write và dùng image có thêm JDK/Maven (image slim hiện tại
  không chứa Maven/JDK; các config hiện tại dùng `build.type: "none"`).
- Node `connection.type: "local"` khi chạy trong container sẽ thực thi trong namespace của
  container (không có systemd của host). Với node local của host, chạy CLI trực tiếp trên host.
- Nếu UID host khác UID `node` (1000) của image, thêm `--user "$(id -u):$(id -g)"` và
  `-e HOME=/home/node`.
- Cùng image chạy CLI được luôn (ghi đè CMD):

```bash
docker run --rm --network host \
  -v "<repo-root>/config:/app/config:ro" \
  -v "<repo-root>/artifacts:/app/artifacts:ro" \
  genesistech-deploy-mcp /app/src/cli.ts validate --json
```

Hiện MCP chỉ chạy **stdio** (local hoặc `docker run -i`). Nếu cần nhiều agent/remote dùng chung
một endpoint mạng, cần bổ sung transport Streamable HTTP/SSE — chưa có trong bản này.

## Setup dùng chung

- Tomcat 10.x template + jar bắt buộc: `setup/tomcat/README.md`, `setup/tomcat/dependencies.md`.
- MariaDB + migration/schema/seed: `setup/docker/compose.yml`, `setup/database/`.
- E2E stack: `setup/e2e/BOOTSTRAP.md`, `setup/e2e/manual.md`.
- Static JS import checker: `setup/frontend/check_js_imports.mjs`.

## An toàn

- Không commit `.env`, `config/.env`, `local/` hay secret dưới bất kỳ dạng nào.
- Không hardcode tên node/IP/user/password thật vào docs/skill; luôn lấy từ config qua tool.
- `access: "ro"` → mọi lệnh ghi cần `--allow-write`; `--dry-run` không ghi/không restart.
- Không tự chạy `mvn`/`ssh`/`scp`/`catalina.sh` thay tool trừ khi debug; không tự kill process lạ giữ port.
