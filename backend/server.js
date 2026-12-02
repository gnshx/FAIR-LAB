const express = require('express');
const http = require('http');
const { WebSocketServer } = require('ws');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const config = require('./config');
const { getDb } = require('./db/database');
const { seedDatabase, getTodayDateString } = require('./db/seed');
const {
  getLabAvailability,
  getWorkstationAvailability,
  getStateVersion
} = require('./services/availabilityService');
const {
  submitHybridBookingRequest,
  cancelBookingRequest,
  autoProcessQueues,
  publishPendingOutboxEvents,
  getLatestOutboxRowId,
  tailOutboxEventsSince
} = require('./services/bookingService');
const { validateBody, z } = require('./middleware/validation');
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
const { requireUser, createRateLimiter } = require('./middleware/auth');

// Route imports
const authRoutes = require('./routes/auth');
const labRoutes = require('./routes/labs');
const bookingRoutes = require('./routes/bookings');
const accessRoutes = require('./routes/access');
const fairnessRoutes = require('./routes/fairness');
const adminRoutes = require('./routes/admin');
const endpointRoutes = require('./routes/endpoints');
const remoteDiagnosticsRoutes = require('./routes/remoteDiagnostics');
const accessGrantRoutes = require('./routes/accessGrants');
const incidentRoutes = require('./routes/incidents');

const app = express();
const server = http.createServer(app);

// Only trust X-Forwarded-For when explicitly deployed behind a known reverse proxy
// (e.g. TRUST_PROXY=1 or "loopback"); otherwise clients could spoof their IP to dodge rate limits.
if (process.env.TRUST_PROXY) {
  const tp = process.env.TRUST_PROXY;
  app.set('trust proxy', /^\d+$/.test(tp) ? Number(tp) : tp);
}
app.disable('x-powered-by');

if (config.isDevAuthEnabled()) {
  console.warn('[FairLab] WARNING: NODE_ENV=' + process.env.NODE_ENV + ' enables x-user-id impersonation and demo logins. Never expose this instance to a network.');
}

const allowedOrigins = process.env.CORS_ORIGIN
  ? process.env.CORS_ORIGIN.split(',').map(o => o.trim()).filter(Boolean)
  : null;

app.use(cors({
  origin: (origin, callback) => {
    if (!origin) return callback(null, true);
    if (allowedOrigins) {
      return callback(null, allowedOrigins.includes(origin));
    }
    // Without an explicit allowlist, reflect arbitrary origins only for local dev/test
    return callback(null, config.isDevAuthEnabled());
  },
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'x-user-id', 'idempotency-key']
}));

// Baseline browser hardening headers for API responses and the static SPA
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'same-origin');
  // The SPA loads only its own bundle plus Google Fonts; React style props need inline styles.
  res.setHeader('Content-Security-Policy', [
    "default-src 'self'", "script-src 'self'", "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' https://fonts.gstatic.com data:", "img-src 'self' data: blob:", "connect-src 'self' ws: wss:",
    "object-src 'none'", "base-uri 'self'", "form-action 'self'", "frame-ancestors 'none'"
  ].join('; '));
  next();
});

// Cap JSON body size to prevent DoS / oversized payload crashes
app.use(express.json({ limit: '64kb' }));

// Clean 400 response for malformed JSON syntax instead of crashing to 500
app.use((err, req, res, next) => {
  if (err && (err.type === 'entity.parse.failed' || err instanceof SyntaxError)) {
    return res.status(400).json({ error: 'Malformed JSON request body' });
  }
  if (err && err.type === 'entity.too.large') {
    return res.status(413).json({ error: 'Request payload exceeds 64KB limit' });
  }
  next(err);
});

