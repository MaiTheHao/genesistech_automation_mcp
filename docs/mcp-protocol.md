# MCP v3 stdio Server Architecture

MCP (Model Control Protocol) stdio server version 3. Chạy qua stdin/stdout newline-delimited JSON-RPC 2.0, zero runtime dependency. Cùng một bộ service với CLI (`src/cli.ts`).

## Kiến trúc chung

- **Zero deps**: Chỉ dùng built-in Node.js `child_process`, `readline`, `process`. Không import package bên ngoài.
- **Stdout purity**: Chỉ chứa protocol JSON-RPC (mỗi line là một object JSON). Log lỗi ra stderr.
- **Concurrent dispatch**: Nhận nhiều request từ cùng một stdio stream, xử lý song song nhưng vẫn order-guaranteed theo `id`.
- **Notifications**: `notifications/cancelled` (xem dưới) + opt-in `notifications/progress`.
- **Protocol negotiation**: Chọn phiên bản trong `initialize.params.protocolVersion`. Ba phiên bản hỗ trợ: `2025-06-18` (mới nhất), `2025-03-26`, `2024-11-05`.

### Phiên bản protocol

| Phiên bản | Mô tả |
| --- | --- |
| `2025-06-18` | Hỗ trợ `notifications/cancelled`, `notifications/progress`, `DomainError` envelope, tất cả 11 tool |
| `2025-03-26` | Hỗ trợ toàn bộ tool nhưng `notifications/cancelled` chỉ opt-in |
| `2024-11-05` | Phiên bản cơ bản: 11 tool, không notification, `DomainError` optional |

Mặc định client nên gửi `2025-06-18` để có đầy đủ tính năng.

## initialize.instructions

Khi `initialize` được gọi, server trả về:

```json
{
  "jsonrpc": "2.0",
  "result": {
    "protocolVersion": "2025-06-18",
    "serverInfo": {
      "name": "genesistech-deploy-tool",
      "version": "3.0.0"
    },
    "capabilities": {
      "tools": {}
    },
    "initialize.instructions": {
      "notifications": {
        "cancelled": "supported",   // hoặc "unsupported" tùy phiên bản
        "progress": "opt-in"        // opt-in: client muốn nhận progress báo cáo
      },
      "domainError": "supported",   // DomainError JSON envelope luôn có sẵn
      "legacyTools": optional       // GỬI `GENESISTECH_MCP_LEGACY_TOOLS=1` để bật tool cũ
    }
  }
}
```

## 11 Tools (bảng đầy đủ)

Tổng cộng 10 tools (7 read-only + 4 mutating). Tên tool trong `tools/list` trả ra.

### 7 Read-only tools

| Tool | Mô tả | Quyền |
| --- | --- | --- |
| `inventory` | Liệt kê inventory (cluster/node info đã redact secret) | Không cần `--allow-write` |
| `validate` | Validate config toàn bộ cluster/node theo schema | Không cần `--allow-write` |
| `health` | Kiểm tra health node: service, dirs, log engine, probe | Không cần `--allow-write` |
| `logs` | Lấy log tail từ node | Không cần `--allow-write` |
| `get_log_levels` | Đọc log level hiện tại của app/node | Không cần `--allow-write` |
| `smrsiot` | Lấy trạng thái SMRSIOT (tình trạng hệ thống nội bộ) | Không cần `--allow-write` |
| `smrc` | Lấy trạng thái SMRC (thông tin controller) | Không cần `--allow-write` |

### 4 Mutating tools

| Tool | Mô tả | Cờ cần thiết |
| --- | --- | --- |
| `service` | Start/stop/restart Tomcat service trên node | `--allow-write` |
| `deploy` | Deploy WAR lên node (backup cũ, stop, install, start) | `--allow-write` (hoặc `--dry-run` để xem kế hoạch) |
| `set_log_levels` | Đặt log level cho app/node | `--allow-write` |
| `app_config` | Pull/push file config lên/xuống node | `--allow-write` |

### Tool annotations

Mỗi tool trong `tools/list` có meta annotations:

- `readOnly: true/false`
- `requiresAllowWrite: true/false` (chỉ tool mutating có `true`)
- `progressSupported: true` (cho `set_log_levels`, `deploy`)
- `progressReportInterval: 2000` (ms, mỗi 2s báo cáo tiến độ nếu client đã subscribe)

### Resources

MCP resources URI (có thể dùng với `tools/call` hoặc client custom):

