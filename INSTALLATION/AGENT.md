# AGENT — quick setup & luật vận hành (dành cho LLM agent)

Bạn là agent LLM. Repo này là control plane cấu hình-driven cho cluster/node SMRC/SMRS; **dữ
liệu node thật chỉ nằm trong `config/`**, tài liệu/skill không chứa tên node/IP/user/password.
Đọc hết file này trước khi thao tác.

## 0. Luật bắt buộc

1. **Không đoán node data** (tên, IP, user, secret, path). Luôn lấy qua tool:
   `node-info <selector>` (JSON, secret redacted), `list --json`, `show --json`, hoặc MCP tool
   `get_node` / `list_nodes`.
2. **Không hardcode node data** vào docs/skill/comment/test; ví dụ chỉ dùng placeholder synthetic.
3. **Không in/ghi secret**. Secret nằm trong process env / `config/.env` / `.env` (gitignored);
   config chỉ tham chiếu tên biến (`passwordEnv`, `sudoPasswordEnv`). `config/clusters/` và
   `config/nodes/` cũng **gitignored/private** — không copy dữ liệu node thật ra docs/public;
   template synthetic tracked ở `config/examples/`.
4. **Node `access: "ro"` là readonly**: mọi lệnh ghi (`deploy`, `start/stop/restart`,
   `log-levels --preset/--set`) cần `--allow-write` (MCP: `allow_write: true`); chỉ bật khi user
   yêu cầu rõ ràng. `--dry-run` không ghi/không restart.
5. **Đọc trạng thái trước khi thay đổi**: `status` / `verify` / `logs` / `log-levels --show`.
6. Thêm/sửa cluster/node/connection/secret → đọc skill `node-config`
   (`.agents/skills/node-config/SKILL.md`). Vận hành/deploy/log/MCP → đọc skill `cicd`
   (`.agents/skills/cicd/SKILL.md`).
7. Không tự chạy `mvn`/`ssh`/`scp`/`catalina.sh` thay tool trừ khi debug; không tự kill process
   lạ giữ port.

## 1. Quick setup (10 bước)

```bash
# 1) Kiểm tra môi trường
node --version                                 # >= 24
# 2) Nếu chưa có config: copy template synthetic; CHỈ người dùng điền secret thật vào config/.env
[ -f config/.env ] || cp config/.env.example config/.env
[ -n "$(ls -A config/clusters 2>/dev/null | grep -v '^.gitkeep$')" ] || cp config/examples/clusters/example-cluster.json config/clusters/
[ -n "$(ls -A config/nodes 2>/dev/null | grep -v '^.gitkeep$')" ] || cp -r config/examples/nodes/example-cluster config/nodes/
# 3) Validate toàn bộ config
npm run genesistech -- validate --json
# 4) Xem cluster + node hiện có (dùng selector <node> hoặc <cluster>/<node>)
npm run genesistech -- clusters --json
npm run genesistech -- list --json
# 5) Lấy thông tin node cần làm việc (JSON, secret redacted)
npm run genesistech -- node-info example-cluster/example-node --json   # synthetic selector
# 6) Nếu config lỗi: sửa theo message, rồi quay lại bước 3
# 7) Chạy dry-run trước mọi thao tác ghi
npm run genesistech -- deploy <selector> --dry-run
# 8) Thao tác thật (nếu được phép)
npm run genesistech -- deploy <selector> --with-config
# 9) Kiểm tra sau thao tác
npm run genesistech -- status <selector>
# 10) Xem log khi cần
npm run genesistech -- logs <selector> --lines 120 --grep ERROR
```

Nếu bạn là agent có MCP client: thay vì CLI, dùng MCP tools tương ứng
(`list_nodes`, `get_node`, `validate_config`, `node_status`, `deploy_node`, `get_logs`, ...).
Cấu hình MCP xem `INSTALLATION/MCP.md`; handshake test bằng lệnh trong đó.

## 2. Lệnh tra cứu nhanh (node data)

