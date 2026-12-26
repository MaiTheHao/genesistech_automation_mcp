# Dockerfile build/run cho MCP stdio & CLI

Dockerfile bake code + Node 24 + `bash`, `openssh-client`, `sshpass`, `curl`, `unzip`, `tar`. Code + dependency runtime **không bake** vào image — `config/`, `artifacts/`, SSH key và secret **mount lúc runtime**.

## Build image

```bash
docker build -t genesistech-deploy-mcp .
```

## CLI trong container

Chạy lệnh CLI trực tiếp trên image (ghi đè CMD):

```bash
docker run --rm --network host \
  -v "<repo-root>/config:/app/config:ro" \
  -v "<repo-root>/artifacts:/app/artifacts:ro" \
  genesistech-deploy-mcp /app/src/cli.ts validate --json
```

## MCP stdio (client dùng làm command/args)

Client MCP stdio dùng Docker run với stdin (-i) và `--network host` để thấy mạng host/Tailscale tới node SSH:

```bash
docker run --rm -i --network host \
  -v "<repo-root>/config:/app/config:ro" \
  -v "<repo-root>/artifacts:/app/artifacts:ro" \
  -v "$HOME/.ssh:/home/node/.ssh" \
  genesistech-deploy-mcp
```

Client generic `mcpServers` config:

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

### Caveats container

- Luôn có `-i`, **không dùng `-t`** (TTY làm hỏng stdio JSON-RPC).
- `--network host` (Linux) để container thấy mạng host/Tailscale tới các node SSH.
- SSH agent thay key file: thêm `-v "$SSH_AUTH_SOCK:/ssh-agent" -e SSH_AUTH_SOCK=/ssh-agent`.
- `connection.type: "local"` chạy trong namespace container (không có systemd host) → node local của container dùng CLI trực tiếp; node local của host chạy CLI trên host.
- Image **slim** không có JDK21/Maven; `config build.type: "maven"` cần build trên host hoặc image mở rộng. Các config hiện tại dùng `build.type: "none"` chạy bình thường.
- UID host khác UID `node` (1000) của image: thêm `--user "$(id -u):$(id -g)"` và `-e HOME=/home/node`.
- Cùng image chạy CLI được luôn (ghi đè CMD):

```bash
docker run --rm --network host \
  -v "<repo-root>/config:/app/config:ro" \
  -v "<repo-root>/artifacts:/app/artifacts:ro" \
  genesistech-deploy-mcp /app/src/cli.ts validate --json
```

- **Quan trọng**: `app_config pull_smrsiot` cần `config/` mounted `:rw` (read-write) hoặc chạy trên host. Image hiện tại mount `config/:ro` chỉ để đọc/SSH/deploy; nếu cần ghi file config lên node hoặc build WAR trong container, phải mount `config/` read-write (`:rw`) hoặc dùng host CLI.

## Môi trường phi chuẩn (non-default)

- Nếu dùng SSH key thay password: mount `~/.ssh` vào `/home/node/.ssh` và khởi động ssh-agent trong container.
- Nếu UID host khác 1000: `--user "$(id -u):$(id -g)"` + `-e HOME=/home/node` để tránh lỗi quyền ghi file vào `/var/lib/tomcat10`.
- Nếu node `connection.type: "local"` và muốn dùng host CLI: chạy trực tiếp `npm run genesistech -- ...` trên host thay vì qua container, vì node local của host không trong namespace container.