import crypto from 'node:crypto';
import type { Request, Response, NextFunction } from 'express';

export interface AdminAuthOptions {
  passcode?: string;
  jwtSecret?: string;
  privatePin?: string;
  tokenTtlSec?: number;
  maxLoginAttempts?: number;
  lockoutMs?: number;
}

export interface AdminTokenPayload {
  sub: 'admin';
  jti: string;
  iat: number;
  exp: number;
}

interface LoginAttemptState {
  count: number;
  firstAttemptAt: number;
  lockedUntil?: number;
}

function base64UrlEncode(input: Buffer | string): string {
  return Buffer.from(input)
    .toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

function base64UrlDecode(input: string): string {
  const padded = input.replace(/-/g, '+').replace(/_/g, '/');
  const padLen = (4 - (padded.length % 4)) % 4;
  return Buffer.from(padded + '='.repeat(padLen), 'base64').toString('utf8');
}

function sha256Buffer(value: string): Buffer {
  return crypto.createHash('sha256').update(value, 'utf8').digest();
}

export function constantTimeEquals(a: string, b: string): boolean {
  const bufA = sha256Buffer(a);
  const bufB = sha256Buffer(b);
  return crypto.timingSafeEqual(bufA, bufB);
}

export function extractClientIp(req: Request): string {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.trim()) {
    return forwarded.split(',')[0].trim();
  }
  if (Array.isArray(forwarded) && forwarded.length > 0) {
    return forwarded[0].trim();
  }
  return req.socket?.remoteAddress || req.ip || 'unknown';
}

export class AdminAuthManager {
  private readonly passcode: string | null;
  private readonly jwtSecret: string;
  private readonly privatePin: string | null;
  private readonly tokenTtlSec: number;
  private readonly maxLoginAttempts: number;
  private readonly lockoutMs: number;
  private readonly loginAttempts = new Map<string, LoginAttemptState>();
  private readonly revokedTokens = new Map<string, number>(); // jti -> expMs

  constructor(options: AdminAuthOptions = {}) {
    const isProd = process.env.NODE_ENV === 'production';
    const rawPasscode = (options.passcode ?? process.env.ADMIN_PASSCODE ?? '').trim();

    if (rawPasscode) {
      this.passcode = rawPasscode;
    } else if (!isProd) {
      // Dev-only fallback so local development works out of the box
      this.passcode = 'admin1234';
      console.warn(
        '[AdminAuth] ADMIN_PASSCODE is not set. Using dev fallback passcode "admin1234". Set ADMIN_PASSCODE in production!'
      );
    } else {
      // Production: fail closed — refuse all logins until ADMIN_PASSCODE is set
      this.passcode = null;
      console.error(
        '[AdminAuth] CRITICAL: ADMIN_PASSCODE is not set in production! Admin Panel login is LOCKED.'
      );
    }

    const rawSecret = (options.jwtSecret ?? process.env.ADMIN_JWT_SECRET ?? '').trim();
    if (rawSecret) {
      this.jwtSecret = rawSecret;
    } else {
      const seed = this.passcode || crypto.randomBytes(32).toString('hex');
      this.jwtSecret = crypto
        .createHmac('sha256', 'netlich-admin-jwt-key-v1')
        .update(seed)
        .digest('hex');
    }

    const rawPrivatePin = (options.privatePin ?? process.env.ADMIN_PRIVATE_PIN ?? '').trim();
    this.privatePin = rawPrivatePin || null;
    this.tokenTtlSec = options.tokenTtlSec ?? 12 * 60 * 60; // 12 hours
    this.maxLoginAttempts = options.maxLoginAttempts ?? 5;
    this.lockoutMs = options.lockoutMs ?? 15 * 60 * 1000; // 15 minutes
  }

  isConfigured(): boolean {
    return Boolean(this.passcode);
  }

  hasPrivatePin(): boolean {
    return Boolean(this.privatePin);
  }

  verifyPrivatePin(pin: string): boolean {
    if (!this.privatePin) return true;
    return constantTimeEquals(pin.trim(), this.privatePin);
  }

