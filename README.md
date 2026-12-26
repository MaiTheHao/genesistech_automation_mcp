# GenesisTech Deploy — Control Plane cấu hình-driven

Repo dùng chung gồm **config + MCP server vận hành** cho các cluster SMRC/SMRS trên Tomcat 10.x.
Mọi thông tin cluster/node nằm trong `config/` (**private/gitignored**), không hardcode trong tài
liệu hay skill; repo là **node-agnostic**. Cùng một bộ service chạy qua MCP stdio và CLI.

## Tính năng chính

- **Node-agnostic:** không chứa tên node, IP, username hay password thật; dữ liệu lấy từ
  `config/` qua tool.
- **Cấu hình tập trung:** cluster defaults + node config + schema trong `contracts/`; template
  synthetic tracked ở `config/examples/`.
- **MCP-first:** 11 tools (7 read-only + 4 mutating có backup/`dry_run`), resources, prompts và
  structured error JSON.
- **Transport linh hoạt:** node `local` hoặc `ssh` (auth `password`/`key`), secret chỉ từ env.
- **Vận hành:** validate, health, deploy WAR, service, logs/journal, log levels, chẩn đoán
  SMRS/SMRSIOT.

## Yêu cầu

- Node.js **>= 24** (chạy trực tiếp `.ts`, **zero runtime dependency**; `npm install` chỉ cho dev).
- SSH: `ssh`, `scp` trên `PATH`; node auth `password` cần thêm `sshpass`.
- Quyền node đích theo `tomcat.sudoMode` (`password` dùng `sudo -S`, `nopasswd` dùng `sudo -n`).

## Quickstart 60 giây

```bash
# 1) Copy template config synthetic (clusters/ + nodes/ là private, gitignored)
cp config/examples/clusters/example-cluster.json config/clusters/
cp -r config/examples/nodes/example-cluster config/nodes/

# 2) Validate config/schema
npm run genesistech -- validate

# 3) Chạy MCP server stdio — trỏ MCP client tới lệnh này
node src/mcp.ts
```

Copy `config/.env.example` → `config/.env` (hoặc `.env` ở repo root) rồi điền secret thật; thứ tự
ưu tiên **process env > `config/.env` > `.env`**. Node config chỉ tham chiếu tên biến env
(`passwordEnv`, `sudoPasswordEnv`).

## Cấu hình nhanh

- Cluster: `config/clusters/<cluster>.json` (`genesistech.cluster/v1`, `defaults` deep-merge dưới node).
- Node: `config/nodes/<cluster>/<node>.json` (`genesistech.node/v2`: `connection`, `tomcat`, `deploy`,
  `logging`, optional `apps[]` với `war`/`configDir` cho node multi-app/hybrid).
- Chi tiết + schema: `.agents/skills/node-config/SKILL.md`, resources `genesistech://schemas/cluster`
  và `genesistech://schemas/node`.

## Documentation

| Tài liệu | Nội dung |
| --- | --- |
| [`docs/README.md`](docs/README.md) | Index tài liệu |
| [`docs/installation.md`](docs/installation.md) | Cài đặt & cấu hình MCP client |
| [`docs/architecture.md`](docs/architecture.md) | Kiến trúc control plane |
| [`docs/mcp-protocol.md`](docs/mcp-protocol.md) | MCP surface v3: 11 tools, resources, prompts, error |
| [`docs/docker.md`](docs/docker.md) | Chạy MCP/CLI trong container |
| [`docs/cli-reference.md`](docs/cli-reference.md) | CLI fallback đầy đủ |
| [`AGENTS.md`](AGENTS.md) | Hướng dẫn vận hành MCP-first cho agent |

Skill agent: `.agents/skills/cicd/SKILL.md` (vận hành) và `.agents/skills/node-config/SKILL.md`
(cấu hình cluster/node).

## MCP surface v3 (tóm tắt)

- **Read-only (7):** `inventory`, `validate`, `health`, `logs`, `get_log_levels`, `smrsiot`, `smrc`.
- **Mutating (4):** `service`, `deploy`, `set_log_levels`, `app_config` — backup trước khi ghi,
  hỗ trợ `dry_run`; node `access: "ro"` cần `allow_write: true`.
- **Resources:** `genesistech://inventory`, `genesistech://node/{cluster}/{id}`,
  `genesistech://schemas/cluster`, `genesistech://schemas/node`.
- **Prompts:** `safe-deploy`, `triage-node`, `adjust-log-levels`, `diagnose-smrsiot`.
- Lỗi nghiệp vụ trả JSON `{ error: { code, message, hint?, retryWith?, details? } }` (`isError`).

## An toàn

- Không commit `.env`, `config/.env`, `local/`, `config/clusters/`, `config/nodes/` hay secret.
- Không hardcode tên node/IP/user/password thật vào docs/skill; luôn lấy từ config qua tool.
- `access: "ro"` → tool ghi cần `allow_write: true`; `dry_run: true` không ghi/không restart.
- Không tự chạy `mvn`/`ssh`/`scp`/`catalina.sh` thay tool trừ khi debug; không kill process lạ.
