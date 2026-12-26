# Cài đặt nhanh cho người vận hành

Manual cài đặt, cấu hình cluster/node/secret, kiểm tra và troubleshooting. Ví dụ dùng placeholder synthetic (`example-cluster`, `example-node`, `192.0.2.10`, `user`); dữ liệu thật chỉ nằm trong `config/` và secret trong `config/.env`.

## 1. Chuẩn bị máy

- **Node.js >= 24** (chạy trực tiếp TypeScript, không cần build).
- Repo: đứng tại repo root (chứa `package.json`, `config/`, `src/`).
- Cần cho dev/typecheck: `npm install` (chỉ devDependencies: `typescript`, `@types/node`).
- Với node SSH: `ssh`, `scp` trên `PATH`; node dùng auth `password` cần thêm `sshpass`.
- Tùy chọn: Docker nếu muốn đóng gói MCP/CLI (xem mục 6).

```bash
cd <repo-root>
node --version              # v24.x
npm install                 # optional, cần cho npm run typecheck
npm run genesistech -- validate --json
```

Nếu `validate` báo lỗi vì chưa có config, sang mục 2.

## 2. Cấu hình cluster / node / secret

> **Private data:** `config/clusters/`, `config/nodes/` và `config/.env` đều **gitignored** — dữ liệu node/cluster thật không publish lên repo. Template synthetic tracked nằm ở `config/examples/`. Repo mới clone sẽ trống 2 thư mục này; copy template để bắt đầu nhanh:

```bash
cp config/examples/clusters/example-cluster.json config/clusters/
cp -r config/examples/nodes/example-cluster config/nodes/
npm run genesistech -- validate --json
```

### 2.1 Secret

```bash
cp config/.env.example config/.env
chmod 600 config/.env
# sửa config/.env: điền các biến như GENESISTECH_EXAMPLE_NODE_SSH_PASSWORD=...
```

- Thứ tự ưu tiên: **process env > `config/.env` > `.env` repo root**. Cả hai file `.env` đều gitignored; **không commit secret**, không ghi password plaintext vào node config.
- Node config chỉ tham chiếu *tên biến*: `connection.auth.passwordEnv` / `connection.sudoPasswordEnv`.

### 2.2 Thêm cluster

Tạo `config/clusters/<cluster>.json` (`id` trùng tên file) hoặc copy `config/examples/clusters/example-cluster.json` rồi sửa:

```json
{
  "apiVersion": "genesistech.cluster/v1",
  "id": "example-cluster",
  "description": "Synthetic example cluster",
  "defaults": {
    "access": "rw",
    "connection": { "port": 22 },
    "tomcat": {
      "service": "tomcat10",
      "catalinaHome": "/usr/share/tomcat10",
      "catalinaBase": "/var/lib/tomcat10",
      "webapps": "/var/lib/tomcat10/webapps",
      "configDir": "/etc/tomcat10",
      "logsDir": "/var/log/tomcat10",
      "httpPort": 8080,
      "user": "tomcat",
      "group": "tomcat",
      "sudoMode": "password"
    },
    "deploy": { "backupDir": "/var/backups/genesistech-deploy" },
    "logging": { "files": ["catalina.{date}.log", "catalina.out"] }
  }
}
```

`defaults` được deep-merge dưới mọi node trong cluster (object merge; array/số/string/boolean bị node ghi đè). Mỗi cluster độc lập; thêm cluster mới = thêm 1 file + thư mục node tương ứng.

### 2.3 Thêm node

Tạo `config/nodes/<cluster>/<node>.json` (`id` trùng tên file) + file config riêng (nếu có) vào `config/nodes/<cluster>/files/<node>/`. Template có sẵn 3 kiểu node: `config/examples/nodes/example-cluster {example-node,example-key-node,example-local}.json` (SSH password / SSH key / local); copy cả thư mục:

`cp -r config/examples/nodes/example-cluster config/nodes/`.

**SSH password** (khuyến nghị dùng env):

