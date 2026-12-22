# config/examples — templates synthetic (tracked)

Copy sang thư mục private `config/clusters/` và `config/nodes/` (cả hai đều gitignored):

```bash
mkdir -p config/clusters config/nodes
cp config/examples/clusters/example-cluster.json config/clusters/
cp -r config/examples/nodes/example-cluster config/nodes/
npm run genesistech -- validate --json
```

Mọi placeholder trong đây là synthetic (`example-cluster`, `example-node`, `192.0.2.x`, `user`).
Không đưa dữ liệu node thật vào tracked files.
