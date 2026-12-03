# Extended Capacity Stress Test Report — `depix-ecommerce`

**Generated:** 2026-12-03T11:32:50.758602+00:00  
**Load Progression:** `200 → 300 → 400 → 500 → 600 → 800 → 1000+` VUs (5s ramp + 30s hold per stage)  
**Stability Criteria:** Error rate `< 1.0%`, P95 latency `< 2000 ms`, 0 container restarts, 0 OOM kills, safe host resources

---

## 1. Executive Summary & Capacity Limits

| Configuration | Max Tested VUs | Max Stable VUs | Max Sustainable RPS | First Degradation / Violation Stage | Reproducibility Check |
|---|---:|---:|---:|---|---|
| **8 GB RAM / 4 CPU** | 200 | **0** | **0.0** | 200 VUs (p95=2364.7ms >= 2000ms) | 200 VUs: Stable=False (P95=2970.09ms, Err=0.387%) |
| **12 GB RAM / 6 CPU** | 300 | **200** | **316.67** | 300 VUs (p95=2220.5ms >= 2000ms) | 200 VUs: Stable=True (P95=1486.26ms, Err=0.258%); 300 VUs: Stable=False (P95=2290.49ms, Err=0.178%) |

---

## 2. Stage-by-Stage Metrics

### 8 GB RAM / 4 CPU

| Stage | Target VUs | Actual VUs | Reqs | RPS | Avg (ms) | P95 (ms) | P99 (ms) | Err % | Total CPU % | Peak RAM (MB) | PG Conns (Max/Act) | PG Query (ms) | Redis Ops/s | Host CPU % | Stable |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|---:|---:|---:|---|
| `stage_200vus` | 200 | 200 | 8476 | 235.71 | 727.65 | 2364.7 | 4818.09 | 0.33% | 125.36% | 1420.9 | 18 / 5 | 52.1 | 434.6 | 20.35% | NO |
| `stage_200vus_repeat` | 200 | 200 | 6984 | 191.19 | 899.75 | 2970.09 | 4115.12 | 0.387% | 114.12% | 1198.3 | 16 / 5 | 49.09 | 354.5 | 20.01% | NO |

### 12 GB RAM / 6 CPU

| Stage | Target VUs | Actual VUs | Reqs | RPS | Avg (ms) | P95 (ms) | P99 (ms) | Err % | Total CPU % | Peak RAM (MB) | PG Conns (Max/Act) | PG Query (ms) | Redis Ops/s | Host CPU % | Stable |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|---:|---:|---:|---|
| `stage_200vus` | 200 | 200 | 11436 | 316.67 | 525.65 | 1901.02 | 3527.59 | 0.227% | 181.54% | 1536.5 | 18 / 3 | 53.68 | 539.4 | 27.45% | YES |
| `stage_300vus` | 300 | 300 | 12588 | 346.53 | 737.12 | 2220.54 | 2803.66 | 0.246% | 172.98% | 1207.6 | 16 / 7 | 44.73 | 486.7 | 20.73% | NO |
| `stage_200vus_repeat` | 200 | 200 | 10091 | 281.86 | 600.19 | 1486.26 | 1719.54 | 0.258% | 159.35% | 1190.0 | 15 / 2 | 52.3 | 367.8 | 26.95% | YES |
| `stage_300vus_repeat` | 300 | 300 | 10110 | 276.32 | 933.92 | 2290.49 | 2856.94 | 0.178% | 175.81% | 1232.2 | 16 / 6 | 50.49 | 372.8 | 29.32% | NO |

---

## 3. Failed Request Analysis

| Configuration | Stage | Failed / Total | Timeout / Conn Err | 4xx | 5xx |
|---|---|---:|---:|---:|---:|
| 8 GB RAM / 4 CPU | `stage_200vus` | 28 / 8476 | 0 | 0 | 28 |
| 8 GB RAM / 4 CPU | `stage_200vus_repeat` | 27 / 6984 | 0 | 0 | 27 |
| 12 GB RAM / 6 CPU | `stage_200vus` | 26 / 11436 | 0 | 0 | 26 |
| 12 GB RAM / 6 CPU | `stage_300vus` | 31 / 12588 | 0 | 0 | 31 |
| 12 GB RAM / 6 CPU | `stage_200vus_repeat` | 26 / 10091 | 0 | 0 | 26 |
| 12 GB RAM / 6 CPU | `stage_300vus_repeat` | 18 / 10110 | 0 | 0 | 18 |

---

## 4. Performance Graphs

![RPS vs VUs](charts/rps_vs_vus.png)

![Latency vs VUs](charts/latency_vs_vus.png)

![Error Rate vs VUs](charts/error_rate_vs_vus.png)

![Resource Saturation](charts/resource_saturation.png)
