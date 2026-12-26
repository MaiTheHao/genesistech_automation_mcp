# Documentation Index

Côngumentation index cho con người, vận hành viên và nhà phát triển. Mỗi mục là liên kết đến file docs chi tiết bên dưới.

| Mục | Mô tả | File |
| --- | --- | --- |
| **Architecture** | Quy ước repo, kiến trúc control plane, deep-merge config, schemas, pointers setup/** | `architecture.md` |
| **MCP Protocol** | MCP stdio v3 server, bảng tool 11 (7 read-only + 4 mutating), resources, prompts, DomainError, legacy flag, client configs | `mcp-protocol.md` |
| **Installation** | Hướngsetup nhanh cho con người: yêu cầu, secret `config/.env` precedence, tạo cluster/node SSH-password/SSH-key/local, hybrid multi-app `apps[]`/`configDir`, validate, test repo, troubleshooting | `installation.md` |
| **Docker** | Dockerfile build/run MCP stdio & CLI, config `mcpServers`, các caveat quan trọng (`-i` không `-t`, `--network host`, SSH agent, UID mapping, local node namespace, Maven/JDK slim, `app_config` mount `:rw`) | `docker.md` |
| **CLI Reference** | Tổng quan lệnh & cờ CLI: `list/clusters/show/node-info/validate/verify/status/start/stop/restart/deploy/logs/log-levels` | `cli-reference.md` |
| **Agents** | Các agent OpenCode đọc `AGENTS.md` repo gốc để biết quy ước chung, rule bắt buộc, skill routing | — |

> **Lưu ý:** Các agent OpenCodeAlways đọc `AGENTS.md` tại repo gốc (`sicc/` hoặc `smrc/`) để biết quy ước chung, rule bắt buộc và skill routing. File docs này chỉ chứa layout tổng quát và chỉ dẫn đến file chi tiết.

---

## Cách dùng

```bash
cd <repo-root>
# Xem index này
cat docs/README.md
# Hoặc đọc file chi tiết theo nhu cầu
```

Dưới đây là các filedocs chi tiết:

- `docs/architecture.md` — Layout và kiến trúc
- `docs/mcp-protocol.md` — MCP protocol v3
- `docs/installation.md` — Hướng setup nhanh
- `docs/docker.md` — Docker build/run
- `docs/cli-reference.md` — Reference lệnh CLI