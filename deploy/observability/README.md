# Observability deployments

This directory holds the production observability infrastructure:

1. **VLG Stack (`deploy/observability/vlg/`)** — primary metrics, logs, and dashboards running on **Server 5** under `/srv/maimai-vlg`:
   - VictoriaMetrics (`127.0.0.1:8428`, 2y retention) scraping both backend replicas via Docker DNS (`backend:9050/api/v1/internal/metrics`)
   - VictoriaLogs (`127.0.0.1:9428`, 30d retention) receiving filtered JSONLine batches at `http://victorialogs:9428/insert/jsonline`
   - Grafana (`127.0.0.1:3000`, proxied at `https://maiscorehub.bakapiano.com/grafana/`) with Git-provisioned datasources, 3 dashboards, and 8 alert rules
   - `node_exporter` (`127.0.0.1:9100` + `172.17.0.1:9100`)
   - See [vlg/README.md](./vlg/README.md) for deployment details.

2. **Artifact Service (`deploy/observability/docker-compose.yml`)** — optional raw-response artifact storage (`3901`) and Server 5 host rsyslog/logrotate guards (`host/`). Legacy ClickHouse has been decommissioned.

Deploy VLG via GitHub Actions (`deploy-observability.yml`) or directly on Server 5:

```bash
cd /srv/maimai-vlg
cp .env.example .env
chmod 600 .env
# edit secrets
docker compose up -d
```

Production backend environment:

```text
OBSERVABILITY_VLG_ENABLED=true
OBSERVABILITY_ENV=prod
VLG_LOGS_URL=http://victorialogs:9428/insert/jsonline
METRICS_SCRAPE_TOKEN=<METRICS_SCRAPE_TOKEN>
```