```bash
npm run genesistech -- list --json                   # { clusters:[...], nodes:[PublicNode...] }
npm run genesistech -- clusters --json               # [{ id, description, nodeCount }]
npm run genesistech -- node-info <selector>          # luôn JSON: 1 PublicNode
npm run genesistech -- node-info --cluster <id>      # { nodes:[PublicNode...] }
npm run genesistech -- show <selector> --json
npm run genesistech -- validate --json               # { ok, errors, clusters, nodes }
```

`PublicNode` cho biết: `cluster`, `id`, `selector`, `role`, `access`, `connection` (local / ssh
password|key, env name — **không có secret value**), `tomcat`, `apps`, `deploy.war` +
`warPath`, `deploy.config[]`, `logging`, `probes`, `secrets.authResolved/sudoResolved`.

## 3. Workflow an toàn

**Deploy**
1. `node-info <selector> --json` → xác nhận `access`, `connection`, `deploy.war`, `probes`.
2. `validate --json` → `ok: true`.
3. `deploy <selector> --dry-run` → kiểm tra plan.
4. Nếu node `ro` và chưa được phép ghi → dừng, hỏi user.
5. `deploy <selector>` (thêm `--with-config` nếu cần đẩy file config; `--no-build` nếu không build).
   Tool backup WAR/config cũ vào `deploy.backupDir/<stamp>` rồi stop → install → start → chờ probe.
6. `status <selector>`; lỗi → `logs <selector> --lines 150`.

**Logs**
- `logs <selector> --lines N [--grep REGEX] [--file a,b]`
- `logs <selector> --journal N` (logback console nằm journald)
- `logs <selector> --follow` (stream, Ctrl+C), `--fetch <dir>` (tải về local)

**Log levels**
- `log-levels <selector> --show` (mặc định).
- `log-levels <selector> --preset dev|staging|prod` hoặc `--set APP_LOG_LEVEL=INFO`.
- Node `logging.runtimeConfigurable: false` (vd logback cũ) → tool từ chối ghi; đừng cố lách.
- Không bật SQL/bind/HTTP wire/trace ở prod (phình log, lộ secret/payload).

**Thêm/sửa node/cluster**
1. Đọc `.agents/skills/node-config/SKILL.md` (dữ liệu thật ghi vào `config/clusters/` +
   `config/nodes/` — cả hai gitignored; template synthetic ở `config/examples/`).
2. Tạo `config/clusters/<cluster>.json` (`genesistech.cluster/v1`) và/hoặc
   `config/nodes/<cluster>/<node>.json` (`genesistech.node/v2`); `id` trùng tên file.
   (Nhanh: `cp config/examples/clusters/example-cluster.json config/clusters/` và
   `cp -r config/examples/nodes/example-cluster config/nodes/`.)
3. Secret: thêm `GENESISTECH_<NODE_ID_UPPER>_SSH_PASSWORD` vào `config/.env` (hoặc env process)
   — **không** ghi password vào node config; node config tham chiếu `passwordEnv`.
4. `npm run genesistech -- validate --json` → `ok: true`; sửa lỗi nếu có.
5. `node-info <cluster>/<node>` → kiểm tra `secrets.authResolved` / `sudoResolved`.
6. `deploy <selector> --dry-run` trước khi deploy thật.

## 4. MCP tools (11)

`list_clusters`, `list_nodes`, `get_node`, `validate_config`, `verify_node`, `node_status`,
`service_control`, `deploy_node`, `get_logs`, `get_log_levels`, `set_log_levels`.

Tham số snake_case theo `tools/list`; `deploy_node` có `dry_run` (mặc định `false` — luôn cân
nhắc `dry_run: true` trước), `allow_write` cho node ro. Kết quả tool nằm trong
`content[0].text` (JSON string); lỗi nghiệp vụ có `isError: true`.

## 5. Khi config lỗi / thiếu secret

- `validate` trả `errors: [{ file, message }]` — sửa đúng file/field được chỉ.
- `secrets.authResolved: false`: biến env trong `passwordEnv` chưa có giá trị; báo user đặt
  trong `config/.env` (không tự bịa secret).
- `node không tồn tại`: `list --json` xem selector; nếu trùng id giữa cluster dùng
  `<cluster>/<node>` hoặc `--cluster`.
- Không có quyền ghi: dừng và hỏi user trước khi thêm `--allow-write`.