```json
{
  "apiVersion": "genesistech.node/v2",
  "id": "example-node",
  "role": "gateway",
  "description": "Synthetic example node",
  "access": "rw",
  "connection": {
    "type": "ssh",
    "host": "192.0.2.10",
    "port": 22,
    "user": "user",
    "auth": { "method": "password", "passwordEnv": "GENESISTECH_EXAMPLE_NODE_SSH_PASSWORD" }
  },
  "apps": [
    { "name": "example-app", "context": "example", "logSystem": "log4j2", "logLevelsSupported": true }
  ],
  "deploy": {
    "primaryApp": "example-app",
    "war": "artifacts/example-app.war",
    "context": "example",
    "build": { "type": "none" },
    "config": [
      {
        "source": "config/nodes/example-cluster/files/example-node/config.properties",
        "target": "/etc/example-app/config.properties",
        "owner": "tomcat",
        "group": "tomcat",
        "mode": "0640"
      }
    ]
  },
  "logging": {
    "engine": "log4j2",
    "runtimeConfigurable": true,
    "appName": "example-app",
    "dropIn": "/etc/systemd/system/tomcat10.service.d/example.conf",
    "keys": ["ROOT_LOG_LEVEL", "APP_LOG_LEVEL"]
  },
  "probes": [{ "path": "/example/", "accept": [200] }]
}
```

**SSH key** (không cần password): thay `auth` bằng `{ "method": "key", "privateKeyPath": "~/.ssh/example_key" }` (bỏ `privateKeyPath` để dùng ssh agent/key mặc định). Nếu `tomcat.sudoMode: "password"` và dùng local/key → cần thêm `connection.sudoPasswordEnv`; hoặc đổi `sudoMode: "nopasswd"`.

**Local node** (không SSH):

```json
{
  "apiVersion": "genesistech.node/v2",
  "id": "example-local",
  "role": "local",
  "connection": { "type": "local" },
  "deploy": { "war": "artifacts/example-app.war", "build": { "type": "none" } },
  "logging": { "engine": "log4j2", "runtimeConfigurable": false }
}
```

Các điểm chính:
- `deploy.war`: đường dẫn WAR (tương đối repo root hoặc absolute) — dùng chung hay riêng tùy ý.
- `deploy.build`: `{ "type": "none" }` hoặc `{ "type": "maven", "projectDir": "<source-dir>" }` (build xong WAR phải tồn tại ở `deploy.war`).
- `access: "ro"` chặn mọi thao tác ghi nếu không có `--allow-write`.
- Schema đầy đủ: `contracts/cluster.schema.json`, `contracts/node.schema.json`; hướng dẫn chi tiết: `.agents/skills/node-config/SKILL.md`.

### 2.4 Kiểm tra

```bash
npm run genesistech -- validate --json
npm run genesistech -- clusters --json
npm run genesistech -- list --json
npm run genesistech -- node-info example-cluster/example-node
npm run genesistech -- show example-cluster/example-node --json
```

`node-info`/`show` trả JSON public (secret đã lược bỏ) kém `secrets.authResolved` / `secrets.sudoResolved` — nếu `false`, kiểm tra lại tên biến env trong `config/.env`.

## 3. Vận hành bằng CLI

```bash
npm run genesistech -- verify <selector>              # kết nối, service, dirs, log engine, probe
npm run genesistech -- deploy <selector> --dry-run    # xem kế hoạch, không ghi
npm run genesistech -- deploy <selector> --with-config
npm run genesistech -- status <selector>
npm run genesistech -- start|stop|restart <selector> [--timeout 180] [--allow-write]
npm run genesistech -- logs <selector> --lines 120 [--grep ERROR] [--follow] [--fetch ./logs] [--journal 80] [--file a.log,b.log]
npm run genesistech -- log-levels <selector> --show
npm run genesistech -- log-levels <selector> --preset dev|staging|prod
npm run genesistech -- log-levels <selector> --set APP_LOG_LEVEL=INFO [--no-restart] [--dry-run] [--allow-write]
```

