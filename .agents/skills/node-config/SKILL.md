---
name: node-config
description: Cấu hình cluster/node cho GenesisTech Deploy Control Plane (node-agnostic, MCP-first): thêm cluster ở config/clusters/<cluster>.json và node ở config/nodes/<cluster>/<node>.json; khai báo connection local hoặc ssh password/key, sudo rules, deploy.war + build maven + config files, apps[] multi-app/hybrid (war, configDir), logging contract, secret env (GENESISTECH_<ID>_SSH_PASSWORD placeholder); kiểm tra bằng MCP validate / inventory và resources genesistech://schemas/cluster, genesistech://schemas/node. Dùng khi cần thêm node, sửa cấu hình cluster/node hoặc thêm file config cho node; không dùng khi chỉ deploy/xem log (dùng skill cicd).
---

# Node Config — cấu hình cluster & node

Skill này hướng dẫn **thêm/sửa dữ liệu cluster/node**. Tool và mọi node đều được định nghĩa bằng
JSON trong `config/`, không hardcode vào docs/skill. Vận hành (deploy/status/logs/log-levels) xem
skill `cicd`.

**Quy ước bắt buộc:** repo là node-agnostic. Mọi ví dụ trong tài liệu/skill chỉ dùng placeholder
synthetic (`example-cluster`, `example-node`, `192.0.2.x`, `user`). Không ghi tên node, IP,
username hay password thật vào docs/skill. Secret thật chỉ nằm trong env/gitignored `.env`.

## 1. Layout & schema

```text
config/
├── .env.example                    # template env generic (không chứa secret thật)
├── .env                            # secret thật — gitignored
├── examples/                       # template synthetic tracked (copy sang clusters/ + nodes/)
├── clusters/                       # PRIVATE/gitignored: <cluster>.json (genesistech.cluster/v1)
└── nodes/                          # PRIVATE/gitignored: <cluster>/
    ├── <node>.json                 # apiVersion genesistech.node/v2
    └── files/<node>/...            # config.properties, setup.json, ... (quy ước)
contracts/
├── cluster.schema.json
└── node.schema.json
```

> **Private data:** `config/clusters/` và `config/nodes/` nằm trong `.gitignore` — không publish
> dữ liệu node/cluster thật. Template synthetic tracked ở `config/examples/`:
> `cp config/examples/clusters/example-cluster.json config/clusters/` và
> `cp -r config/examples/nodes/example-cluster config/nodes/`.

Quy tắc file (validator enforce):

- `id` của cluster/node phải **trùng tên file** (`<id>.json`); pattern `^[a-z0-9][a-z0-9_-]*$`.
- Chỉ `config/nodes/<cluster>/*.json` được coi là node; file node nằm trực tiếp trong
  `config/nodes/` (stray) là lỗi.
- Mỗi thư mục `config/nodes/<cluster>/` phải có `config/clusters/<cluster>.json` tương ứng.
- Field lạ ở bất kỳ object nào bị từ chối (strict schema); `apiVersion` cố định:
  `genesistech.cluster/v1` cho cluster, `genesistech.node/v2` cho node.

### Cluster (`config/clusters/<cluster>.json`)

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
      "catalinaHome": "/opt/tomcat",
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
    "logging": {
      "readWritePaths": ["/etc/example-app/"],
      "keys": ["ROOT_LOG_LEVEL", "APP_LOG_LEVEL"],
      "presetDefault": "prod",
      "files": ["catalina.{date}.log", "catalina.out"]
    }
  }
}
```

**Defaults deep-merge:** `defaults` là partial node config, được deep-merge **dưới** từng node
trong cluster đó. Object merge theo từng key; **array, số, string, boolean bị ghi đè** bởi giá
trị node (không nối array). Nhờ vậy `tomcat`, `deploy.backupDir`, `logging.shared...` khai báo
một lần ở cluster, node chỉ khai báo phần riêng.

## 2. Node (`config/nodes/<cluster>/<node>.json`)

Required (sau khi merge với cluster defaults): `apiVersion`, `id`, `role`, `connection`,
`tomcat`, `deploy`, `logging`.
Optional: `description`, `access` (mặc định `"rw"`), `apps` (mặc định `[]`), `probes`
(mặc định `[]`), `metadata` (object tự do).

Ví dụ synthetic đầy đủ (SSH password, log4j2 runtime-configurable):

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
    "user": "user",
    "auth": {
      "method": "password",
      "passwordEnv": "GENESISTECH_EXAMPLE_NODE_SSH_PASSWORD"
    }
  },
  "apps": [
    {
      "name": "example-app",
      "role": "gateway-app",
      "context": "example",
      "logSystem": "log4j2",
      "logLevelsSupported": true
    }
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
    "dropIn": "/etc/systemd/system/tomcat10.service.d/example.conf"
  },
  "probes": [
    { "path": "/example/", "accept": [200] }
  ]
}
```

