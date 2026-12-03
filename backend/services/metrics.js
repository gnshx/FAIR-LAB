const crypto = require('crypto');
const client = require('@prometheus-io/client');

const registry = new client.Registry();
client.collectDefaultMetrics({ register: registry, prefix: 'fairlab_' });

const requests = new client.Counter({
  name: 'fairlab_http_requests_total',
  help: 'Completed HTTP requests',
  labelNames: ['method', 'route', 'status'],
  registers: [registry]
});
const latency = new client.Histogram({
  name: 'fairlab_http_request_duration_seconds',
  help: 'Completed HTTP request duration in seconds',
  labelNames: ['method', 'route', 'status'],
  buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2, 5],
  registers: [registry]
});

function observeRequests(req, res, next) {
  if (req.path === '/internal/metrics') return next();
  const start = process.hrtime.bigint();
  res.on('finish', () => {
    // Route templates avoid workstation IDs, tokens and arbitrary URL cardinality.
    const route = req.route ? `${req.baseUrl || ''}${req.route.path}` : '<unmatched>';
    const labels = { method: req.method, route, status: String(res.statusCode) };
    requests.inc(labels);
    latency.observe(labels, Number(process.hrtime.bigint() - start) / 1e9);
  });
  next();
}

async function serveMetrics(req, res) {
  const secret = process.env.FAIRLAB_METRICS_TOKEN;
  if (!secret || secret.length < 32) return res.sendStatus(404);
  const supplied = req.headers.authorization?.startsWith('Bearer ')
    ? req.headers.authorization.slice(7) : '';
  const a = Buffer.from(secret);
  const b = Buffer.from(supplied);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return res.sendStatus(401);
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Type', registry.contentType);
  res.end(await registry.metrics());
}

module.exports = { observeRequests, serveMetrics };
