# INSTALLATION — quick setup cho người & LLM agent

Thư mục này chứa manual ngắn, copy-paste được, để dựng repo này thành control plane cấu hình
cluster/node SMRC/SMRS và kết nối vào agent qua MCP. Repo là **node-agnostic**: không có tên
node/IP/user/password thật trong tài liệu; mọi dữ liệu node nằm ở `config/` (secret ở
`config/.env`, gitignored).

| File | Dành cho | Nội dung |
| --- | --- | --- |
| [`HUMAN.md`](HUMAN.md) | Người vận hành | Cài đặt, cấu hình cluster/node/secret, validate, CLI, MCP client, Docker, troubleshooting |
| [`AGENT.md`](AGENT.md) | LLM agent | Quick setup + luật bắt buộc, cách lấy thông tin node, workflow an toàn, skill routing |
| [`MCP.md`](MCP.md) | Người + agent | Cấu hình MCP stdio local/Docker cho OpenCode & client generic, test handshake, giới hạn |

## Chọn lối tắt

- **Máy mới, muốn chạy ngay:** `HUMAN.md` mục 1 → 2 → 3.
- **Đã có config, chỉ muốn agent dùng:** `MCP.md` → dán config vào OpenCode/MCP client →
  restart → agent đọc `AGENT.md`.
- **Agent tự setup:** đọc `AGENT.md` (10 bước đầu), chỉ gọi tool, không đoán node data.
- **Đóng gói container:** `MCP.md` mục 3 (Docker stdio) hoặc `HUMAN.md` mục 6.

## 60 giây kiểm tra

Repo public **không chứa dữ liệu node/cluster thật**: `config/clusters/` và `config/nodes/` đều
gitignored. Clone mới thì copy template từ `config/examples/` trước:

```bash
cp config/examples/clusters/example-cluster.json config/clusters/
cp -r config/examples/nodes/example-cluster config/nodes/
```

```bash
node --version                                  # cần >= 24
npm run genesistech -- validate --json          # ok: true
npm run genesistech -- clusters --json          # danh sách cluster
npm run genesistech -- list --json              # node + selector
npm run genesistech -- node-info               # JSON public, secret đã redact
node src/mcp.ts < /dev/null                     # MCP stdio entry (thoát khi EOF)
```

## Đường dẫn quan trọng

```text
AGENTS.md                 # luật chung cho agent
config/examples/          # template synthetic tracked (cluster + node ssh/local/key)
config/clusters/          # PRIVATE/gitignored: cluster defaults (genesistech.cluster/v1)
config/nodes/<cluster>/   # PRIVATE/gitignored: node config (genesistech.node/v2) + files/<node>/...
config/.env.example       # template secret (copy -> config/.env, gitignored)
contracts/                # JSON schema
.agents/skills/           # node-config (cấu hình node), cicd (dùng tool)
src/cli.ts                # CLI (npm run genesistech -- ...)
src/mcp.ts                # MCP stdio server (node src/mcp.ts)
Dockerfile                # image MCP/CLI (Node 24 + ssh/sshpass/curl/unzip/tar)
```
