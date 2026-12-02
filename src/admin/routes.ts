import type { Express, Request, Response } from 'express';
import type { Server } from 'socket.io';
import type { WatchPartyState } from '../state.js';
import type { ChatMessage, RoomMember, WatchPartyRoom } from '../types.js';
import { AdminAuthManager, constantTimeEquals, extractClientIp } from './auth.js';
import type { AdminStore } from './store.js';
import type { LogHub } from './logHub.js';
import { testMovieApiHealth, validateSafeExternalUrl } from './movieApiTester.js';
import type { LogLevel, MovieApiAdapterType, MovieApiConfig, MovieApiScope } from './types.js';

export interface AdminRoutesDeps {
  app: Express;
  io: Server;
  state: WatchPartyState;
  auth: AdminAuthManager;
  store: AdminStore;
  logHub: LogHub;
  destroyRoom: (room: WatchPartyRoom, reason?: string) => void;
  notifyAdminRoomUpdated: (room: WatchPartyRoom) => void;
  notifyAdminRoomRemoved: (roomId: string) => void;
  notifyAdminDeviceUpdated?: (device: unknown) => void;
  kickBannedTarget?: (
    target: string,
    banType: 'USER_ID' | 'IP',
    reason: string,
    expiresAt: number
  ) => void;
  getTurnStatus: () => {
    configured: boolean;
    usingTurn: boolean;
    expiresAt: number | null;
    serverCount: number;
  };
  forceRefreshTurn: () => Promise<{
    ok: boolean;
    source: string;
    serverCount: number;
    expiresAt: number | null;
    error?: string;
  }>;
  logIngestKey?: string;
}

const VALID_LOG_LEVELS = new Set<LogLevel>(['DEBUG', 'INFO', 'WARN', 'ERROR', 'FATAL']);
const VALID_SCOPES = new Set<MovieApiScope>(['PUBLIC', 'PRIVATE_18PLUS']);
const VALID_ADAPTERS = new Set<MovieApiAdapterType>([
  'vsmov_phimapi',
  'ophim_v1',
  'nguonc',
  'topxx_v1',
  'avdb_v1',
  'custom',
]);

function paramStr(val: string | string[] | undefined): string {
  if (Array.isArray(val)) return String(val[0] || '');
  return String(val || '');
}

function sanitizeMovieApiForClient(api: MovieApiConfig) {
  return {
    id: api.id,
    name: api.name,
    scope: api.scope,
    adapterType: api.adapterType,
    baseUrl: api.baseUrl,
    imageCdnUrl: api.imageCdnUrl,
    endpoints: api.endpoints,
    priority: api.priority,
    isDefault: api.isDefault,
  };
}

function maskHeaders(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers || {})) {
    const lower = k.toLowerCase();
    if (
      lower.includes('auth') ||
      lower.includes('key') ||
      lower.includes('token') ||
      lower.includes('secret') ||
      lower.includes('cookie')
    ) {
      out[k] = v.length > 6 ? `${v.slice(0, 3)}***${v.slice(-3)}` : '***';
    } else {
      out[k] = v;
    }
  }
  return out;
}

export function serializeRoomForAdmin(state: WatchPartyState, room: WatchPartyRoom) {
  const members = Array.from(room.members.values()).map((m) => ({
    ...m,
    isHost: m.userId === room.hostId,
    isDisconnecting:
      (room.disconnectedHostId === m.userId && Boolean(room.hostDisconnectTimer)) ||
      Boolean(room.memberDisconnectTimers?.has(m.userId)),
  }));

  return {
    roomId: room.roomId,
    roomName: room.roomName,
    hostId: room.hostId,
    hostName: state.getHostName(room),
    movieId: room.movieId,
    episodeId: room.episodeId,
    movieTitle: room.movieTitle || room.movieId,
    posterUrl: room.posterUrl || '',
    streamUrl: room.streamUrl || '',
    visibility: room.visibility,
    passcode: room.passcode || null,
    requiresPasscode: room.visibility === 'PRIVATE',
    savedTime: room.savedTime,
    projectedCurrentTime: state.computeProjectedTime(room),
    isPlaying: room.isPlaying,
    lastUpdatedAt: room.lastUpdatedAt,
    stateVersion: room.stateVersion,
    maxMembers: room.maxMembers,
    memberCount: room.members.size,
    voiceActiveCount: members.filter((m) => !m.isMuted).length,
    speakingCount: members.filter((m) => m.isSpeaking).length,
    isPinned: Boolean(room.isPinned),
    createdByAdmin: Boolean(room.createdByAdmin),
    kickedUsers: Array.from(room.kickedUsers),
    members,
    recentMessages: room.recentMessages || [],
    createdAt: room.createdAt,
  };
}

