import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createMetricsRegistry, normalizeRoute } from '../src/metrics.js';

test('normalizes numeric path segments to keep Prometheus label cardinality bounded', () => {
  assert.equal(normalizeRoute({ path: '/api/notes/42' }), '/api/notes/:id');
  assert.equal(normalizeRoute({ path: '/api/items/123' }), '/api/items/:id');
  assert.equal(normalizeRoute({ baseUrl: '/api', route: { path: '/notes/:id' }, path: '/api/notes/42' }), '/api/notes/:id');
});

test('renders valid Prometheus counter, histogram, and process CPU/RAM metrics', () => {
  const registry = createMetricsRegistry();
  registry.observeRequest('GET', '/api/items', 200, 0.015);
  registry.observeRequest('GET', '/api/items', 200, 0.12);

  const output = registry.renderPrometheusMetrics();
  assert.match(output, /# TYPE http_requests_total counter/);
  assert.match(output, /http_requests_total\{method="GET",route="\/api\/items",status_code="200"\} 2/);
  assert.match(output, /# TYPE http_request_duration_seconds histogram/);
  assert.match(output, /http_request_duration_seconds_bucket\{method="GET",route="\/api\/items",status_code="200",le="0\.025"\} 1/);
  assert.match(output, /http_request_duration_seconds_bucket\{method="GET",route="\/api\/items",status_code="200",le="0\.25"\} 2/);
  assert.match(output, /http_request_duration_seconds_bucket\{method="GET",route="\/api\/items",status_code="200",le="\+Inf"\} 2/);
  assert.match(output, /http_request_duration_seconds_count\{method="GET",route="\/api\/items",status_code="200"\} 2/);
  assert.match(output, /process_cpu_seconds_total [0-9.]+/);
  assert.match(output, /process_resident_memory_bytes [0-9]+/);
  assert.match(output, /nodejs_heap_size_used_bytes [0-9]+/);
});
