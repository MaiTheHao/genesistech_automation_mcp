# MCP — cấu hình cho agent & container hóa

Tool có **2 entry dùng chung service**: CLI (`src/cli.ts`) và MCP stdio (`src/mcp.ts`).
MCP **không mở port** — nói chuyện newline-delimited JSON-RPC 2.0 qua stdin/stdout; MCP client
spawn process làm child. stdout chỉ chứa protocol; log lỗi ra stderr.

## 1. Chạy local (stdio)

```bash
cd <repo-root>
node src/mcp.ts        # hoặc npm run mcp
```

Test tay không cần MCP client:

```bash
printf '%s\n' \
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05"}}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}' \
  '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"validate_config","arguments":{}}}' \
  | node src/mcp.ts
```

Kỳ vọng: `initialize` trả `serverInfo.name = "genesistech-deploy-tool"`, `tools/list` trả 11
tool, `validate_config` trả JSON `{ ok, errors, clusters, nodes }`.

### Client generic (`mcpServers`)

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

### OpenCode (`opencode.jsonc` / `~/.config/opencode/opencode.jsonc`)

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

Restart OpenCode/agent sau khi thêm config.

## 2. Tools

`list_clusters`, `list_nodes`, `get_node`, `validate_config`, `verify_node`, `node_status`,
`service_control`, `deploy_node`, `get_logs`, `get_log_levels`, `set_log_levels`.
Schema tham số lấy từ `tools/list`. Tham số snake_case: `selector`, `cluster`, `dry_run`,
`allow_write`, `timeout_seconds`, `with_config`, `no_build`, `with_tests`, `preset`, `set`,
`no_restart`. `deploy_node` mặc định `dry_run: false`; node `access: "ro"` cần `allow_write:
true`. Kết quả JSON nằm trong `content[0].text`; lỗi nghiệp vụ có `isError: true`; lỗi protocol
trả JSON-RPC error (`-32601` method lạ, `-32602` params sai).

## 3. Container hóa (Docker, stdio)

`Dockerfile` bake code + Node 24 + `bash`, `openssh-client`, `sshpass`, `curl`, `unzip`, `tar`.
**Secret/config/artifacts/SSH key không bake vào image** — mount lúc runtime. `config/clusters/`
và `config/nodes/` là private/gitignored nên chỉ nằm trên host và được mount vào `/app/config:ro`.

```bash
docker build -t genesistech-deploy-mcp .

# MCP stdio:
docker run --rm -i --network host \
  -v "<repo-root>/config:/app/config:ro" \
  -v "<repo-root>/artifacts:/app/artifacts:ro" \
  -v "$HOME/.ssh:/home/node/.ssh" \
  genesistech-deploy-mcp
```

Client MCP dùng Docker:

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

CLI cùng image (ghi đè CMD):

```bash
docker run --rm --network host \
  -v "<repo-root>/config:/app/config:ro" \
  -v "<repo-root>/artifacts:/app/artifacts:ro" \
  genesistech-deploy-mcp /app/src/cli.ts validate --json
```

### Caveats container

- Luôn có `-i`, **không dùng `-t`** (TTY làm hỏng stdio JSON-RPC).
- `--network host` (Linux) để container thấy mạng host/Tailscale tới node SSH.
- SSH agent thay key file: thêm `-v "$SSH_AUTH_SOCK:/ssh-agent" -e SSH_AUTH_SOCK=/ssh-agent`.
- `connection.type: "local"` chạy trong namespace container (không có systemd host) → node local
  của host dùng CLI trực tiếp trên host.
- Image slim không có JDK21/Maven; config `build.type: "maven"` cần build trên host hoặc image
  mở rộng. `build.type: "none"` chạy bình thường.
- UID host khác 1000: thêm `--user "$(id -u):$(id -g)"` và `-e HOME=/home/node`.
- Hiện chỉ hỗ trợ stdio (local hoặc `docker run -i`); remote nhiều agent dùng chung endpoint cần
  bổ sung Streamable HTTP/SSE (chưa có).
