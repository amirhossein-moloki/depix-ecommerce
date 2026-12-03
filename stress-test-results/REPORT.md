# Automated Docker Stress Test Report — `depix-ecommerce`

**Generated:** 2026-12-03T10:34:18.118979+00:00  
**Workload Tool:** Grafana k6 (155s ramped stages: 25 → 60 → 120 → 200 VUs)  
**Target Stack:** Nginx → Medusa JS (Node 22) + Blog (Django/Gunicorn) + PostgreSQL 16 + Redis 7 + Celery

---

## 1. Hardware and Software Environment

- **OS / Kernel:** `Linux-7.3.4-1-cachyos-x86_64-with-glibc2.44` (`7.3.4-1-cachyos`)
- **Architecture:** `x86_64`
- **CPU:** `11th Gen Intel(R) Core(TM) i5-11400 @ 2.60GHz` (12 logical cores)
- **Total Host RAM:** 15785.9 MB (12126.0 MB available pre-test)
- **Total Host Swap:** 15785.0 MB
- **Docker:** `Docker version 29.9.3, build 5457199aa5`
- **Docker Compose:** `Docker Compose version 5.7.1`

---

## 2. Docker Resource Configurations

Resource limits were applied via isolated Compose override files (`-p depix-stress`) proportionally across all 7 long-running services without modifying the original `docker-compose.yml` or existing data volumes:

| Configuration | Total RAM Limit | Total CPU Limit | Medusa (RAM / CPU) | Blog (RAM / CPU) | Postgres (RAM / CPU) | Redis (RAM / CPU) |
|---|---:|---:|---:|---:|---:|---:|
| Test 1 (4 GB RAM / 2 CPU) | 4096 MB | 2.0 | 1792M / 0.7 | 768M / 0.5 | 768M / 0.35 | 256M / 0.1 |
| Test 2 (6 GB RAM / 2 CPU) | 6144 MB | 2.0 | 2688M / 0.7 | 1152M / 0.5 | 1152M / 0.35 | 384M / 0.1 |
| Test 3 (8 GB RAM / 4 CPU) | 8192 MB | 4.0 | 3584M / 1.4 | 1536M / 1.0 | 1536M / 0.7 | 512M / 0.2 |
| Test 4 (12 GB RAM / 6 CPU) | 12288 MB | 6.0 | 5376M / 2.1 | 2304M / 1.5 | 2304M / 1.05 | 768M / 0.3 |

---

## 3. Comparative Performance Summary

| Metric | Test 1 (4 GB RAM / 2 CPU) | Test 2 (6 GB RAM / 2 CPU) | Test 3 (8 GB RAM / 4 CPU) | Test 4 (12 GB RAM / 6 CPU) |
|---|---:|---:|---:|---:|
| **Status** | completed | completed | completed | completed |
| **Startup & Healthy (s)** | 6.3s | 6.3s | 6.3s | 6.2s |
| **Max Concurrent VUs** | 200 | 200 | 200 | 200 |
| **Max Stable VUs** | 107.0 | 87.0 | 200.0 | 200.0 |
| **Total Requests** | 15331 | 15599 | 32094 | 44973 |
| **Successful Requests** | 15286 | 15546 | 32009 | 44872 |
| **Failed Requests** | 45 | 53 | 85 | 101 |
| **Error Percentage (%)** | 0.294% | 0.34% | 0.265% | 0.225% |
| **Average RPS** | 98.9 | 100.63 | 206.98 | 290.13 |
| **Max Stable Throughput (RPS)** | 142.0 | 152.2 | 291.6 | 400.4 |
| **Avg Response Time (ms)** | 922.99 | 912.61 | 408.35 | 276.68 |
| **P95 Response Time (ms)** | 3944.32 | 3751.05 | 1653.73 | 1194.35 |
| **P99 Response Time (ms)** | 8382.43 | 6755.7 | 2857.87 | 1724.38 |
| **Medusa Avg / P95 (ms)** | 2.3 / 3.18 | 2.55 / 3.6 | 1.8 / 2.67 | 1.82 / 2.97 |
| **Blog Avg / P95 (ms)** | 1316.22 / 4348.23 | 1303.57 / 4642.07 | 582.29 / 1840.46 | 394.0 / 1317.66 |
| **Avg Total CPU (%)** | 67.61% | 66.88% | 127.46% | 181.81% |
| **Peak Total CPU (%)** | 90.16% | 124.57% | 176.51% | 296.02% |
| **Avg Stack RAM (MB)** | 1160.4 | 1166.9 | 1197.3 | 1173.4 |
| **Peak Stack RAM (MB)** | 1231.8 | 1414.4 | 1425.1 | 1504.5 |
| **Post-Cooldown RAM Delta (MB)** | +101.4 | -215.2 | -211.1 | -310.9 |
| **Container Restarts / OOM** | 0 / 0 | 0 / 0 | 0 / 0 | 0 / 0 |

---

## 4. Performance Graphs