// Maintenance mode (FAIRLAB_MAINTENANCE=1): used during the SQLite -> PostgreSQL
// cutover. Reads keep working; every write is refused with 503 except logins and
// requests from explicitly allow-listed accounts (smoke-test users); the seed and
// the writing background workers (outbox publisher, autonomous allocation) stop.
const MAINTENANCE = process.env.FAIRLAB_MAINTENANCE === '1';
const MAINTENANCE_ALLOW = new Set(String(process.env.FAIRLAB_MAINTENANCE_ALLOW_USERS || '').split(',').map(s => s.trim()).filter(Boolean));
const MAINTENANCE_OPEN_PATHS = /^\/api(\/v1)?\/auth\/(login|logout)$/;
if (MAINTENANCE) {
  console.warn(`[FairLab] MAINTENANCE MODE: writes blocked${MAINTENANCE_ALLOW.size ? ` (allow-listed: ${[...MAINTENANCE_ALLOW].join(', ')})` : ''}; seed and writing workers disabled.`);
  app.use((req, res, next) => {
    const isApi = req.path.startsWith('/api');
    const writes = !['GET', 'HEAD', 'OPTIONS'].includes(req.method) || /\/access\/sample-pass$/.test(req.path);
    if (!isApi || !writes || MAINTENANCE_OPEN_PATHS.test(req.path)) return next();
    const { resolveAuthenticatedUser } = require('./middleware/auth');
    const user = resolveAuthenticatedUser(req, null);
    if (user && MAINTENANCE_ALLOW.has(user.user_id)) return next();
    res.setHeader('Retry-After', '300');
    return res.status(503).json({ error: 'FairLab is temporarily in maintenance mode. Please try again shortly.', maintenance: true });
  });
}

// Initialize Database & Seed
const db = getDb();
if (!MAINTENANCE) seedDatabase();

// WebSocket Setup with monotonic state version to prevent stale UI updates
// Clients never need to send data; cap inbound frames (ws default is 100 MiB) and connections.
const MAX_WS_CLIENTS = Number(process.env.MAX_WS_CLIENTS) || 1000;
const wss = new WebSocketServer({ server, maxPayload: 4 * 1024 });
const clients = new Set();

wss.on('connection', (ws) => {
  if (clients.size >= MAX_WS_CLIENTS) {
    ws.close(1013, 'Server busy');
    return;
  }
  clients.add(ws);
  ws.on('error', () => clients.delete(ws));
  ws.send(JSON.stringify({
    type: 'CONNECTED',
    version: getStateVersion(),
    message: 'FairLab Real-Time Allocation Socket Active'
  }));

  ws.on('close', () => {
    clients.delete(ws);
  });
});

const recentlyEmittedEventIds = new Set();

// The socket is unauthenticated and used only as a "refresh now" signal, so never
// push student identity or fairness-score details through it.
const BROADCAST_PRIVATE_KEYS = new Set([
  'studentName', 'student_name', 'rollNo', 'roll_no', 'userId', 'user_id', 'name', 'email',
  'scoreBefore', 'scoreAfter', 'deduction', 'totalCompletedBookings', 'totalHoursUsed',
  'highDemandCount', 'highDemandHours', 'signedToken', 'signed_token', 'token', 'passId',
  'qrToken', 'qr_token', 'password_hash', 'passwordHash', 'secret', 'authToken', 'jwt',
  'student', 'pass', 'entryId'
]);
function scrubBroadcastPayload(payload, depth = 0) {
  if (depth > 6 || !payload || typeof payload !== 'object') return payload;
  if (Array.isArray(payload)) return payload.map(item => scrubBroadcastPayload(item, depth + 1));
  const out = {};
  for (const [k, v] of Object.entries(payload)) {
    if (!BROADCAST_PRIVATE_KEYS.has(k)) {
      out[k] = scrubBroadcastPayload(v, depth + 1);
    }
  }
  return out;
}