  checkLoginRateLimit(ip: string, now = Date.now()): { locked: boolean; retryAfterSec?: number } {
    const state = this.loginAttempts.get(ip);
    if (!state) return { locked: false };
    if (state.lockedUntil && now < state.lockedUntil) {
      return {
        locked: true,
        retryAfterSec: Math.ceil((state.lockedUntil - now) / 1000),
      };
    }
    if (state.lockedUntil && now >= state.lockedUntil) {
      this.loginAttempts.delete(ip);
    }
    return { locked: false };
  }

  recordFailedLogin(ip: string, now = Date.now()): { locked: boolean; attemptsLeft: number; retryAfterSec?: number } {
    const existing = this.loginAttempts.get(ip);
    if (!existing || now - existing.firstAttemptAt > this.lockoutMs) {
      this.loginAttempts.set(ip, { count: 1, firstAttemptAt: now });
      return { locked: false, attemptsLeft: Math.max(0, this.maxLoginAttempts - 1) };
    }
    existing.count += 1;
    if (existing.count >= this.maxLoginAttempts) {
      existing.lockedUntil = now + this.lockoutMs;
      return {
        locked: true,
        attemptsLeft: 0,
        retryAfterSec: Math.ceil(this.lockoutMs / 1000),
      };
    }
    return { locked: false, attemptsLeft: Math.max(0, this.maxLoginAttempts - existing.count) };
  }

  clearLoginAttempts(ip: string): void {
    this.loginAttempts.delete(ip);
  }

  verifyPasscode(candidate: string): boolean {
    if (!this.passcode || !candidate) return false;
    return constantTimeEquals(candidate, this.passcode);
  }

  signToken(): { token: string; expiresAt: number; payload: AdminTokenPayload } {
    const nowSec = Math.floor(Date.now() / 1000);
    const payload: AdminTokenPayload = {
      sub: 'admin',
      jti: crypto.randomUUID(),
      iat: nowSec,
      exp: nowSec + this.tokenTtlSec,
    };
    const headerPart = base64UrlEncode(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
    const payloadPart = base64UrlEncode(JSON.stringify(payload));
    const signingInput = `${headerPart}.${payloadPart}`;
    const sig = crypto
      .createHmac('sha256', this.jwtSecret)
      .update(signingInput)
      .digest();
    const token = `${signingInput}.${base64UrlEncode(sig)}`;
    return { token, expiresAt: payload.exp * 1000, payload };
  }

  verifyToken(token: string | undefined | null): AdminTokenPayload | null {
    if (!token || typeof token !== 'string') return null;
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const [headerPart, payloadPart, sigPart] = parts;
    const signingInput = `${headerPart}.${payloadPart}`;
    const expectedSig = base64UrlEncode(
      crypto.createHmac('sha256', this.jwtSecret).update(signingInput).digest()
    );
    if (!constantTimeEquals(sigPart, expectedSig)) return null;

    try {
      const payload = JSON.parse(base64UrlDecode(payloadPart)) as AdminTokenPayload;
      if (payload.sub !== 'admin' || !payload.jti || typeof payload.exp !== 'number') {
        return null;
      }
      const nowSec = Math.floor(Date.now() / 1000);
      if (payload.exp <= nowSec) return null;

      this.pruneRevokedTokens();
      if (this.revokedTokens.has(payload.jti)) return null;

      return payload;
    } catch {
      return null;
    }
  }

  revokeToken(token: string | undefined | null): void {
    const payload = this.verifyToken(token);
    if (payload) {
      this.revokedTokens.set(payload.jti, payload.exp * 1000);
    }
  }

  private pruneRevokedTokens(): void {
    const now = Date.now();
    for (const [jti, expMs] of this.revokedTokens.entries()) {
      if (expMs <= now) {
        this.revokedTokens.delete(jti);
      }
    }
  }

  extractBearerToken(req: Request): string | null {
    const authHeader = req.headers.authorization;
    if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
      return authHeader.slice(7).trim();
    }
    return null;
  }

  requireAdminMiddleware = (req: Request, res: Response, next: NextFunction): void => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');

    const token = this.extractBearerToken(req);
    const payload = this.verifyToken(token);
    if (!payload) {
      res.status(401).json({
        error: 'UNAUTHORIZED',
        message: 'Phiên đăng nhập Admin không hợp lệ hoặc đã hết hạn',
      });
      return;
    }
    (req as Request & { adminToken?: AdminTokenPayload }).adminToken = payload;
    next();
  };
}
