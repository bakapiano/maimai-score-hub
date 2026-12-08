# VLG Observability Stack (VictoriaMetrics + VictoriaLogs + Grafana + node_exporter)

Lightweight (~900MB capped) observability stack deployed alongside the backend on Server 5 under `/srv/maimai-observability-vlg`. Legacy ClickHouse and Admin observability APIs remain untouched and can run in parallel.

## Components
- **VictoriaMetrics (`127.0.0.1:8428`)**: 2-year metrics retention, `256m` memory cap, scrapes both backend replicas individually via Docker DNS (`backend:9050` on `backend_default`) plus `node-exporter` (`host.docker.internal:9100`) and `victorialogs` (`victorialogs:9428`).
- **VictoriaLogs (`127.0.0.1:9428`)**: 30-day log retention, `300m` memory cap, receives filtered JSONLine batches from backend at `http://victorialogs:9428/insert/jsonline`.
- **Grafana (`127.0.0.1:3000`)**: `300m` memory cap, served via host nginx at `https://maiscorehub.bakapiano.com/grafana/`, with Git-provisioned datasources, 3 dashboards, and 8 Unified Alerting rules (with `03:58-04:06 Asia/Shanghai` mute timing for 101's daily router redial).
- **node_exporter (`:9100`, host network)**: `48m` memory cap, Server 5 CPU / Memory / Swap / Disk / Network metrics.

## Deploy on Server 5
```bash
cd /srv/maimai-observability-vlg
cp .env.example .env
chmod 600 .env
# Fill METRICS_SCRAPE_TOKEN and GRAFANA_ADMIN_PASSWORD
docker compose up -d
```

Verify health:
```bash
curl -fsS http://127.0.0.1:8428/health
curl -fsS http://127.0.0.1:9428/health
curl -fsS http://127.0.0.1:3000/api/health
```