export function registerAdminAndConfigRoutes(deps: AdminRoutesDeps): void {
  const {
    app,
    io,
    state,
    auth,
    store,
    logHub,
    destroyRoom,
    notifyAdminRoomUpdated,
    notifyAdminRoomRemoved,
    getTurnStatus,
    forceRefreshTurn,
  } = deps;

  const ingestKey = (deps.logIngestKey ?? process.env.LOG_INGEST_KEY ?? '').trim();

  // Simple per-IP rate limiter for public client error reports (max 25/min)
  const clientErrorBuckets = new Map<string, { count: number; resetAt: number }>();

  // ═══════════════════════════════════════════════════════════════════════════
  // 1. PUBLIC CONFIG & LOG INGEST ENDPOINTS (for Web & Mobile clients)
  // ═══════════════════════════════════════════════════════════════════════════

  /**
   * Bootstrap config cho Web & Mobile.
   * TUYỆT ĐỐI KHÔNG trả về API phim PRIVATE_18PLUS.
   */
  app.get('/api/config/bootstrap', (_req, res) => {
    const publicApis = store.listMovieApis('PUBLIC', true).map(sanitizeMovieApiForClient);
    const cfg = store.getRemoteConfig();
    const now = Date.now();
    const activeAnnouncement =
      cfg.announcement.enabled &&
      cfg.announcement.message.trim() &&
      (!cfg.announcement.expiresAt || cfg.announcement.expiresAt > now)
        ? cfg.announcement
        : null;

    res.json({
      movieApis: publicApis,
      maintenanceMode: cfg.maintenanceMode,
      maintenanceMessage: cfg.maintenanceMessage,
      announcement: activeAnnouncement,
      features: cfg.features,
      watchPartyDefaults: cfg.watchPartyDefaults,
      mobileAppVersion: cfg.mobileAppVersion,
      serverTimestamp: now,
    });
  });

  app.get('/api/config/movie-apis/public', (_req, res) => {
    res.json({
      apis: store.listMovieApis('PUBLIC', true).map(sanitizeMovieApiForClient),
    });
  });

  /**
   * Nguồn phim 18+ Private — CÁCH LY hoàn toàn:
   * - Yêu cầu feature flag `privateAdultEnabled` đang bật.
   * - Yêu cầu cung cấp `roomId` của 1 phòng PRIVATE đang tồn tại (hoặc Admin Bearer token).
   */
  app.get('/api/config/movie-apis/private', (req, res) => {
    const cfg = store.getRemoteConfig();
    const isAdmin = Boolean(auth.verifyToken(auth.extractBearerToken(req)));

    if (!cfg.features.privateAdultEnabled && !isAdmin) {
      res.status(403).json({
        error: 'FEATURE_DISABLED',
        message: 'Tính năng nguồn phim 18+ hiện đang tắt',
        apis: [],
      });
      return;
    }

    const roomId = String(req.query.roomId || '').trim().toUpperCase();
    if (!isAdmin) {
      const room = roomId ? state.roomsMap.get(roomId) : undefined;
      if (!room || room.visibility !== 'PRIVATE') {
        res.status(403).json({
          error: 'PRIVATE_ROOM_REQUIRED',
          message: 'Chỉ có thể truy cập nguồn phim này bên trong phòng Watch Party Riêng tư',
          apis: [],
        });
        return;
      }
    }

    res.setHeader('Cache-Control', 'no-store');
    res.json({
      apis: store.listMovieApis('PRIVATE_18PLUS', true).map(sanitizeMovieApiForClient),
    });
  });

  app.get('/api/config/app-version', (_req, res) => {
    res.json(store.getRemoteConfig().mobileAppVersion);
  });

  /**
   * Webhook cho phép server ngoài đẩy log lỗi về Admin LogHub realtime.
   */
  app.post('/api/logs/ingest', (req, res) => {
    const providedKey = String(req.headers['x-log-ingest-key'] || '').trim();
    const isAdmin = Boolean(auth.verifyToken(auth.extractBearerToken(req)));
    if (!isAdmin) {
      if (!ingestKey || !providedKey || !constantTimeEquals(providedKey, ingestKey)) {
        res.status(401).json({ error: 'INVALID_INGEST_KEY' });
        return;
      }
    }

    const body = req.body || {};
    const server = String(body.server || 'external-server').trim().slice(0, 60);
    const levelRaw = String(body.level || 'ERROR').toUpperCase() as LogLevel;
    const level: LogLevel = VALID_LOG_LEVELS.has(levelRaw) ? levelRaw : 'ERROR';
    const event = String(body.event || 'EXTERNAL_LOG').trim().slice(0, 80);
    const message = String(body.message || '').trim().slice(0, 2000);
    if (!message) {
      res.status(400).json({ error: 'MISSING_MESSAGE' });
      return;
    }

    const entry = logHub.log({
      server,
      level,
      event,
      message,
      roomId: body.roomId ? String(body.roomId) : undefined,
      userId: body.userId ? String(body.userId) : undefined,
      meta: typeof body.meta === 'object' && body.meta ? body.meta : undefined,
    });

    res.status(201).json({ ok: true, id: entry.id });
  });

  /**
   * Báo cáo lỗi từ Web/Mobile client (ví dụ lỗi WebRTC ICE failed, mic permission, HLS error).
   */
  app.post('/api/logs/client-error', (req, res) => {
    if (!store.getRemoteConfig().features.clientErrorReportingEnabled) {
      res.status(204).end();
      return;
    }
    const ip = extractClientIp(req);
    const now = Date.now();
    const bucket = clientErrorBuckets.get(ip);
    if (!bucket || bucket.resetAt <= now) {
      clientErrorBuckets.set(ip, { count: 1, resetAt: now + 60_000 });
    } else {
      bucket.count += 1;
      if (bucket.count > 25) {
        res.status(429).json({ error: 'RATE_LIMITED' });
        return;
      }
    }

    const body = req.body || {};
    const platform = String(body.platform || 'web').toLowerCase();
    const category = String(body.category || '').toLowerCase();
    const server =
      category === 'voice'
        ? 'voice-chat'
        : platform === 'android' || platform === 'ios' || platform === 'mobile'
          ? 'mobile-client'
          : 'web-client';
    const levelRaw = String(body.level || 'ERROR').toUpperCase() as LogLevel;
    const level: LogLevel =
      levelRaw === 'WARN' || levelRaw === 'ERROR' || levelRaw === 'FATAL' ? levelRaw : 'ERROR';
    const event = String(body.event || 'CLIENT_ERROR').trim().slice(0, 80);
    const message = String(body.message || '').trim().slice(0, 1200);
    if (!message) {
      res.status(400).json({ error: 'MISSING_MESSAGE' });
      return;
    }

    const entry = logHub.log({
      server,
      level,
      event,
      message,
      roomId: body.roomId ? String(body.roomId).slice(0, 20) : undefined,
      userId: body.userId ? String(body.userId).slice(0, 64) : undefined,
      meta: {
        platform,
        ...(typeof body.meta === 'object' && body.meta ? body.meta : {}),
      },
    });
    res.status(201).json({ ok: true, id: entry.id });
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // 2. ADMIN AUTHENTICATION ROUTES
  // ═══════════════════════════════════════════════════════════════════════════

  app.get('/api/admin/auth/status', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      configured: auth.isConfigured(),
      hasPrivatePin: auth.hasPrivatePin(),
    });
  });

  app.post('/api/admin/auth/login', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const ip = extractClientIp(req);

    if (!auth.isConfigured()) {
      res.status(503).json({
        error: 'ADMIN_NOT_CONFIGURED',
        message: 'ADMIN_PASSCODE chưa được thiết lập trên server (chế độ Production khóa mặc định).',
      });
      return;
    }

    const rate = auth.checkLoginRateLimit(ip);
    if (rate.locked) {
      res.status(429).json({
        error: 'RATE_LIMITED',
        message: `Nhập sai quá nhiều lần. Vui lòng thử lại sau ${rate.retryAfterSec} giây.`,
        retryAfterSec: rate.retryAfterSec,
      });
      return;
    }

    const passcode = String(req.body?.passcode || '');
    if (!auth.verifyPasscode(passcode)) {
      const fail = auth.recordFailedLogin(ip);
      store.recordAudit('ADMIN_LOGIN_FAILED', 'auth', ip, {
        locked: fail.locked,
        attemptsLeft: fail.attemptsLeft,
      });
      logHub.log({
        server: 'watch-party',
        level: 'WARN',
        event: 'ADMIN_LOGIN_FAILED',
        message: `Đăng nhập Admin thất bại từ IP ${ip} (còn ${fail.attemptsLeft} lần thử)`,
        meta: { ip, locked: fail.locked },
      });
      res.status(fail.locked ? 429 : 401).json({
        error: fail.locked ? 'RATE_LIMITED' : 'INVALID_PASSCODE',
        message: fail.locked
          ? `Quá số lần thử. Đã khóa đăng nhập trong ${fail.retryAfterSec} giây.`
          : `Mật khẩu Admin không đúng (còn ${fail.attemptsLeft} lần thử).`,
        retryAfterSec: fail.retryAfterSec,
      });
      return;
    }

    auth.clearLoginAttempts(ip);
    const { token, expiresAt } = auth.signToken();
    store.recordAudit('ADMIN_LOGIN_SUCCESS', 'auth', ip);
    res.json({
      token,
      expiresAt,
      hasPrivatePin: auth.hasPrivatePin(),
    });
  });

  app.post('/api/admin/auth/logout', auth.requireAdminMiddleware, (req, res) => {
    const token = auth.extractBearerToken(req);
    auth.revokeToken(token);
    store.recordAudit('ADMIN_LOGOUT', 'auth', extractClientIp(req));
    res.json({ ok: true });
  });

  app.get('/api/admin/auth/me', auth.requireAdminMiddleware, (_req, res) => {
    res.json({
      authenticated: true,
      hasPrivatePin: auth.hasPrivatePin(),
    });
  });

  app.post('/api/admin/auth/verify-private-pin', auth.requireAdminMiddleware, (req, res) => {
    const pin = String(req.body?.pin || '');
    if (!auth.verifyPrivatePin(pin)) {
      res.status(403).json({
        error: 'INVALID_PRIVATE_PIN',
        message: 'Mã PIN khu vực 18+ không chính xác',
      });
      return;
    }
    res.json({ ok: true });
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // 3. OVERVIEW & INFRASTRUCTURE METRICS
  // ═══════════════════════════════════════════════════════════════════════════

  function buildOverviewPayload() {
    let publicRooms = 0;
    let privateRooms = 0;
    let totalMembers = 0;
    let voiceActiveMembers = 0;
    let speakingMembers = 0;

    for (const room of state.roomsMap.values()) {
      if (room.visibility === 'PRIVATE') privateRooms += 1;
      else publicRooms += 1;
      totalMembers += room.members.size;
      for (const m of room.members.values()) {
        if (!m.isMuted) voiceActiveMembers += 1;
        if (m.isSpeaking) speakingMembers += 1;
      }
    }

    const mem = process.memoryUsage();
    const publicApis = store.listMovieApis('PUBLIC');
    const privateApis = store.listMovieApis('PRIVATE_18PLUS');

    return {
      timestamp: Date.now(),
      uptimeSec: Math.floor(process.uptime()),
      rooms: {
        total: state.roomsMap.size,
        public: publicRooms,
        private: privateRooms,
        totalMembers,
        voiceActiveMembers,
        speakingMembers,
      },
      sockets: {
        mainNamespace: io.sockets.sockets.size,
        adminNamespace: io.of('/admin').sockets.size,
      },
      memory: {
        rssMb: Math.round(mem.rss / 1024 / 1024),
        heapUsedMb: Math.round(mem.heapUsed / 1024 / 1024),
        heapTotalMb: Math.round(mem.heapTotal / 1024 / 1024),
      },
      movieApis: {
        publicTotal: publicApis.length,
        publicEnabled: publicApis.filter((a) => a.enabled).length,
        privateTotal: privateApis.length,
        privateEnabled: privateApis.filter((a) => a.enabled).length,
      },
      turn: getTurnStatus(),
      persistence: store.getPersistenceInfo(),
      errors: logHub.getErrorStats(),
      activeBansCount: store.listTempBans().length,
      maintenanceMode: store.getRemoteConfig().maintenanceMode,
      devices: store.getDeviceStats(),
    };
  }

  app.get('/api/admin/overview', auth.requireAdminMiddleware, (_req, res) => {
    res.json(buildOverviewPayload());
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // 4. WATCH PARTY ROOM MANAGEMENT (CRUD + INSPECTOR + MODERATION)
  // ═══════════════════════════════════════════════════════════════════════════

  app.get('/api/admin/rooms', auth.requireAdminMiddleware, (_req, res) => {
    const rooms = Array.from(state.roomsMap.values())
      .map((r) => serializeRoomForAdmin(state, r))
      .sort((a, b) => Number(b.isPinned) - Number(a.isPinned) || b.createdAt - a.createdAt);
    res.json({ rooms, total: rooms.length });
  });

  app.get('/api/admin/rooms/:roomId', auth.requireAdminMiddleware, (req, res) => {
    const roomId = paramStr(req.params.roomId).trim().toUpperCase();
    const room = state.roomsMap.get(roomId);
    if (!room) {
      res.status(404).json({ error: 'ROOM_NOT_FOUND', message: 'Phòng không tồn tại hoặc đã đóng' });
      return;
    }
    res.json({
      room: serializeRoomForAdmin(state, room),
      logs: logHub.query({ roomId, limit: 80 }),
    });
  });

  app.post('/api/admin/rooms', auth.requireAdminMiddleware, (req, res) => {
    const ip = extractClientIp(req);
    const body = req.body || {};
    const roomName = String(body.roomName || '').trim();
    const movieId = String(body.movieId || body.movieTitle || 'admin-movie').trim();
    const movieTitle = String(body.movieTitle || movieId).trim();
    const visibility = body.visibility === 'PRIVATE' ? 'PRIVATE' : 'PUBLIC';
    const passcode = visibility === 'PRIVATE' ? String(body.passcode || '').trim() : undefined;

    if (!roomName) {
      res.status(400).json({ error: 'INVALID_PAYLOAD', message: 'Vui lòng nhập tên phòng' });
      return;
    }
    if (visibility === 'PRIVATE' && !/^\d{4}$/.test(passcode || '')) {
      res.status(400).json({
        error: 'INVALID_PASSCODE_FORMAT',
        message: 'Phòng riêng tư cần mật khẩu gồm 4 chữ số',
      });
      return;
    }

    const maxMembers = Math.min(100, Math.max(2, Number(body.maxMembers) || store.getRemoteConfig().watchPartyDefaults.defaultMaxMembers));
    const roomId = state.generateRoomId();
    const now = Date.now();
    const isPinned = body.isPinned !== false; // Admin-created rooms default pinned so they don't vanish empty

    const room: WatchPartyRoom = {
      roomId,
      roomName,
      hostId: 'admin',
      movieId,
      episodeId: body.episodeId ? String(body.episodeId).trim() : undefined,
      movieTitle,
      posterUrl: body.posterUrl ? String(body.posterUrl).trim() : '',
      streamUrl: body.streamUrl ? String(body.streamUrl).trim() : '',
      visibility,
      passcode,
      savedTime: 0,
      isPlaying: false,
      lastUpdatedAt: now,
      stateVersion: 1,
      maxMembers,
      members: new Map<string, RoomMember>(),
      kickedUsers: new Set<string>(),
      failedPasscodeAttempts: new Map(),
      hostDisconnectTimer: null,
      disconnectedHostId: null,
      isPinned,
      createdByAdmin: true,
      recentMessages: [state.createSystemMessage(roomId, 'Phòng được khởi tạo bởi Quản trị viên')],
      createdAt: now,
    };

    state.roomsMap.set(roomId, room);
    notifyAdminRoomUpdated(room);
    store.recordAudit('ADMIN_CREATE_ROOM', roomId, ip, { roomName, visibility, maxMembers, movieTitle });
    logHub.log({
      server: 'watch-party',
      level: 'INFO',
      event: 'ADMIN_ROOM_CREATED',
      roomId,
      message: `Admin tạo phòng "${roomName}" (${visibility}, max=${maxMembers})`,
    });

    res.status(201).json({ room: serializeRoomForAdmin(state, room) });
  });

  app.delete('/api/admin/rooms/:roomId', auth.requireAdminMiddleware, (req, res) => {
    const ip = extractClientIp(req);
    const roomId = paramStr(req.params.roomId).trim().toUpperCase();
    const room = state.roomsMap.get(roomId);
    if (!room) {
      res.status(404).json({ error: 'ROOM_NOT_FOUND', message: 'Phòng không tồn tại' });
      return;
    }
    const reason =
      String(req.body?.reason || req.query.reason || '').trim() ||
      'Phòng đã bị đóng bởi Quản trị viên';
    const roomName = room.roomName;
    const memberCount = room.members.size;

    destroyRoom(room, reason);
    notifyAdminRoomRemoved(roomId);
    store.recordAudit('ADMIN_DELETE_ROOM', roomId, ip, { roomName, memberCount, reason });
    logHub.log({
      server: 'watch-party',
      level: 'WARN',
      event: 'ADMIN_ROOM_CLOSED',
      roomId,
      message: `Admin đóng phòng "${roomName}" (${memberCount} người) — Lý do: ${reason}`,
    });

    res.json({ ok: true, roomId });
  });

  app.post('/api/admin/rooms/:roomId/moderate', auth.requireAdminMiddleware, (req, res) => {
    const ip = extractClientIp(req);
    const roomId = paramStr(req.params.roomId).trim().toUpperCase();
    const room = state.roomsMap.get(roomId);
    if (!room) {
      res.status(404).json({ error: 'ROOM_NOT_FOUND', message: 'Phòng không tồn tại' });
      return;
    }

    const action = String(req.body?.action || '').toUpperCase();
    const targetUserId = String(req.body?.targetUserId || '').trim();

    switch (action) {
      case 'MUTE_MIC': {
        const target = room.members.get(targetUserId);
        if (!target) {
          res.status(404).json({ error: 'MEMBER_NOT_FOUND' });
          return;
        }
        target.isForceMuted = true;
        target.isMuted = true;
        target.isSpeaking = false;
        io.to(roomId).emit('MODERATION_APPLIED', {
          roomId,
          targetUserId,
          action: 'MUTE_MIC',
          byUserId: 'admin',
        });
        io.to(roomId).emit('USER_VOICE_STATE', {
          roomId,
          userId: targetUserId,
          isMuted: true,
          isForceMuted: true,
          isSpeaking: false,
        });
        break;
      }
      case 'UNMUTE_MIC': {
        const target = room.members.get(targetUserId);
        if (!target) {
          res.status(404).json({ error: 'MEMBER_NOT_FOUND' });
          return;
        }
        target.isForceMuted = false;
        io.to(roomId).emit('MODERATION_APPLIED', {
          roomId,
          targetUserId,
          action: 'UNMUTE_MIC',
          byUserId: 'admin',
        });
        io.to(roomId).emit('USER_VOICE_STATE', {
          roomId,
          userId: targetUserId,
          isMuted: target.isMuted,
          isForceMuted: false,
          isSpeaking: target.isSpeaking,
        });
        break;
      }
      case 'KICK': {
        const target = room.members.get(targetUserId);
        if (!target) {
          res.status(404).json({ error: 'MEMBER_NOT_FOUND' });
          return;
        }
        const targetSocket = io.sockets.sockets.get(target.socketId);
        room.kickedUsers.add(targetUserId);
        room.members.delete(targetUserId);
        if (state.userActiveRoomMap.get(targetUserId) === roomId) {
          state.userActiveRoomMap.delete(targetUserId);
        }
        const payload = {
          roomId,
          targetUserId,
          action: 'KICK' as const,
          byUserId: 'admin',
          memberCount: room.members.size,
        };
        if (targetSocket) {
          targetSocket.emit('MODERATION_APPLIED', payload);
          targetSocket.leave(roomId);
          if (targetSocket.data.roomId === roomId) {
            targetSocket.data.roomId = undefined;
          }
        }
        io.to(roomId).emit('MODERATION_APPLIED', payload);
        io.to(roomId).emit('VOICE_PEER_DISCONNECT', { roomId, userId: targetUserId });
        const sysMsg = state.createSystemMessage(
          roomId,
          `${target.username} đã bị Quản trị viên mời ra khỏi phòng`
        );
        pushRoomMessage(room, sysMsg);
        io.to(roomId).emit('NEW_MESSAGE', sysMsg);

        if (room.hostId === targetUserId) {
          const nextHost = state.getEarliestRemainingMember(room);
          if (nextHost) {
            room.hostId = nextHost.userId;
            io.to(roomId).emit('HOST_MIGRATED', {
              roomId,
              oldHostId: targetUserId,
              newHostId: nextHost.userId,
              newHostName: nextHost.username,
            });
          } else if (!room.isPinned) {
            destroyRoom(room);
            notifyAdminRoomRemoved(roomId);
            store.recordAudit('ADMIN_KICK_USER', `${roomId}:${targetUserId}`, ip);
            res.json({ ok: true, roomClosed: true });
            return;
          }
        }
        break;
      }
      case 'UNKICK': {
        if (!targetUserId) {
          res.status(400).json({ error: 'INVALID_PAYLOAD' });
          return;
        }
        room.kickedUsers.delete(targetUserId);
        break;
      }
      case 'TRANSFER_HOST': {
        const target = room.members.get(targetUserId);
        if (!target) {
          res.status(404).json({ error: 'MEMBER_NOT_FOUND' });
          return;
        }
        const oldHostId = room.hostId;
        room.hostId = targetUserId;
        io.to(roomId).emit('HOST_MIGRATED', {
          roomId,
          oldHostId,
          newHostId: targetUserId,
          newHostName: target.username,
        });
        const sysMsg = state.createSystemMessage(
          roomId,
          `Quản trị viên đã chuyển quyền chủ phòng cho ${target.username}`
        );
        pushRoomMessage(room, sysMsg);
        io.to(roomId).emit('NEW_MESSAGE', sysMsg);
        break;
      }
      case 'SYSTEM_MESSAGE': {
        const message = String(req.body?.message || '').trim();
        if (!message) {
          res.status(400).json({ error: 'MISSING_MESSAGE' });
          return;
        }
        const sysMsg = state.createSystemMessage(roomId, `[Admin] ${message}`);
        pushRoomMessage(room, sysMsg);
        io.to(roomId).emit('NEW_MESSAGE', sysMsg);
        break;
      }
      case 'PLAY':
      case 'PAUSE': {
        const now = Date.now();
        room.savedTime = state.computeProjectedTime(room, now);
        room.isPlaying = action === 'PLAY';
        room.lastUpdatedAt = now;
        room.stateVersion += 1;
        io.to(roomId).emit('SYNC_PLAYER', {
          roomId,
          type: action,
          currentTime: room.savedTime,
          isPlaying: room.isPlaying,
          stateVersion: room.stateVersion,
          hostId: room.hostId,
          serverTimestamp: now,
        });
        break;
      }
      case 'TOGGLE_PIN': {
        room.isPinned = !room.isPinned;
        break;
      }
      default:
        res.status(400).json({ error: 'INVALID_ACTION', message: `Hành động không hợp lệ: ${action}` });
        return;
    }

    notifyAdminRoomUpdated(room);
    store.recordAudit(`ADMIN_ROOM_${action}`, roomId, ip, { targetUserId: targetUserId || undefined });
    res.json({ ok: true, room: serializeRoomForAdmin(state, room) });
  });

  /**
   * Gửi tin nhắn hệ thống tới TẤT CẢ các phòng đang mở.
   */
  app.post('/api/admin/rooms/broadcast', auth.requireAdminMiddleware, (req, res) => {
    const message = String(req.body?.message || '').trim();
    if (!message) {
      res.status(400).json({ error: 'MISSING_MESSAGE', message: 'Nội dung thông báo không được trống' });
      return;
    }
    let count = 0;
    for (const room of state.roomsMap.values()) {
      const sysMsg = state.createSystemMessage(room.roomId, `[Thông báo hệ thống] ${message}`);
      pushRoomMessage(room, sysMsg);
      io.to(room.roomId).emit('NEW_MESSAGE', sysMsg);
      count += 1;
    }
    store.recordAudit('ADMIN_BROADCAST_ROOMS', `rooms:${count}`, extractClientIp(req), { message });
    res.json({ ok: true, roomsNotified: count });
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // 5. MOVIE API REGISTRY (PUBLIC & PRIVATE 18+ SEPARATED)
  // ═══════════════════════════════════════════════════════════════════════════

  app.get('/api/admin/movie-apis', auth.requireAdminMiddleware, (req, res) => {
    const rawScope = String(req.query.scope || '').toUpperCase() as MovieApiScope;
    const scope = VALID_SCOPES.has(rawScope) ? rawScope : undefined;
    const apis = store.listMovieApis(scope).map((a) => ({
      ...a,
      headers: maskHeaders(a.headers),
      hasCustomHeaders: Object.keys(a.headers || {}).length > 0,
    }));
    res.json({ apis });
  });

  app.post('/api/admin/movie-apis', auth.requireAdminMiddleware, async (req, res) => {
    const ip = extractClientIp(req);
    const body = req.body || {};
    const name = String(body.name || '').trim();
    const scope = String(body.scope || 'PUBLIC').toUpperCase() as MovieApiScope;
    const adapterType = String(
      body.adapterType || (scope === 'PRIVATE_18PLUS' ? 'topxx_v1' : 'vsmov_phimapi')
    ) as MovieApiAdapterType;
    const baseUrl = String(body.baseUrl || '').trim();

    if (!name || !baseUrl) {
      res.status(400).json({ error: 'INVALID_PAYLOAD', message: 'Tên và Base URL là bắt buộc' });
      return;
    }
    if (!VALID_SCOPES.has(scope)) {
      res.status(400).json({ error: 'INVALID_SCOPE', message: 'Scope phải là PUBLIC hoặc PRIVATE_18PLUS' });
      return;
    }
    if (!VALID_ADAPTERS.has(adapterType)) {
      res.status(400).json({ error: 'INVALID_ADAPTER', message: 'Adapter type không hợp lệ' });
      return;
    }
    const urlCheck = validateSafeExternalUrl(baseUrl);
    if (!urlCheck.ok) {
      res.status(400).json({ error: 'INVALID_URL', message: urlCheck.error });
      return;
    }

    const created = await store.createMovieApi({
      name,
      scope,
      adapterType,
      baseUrl,
      imageCdnUrl: String(body.imageCdnUrl || '').trim(),
      endpoints: typeof body.endpoints === 'object' && body.endpoints ? body.endpoints : {},
      headers: typeof body.headers === 'object' && body.headers ? body.headers : {},
      priority: Number.isFinite(Number(body.priority)) ? Number(body.priority) : 10,
      enabled: body.enabled !== false,
      isDefault: Boolean(body.isDefault),
    });

    store.recordAudit('ADMIN_CREATE_MOVIE_API', created.id, ip, {
      name: created.name,
      scope: created.scope,
      baseUrl: created.baseUrl,
    });
    res.status(201).json({ api: { ...created, headers: maskHeaders(created.headers) } });
  });

  app.patch('/api/admin/movie-apis/:id', auth.requireAdminMiddleware, async (req, res) => {
    const ip = extractClientIp(req);
    const id = paramStr(req.params.id);
    const existing = store.getMovieApi(id);
    if (!existing) {
      res.status(404).json({ error: 'NOT_FOUND', message: 'Không tìm thấy nguồn API phim' });
      return;
    }

    const body = req.body || {};
    if (body.baseUrl !== undefined) {
      const check = validateSafeExternalUrl(String(body.baseUrl));
      if (!check.ok) {
        res.status(400).json({ error: 'INVALID_URL', message: check.error });
        return;
      }
    }
    if (body.scope !== undefined && !VALID_SCOPES.has(String(body.scope).toUpperCase() as MovieApiScope)) {
      res.status(400).json({ error: 'INVALID_SCOPE' });
      return;
    }
    if (body.adapterType !== undefined && !VALID_ADAPTERS.has(body.adapterType)) {
      res.status(400).json({ error: 'INVALID_ADAPTER' });
      return;
    }

    const patch: Partial<MovieApiConfig> = {};
    if (body.name !== undefined) patch.name = String(body.name).trim();
    if (body.scope !== undefined) patch.scope = String(body.scope).toUpperCase() as MovieApiScope;
    if (body.adapterType !== undefined) patch.adapterType = body.adapterType;
    if (body.baseUrl !== undefined) patch.baseUrl = String(body.baseUrl).trim();
    if (body.imageCdnUrl !== undefined) patch.imageCdnUrl = String(body.imageCdnUrl).trim();
    if (body.endpoints !== undefined && typeof body.endpoints === 'object') patch.endpoints = body.endpoints;
    if (body.headers !== undefined && typeof body.headers === 'object') patch.headers = body.headers;
    if (body.priority !== undefined) patch.priority = Number(body.priority);
    if (body.enabled !== undefined) patch.enabled = Boolean(body.enabled);
    if (body.isDefault !== undefined) patch.isDefault = Boolean(body.isDefault);

    const updated = await store.updateMovieApi(id, patch);
    store.recordAudit('ADMIN_UPDATE_MOVIE_API', id, ip, {
      name: updated?.name,
      scope: updated?.scope,
      enabled: updated?.enabled,
    });
    res.json({ api: updated ? { ...updated, headers: maskHeaders(updated.headers) } : null });
  });

  app.delete('/api/admin/movie-apis/:id', auth.requireAdminMiddleware, async (req, res) => {
    const ip = extractClientIp(req);
    const id = paramStr(req.params.id);
    const existing = store.getMovieApi(id);
    if (!existing) {
      res.status(404).json({ error: 'NOT_FOUND', message: 'Không tìm thấy nguồn API phim' });
      return;
    }
    await store.deleteMovieApi(id);
    store.recordAudit('ADMIN_DELETE_MOVIE_API', id, ip, {
      name: existing.name,
      scope: existing.scope,
      baseUrl: existing.baseUrl,
    });
    res.json({ ok: true, id });
  });

  app.post('/api/admin/movie-apis/:id/test', auth.requireAdminMiddleware, async (req, res) => {
    const api = store.getMovieApi(paramStr(req.params.id));
    if (!api) {
      res.status(404).json({ error: 'NOT_FOUND', message: 'Không tìm thấy nguồn API phim' });
      return;
    }
    const health = await testMovieApiHealth(api);
    await store.updateMovieApi(api.id, { lastHealth: health });
    if (!health.ok) {
      logHub.log({
        server: 'movie-api',
        level: 'ERROR',
        event: 'MOVIE_API_HEALTH_FAILED',
        message: `Nguồn "${api.name}" (${api.scope}) kiểm tra thất bại: ${health.error}`,
        meta: { apiId: api.id, baseUrl: api.baseUrl, statusCode: health.statusCode, latencyMs: health.latencyMs },
      });
    }
    res.json({ health });
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // 6. REALTIME ERROR LOGS MANAGEMENT
  // ═══════════════════════════════════════════════════════════════════════════

  app.get('/api/admin/logs', auth.requireAdminMiddleware, (req, res) => {
    const server = req.query.server ? String(req.query.server) : undefined;
    const roomId = req.query.roomId ? String(req.query.roomId) : undefined;
    const q = req.query.q ? String(req.query.q) : undefined;
    const limit = Number(req.query.limit) || 250;
    const rawLevels = req.query.level ? String(req.query.level).toUpperCase().split(',') : [];
    const levels = rawLevels.filter((l): l is LogLevel => VALID_LOG_LEVELS.has(l as LogLevel));

    res.json({
      logs: logHub.query({ server, levels, roomId, q, limit }),
      sources: logHub.getSources(),
      stats: logHub.getErrorStats(),
    });
  });

  app.delete('/api/admin/logs', auth.requireAdminMiddleware, (req, res) => {
    const server = req.query.server ? String(req.query.server) : undefined;
    const cleared = logHub.clear(server);
    store.recordAudit('ADMIN_CLEAR_LOGS', server || 'all', extractClientIp(req), { cleared });
    res.json({ ok: true, cleared });
  });

  app.get('/api/admin/logs/sources', auth.requireAdminMiddleware, (_req, res) => {
    res.json({ sources: logHub.getSources() });
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // 7. REMOTE CONFIG, CLOUDFLARE TURN, TEMP-BANS & AUDIT LOGS
  // ═══════════════════════════════════════════════════════════════════════════

  app.get('/api/admin/config', auth.requireAdminMiddleware, (_req, res) => {
    res.json({ config: store.getRemoteConfig() });
  });

  app.patch('/api/admin/config', auth.requireAdminMiddleware, async (req, res) => {
    const ip = extractClientIp(req);
    const updated = await store.updateRemoteConfig(req.body || {});
    store.recordAudit('ADMIN_UPDATE_CONFIG', 'global', ip, {
      maintenanceMode: updated.maintenanceMode,
      features: updated.features,
    });
    io.of('/admin').emit('ADMIN_CONFIG_UPDATED', updated);
    res.json({ config: updated });
  });

  app.post('/api/admin/ice/refresh', auth.requireAdminMiddleware, async (req, res) => {
    const result = await forceRefreshTurn();
    store.recordAudit('ADMIN_REFRESH_TURN', 'cloudflare-turn', extractClientIp(req), {
      ok: result.ok,
      source: result.source,
    });
    res.json(result);
  });

  app.get('/api/admin/bans', auth.requireAdminMiddleware, (_req, res) => {
    res.json({ bans: store.listTempBans() });
  });

  app.post('/api/admin/bans', auth.requireAdminMiddleware, async (req, res) => {
    const ip = extractClientIp(req);
    const target = String(req.body?.target || '').trim();
    const banType = req.body?.banType === 'IP' ? 'IP' : 'USER_ID';
    const durationMinutes = Math.min(43_200, Math.max(1, Number(req.body?.durationMinutes) || 60));
    const reason = String(req.body?.reason || '').trim();
    if (!target) {
      res.status(400).json({ error: 'INVALID_PAYLOAD', message: 'Cần nhập Guest ID hoặc địa chỉ IP' });
      return;
    }
    const ban = await store.createTempBan(target, banType, durationMinutes, reason);
    store.recordAudit('ADMIN_CREATE_BAN', `${banType}:${target}`, ip, { durationMinutes, reason });
    deps.kickBannedTarget?.(ban.target, ban.banType, ban.reason, ban.expiresAt);
    res.status(201).json({ ban });
  });

  // ─── Devices & Live Activity ────────────────────────────────────────────────

  app.get('/api/admin/devices', auth.requireAdminMiddleware, (_req, res) => {
    res.json({
      devices: store.listDevices(),
      stats: store.getDeviceStats(),
    });
  });

  app.post('/api/admin/devices/:deviceId/ban', auth.requireAdminMiddleware, async (req, res) => {
    const ip = extractClientIp(req);
    const deviceId = paramStr(req.params.deviceId).trim();
    if (!deviceId) {
      res.status(400).json({ error: 'INVALID_PAYLOAD', message: 'Thiếu deviceId' });
      return;
    }
    const device = store.getDevice(deviceId);
    const banType = req.body?.banType === 'IP' ? 'IP' : 'USER_ID';
    const target = banType === 'IP' ? (device?.ip || '').trim() : deviceId;
    if (!target || target === 'unknown') {
      res.status(400).json({ error: 'INVALID_TARGET', message: 'Không xác định được IP/Device ID để chặn' });
      return;
    }
    const durationMinutes = Math.min(525_600, Math.max(1, Number(req.body?.durationMinutes) || 60));
    const reason = String(req.body?.reason || '').trim() || 'Vi phạm quy định sử dụng';

    const ban = await store.createTempBan(target, banType, durationMinutes, reason);
    store.recordAudit('ADMIN_BAN_DEVICE', `${banType}:${target}`, ip, {
      deviceId,
      username: device?.username,
      durationMinutes,
      reason,
    });
    deps.kickBannedTarget?.(ban.target, ban.banType, ban.reason, ban.expiresAt);
    const updatedDevice = store.getDevice(deviceId);
    if (updatedDevice) deps.notifyAdminDeviceUpdated?.(updatedDevice);
    res.status(201).json({ ban, device: updatedDevice });
  });

  app.post('/api/admin/devices/:deviceId/unban', auth.requireAdminMiddleware, async (req, res) => {
    const ip = extractClientIp(req);
    const deviceId = paramStr(req.params.deviceId).trim();
    const device = store.getDevice(deviceId);
    const removed = await store.unbanDevice(deviceId, device?.ip);
    store.recordAudit('ADMIN_UNBAN_DEVICE', deviceId, ip, { removed });
    const updatedDevice = store.getDevice(deviceId);
    if (updatedDevice) deps.notifyAdminDeviceUpdated?.(updatedDevice);
    res.json({ ok: true, removed, device: updatedDevice });
  });

  app.delete('/api/admin/bans/:id', auth.requireAdminMiddleware, async (req, res) => {
    const banId = paramStr(req.params.id);
    const ok = await store.deleteTempBan(banId);
    if (!ok) {
      res.status(404).json({ error: 'NOT_FOUND' });
      return;
    }
    store.recordAudit('ADMIN_DELETE_BAN', banId, extractClientIp(req));
    res.json({ ok: true });
  });

  app.get('/api/admin/audit-logs', auth.requireAdminMiddleware, (req, res) => {
    const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 80));
    res.json({ logs: store.listAuditLogs(limit) });
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // 8. SOCKET.IO `/admin` NAMESPACE (REALTIME PUSH)
  // ═══════════════════════════════════════════════════════════════════════════

  const adminNs = io.of('/admin');
  adminNs.use((socket, next) => {
    const token =
      (socket.handshake.auth?.token as string | undefined) ||
      (socket.handshake.headers.authorization?.startsWith('Bearer ')
        ? socket.handshake.headers.authorization.slice(7).trim()
        : undefined);
    const payload = auth.verifyToken(token);
    if (!payload) {
      next(new Error('UNAUTHORIZED'));
      return;
    }
    socket.data.adminJti = payload.jti;
    next();
  });

  adminNs.on('connection', (socket) => {
    const snapshot = Array.from(state.roomsMap.values())
      .map((r) => serializeRoomForAdmin(state, r))
      .sort((a, b) => Number(b.isPinned) - Number(a.isPinned) || b.createdAt - a.createdAt);

    socket.emit('ADMIN_ROOMS_SNAPSHOT', { rooms: snapshot });
    socket.emit('ADMIN_DEVICES_SNAPSHOT', {
      devices: store.listDevices(),
      stats: store.getDeviceStats(),
    });
    socket.emit('ADMIN_METRICS_TICK', buildOverviewPayload());

    socket.on('ADMIN_REQUEST_SNAPSHOT', () => {
      const rooms = Array.from(state.roomsMap.values()).map((r) => serializeRoomForAdmin(state, r));
      socket.emit('ADMIN_ROOMS_SNAPSHOT', { rooms });
      socket.emit('ADMIN_DEVICES_SNAPSHOT', {
        devices: store.listDevices(),
        stats: store.getDeviceStats(),
      });
      socket.emit('ADMIN_METRICS_TICK', buildOverviewPayload());
    });
  });

  // Stream every new log entry immediately to connected admin clients
  logHub.subscribe((entry) => {
    if (adminNs.sockets.size > 0) {
      adminNs.emit('ADMIN_LOG_NEW', entry);
    }
  });

  // Expose helper to broadcast metrics tick
  (app.locals as Record<string, unknown>).__buildAdminOverview = buildOverviewPayload;
}

export function pushRoomMessage(room: WatchPartyRoom, msg: ChatMessage): void {
  if (!room.recentMessages) room.recentMessages = [];
  room.recentMessages.push(msg);
  if (room.recentMessages.length > 50) {
    room.recentMessages.shift();
  }
}
