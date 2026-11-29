import 'dotenv/config';
import express, { NextFunction, Request, Response } from 'express';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { initDatabase } from './src/server/db.ts';
import { PosService } from './src/server/posService.ts';
import { generateUuidV7 } from './src/domain/uuidv7.ts';

interface AuthUser {
  id: number;
  role_id: number;
  full_name_bn: string;
  full_name_en: string;
  role_code: 'cashier' | 'manager' | 'owner';
  max_discount_percent: string;
}

interface SessionPayload {
  jti: string;
  uid: number;
  did: number;
  role: string;
  exp: number;
}

interface OverridePayload {
  typ: 'override';
  uid: number;
  role: string;
  exp: number;
}

declare global {
  namespace Express {
    interface Request {
      authUser?: AuthUser;
      authSession?: SessionPayload;
      correlationId?: string;
    }
  }
}

const SESSION_COOKIE_NAME = 'bk_session';
const SESSION_TTL_MS = 8 * 60 * 60 * 1000;
const OVERRIDE_TTL_MS = 5 * 60 * 1000;

function resolveSessionSecret(): string {
  const configured = process.env.SESSION_SECRET?.trim();
  if (configured && configured.length >= 32 && !configured.includes('REPLACE_WITH')) {
    return configured;
  }

  // Persist an auto-generated 256-bit secret inside gitignored .data/ when env var is unset
  const secretFile = path.resolve(process.cwd(), '.data', '.session_secret');
  try {
    if (fs.existsSync(secretFile)) {
      const existing = fs.readFileSync(secretFile, 'utf8').trim();
      if (existing.length >= 32) return existing;
    }
    fs.mkdirSync(path.dirname(secretFile), { recursive: true });
    const generated = crypto.randomBytes(32).toString('hex');
    fs.writeFileSync(secretFile, generated, { mode: 0o600 });
    if (process.env.NODE_ENV === 'production') {
      console.warn('[SECURITY_WARN] SESSION_SECRET env var not set; using auto-generated 256-bit secret in .data/.session_secret');
    }
    return generated;
  } catch {
    if (process.env.NODE_ENV === 'production') {
      console.warn('[SECURITY_WARN] SESSION_SECRET env var not set; using ephemeral 256-bit secret');
    }
    return crypto.randomBytes(32).toString('hex');
  }
}

function signToken(payload: object, secret: string): string {
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(encoded).digest('base64url');
  return `${encoded}.${sig}`;
}

function verifyToken<T>(token: string | undefined, secret: string): T | null {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [encoded, sig] = parts;
  const expectedSig = crypto.createHmac('sha256', secret).update(encoded).digest('base64url');
  const a = Buffer.from(sig, 'utf8');
  const b = Buffer.from(expectedSig, 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as T & { exp?: number };
    if (!parsed.exp || parsed.exp <= Date.now()) return null;
    return parsed;
  } catch {
    return null;
  }
}

function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(';')) {
    const eqIdx = part.indexOf('=');
    if (eqIdx === -1) continue;
    const key = part.slice(0, eqIdx).trim();
    const val = part.slice(eqIdx + 1).trim();
    if (key) {
      try {
        out[key] = decodeURIComponent(val);
      } catch {
        out[key] = val;
      }
    }
  }
  return out;
}

function isHttpsRequest(req: Request): boolean {
  if (req.secure) return true;
  const proto = req.headers['x-forwarded-proto'];
  if (typeof proto === 'string' && proto.split(',')[0].trim() === 'https') return true;
  if (typeof req.headers.origin === 'string' && req.headers.origin.startsWith('https://')) return true;
  if (typeof req.headers.referer === 'string' && req.headers.referer.startsWith('https://')) return true;
  return false;
}