`<selector>` là `<node>` hoặc `<cluster>/<node>`; thêm `--cluster <id>` khi cần lọc/khử nhập nhằng.

Quy trình an toàn:
1. `node-info --json` + `validate --json`.
2. `verify` / `status` / `logs` để xem trạng thái hiện tại.
3. `deploy --dry-run` → deploy thật (tool tự backup WAR/config cũ vào `deploy.backupDir/<stamp>` trước khi stop/install/start).
4. Node `ro`: chỉ thêm `--allow-write` khi người dùng yêu cầu rõ ràng.

## 4. Kết nối agent qua MCP (local)

Thêm vào `opencode.jsonc` (`~/.config/opencode/opencode.jsonc`):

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

Client generic dùng `mcpServers` — xem file `docs/docker.md`. Restart agent/OpenCode; agent sẽ thấy các tool `list_clusters`, `list_nodes`, `get_node`, `validate_config`, `verify_node`, `node_status`, `service_control`, `deploy_node`, `get_logs`, `get_log_levels`, `set_log_levels`.

## 5. Kiểm tra & test repo

```bash
npm run typecheck
npm test                     # hiện tại 65 tests
npm run genesistech -- validate --json
```

## 6. Docker (tùy chọn)

Image bake code + Node 24 + `bash`, `openssh-client`, `sshpass`, `curl`, `unzip`, `tar`;
`config/`, `artifacts/`, SSH key và secret **mount lúc runtime**, không bake vào image.

```bash
docker build -t genesistech-deploy-mcp .

# CLI trong container
docker run --rm --network host \
  -v "<repo-root>/config:/app/config:ro" \
  -v "<repo-root>/artifacts:/app/artifacts:ro" \
  genesistech-deploy-mcp /app/src/cli.ts validate --json

# MCP stdio
docker run --rm -i --network host \
  -v "<repo-root>/config:/app/config:ro" \
  -v "<repo-root>/artifacts:/app/artifacts:ro" \
  -v "$HOME/.ssh:/home/node/.ssh" \
  genesistech-deploy-mcp
```

Lưu ý: phải có `-i`, **không dùng `-t`**; `--network host` để thấy mạng host/Tailscale; SSH agent thêm `-v "$SSH_AUTH_SOCK:/ssh-agent" -e SSH_AUTH_SOCK=/ssh-agent`; node `local` trong container chạy trong namespace container (không có systemd host); image slim không có Maven/JDK21 (dùng host CLI nếu `build.type: "maven"`); UID khác 1000 thì thêm `--user "$(id -u):$(id -g)"` + `-e HOME=/home/node`.

## 7. Troubleshooting nhanh

| Lỗi / hiện tượng | Cách xử lý |
| --- | --- |
| `Config lỗi: ...` | Đọc message: sai schema/id tên file/thiếu field/thừa field; sửa rồi `validate` lại |
| `node "..." không tồn tại` | `list --json` xem selector; dùng `<cluster>/<node>` nếu trùng id |
| `secrets.authResolved: false` | Kiểm tra `passwordEnv` trong node config khớp tên biến trong `config/.env` / process env |
| `thiếu SSH password` | Thiếu secret env hoặc quên `chmod 600`/sai đường dẫn `config/.env` |
| `Thiếu binary "sshpass"` | Cài `sshpass` (host hoặc dùng image Docker đã có) |
| `readonly (access=ro)` | Đúng thiết kế; cần `--allow-write` nếu người dùng yêu cầu rõ ràng |
| `logback ... không hỗ trợ đổi log level` | Node khai báo `logging.runtimeConfigurable: false`; chỉ xem được |
| SSH key không tìm thấy | `privateKeyPath` là absolute hoặc `~/...`; host: `~` = home user; container: mount vào `/home/node/.ssh` |
| MCP client không thấy tool | Restart client; kiểm tra `node <repo-root>/src/mcp.ts` chạy được bằng handshake test trong `docs/docker.md` |
| Docker MCP lỗi parse JSON | Quên `-i` hoặc dùng `-t`; bỏ `-t`, giữ `-i` |