function broadcast(type, payload, meta = {}) {
  payload = scrubBroadcastPayload(payload);
  const eventId = meta.eventId || (payload && payload.eventId) || null;
  if (eventId) {
    if (recentlyEmittedEventIds.has(eventId)) return; // Avoid re-emitting on originating replica during cross-replica tail
    recentlyEmittedEventIds.add(eventId);
    if (recentlyEmittedEventIds.size > 500) {
      const oldest = recentlyEmittedEventIds.values().next().value;
      recentlyEmittedEventIds.delete(oldest);
    }
  }
  const data = JSON.stringify({
    eventId,
    type,
    payload,
    version: getStateVersion(),
    timestamp: new Date().toISOString()
  });
  for (const client of clients) {
    if (client.readyState === 1) {
      client.send(data);
    }
  }
}

app.set('wssBroadcast', broadcast);

// Health check (identifies upstream backend replica behind Load Balancer)
const INSTANCE_ID = process.env.INSTANCE_ID || `fairlab-api-${config.PORT}`;
app.use((req, res, next) => {
  res.setHeader('X-FairLab-Instance', INSTANCE_ID);
  next();
});

app.get('/health', (req, res) => {
  res.json({
    status: 'ok',
    instance: INSTANCE_ID,
    database: db && db.dialect === 'postgres' ? 'postgresql' : 'sqlite',
    maintenance: MAINTENANCE,
    demoMode: config.isDemoMode(),
    port: Number(config.PORT),
    lab: 'IIT Bhilai L-106',
    system: 'FairLab Workstation Booking & Fairness System',
    workstations: 84,
    version: getStateVersion(),
    clientsConnected: clients.size,
    time: new Date().toISOString()
  });
});

// Per-user rate limiter for booking request submission (45 requests / 60s per user)
const bookingRateLimiter = createRateLimiter({ windowMs: 60000, maxRequests: 45 });

const hybridRequestSchema = z.object({
  labId: z.string().optional(),
  slotId: z.string().optional().nullable(),
  bookingDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'bookingDate must be YYYY-MM-DD').optional(),
  startTime: z.string().regex(HHMM, 'Time must be HH:MM').optional().nullable(),
  endTime: z.string().regex(HHMM, 'Time must be HH:MM').optional().nullable(),
  preferredMachineId: z.string().optional().nullable(),
  preferredWorkstations: z.array(z.string()).max(3, 'At most 3 preferred workstations allowed').optional().nullable(),
  computePurpose: z.string().min(3, 'Purpose must be at least 3 characters').max(300).default('Academic Lab Work'),
  researchField: z.string().min(2).max(100).default('Computer Science'),
  allocationMode: z.enum(['AUTO', 'SCHEDULED']).default('AUTO'),
  idempotencyKey: z.string().max(128).optional().nullable()
});

// Unified API Router mounted at both /api and /api/v1 (HLD Section 9)
const apiRouter = express.Router();

apiRouter.get('/health', (req, res) => {
  res.json({
    status: 'ok',
    instance: INSTANCE_ID,
    port: Number(config.PORT),
    lab: 'IIT Bhilai L-106',
    system: 'FairLab Workstation Booking & Fairness System',
    workstations: 84,
    version: getStateVersion(),
    clientsConnected: clients.size,
    time: new Date().toISOString()
  });
});

apiRouter.use('/auth', authRoutes);
apiRouter.use('/labs', labRoutes);
apiRouter.use('/bookings', bookingRoutes);
apiRouter.use('/access', accessRoutes);
apiRouter.use('/fairness', fairnessRoutes);
apiRouter.use('/admin', adminRoutes);
apiRouter.use('/endpoints', endpointRoutes);
apiRouter.use('/access-grants', accessGrantRoutes);
apiRouter.use('/incidents', incidentRoutes);