function buildSessionCookie(req: Request, value: string, maxAgeSeconds: number): string {
  const attrs = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(value)}`,
    'HttpOnly',
    'Path=/',
    `Max-Age=${maxAgeSeconds}`,
  ];
  if (isHttpsRequest(req)) {
    // AI Studio hosts previews inside an HTTPS iframe; SameSite=None; Secure; Partitioned keeps cookie working reliably
    attrs.push('SameSite=None', 'Secure', 'Partitioned');
  } else {
    attrs.push('SameSite=Lax');
  }
  return attrs.join('; ');
}

function createRateLimiter(options: { windowMs: number; max: number; message: string }) {
  const buckets = new Map<string, { count: number; resetAt: number }>();
  const timer = setInterval(() => {
    const now = Date.now();
    for (const [k, v] of buckets.entries()) {
      if (v.resetAt <= now) buckets.delete(k);
    }
  }, options.windowMs);
  timer.unref();

  return (req: Request, res: Response, next: NextFunction) => {
    const ip = req.ip || req.socket.remoteAddress || 'unknown';
    const now = Date.now();
    const current = buckets.get(ip);
    if (!current || current.resetAt <= now) {
      buckets.set(ip, { count: 1, resetAt: now + options.windowMs });
      return next();
    }
    if (current.count >= options.max) {
      const retrySec = Math.max(1, Math.ceil((current.resetAt - now) / 1000));
      res.setHeader('Retry-After', String(retrySec));
      return res.status(429).json({ ok: false, error: options.message });
    }
    current.count += 1;
    return next();
  };
}

async function startServer() {
  const sessionSecret = resolveSessionSecret();
  const db = initDatabase();
  const posService = new PosService(db);

  const app = express();
  const httpServer = http.createServer(app);
  app.set('trust proxy', 1);
  app.disable('x-powered-by');
  app.use(express.json({ limit: '1mb' }));

  // Correlation ID + Security Headers
  app.use((req, res, next) => {
    req.correlationId = crypto.randomUUID();
    const isProd = process.env.NODE_ENV === 'production';
    const https = isHttpsRequest(req);

    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');

    const scriptSrc = isProd ? `'self' 'unsafe-inline'` : `'self' 'unsafe-inline' 'unsafe-eval'`;
    res.setHeader(
      'Content-Security-Policy',
      [
        "default-src 'self'",
        `script-src ${scriptSrc}`,
        "style-src 'self' 'unsafe-inline'",
        "img-src 'self' data: blob:",
        "font-src 'self' data:",
        "connect-src 'self' ws: wss:",
        "frame-ancestors 'self' https://aistudio.google.com https://*.google.com https://*.run.app",
      ].join('; ')
    );

    if (isProd || https) {
      res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    }
    next();
  });

  // Strict CORS (never wildcard)
  app.use((req, res, next) => {
    const origin = req.headers.origin;
    if (!origin) return next();

    const allowedOrigins = new Set<string>();
    const host = req.headers.host;
    if (host) {
      allowedOrigins.add(`http://${host}`);
      allowedOrigins.add(`https://${host}`);
    }
    if (process.env.APP_URL && !process.env.APP_URL.includes('MY_APP_URL')) {
      allowedOrigins.add(process.env.APP_URL.replace(/\/$/, ''));
    }
    if (process.env.ALLOWED_ORIGIN) {
      for (const o of process.env.ALLOWED_ORIGIN.split(',')) {
        const clean = o.trim().replace(/\/$/, '');
        if (clean) allowedOrigins.add(clean);
      }
    }

    if (!allowedOrigins.has(origin)) {
      if (req.method === 'OPTIONS') {
        return res.status(403).json({ error: 'CORS origin denied' });
      }
      if (req.path.startsWith('/api/')) {
        return res.status(403).json({ error: 'CORS origin denied' });
      }
      return next();
    }

    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    if (req.method === 'OPTIONS') {
      return res.sendStatus(204);
    }
    next();
  });

  // Block sensitive dot-files, database files, or hidden directories
  app.use((req, res, next) => {
    const normalized = req.path.toLowerCase();
    if (
      normalized.startsWith('/.env') ||
      normalized.startsWith('/.git') ||
      normalized.startsWith('/.data') ||
      normalized.startsWith('/data') ||
      normalized.startsWith('/database') ||
      normalized.startsWith('/backups') ||
      normalized.endsWith('.db') ||
      normalized.endsWith('.sqlite')
    ) {
      return res.status(404).end();
    }
    next();
  });

  const authRateLimiter = createRateLimiter({
    windowMs: 60 * 1000,
    max: 5,
    message: 'অতিরিক্ত পিন চেষ্টার কারণে সাময়িকভাবে স্থগিত করা হয়েছে। ১ মিনিট পর চেষ্টা করুন (Too many PIN attempts)',
  });

  const apiRateLimiter = createRateLimiter({
    windowMs: 60 * 1000,
    max: 120,
    message: 'অতিরিক্ত রিকোয়েস্ট পাঠানো হয়েছে। কিছুক্ষণ পর আবার চেষ্টা করুন (Rate limit exceeded)',
  });

  app.use('/api/v1', apiRateLimiter);

  // Attach authenticated user from signed HttpOnly cookie or in-memory Bearer token
  app.use('/api/v1', (req, _res, next) => {
    const cookies = parseCookies(req.headers.cookie);
    const authHeader = req.headers.authorization;
    const bearerToken =
      typeof authHeader === 'string' && authHeader.startsWith('Bearer ')
        ? authHeader.slice(7).trim()
        : undefined;
    const rawToken = cookies[SESSION_COOKIE_NAME] || bearerToken;
    const payload = verifyToken<SessionPayload>(rawToken, sessionSecret);
    if (!payload) return next();

    const revoked = db.prepare('SELECT 1 FROM revoked_tokens WHERE jti = ?').get(payload.jti);
    if (revoked) return next();

    const sessionRow = db.prepare('SELECT 1 FROM auth_sessions WHERE jti = ? AND user_id = ?').get(payload.jti, payload.uid);
    if (!sessionRow) return next();

    const userRow = db
      .prepare(
        `
      SELECT u.id, u.role_id, u.full_name_bn, u.full_name_en, r.code AS role_code, r.max_discount_percent
      FROM users u
      JOIN roles r ON r.id = u.role_id
      WHERE u.id = ? AND u.is_active = 1
    `
      )
      .get(payload.uid) as AuthUser | undefined;

    if (userRow) {
      req.authUser = userRow;
      req.authSession = payload;
    }
    next();
  });

  const requireAuth = (req: Request, res: Response, next: NextFunction) => {
    if (!req.authUser) {
      return res.status(401).json({ ok: false, error: 'অনুগ্রহ করে পিন দিয়ে সাইন-ইন করুন (Authentication required)' });
    }
    next();
  };

  const requireRole = (...allowed: Array<'cashier' | 'manager' | 'owner'>) => {
    return (req: Request, res: Response, next: NextFunction) => {
      if (!req.authUser) {
        return res.status(401).json({ ok: false, error: 'Authentication required' });
      }
      if (!allowed.includes(req.authUser.role_code)) {
        return res.status(403).json({ ok: false, error: 'এই কাজের জন্য ম্যানেজার বা মালিকের অনুমতি প্রয়োজন (Insufficient role permissions)' });
      }
      next();
    };
  };

  function resolveVerifiedOverrideUserId(overrideToken: unknown): number | null {
    if (typeof overrideToken !== 'string') return null;
    const parsed = verifyToken<OverridePayload>(overrideToken, sessionSecret);
    if (!parsed || parsed.typ !== 'override') return null;
    if (!['manager', 'owner'].includes(parsed.role)) return null;
    const active = db
      .prepare(
        `SELECT r.code AS role_code FROM users u JOIN roles r ON r.id = u.role_id WHERE u.id = ? AND u.is_active = 1`
      )
      .get(parsed.uid) as { role_code: string } | undefined;
    if (!active || !['manager', 'owner'].includes(active.role_code)) return null;
    return parsed.uid;
  }

  // Health (minimal public info)
  app.get('/api/v1/health', (_req, res) => {
    res.json({ ok: true });
  });

  // Session inspection & Auth endpoints
  app.get('/api/v1/auth/session', (req, res) => {
    if (!req.authUser || !req.authSession) {
      return res.status(401).json({ authenticated: false });
    }
    res.json({
      authenticated: true,
      user: req.authUser,
      deviceId: req.authSession.did,
    });
  });

  app.post('/api/v1/auth/pin-verify', authRateLimiter, (req, res) => {
    try {
      const body = (req.body ?? {}) as {
        pin?: string;
        minRole?: 'cashier' | 'manager' | 'owner';
        actionLabel?: string;
        deviceId?: number;
        mode?: 'login' | 'override';
      };

      const result = posService.verifyPin({
        pin: String(body.pin ?? ''),
        minRole: body.minRole,
        actionLabel: body.actionLabel,
        deviceId: body.deviceId !== undefined ? Number(body.deviceId) : undefined,
        actorUserId: req.authUser?.id,
      });

      if (!result.ok || !result.user) {
        return res.status(403).json({ ok: false, error: result.error });
      }

      const mode = body.mode ?? (body.minRole === 'manager' || body.minRole === 'owner' ? 'override' : 'login');

      if (mode === 'override') {
        const overrideToken = signToken(
          {
            typ: 'override',
            uid: result.user.id,
            role: result.user.role_code,
            exp: Date.now() + OVERRIDE_TTL_MS,
          } satisfies OverridePayload,
          sessionSecret
        );
        return res.json({ ok: true, user: result.user, overrideToken });
      }

      const deviceId = Number(body.deviceId ?? 2);
      const jti = generateUuidV7();
      const nowIso = new Date().toISOString();
      const expiresAtMs = Date.now() + SESSION_TTL_MS;
      const expiresAtIso = new Date(expiresAtMs).toISOString();

      db.prepare(
        `INSERT INTO auth_sessions (jti, user_id, device_id, role_code, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?)`
      ).run(jti, result.user.id, deviceId, result.user.role_code, expiresAtIso, nowIso);

      const signed = signToken(
        {
          jti,
          uid: result.user.id,
          did: deviceId,
          role: result.user.role_code,
          exp: expiresAtMs,
        } satisfies SessionPayload,
        sessionSecret
      );

      res.setHeader('Set-Cookie', buildSessionCookie(req, signed, Math.floor(SESSION_TTL_MS / 1000)));
      return res.json({ ok: true, user: result.user, sessionToken: signed });
    } catch (err) {
      return res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  app.post('/api/v1/auth/logout', (req, res) => {
    if (req.authSession) {
      const nowIso = new Date().toISOString();
      const expIso = new Date(req.authSession.exp).toISOString();
      db.prepare(`INSERT OR IGNORE INTO revoked_tokens (jti, revoked_at, expires_at) VALUES (?, ?, ?)`).run(
        req.authSession.jti,
        nowIso,
        expIso
      );
      db.prepare(`DELETE FROM auth_sessions WHERE jti = ?`).run(req.authSession.jti);
    }
    res.setHeader('Set-Cookie', buildSessionCookie(req, '', 0));
    res.json({ ok: true });
  });

  // Protected POS & ERP APIs
  app.get('/api/v1/bootstrap', requireAuth, (req, res) => {
    try {
      const deviceId = Number(req.query.deviceId ?? req.authSession?.did ?? 2);
      res.json(posService.getBootstrap(deviceId));
    } catch (err) {
      console.error('[BOOTSTRAP_ERR]', { correlationId: req.correlationId, message: (err as Error).message });
      res.status(500).json({ error: 'Failed to load store data', correlationId: req.correlationId });
    }
  });

  app.post('/api/v1/shifts/open', requireAuth, (req, res) => {
    try {
      const shift = posService.openShift({
        deviceId: Number(req.body?.deviceId ?? req.authSession?.did ?? 2),
        userId: req.authUser!.id,
        openingCash: String(req.body?.openingCash ?? '0'),
        note: req.body?.note ? String(req.body.note) : undefined,
      });
      res.status(201).json(shift);
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  app.post('/api/v1/shifts/cash-movement', requireAuth, (req, res) => {
    try {
      const mv = posService.addCashMovement({
        shiftId: String(req.body?.shiftId ?? ''),
        type: req.body?.type === 'in' ? 'in' : 'out',
        amount: String(req.body?.amount ?? '0'),
        reason: String(req.body?.reason ?? ''),
        userId: req.authUser!.id,
      });
      res.status(201).json(mv);
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  app.post('/api/v1/shifts/close', requireAuth, (req, res) => {
    try {
      const approvedBy = ['manager', 'owner'].includes(req.authUser!.role_code)
        ? req.authUser!.id
        : resolveVerifiedOverrideUserId(req.body?.overrideToken) ?? undefined;

      const report = posService.closeShiftBlind({
        shiftId: String(req.body?.shiftId ?? ''),
        actualCash: String(req.body?.actualCash ?? '0'),
        denominations: (req.body?.denominations ?? {}) as Record<string, number>,
        approvedBy,
        note: req.body?.note ? String(req.body.note) : undefined,
      });
      res.json(report);
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  app.post('/api/v1/customers', requireAuth, (req, res) => {
    try {
      const result = posService.createCustomer({
        name: String(req.body?.name ?? ''),
        mobile: req.body?.mobile ? String(req.body.mobile) : undefined,
        address: req.body?.address ? String(req.body.address) : undefined,
        creditLimit: req.body?.creditLimit ? String(req.body.creditLimit) : undefined,
      });
      res.status(201).json(result);
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  app.post('/api/v1/customers/collect', requireAuth, requireRole('manager', 'owner'), (req, res) => {
    try {
      const result = posService.collectCustomerDue({
        customerId: String(req.body?.customerId ?? ''),
        shiftId: req.body?.shiftId ? String(req.body.shiftId) : undefined,
        methodType: String(req.body?.methodType ?? 'cash'),
        amount: String(req.body?.amount ?? '0'),
        referenceNo: req.body?.referenceNo ? String(req.body.referenceNo) : undefined,
        userId: req.authUser!.id,
      });
      res.status(201).json(result);
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  app.delete('/api/v1/customers/:id', requireAuth, requireRole('manager', 'owner'), (req, res) => {
    try {
      const result = posService.anonymizeCustomer(String(req.params.id), req.authUser!.id);
      res.json(result);
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  app.post('/api/v1/sync/push', requireAuth, (req, res) => {
    try {
      const approverId = ['manager', 'owner'].includes(req.authUser!.role_code)
        ? req.authUser!.id
        : resolveVerifiedOverrideUserId(req.body?.overrideToken);

      const result = posService.processSalePacket({
        saleId: req.body?.saleId,
        invoiceNo: req.body?.invoiceNo,
        deviceId: Number(req.body?.deviceId ?? req.authSession?.did ?? 2),
        warehouseId: req.body?.warehouseId ? Number(req.body.warehouseId) : 1,
        shiftId: req.body?.shiftId,
        customerId: req.body?.customerId ?? null,
        cashierId: req.authUser!.id,
        approvedBy: approverId,
        status: req.body?.status === 'held' ? 'held' : 'completed',
        soldAt: req.body?.soldAt,
        businessDate: req.body?.businessDate,
        billDiscount: req.body?.billDiscount,
        serviceCharge: req.body?.serviceCharge,
        couponCode: req.body?.couponCode,
        note: req.body?.note,
        clientGrandTotal: req.body?.clientGrandTotal,
        items: Array.isArray(req.body?.items) ? req.body.items : [],
        payments: Array.isArray(req.body?.payments) ? req.body.payments : [],
      });
      res.status(200).json(result);
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  app.post('/api/v1/sales/void', requireAuth, (req, res) => {
    try {
      const approverId = ['manager', 'owner'].includes(req.authUser!.role_code)
        ? req.authUser!.id
        : resolveVerifiedOverrideUserId(req.body?.overrideToken);

      if (!approverId) {
        return res.status(403).json({ error: 'বিল বাতিল করতে ম্যানেজার বা মালিকের অনুমোদন প্রয়োজন (Manager/Owner authorization required)' });
      }

      const result = posService.voidSale({
        saleId: String(req.body?.saleId ?? ''),
        voidedBy: approverId,
        reason: String(req.body?.reason ?? ''),
      });
      res.json(result);
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  app.post('/api/v1/sales/return', requireAuth, (req, res) => {
    try {
      const approverId = ['manager', 'owner'].includes(req.authUser!.role_code)
        ? req.authUser!.id
        : resolveVerifiedOverrideUserId(req.body?.overrideToken);

      if (!approverId) {
        return res.status(403).json({ error: 'বিক্রয় ফেরত অনুমোদনের জন্য ম্যানেজার পিন প্রয়োজন (Manager approval required for return)' });
      }

      const result = posService.processReturn({
        saleId: String(req.body?.saleId ?? ''),
        shiftId: req.body?.shiftId ? String(req.body.shiftId) : undefined,
        refundType: req.body?.refundType === 'store_credit' ? 'store_credit' : 'cash',
        reason: String(req.body?.reason ?? ''),
        processedBy: req.authUser!.id,
        approvedBy: approverId,
        items: Array.isArray(req.body?.items) ? req.body.items : [],
      });
      res.status(201).json(result);
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  app.post('/api/v1/inventory/grn', requireAuth, requireRole('manager', 'owner'), (req, res) => {
    try {
      const result = posService.postDirectGrn({
        supplierName: String(req.body?.supplierName ?? ''),
        supplierInvoiceNo: req.body?.supplierInvoiceNo ? String(req.body.supplierInvoiceNo) : undefined,
        landedCostTotal: req.body?.landedCostTotal ? String(req.body.landedCostTotal) : '0.00',
        warehouseId: req.body?.warehouseId ? Number(req.body.warehouseId) : 1,
        createdBy: req.authUser!.id,
        items: Array.isArray(req.body?.items) ? req.body.items : [],
      });
      res.status(201).json(result);
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  app.get('/api/v1/cockpit', requireAuth, requireRole('manager', 'owner'), (req, res) => {
    try {
      res.json(posService.getOwnerCockpit());
    } catch (err) {
      console.error('[COCKPIT_ERR]', { correlationId: req.correlationId, message: (err as Error).message });
      res.status(500).json({ error: 'Failed to load owner cockpit', correlationId: req.correlationId });
    }
  });

  app.get('/api/v1/invariants', requireAuth, requireRole('manager', 'owner'), (req, res) => {
    try {
      res.json({ checkedAt: new Date().toISOString(), invariants: posService.runInvariants() });
    } catch (err) {
      console.error('[INVARIANTS_ERR]', { correlationId: req.correlationId, message: (err as Error).message });
      res.status(500).json({ error: 'Failed to run invariants', correlationId: req.correlationId });
    }
  });

  app.post('/api/v1/settings/toggle', requireAuth, requireRole('owner'), (req, res) => {
    try {
      const { key, value } = (req.body ?? {}) as { key?: string; value?: string };
      const allowedKeys = new Set(['enable_multi_warehouse', 'enable_gl_accounting']);
      if (!key || !allowedKeys.has(key) || (value !== 'true' && value !== 'false')) {
        return res.status(400).json({ error: 'Invalid setting key or value' });
      }
      db.prepare(`UPDATE settings SET setting_value = ? WHERE setting_key = ?`).run(value, key);
      db.prepare(`
        INSERT INTO audit_logs (id, tenant_id, branch_id, user_id, approved_by, action, table_name, record_id, new_values, created_at)
        VALUES (?, 1, 1, ?, ?, 'setting_toggle', 'settings', ?, ?, ?)
      `).run(
        generateUuidV7(),
        req.authUser!.id,
        req.authUser!.id,
        key,
        JSON.stringify({ key, value }),
        new Date().toISOString()
      );
      res.json({ ok: true, key, value });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  // Phase 0 Chaos Spike Endpoint (gated in production unless ENABLE_CHAOS_LAB=true, always requires manager/owner)
  app.post('/api/v1/chaos/run', (req, res, next) => {
    if (process.env.NODE_ENV === 'production' && process.env.ENABLE_CHAOS_LAB !== 'true') {
      return res.status(404).json({ error: 'Not found' });
    }
    return next();
  }, requireAuth, requireRole('manager', 'owner'), (req, res) => {
    try {
      const logs: string[] = [];
      const targetVar = db
        .prepare(
          `SELECT pv.id, pv.retail_price, p.name_bn, COALESCE(SUM(CAST(sb.quantity AS REAL)), 0) as qty FROM product_variants pv JOIN products p ON p.id = pv.product_id LEFT JOIN stock_batches sb ON sb.variant_id = pv.id AND sb.warehouse_id = 1 WHERE pv.id = 10 GROUP BY pv.id`
        )
        .get() as { id: number; retail_price: string; name_bn: string; qty: number };
      logs.push(`Initial server stock for ${targetVar.name_bn}: ${targetVar.qty} pcs`);

      const pkt1SaleId = generateUuidV7();
      const pkt2SaleId = generateUuidV7();
      const inv1 = `DHK01-C1-CHAOS-${Date.now().toString().slice(-4)}A`;
      const inv2 = `DHK01-C2-CHAOS-${Date.now().toString().slice(-4)}B`;

      const res1 = posService.processSalePacket({
        saleId: pkt1SaleId,
        invoiceNo: inv1,
        deviceId: 1,
        cashierId: req.authUser!.id,
        status: 'completed',
        items: [{ variantId: 10, quantity: '1.000', unitPrice: targetVar.retail_price }],
        payments: [{ paymentMethodId: 1, methodType: 'cash', amount: targetVar.retail_price, tenderedAmount: targetVar.retail_price, changeAmount: '0.00' }],
      });
      logs.push(`1. Device C1 offline bill (${inv1}) synced -> status=${res1.status}`);

      const res1Retry = posService.processSalePacket({
        saleId: pkt1SaleId,
        invoiceNo: inv1,
        deviceId: 1,
        cashierId: req.authUser!.id,
        status: 'completed',
        items: [{ variantId: 10, quantity: '1.000', unitPrice: targetVar.retail_price }],
        payments: [{ paymentMethodId: 1, methodType: 'cash', amount: targetVar.retail_price, tenderedAmount: targetVar.retail_price, changeAmount: '0.00' }],
      });
      logs.push(`2. Device C1 network drop retry (${inv1}) -> idempotent status=${res1Retry.status} (zero duplicate!)`);

      const res2 = posService.processSalePacket({
        saleId: pkt2SaleId,
        invoiceNo: inv2,
        deviceId: 2,
        cashierId: req.authUser!.id,
        status: 'completed',
        items: [{ variantId: 10, quantity: '1.000', unitPrice: targetVar.retail_price }],
        payments: [{ paymentMethodId: 1, methodType: 'cash', amount: targetVar.retail_price, tenderedAmount: targetVar.retail_price, changeAmount: '0.00' }],
      });
      logs.push(`3. Device C2 offline concurrent bill (${inv2}) -> accepted with Negative Stock Policy! Alerts: ${res2.negativeStockAlerts.join(', ') || 'None'}`);

      const invariants = posService.runInvariants();
      const allPass = invariants.every((inv) => inv.passed);
      logs.push(`4. Post-chaos 8 SQL Invariants check: ${allPass ? 'ALL 8 PASSED' : 'VIOLATION DETECTED'}`);

      res.json({ ok: allPass, logs, invariants });
    } catch (err) {
      console.error('[CHAOS_ERR]', { correlationId: req.correlationId, message: (err as Error).message });
      res.status(500).json({ ok: false, error: 'Chaos simulation failed', correlationId: req.correlationId });
    }
  });

  // Catch-all for unknown /api routes before Vite/static fallback
  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'API endpoint not found' });
  });

  // Vite middleware in dev / static dist in prod
  if (process.env.NODE_ENV !== 'production') {
    const vitePromise = import('vite').then(({ createServer: createViteServer }) =>
      createViteServer({
        server: {
          middlewareMode: true,
          hmr: process.env.DISABLE_HMR === 'true' ? false : { server: httpServer },
        },
        appType: 'spa',
      })
    );
    app.use(async (req, res, next) => {
      try {
        const vite = await vitePromise;
        vite.middlewares(req, res, next);
      } catch (err) {
        next(err);
      }
    });
  } else {
    const distPath = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  // Centralized error handler (never exposes stack trace or SQL details)
  app.use((err: Error, req: Request, res: Response, _next: NextFunction) => {
    console.error('[UNHANDLED_ERR]', {
      correlationId: req.correlationId,
      method: req.method,
      path: req.path,
      message: err.message,
    });
    if (res.headersSent) return;
    res.status(500).json({
      error: 'Internal server error',
      correlationId: req.correlationId,
    });
  });

  const PORT = Number(process.env.PORT || 3000);
  httpServer.listen(PORT, '0.0.0.0', () => {
    console.log(`BikriKhata POS & ERP running at http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start BikriKhata server:', (err as Error).message);
  process.exit(1);
});
