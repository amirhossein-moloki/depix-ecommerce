# Phase 6.7 — CPU Resource Rebalancing Report

**Date:** 2026-12-03  
**Total Stack Budget:** `2.00 CPU` / `4,096 MB RAM` (memory limits unchanged)

---

## 1. Candidate CPU Allocations Tested (`200, 250, 300` VUs × 2)

| Candidate (`blog` CPU) | `nginx` | `medusa` | `postgres` | `redis` | `celery-worker` | `celery-beat` | Total CPU |
|---:|---:|---:|---:|---:|---:|---:|---:|
| **0.50 (Baseline)** | 0.100 | 0.700 | 0.350 | 0.100 | 0.150 | 0.100 | 2.000 |
| **0.75 (Selected)** | 0.083 | 0.583 | 0.292 | 0.083 | 0.125 | 0.083 | 2.000 |
| **0.85** | 0.077 | 0.537 | 0.268 | 0.077 | 0.115 | 0.077 | 2.000 |
| **0.90** | 0.073 | 0.513 | 0.257 | 0.073 | 0.110 | 0.073 | 2.000 |

---

## 2. Benchmark Comparison at 200 / 250 / 300 VUs

| `blog` CPU | 200 VUs (RPS / P95 / P99) | 250 VUs (RPS / P95 / P99) | 300 VUs (RPS / P95 / P99) | Err % (Max) |
|---:|---|---|---|---:|
| **0.50** | 1,189–1,360 / 348–350 ms / 673–1,460 ms | 1,382–1,422 / 449–556 ms / 1,105–1,795 ms | 1,129–1,312 / 544–549 ms / 1,377–2,893 ms | 0.003% |
| **0.75** | **1,132–1,173 / 351–360 ms / 648 ms** | **1,171–1,212 / 449–451 ms / 698–797 ms** | **1,204–1,254 / 547–550 ms / 850–934 ms** | **0.003%** |
| **0.85** | 1,059–1,102 / 393–448 ms / 597–649 ms | 1,110–1,117 / 452–455 ms / 652–749 ms | 1,147–1,227 / 549–551 ms / 848–851 ms | 0.005% |
| **0.90** | 1,063–1,087 / 396 ms / 641–648 ms | 1,079–1,109 / 499–535 ms / 751–847 ms | 1,116–1,159 / 559–648 ms / 948–950 ms | 0.009% |

---

## 3. Decision

**Selected Allocation:** **`blog_cpu = 0.75`**  
- Eliminated the `2,893 ms` P99 tail spike observed at `0.50 CPU` (cutting 300-VU P99 down to **`850–934 ms`**) while preserving enough CPU for `nginx` (`0.083`), `medusa` (`0.583`), `postgres` (`0.292`), and `redis` (`0.083`).
- Higher `blog` shares (`0.85`, `0.90`) starved `nginx` slightly, reducing overall RPS and increasing P95.
