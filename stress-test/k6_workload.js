import http from 'k6/http';
import { check, sleep } from 'k6';
import { Trend, Counter } from 'k6/metrics';

const TARGET_URL = __ENV.TARGET_URL || 'http://127.0.0.1';
const STAGE_VUS = __ENV.STAGE_VUS ? Number(__ENV.STAGE_VUS) : 0;
const RAMP_DUR = __ENV.RAMP_DUR || '5s';
const HOLD_DUR = __ENV.HOLD_DUR || '30s';

// Custom per-service latency trends
const medusaLatency = new Trend('medusa_req_duration', true);
const blogLatency = new Trend('blog_req_duration', true);
const nginxLatency = new Trend('nginx_req_duration', true);
const failedRequests = new Counter('failed_requests');
const errTimeout = new Counter('err_timeout_or_conn');
const err4xx = new Counter('err_4xx');
const err5xx = new Counter('err_5xx');

export const options = {
  stages: STAGE_VUS > 0
    ? [
        { duration: RAMP_DUR, target: STAGE_VUS },
        { duration: HOLD_DUR, target: STAGE_VUS },
      ]
    : [
        { duration: '15s', target: 25 },
        { duration: '20s', target: 25 },
        { duration: '15s', target: 60 },
        { duration: '20s', target: 60 },
        { duration: '15s', target: 120 },
        { duration: '20s', target: 120 },
        { duration: '15s', target: 200 },
        { duration: '25s', target: 200 },
        { duration: '10s', target: 0 },
      ],
  thresholds: {
    http_req_failed: ['rate<1.0'],
  },
  summaryTrendStats: ['avg', 'min', 'med', 'max', 'p(90)', 'p(95)', 'p(99)'],
};

const ENDPOINTS = [
  { name: 'blog_articles', path: '/blog/api/articles/', service: 'blog', weight: 30 },
  { name: 'medusa_health', path: '/api/medusa/health', service: 'medusa', weight: 20 },
  { name: 'blog_categories', path: '/blog/api/categories/', service: 'blog', weight: 15 },
  { name: 'blog_counts', path: '/blog/api/stats/counts/', service: 'blog', weight: 15 },
  { name: 'blog_cache_health', path: '/blog/health/cache', service: 'blog', weight: 10 },
  { name: 'nginx_health', path: '/health', service: 'nginx', weight: 10 },
];

function pickEndpoint() {
  const r = Math.random() * 100;
  let acc = 0;
  for (const ep of ENDPOINTS) {
    acc += ep.weight;
    if (r <= acc) return ep;
  }
  return ENDPOINTS[0];
}

export default function () {
  const ep = pickEndpoint();
  const res = http.get(`${TARGET_URL}${ep.path}`, {
    tags: { endpoint: ep.name, service: ep.service },
    timeout: '10s',
  });

  const ok = check(res, {
    'status is 200': (r) => r.status === 200,
  });

  if (!ok) {
    failedRequests.add(1, { endpoint: ep.name, status: String(res.status) });
    if (res.status === 0) {
      errTimeout.add(1);
    } else if (res.status >= 400 && res.status < 500) {
      err4xx.add(1);
    } else if (res.status >= 500) {
      err5xx.add(1);
    }
  }

  if (ep.service === 'medusa') {
    medusaLatency.add(res.timings.duration);
  } else if (ep.service === 'blog') {
    blogLatency.add(res.timings.duration);
  } else {
    nginxLatency.add(res.timings.duration);
  }

  sleep(0.05);
}