// Notifications endpoints (HLD Section 8 & 9)
apiRouter.get('/notifications', requireUser, (req, res) => {
  try {
    const items = db.prepare(`
      SELECT * FROM notifications WHERE user_id = ? ORDER BY created_at DESC LIMIT 30
    `).all(req.user.user_id);
    res.json(items);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

apiRouter.post('/notifications/mark-read', requireUser, (req, res) => {
  try {
    const { notificationId } = req.body || {};
    if (notificationId) {
      db.prepare(`UPDATE notifications SET is_read = 1 WHERE notification_id = ? AND user_id = ?`).run(
        String(notificationId),
        req.user.user_id
      );
    } else {
      db.prepare(`UPDATE notifications SET is_read = 1 WHERE user_id = ?`).run(req.user.user_id);
    }
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Top-level Custom Interval Availability API: GET /api/availability?labId=L106&date=&start=&end=
apiRouter.get('/availability', (req, res) => {
  try {
    const rawLab = String(req.query.labId || 'L106').toUpperCase();
    const labId = (rawLab === 'L106' || rawLab === 'L-106' || rawLab === 'LAB-L106') ? 'lab-l106' : req.query.labId;
    const availability = getLabAvailability(
      labId,
      req.query.date || null,
      req.query.slotId || null,
      req.query.start || null,
      req.query.end || null
    );
    res.json(availability);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Single workstation detail & interval availability (accepts L106-PC-05 OR A-R1-PC05)
apiRouter.get('/workstations/:id', (req, res) => {
  try {
    const date = req.query.date || getTodayDateString();
    const detail = getWorkstationAvailability(req.params.id, date);
    if (!detail) return res.status(404).json({ error: `Workstation ${req.params.id} not found` });
    res.json(detail);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

apiRouter.get('/workstations/:id/availability', (req, res) => {
  try {
    const date = req.query.date || getTodayDateString();
    const detail = getWorkstationAvailability(req.params.id, date);
    if (!detail) return res.status(404).json({ error: `Workstation ${req.params.id} not found` });
    res.json(detail);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Hybrid Booking Request API with strict auth, Zod validation & rate limiting
apiRouter.post('/booking-requests', requireUser, bookingRateLimiter, validateBody(hybridRequestSchema), async (req, res) => {
  const perms = Array.isArray(req.user.permissions) ? req.user.permissions : [];
  if (req.user.email === 'accessdesk.l106@iitbhilai.ac.in' || (perms.includes('ACCESS_OPERATOR') && !perms.includes('POLICY_ADMIN'))) {
    return res.status(403).json({ error: 'Gate operators are authorized exclusively for QR pass verification and cannot submit workstation reservations.' });
  }
  const userId = req.user.user_id;
  const idempKey = req.body.idempotencyKey || req.headers['idempotency-key'] || null;
  try {
    const result = await submitHybridBookingRequest({
      userId,
      slotId: req.body.slotId || null,
      bookingDate: req.body.bookingDate || null,
      startTime: req.body.startTime || null,
      endTime: req.body.endTime || null,
      preferredMachineId: req.body.preferredMachineId || null,
      preferredWorkstations: req.body.preferredWorkstations || null,
      computePurpose: req.body.computePurpose,
      researchField: req.body.researchField,
      allocationMode: req.body.allocationMode || 'AUTO',
      idempotencyKey: idempKey
    });

    if (result.status === 'CONFIRMED') {
      publishPendingOutboxEvents(broadcast);
      broadcast('SLOT_UPDATED', { requestId: result.requestId });
    } else {
      broadcast('booking.requested', {
        requestId: result.requestId,
        startTime: result.startTime,
        endTime: result.endTime
      });
      broadcast('QUEUE_CHANGED', { requestId: result.requestId });
    }

    res.status(201).json(result);
  } catch (err) {
    res.status(err.statusCode || 400).json({ error: err.message });
  }
});

apiRouter.delete('/booking-requests/:id', requireUser, (req, res) => {
  try {
    const result = cancelBookingRequest(req.params.id, req.user.user_id);
    broadcast('booking.cancelled', { requestId: req.params.id });
    broadcast('QUEUE_CHANGED', { requestId: req.params.id });
    res.json(result);
  } catch (err) {
    res.status(err.statusCode || 400).json({ error: err.message });
  }
});

// Mount under both /api and /api/v1
app.use('/api/v1', apiRouter);
app.use('/api', apiRouter);
app.use('/api/v2/endpoints', endpointRoutes);
app.use('/api/v2/remote-diagnostics', remoteDiagnosticsRoutes);
app.use('/api/v2/access', accessGrantRoutes);
app.use('/api/v2/incidents', incidentRoutes);

// Serve Frontend Static build
const frontendDist = path.join(__dirname, '../frontend/dist');
if (fs.existsSync(frontendDist)) {
  app.use(express.static(frontendDist));
  app.use((req, res, next) => {
    if (req.method === 'GET' && !req.path.startsWith('/api') && !req.path.startsWith('/health')) {
      return res.sendFile(path.join(frontendDist, 'index.html'));
    }
    next();
  });
}

// Error handling middleware
app.use((err, req, res, next) => {
  console.error('[FairLab Error]', err.stack);
  const status = err.statusCode || err.status || 500;
  // Don't leak internal error text (SQL, stack-derived messages) for server faults outside dev.
  const expose = status < 500 || config.isDevAuthEnabled();
  res.status(status).json({
    error: status < 500 ? (err.message || 'Bad Request') : 'Internal Server Error',
    message: expose ? err.message : undefined
  });
});

const PORT = config.PORT;
server.listen(PORT, config.HOST, () => {
  console.log(`====================================================`);
  console.log(`FairLab API running on http://${config.HOST}:${PORT}`);
  console.log(`WebSocket server active for real-time seat map & queue`);
  console.log(`IIT Bhilai · Computer Lab L-106 (84 Workstations: Block A 6x10 + Block B 4x6)`);
  if (fs.existsSync(frontendDist)) {
    console.log(`Serving Frontend at http://${config.HOST}:${PORT}/`);
  }
  console.log(`====================================================`);
  // Immediate startup recovery sweep for any PENDING outbox events committed prior to a crash/restart
  if (!MAINTENANCE) try {
    const recovered = publishPendingOutboxEvents(broadcast);
    if (recovered > 0) {
      console.log(`[Outbox] Recovered and published ${recovered} pending event(s) on startup.`);
    }
  } catch {
    // non-fatal startup sweep
  }
});

// Transactional Outbox Publisher sweep (republishes any PENDING events after crash/commit)
const outboxInterval = setInterval(() => {
  if (MAINTENANCE) return; // publisher writes (claims rows); paused during maintenance
  try {
    publishPendingOutboxEvents(broadcast);
  } catch {
    // non-fatal background sweep
  }
}, 5000);

// Autonomous Fairness Allocation Engine daemon: automatically processes queued contested requests every 5 seconds
const autoAllocationInterval = setInterval(async () => {
  if (MAINTENANCE) return; // no autonomous allocations while data is being moved
  try {
    await autoProcessQueues({ broadcast });
  } catch {
    // non-fatal background sweep
  }
}, 5000);

// Cross-Replica Event Tailer: propagates newly committed outbox events across replicas every 1s
let outboxTailCursor = getLatestOutboxRowId();
let lastTailWarnAt = 0;
const crossReplicaTailInterval = setInterval(() => {
  try {
    outboxTailCursor = tailOutboxEventsSince(outboxTailCursor, broadcast);
  } catch (err) {
    // Non-fatal, but never silent: a broken tailer means other replicas' clients go stale.
    if (Date.now() - lastTailWarnAt > 60000) {
      lastTailWarnAt = Date.now();
      console.warn('[OutboxTailer] cross-replica tail failed:', err.message);
    }
  }
}, 1000);

function shutdown() {
  console.log('\n[FairLab] Shutting down gracefully...');
  clearInterval(outboxInterval);
  clearInterval(autoAllocationInterval);
  clearInterval(crossReplicaTailInterval);
  server.close(() => {
    try {
      if (db) db.close();
      console.log('[FairLab] SQLite database connection closed.');
    } catch (e) {
      // ignore
    }
    process.exit(0);
  });
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
