const HISTOGRAM_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5];

function escapeLabelValue(value) {
  return String(value)
    .replaceAll('\\', '\\\\')
    .replaceAll('\n', '\\n')
    .replaceAll('"', '\\"');
}

function formatLabels(labels) {
  const entries = Object.entries(labels);
  if (!entries.length) return '';
  return `{${entries.map(([key, val]) => `${key}="${escapeLabelValue(val)}"`).join(',')}}`;
}

/**
 * Normalisasi path dinamis (misal /api/items/12 -> /api/items/:id)
 * agar kardinalitas label Prometheus tetap terkendali.
 */
export function normalizeRoute(req) {
  if (req.route?.path) {
    const base = req.baseUrl || '';
    return `${base}${req.route.path}`;
  }
  const path = req.path || '/';
  return path.replace(/\/\d+(?=\/|$)/g, '/:id');
}

export function createMetricsRegistry() {
  const requestCounts = new Map();
  const durationSeries = new Map();

  function observeRequest(method, route, statusCode, durationSeconds) {
    const labelKey = JSON.stringify({
      method,
      route,
      status_code: String(statusCode)
    });

    requestCounts.set(labelKey, (requestCounts.get(labelKey) || 0) + 1);

    let histogram = durationSeries.get(labelKey);
    if (!histogram) {
      histogram = {
        buckets: new Array(HISTOGRAM_BUCKETS.length).fill(0),
        sum: 0,
        count: 0
      };
      durationSeries.set(labelKey, histogram);
    }

    for (let i = 0; i < HISTOGRAM_BUCKETS.length; i++) {
      if (durationSeconds <= HISTOGRAM_BUCKETS[i]) {
        histogram.buckets[i] += 1;
      }
    }
    histogram.sum += durationSeconds;
    histogram.count += 1;
  }

  function middleware(req, res, next) {
    if (req.path === '/metrics') return next();
    const startNs = process.hrtime.bigint();

    res.on('finish', () => {
      const durationSeconds = Number(process.hrtime.bigint() - startNs) / 1e9;
      observeRequest(req.method, normalizeRoute(req), res.statusCode, durationSeconds);
    });
    next();
  }

  function renderPrometheusMetrics() {
    const lines = [];

    lines.push('# HELP http_requests_total Total permintaan HTTP yang diproses oleh backend.');
    lines.push('# TYPE http_requests_total counter');
    for (const [labelKey, count] of requestCounts.entries()) {
      const labels = JSON.parse(labelKey);
      lines.push(`http_requests_total${formatLabels(labels)} ${count}`);
    }

    lines.push('# HELP http_request_duration_seconds Durasi pemrosesan permintaan HTTP dalam detik.');
    lines.push('# TYPE http_request_duration_seconds histogram');
    for (const [labelKey, histogram] of durationSeries.entries()) {
      const labels = JSON.parse(labelKey);
      for (let i = 0; i < HISTOGRAM_BUCKETS.length; i++) {
        lines.push(`http_request_duration_seconds_bucket${formatLabels({ ...labels, le: HISTOGRAM_BUCKETS[i] })} ${histogram.buckets[i]}`);
      }
      lines.push(`http_request_duration_seconds_bucket${formatLabels({ ...labels, le: '+Inf' })} ${histogram.count}`);
      lines.push(`http_request_duration_seconds_sum${formatLabels(labels)} ${histogram.sum.toFixed(6)}`);
      lines.push(`http_request_duration_seconds_count${formatLabels(labels)} ${histogram.count}`);
    }

    const cpu = process.cpuUsage();
    const cpuSeconds = (cpu.user + cpu.system) / 1e6;
    lines.push('# HELP process_cpu_seconds_total Total waktu CPU user dan system dalam detik.');
    lines.push('# TYPE process_cpu_seconds_total counter');
    lines.push(`process_cpu_seconds_total ${cpuSeconds.toFixed(6)}`);

    const memory = process.memoryUsage();
    lines.push('# HELP process_resident_memory_bytes Ukuran Resident Set Size (RAM proses) dalam byte.');
    lines.push('# TYPE process_resident_memory_bytes gauge');
    lines.push(`process_resident_memory_bytes ${memory.rss}`);

    lines.push('# HELP nodejs_heap_size_used_bytes Ukuran heap V8 yang sedang digunakan dalam byte.');
    lines.push('# TYPE nodejs_heap_size_used_bytes gauge');
    lines.push(`nodejs_heap_size_used_bytes ${memory.heapUsed}`);

    lines.push('# HELP process_uptime_seconds Lama proses backend berjalan dalam detik.');
    lines.push('# TYPE process_uptime_seconds gauge');
    lines.push(`process_uptime_seconds ${process.uptime().toFixed(2)}`);

    return `${lines.join('\n')}\n`;
  }

  return {
    middleware,
    observeRequest,
    renderPrometheusMetrics
  };
}