### Throughput & Error Rate
![Throughput and Errors](charts/throughput_and_errors.png)

### Response Time Comparison (Avg / P95 / P99)
![Response Times](charts/response_times.png)

### CPU & RAM Utilization
![CPU and RAM Utilization](charts/cpu_ram_utilization.png)

### Ramped Load Time-Series (25 → 60 → 120 → 200 VUs)
![Timeseries Comparison](charts/timeseries_comparison.png)

---

## 5. Per-Service Resource Breakdown & Stability

### Test 1 (4 GB RAM / 2 CPU)
| Service | Avg CPU % | Peak RAM (MB) | Restarts | OOM Killed |
|---|---:|---:|---:|---:|
| `blog` | 46.47% | 278.6 | 0 | False |
| `blog-celery-beat` | 0.05% | 88.4 | 0 | False |
| `blog-celery-worker` | 2.42% | 201.0 | 0 | False |
| `medusa` | 4.69% | 577.1 | 0 | False |
| `nginx` | 1.42% | 10.6 | 0 | False |
| `postgres` | 11.26% | 84.6 | 0 | False |
| `redis` | 1.3% | 15.5 | 0 | False |

### Test 2 (6 GB RAM / 2 CPU)
| Service | Avg CPU % | Peak RAM (MB) | Restarts | OOM Killed |
|---|---:|---:|---:|---:|
| `blog` | 46.68% | 275.5 | 0 | False |
| `blog-celery-beat` | 0.1% | 88.8 | 0 | False |
| `blog-celery-worker` | 2.24% | 191.5 | 0 | False |
| `medusa` | 4.51% | 831.0 | 0 | False |
| `nginx` | 1.45% | 16.3 | 0 | False |
| `postgres` | 10.65% | 84.2 | 0 | False |
| `redis` | 1.24% | 18.0 | 0 | False |

### Test 3 (8 GB RAM / 4 CPU)
| Service | Avg CPU % | Peak RAM (MB) | Restarts | OOM Killed |
|---|---:|---:|---:|---:|
| `blog` | 91.11% | 278.8 | 0 | False |
| `blog-celery-beat` | 0.19% | 88.6 | 0 | False |
| `blog-celery-worker` | 2.72% | 202.1 | 0 | False |
| `medusa` | 7.18% | 839.6 | 0 | False |
| `nginx` | 2.65% | 11.7 | 0 | False |
| `postgres` | 22.17% | 94.1 | 0 | False |
| `redis` | 1.44% | 18.1 | 0 | False |

### Test 4 (12 GB RAM / 6 CPU)
| Service | Avg CPU % | Peak RAM (MB) | Restarts | OOM Killed |
|---|---:|---:|---:|---:|
| `blog` | 129.72% | 269.2 | 0 | False |
| `blog-celery-beat` | 0.06% | 88.2 | 0 | False |
| `blog-celery-worker` | 3.94% | 198.0 | 0 | False |
| `medusa` | 9.27% | 931.9 | 0 | False |
| `nginx` | 3.54% | 12.6 | 0 | False |
| `postgres` | 33.24% | 101.7 | 0 | False |
| `redis` | 2.04% | 10.1 | 0 | False |

---

## 6. Overall Performance Ranking

| Rank | Configuration | Max Stable RPS | Avg RPS | P95 (ms) | Error % |
|---:|---|---:|---:|---:|---:|
| #1 | **Test 4 (12 GB RAM / 6 CPU)** | 400.4 | 290.13 | 1194.35 | 0.225% |
| #2 | **Test 3 (8 GB RAM / 4 CPU)** | 291.6 | 206.98 | 1653.73 | 0.265% |
| #3 | **Test 2 (6 GB RAM / 2 CPU)** | 152.2 | 100.63 | 3751.05 | 0.34% |
| #4 | **Test 1 (4 GB RAM / 2 CPU)** | 142.0 | 98.9 | 3944.32 | 0.294% |

---

## 7. Bottlenecks & Performance Limitations

- **CPU Scaling vs RAM Scaling:** Compare Test 1 (4 GB / 2 CPU) vs Test 2 (6 GB / 2 CPU) to isolate RAM effects under a fixed 2-core ceiling, and Test 2 vs Test 3 (8 GB / 4 CPU) vs Test 4 (12 GB / 6 CPU) to observe CPU scaling.
- **Application Concurrency Limits:** `blog` runs Gunicorn with default `GUNICORN_WORKERS=3, GUNICORN_THREADS=2` (6 concurrent worker threads), while `medusa` runs a single Node.js event loop (`NODE_OPTIONS=--max-old-space-size=2048`). Under high VU counts, CPU saturation in `blog` (Python/Django ORM) and `postgres` is the primary latency driver.
- **Stability & Memory:** Zero container OOMs or restarts indicates healthy memory headroom; positive post-cooldown RAM deltas reflect OS/runtime heap & page-cache retention rather than unbounded leaks unless sustained.