> Trong ví dụ trên `logging.keys` kế thừa từ cluster `defaults` (deep-merge). Nếu node đặt
> `runtimeConfigurable: true` mà sau merge không có `dropIn` hoặc `keys` rỗng → validation error.

### 2.1 Connection — 2 loại

| Loại | Field chính | Ghi chú |
| --- | --- | --- |
| `local` | `type: "local"`, optional `sudoPasswordEnv` | Chạy lệnh trực tiếp trên máy hiện tại, không SSH. |
| `ssh` | `type: "ssh"`, `host`, `user`, optional `port` (mặc định 22), `connectTimeoutSeconds`, `sudoPasswordEnv` | `auth.method` là `"password"` hoặc `"key"`. |

**SSH password auth** (khuyến nghị dùng env, không ghi secret vào file):

```json
{
  "type": "ssh",
  "host": "192.0.2.10",
  "port": 22,
  "user": "user",
  "auth": { "method": "password", "passwordEnv": "GENESISTECH_EXAMPLE_NODE_SSH_PASSWORD" },
  "sudoPasswordEnv": "GENESISTECH_EXAMPLE_NODE_SUDO_PASSWORD"
}
```

- Khuyến nghị đặt tên biến theo quy ước `GENESISTECH_<NODE_ID_UPPER>_SSH_PASSWORD`; ví dụ synthetic ở
  trên là `GENESISTECH_EXAMPLE_NODE_SSH_PASSWORD`. Giá trị thật nằm trong `config/.env` hoặc `.env`
  (gitignored) hoặc process env.
- `sudoPasswordEnv` optional; nếu bỏ trống, sudo dùng lại SSH password (xem 2.2).
- Schema có field inline `password`/`sudoPassword`, nhưng **không dùng** trong repo (dễ lộ secret);
  luôn dùng `passwordEnv`/`sudoPasswordEnv`.

**SSH key auth** (không cần password; `privateKeyPath` là absolute hoặc `~/...`, bỏ trống để dùng
ssh agent / khóa mặc định):

```json
{
  "type": "ssh",
  "host": "192.0.2.20",
  "user": "user",
  "auth": { "method": "key", "privateKeyPath": "~/.ssh/example_key" },
  "sudoPasswordEnv": "GENESISTECH_EXAMPLE_KEYNODE_SUDO_PASSWORD"
}
```

### 2.2 Sudo rules (`tomcat.sudoMode`)

- `sudoMode: "nopasswd"`: dùng `sudo -n`, không cần mật khẩu sudo.
- `sudoMode: "password"` (mặc định):
  - **ssh password auth:** dùng `connection.sudoPasswordEnv`/`sudoPassword` nếu có; nếu không có
    thì **fallback sang SSH password**.
  - **local** hoặc **ssh key auth:** bắt buộc có `connection.sudoPasswordEnv` (hoặc
    `sudoPassword`) → thiếu là **validation error** (hoặc chuyển `sudoMode: "nopasswd"`).
- Secret chưa có giá trị (env chưa set) không làm fail `validate`/`list`/`show`; tool sẽ báo khi
  transport thực tế cần. Kiểm tra `secrets.authResolved` / `secrets.sudoResolved` trong output.

### 2.3 Tomcat

`tomcat` sau merge cần đủ: `service`, `catalinaHome`, `catalinaBase`, `webapps`, `configDir`,
`logsDir`, `httpPort`. Optional/default: `user`/`group` = `"tomcat"`, `sudoMode` = `"password"`.

### 2.4 Deploy: WAR, build maven, config files

- `deploy.war` (required): đường dẫn WAR; **tương đối theo repo root** hoặc absolute. Nhiều node
  được dùng chung một đường dẫn (vd `artifacts/example-app.war`) hoặc mỗi node một WAR riêng.
- `deploy.context`: tên context, mặc định `"ROOT"` (context `/`); vd `"example"` → `/example`.
- `deploy.primaryApp`: optional, trỏ tới `apps[].name` chính.
- `deploy.backupDir`: mặc định `/var/backups/genesistech-deploy`.
- `deploy.build`:
  - `{ "type": "none" }` — dùng WAR có sẵn (mặc định nếu bỏ `build`).
  - `{ "type": "maven", "projectDir": "example-project" }` — build maven; `projectDir` required
    (tương đối repo root hoặc absolute); optional `skipTestsArgs`, `verifyArgs`,
    `requiredJavaMajor`. Sau build WAR phải tồn tại tại `deploy.war`.
- `deploy.config[]`: danh sách file config đẩy lên node khi deploy với `with_config: true`:
  - `source` (required): đường dẫn file local (tương đối repo root hoặc absolute). Quy ước đặt
    dưới `config/nodes/<cluster>/files/<node>/`.
  - `target` (required): đường dẫn absolute trên node.
  - `owner`/`group`: mặc định `"tomcat"`; `mode`: mặc định `"0640"`.