| Resource | Mô tả |
| --- | --- |
| `genesistech://inventory` | Trả về inventory toàn cục (cùng `inventory` tool) |
| `genesistech://node/{cluster}/{id}` | Trả về node config JSON (secret đã redact) |
| `genesistech://schemas/cluster` | Trả về `cluster.schema.json` |
| `genesistech://schemas/node` | Trả về `node.schema.json` |

### Prompts (opt-in, client-requested)

MCP prompts có thể được client request qua `progress` hoặc `session/update`. Các prompt sau đã định nghĩa sẵn:

| Prompt | Mục đích |
| --- | --- |
| `safe-deploy` | Hỏi yên trước trước khi deploy thực tế (dùng khi client muốn xác nhận kế hoạch) |
| `triage-node` | Điagnostics nhanh khi node có vấn đề (kết hợp `health` + `logs`) |
| `adjust-log-levels` | Yêu cầu set log level với preset (dev/staging/prod) |
| `diagnose-smrsiot` | Chạy diagnose hệ thống SMRSIOT (kết hợp `inventory` + `health` + `logs`) |

Prompt chỉ hoạt động khi client đã gửi `initialize` với phiên bản hỗ trợ (`2025-03-26` hoặc `2025-06-18`) và client明确 opt-in.

### DomainError JSON Envelope

Tất cả lỗi nghiệp vụ được trả về trong envelope thống nhất:

```json
{
  "isError": true,
  "error": {
    "code": "DomainError",
    "message": "Mô tả lỗi rõ ràng",
    "details": [
      { "key": "field-name", "reason": "Lý do lỗi" }
    ],
    "recoverable": true/false
  }
}
```

Lỗi protocol (ví dụ method lạ, params sai) vẫn trả JSON-RPC chuẩn `-32600`/`-32601`/`-32602`.

### Gỡ rối Legacy Tools (`GENESISTECH_MCP_LEGACY_TOOLS=1`)

Nếu đặt biến môi trường `GENESISTECH_MCP_LEGACY_TOOLS=1`, server sẽ bổ sung một số tool cũ (tên bắt đầu bằng `legacy/` hoặc tên cũ) để tương thích với client cũ. Tool này được khuyến nghị **không dùng** trong client mới, chỉ cho migration từ phiên bản cũ.

Mặc định (`GENESISTECH_MCP_LEGACY_TOOLS` chưa được set hoặc = 0): chỉ có 10 tool hiện đại.

### OpenCode (`opencode.jsonc`) & Generic `mcpServers` Client Config

#### OpenCode config (`~/.config/opencode/opencode.jsonc`)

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

Sau khi thêm config, restart OpenCode/agent; agent sẽ thấy 10 tool thông qua `tools/list`.

#### Generic `mcpServers` client config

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

Cách dùng: khởi động `node src/mcp.ts` (hoặc `docker run -i ... genesistech-deploy-mcp`), sau đó gửi JSON-RPC qua stdin.

### Manual JSON-RPC Handshake Test

Test tay không cần client MCP bất kỳ:

```bash
cd <repo-root>
printf '%s\n' \
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05"}}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}' \
  | node src/mcp.ts
```

Kỳ vọng:

1. `initialize` trả về `serverInfo.name = "genesistech-deploy-tool"`, `protocolVersion` là phiên bản được chọn (hoặc thấp nhất tương thích).
2. `tools/list` trả về 10 tool (7 read-only + 4 mutating), mỗi tool có `name`, `description`, `readOnly`, `annotations`.
3. `validate_config` (hooutil đầu tiên trong list) trả về JSON `{ ok, errors, clusters, nodes }`.

---

## Caveats

- Luôn dùng `-i` (stdin), **không dùng `-t`** (TTY làm hỏng stdio JSON-RPC).
- stdout chỉ chứa protocol: nếu in thêm log khác vào stdout, client sẽ parse sai.
- `notifications/progress` là opt-in: client phải.subscribe và xử lý các line bắt đầu bằng `{"progress": ...}`.
- `notifications/cancelled`: server có thể gửi `{"jsonrpc":"2.0","method":"notifications/cancelled","params":{"id": <tool-id>}}` khi request bị cancel.
- `DomainError` chỉ áp dụng cho lỗi nghiệp vụ; lỗi protocol vẫn là JSON-RPC error.
- `GENESISTECH_MCP_LEGACY_TOOLS=1` chỉ dùng cho migration, không dùng trong production client mới.