### 2.5 Apps — multi-app/hybrid (`apps[]`, `apps[].war`, `apps[].configDir`)

`apps[]` (mặc định `[]`) khai báo các app trên node, dùng cho node multi-app hoặc hybrid (vd vừa
log4j2 vừa logback, nhiều WAR/context):

- `name` (required) + `context` (required): tên app logic và Tomcat context của app.
- `role`, `logSystem` (`log4j2|logback|unknown`), `logLevelsSupported` (boolean), `reason`: metadata
  logging/probe.
- `war` (optional): đường dẫn WAR riêng cho app (tương đối repo root hoặc absolute); dùng khi node
  có nhiều WAR hoặc artifact khác `deploy.war`. MCP `deploy` chọn app qua tham số `app` thay vì
  deploy mặc định.
- `configDir` (optional): thư mục config trên node của riêng app (absolute; vd
  `/etc/example-app`); dùng khi app có config/log tách khỏi `tomcat.configDir`.

```json
"apps": [
  {
    "name": "example-app",
    "context": "example",
    "war": "artifacts/example-app.war",
    "configDir": "/etc/example-app",
    "logSystem": "log4j2",
    "logLevelsSupported": true
  }
]
```

Nếu `apps` rỗng, tool dùng `deploy.war`/`deploy.context` như bình thường (node single-app).

### 2.6 Logging contract

```json
{
  "logging": {
    "engine": "log4j2",
    "runtimeConfigurable": true,
    "appName": "example-app",
    "dropIn": "/etc/systemd/system/tomcat10.service.d/example.conf",
    "readWritePaths": ["/etc/example-app/"],
    "keys": ["ROOT_LOG_LEVEL", "APP_LOG_LEVEL"],
    "presetDefault": "prod",
    "files": ["catalina.{date}.log", "application.log"],
    "reason": "optional explanation"
  }
}
```

- `engine`: `"log4j2" | "logback" | "unknown"`.
- `runtimeConfigurable`: boolean (required).
  - `true`: cần `dropIn` (đường dẫn systemd drop-in trên node) và `keys` không rỗng. Tool đọc/ghi
    log level qua drop-in + restart service (backup drop-in trước khi ghi).
  - `false` (vd logback hardcode level): tool từ chối lệnh đổi log level, chỉ xem được.
- Optional: `appName`, `readWritePaths` (các path service được ghi khi `ProtectSystem=strict`),
  `presetDefault` (`dev|staging|prod`), `files` (pattern file log, `{date}` được thay ngày),
  `reason` (giải thích vì sao không runtime-configurable/engine đặc biệt).
- `apps[]`: xem 2.5 (`war`, `configDir` optional cho multi-app/hybrid).
- `probes[]`: `{ "path": "/...", "accept": [200, ...] }` — `path` required, `accept` mặc định
  `[200]`. Tool probe bằng HTTP tới node sau khi start/deploy.
- Tool `get_log_levels` tự đọc WAR thực tế để detect engine: cảnh báo nếu lệch contract;
  `set_log_levels` (`preset`/`set`) từ chối nếu engine thực tế lệch `logging.engine`.

## 3. Secret & env convention

- Thứ tự ưu tiên: **process env > `config/.env` > `.env` (repo root)**. Cả hai file `.env` đều
  gitignored; không commit secret.
- Node config chỉ ghi **tên biến env**: `connection.auth.passwordEnv`,
  `connection.sudoPasswordEnv`. Quy ước generic: `GENESISTECH_<NODE_ID_UPPER>_SSH_PASSWORD` (và
  `GENESISTECH_<NODE_ID_UPPER>_SUDO_PASSWORD` nếu cần). Ví dụ synthetic:
  `GENESISTECH_EXAMPLE_NODE_SSH_PASSWORD`.
- `config/.env.example` là template generic; copy sang `config/.env` rồi điền giá trị local.

## 4. Validation & kiểm tra (MCP-first)

- Dùng MCP tool `validate` (`cluster?`) để kiểm tra JSON parse, schema, id trùng tên file, cluster
  dir thiếu cluster file, stray node file, field lạ, `logging.runtimeConfigurable=true` thiếu
  `dropIn`/`keys`, sudo rule thiếu `sudoPasswordEnv` (local/key + `sudoMode=password`).
- Dùng MCP tool `inventory` (`node?`, `cluster?`, `format?: "summary"|"full"`) để xem config public
  của node (`PublicNode`, secret được lược bỏ; `secrets.authResolved` / `secrets.sudoResolved`
  cho biết env secret đã resolve được chưa).
- Schema chuẩn: resource `genesistech://schemas/cluster` và `genesistech://schemas/node` (hoặc
  `contracts/cluster.schema.json`, `contracts/node.schema.json`).
- Sau khi sửa config, gọi lại `validate`; trước khi deploy thật nên gọi `deploy` với
  `dry_run: true` (xem skill `cicd`).

CLI fallback khi không có MCP client: xem `docs/cli-reference.md`.
