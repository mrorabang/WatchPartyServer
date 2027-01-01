import http from 'node:http';
import express, { type Express, type Request, type Response, type NextFunction } from 'express';
import cors from 'cors';
import { Server, type Socket } from 'socket.io';
import { v4 as uuidv4 } from 'uuid';
import {
  DEFAULT_HOST_MIGRATION_GRACE_MS,
  DEFAULT_MAX_PASSCODE_ATTEMPTS,
  DEFAULT_PASSCODE_LOCK_MS,
  DEFAULT_PASSCODE_WINDOW_MS,
  MAX_ROOM_MEMBERS,
  WatchPartyState,
} from './state.js';
import { AdminAuthManager } from './admin/auth.js';
import { validateSafeExternalUrl } from './admin/movieApiTester.js';
import { AdminStore } from './admin/store.js';
import { LogHub } from './admin/logHub.js';
import {
  pushRoomMessage,
  registerAdminAndConfigRoutes,
  serializeRoomForAdmin,
} from './admin/routes.js';
import type { LogLevel } from './admin/types.js';
import type {
  ChatMessagePayload,
  CreateRoomPayload,
  HostChangeMoviePayload,
  HostHeartbeatPayload,
  HostModerationPayload,
  HostUpdateVisibilityPayload,
  JoinRoomPayload,
  LeaveRoomPayload,
  PingSyncPayload,
  PlayerEventPayload,
  RoomMember,
  VoiceSignalPayload,
  VoiceStatePayload,
  WatchPartyRoom,
  WatchPartyServerOptions,
} from './types.js';

interface SocketData {
  userId?: string;
  username?: string;
  roomId?: string;
}

type WatchSocket = Socket<Record<string, any>, Record<string, any>, Record<string, any>, SocketData>;

const PASSCODE_REGEX = /^\d{4}$/;

export interface WatchPartyServerInstance {
  app: Express;
  httpServer: http.Server;
  io: Server;
  state: WatchPartyState;
  adminAuth: AdminAuthManager;
  adminStore: AdminStore;
  logHub: LogHub;
  listen: (port?: number) => Promise<number>;
  close: () => Promise<void>;
}

export function createWatchPartyServer(
  options: WatchPartyServerOptions = {}
): WatchPartyServerInstance {
  const hostMigrationGraceMs = options.hostMigrationGraceMs ?? 0;
  const viewerDisconnectGraceMs = options.viewerDisconnectGraceMs ?? 45_000;
  const passcodeWindowMs = options.passcodeWindowMs ?? DEFAULT_PASSCODE_WINDOW_MS;
  const passcodeLockMs = options.passcodeLockMs ?? DEFAULT_PASSCODE_LOCK_MS;
  const maxPasscodeAttempts = options.maxPasscodeAttempts ?? DEFAULT_MAX_PASSCODE_ATTEMPTS;

  const state = new WatchPartyState();
  const adminAuth = new AdminAuthManager(options.adminAuth);
  const adminStore = new AdminStore(options.adminStore);
  const logHub = new LogHub({ maxBuffer: 1000, store: adminStore });

  // Hydrate persistent config & recent error logs from Supabase (or local JSON)
  adminStore
    .init()
    .then(() => logHub.hydrateFromStore())
    .catch((err) => {
      console.warn('[WatchPartyServer] AdminStore init error:', err);
    });

  const app = express();
  app.use(cors({ origin: '*' }));
  app.use(express.json({ limit: '512kb' }));

  // In-memory ring buffer for Voice Chat & Room diagnostics (readable via GET /api/debug/voice-logs)
  interface VoiceLogEntry {
    ts: string;
    roomId: string;
    event: string;
    detail: string;
  }
  const MAX_VOICE_LOGS = 250;
  const voiceLogs: VoiceLogEntry[] = [];
  const logVoice = (roomId: string, event: string, detail: string, explicitLevel?: LogLevel): void => {
    const entry: VoiceLogEntry = {
      ts: new Date().toISOString(),
      roomId: roomId || '-',
      event,
      detail,
    };
    voiceLogs.push(entry);
    if (voiceLogs.length > MAX_VOICE_LOGS) {
      voiceLogs.shift();
    }
    const isErrorEvent = event.includes('ERROR') || event.includes('FAIL');
    const isWarnEvent = event.includes('DROP') || event === 'DISCONNECT';
    const level: LogLevel = explicitLevel ?? (isErrorEvent ? 'ERROR' : isWarnEvent ? 'WARN' : 'INFO');
    const serverSource = event.startsWith('ICE_') ? 'turn-ice' : 'voice-chat';
    logHub.log({
      server: serverSource,
      level,
      event,
      roomId: roomId && roomId !== '-' ? roomId : undefined,
      message: detail,
    });
    console.log(`[VoiceLog] [${entry.ts}] [${entry.roomId}] ${entry.event}: ${entry.detail}`);
  };

  // REST Endpoints
  app.get('/health', (_req, res) => {
    res.json({
      status: 'ok',
      uptime: process.uptime(),
      activeRooms: state.roomsMap.size,
      timestamp: Date.now(),
    });
  });

  app.get('/api/debug/voice-logs', (req, res) => {
    const roomFilter = (req.query.roomId as string | undefined)?.trim().toUpperCase();
    const limit = Math.min(MAX_VOICE_LOGS, Math.max(1, Number(req.query.limit) || 120));
    const filtered = roomFilter
      ? voiceLogs.filter((e) => e.roomId === roomFilter)
      : voiceLogs;
    res.json({
      activeRooms: state.roomsMap.size,
      totalBuffered: voiceLogs.length,
      logs: filtered.slice(-limit),
    });
  });

  // Resolve direct .mp4 / .m3u8 stream from topxx.vip embed players (xhub.network -> embed.streamxx.net)
  // so Watch Party can play with native synced player (second-by-second sync) instead of iframe.
  app.get('/api/topxx/resolve-stream', async (req, res) => {
    const rawUrl = (req.query.url as string | undefined)?.trim() || '';
    if (!rawUrl) {
      res.status(400).json({ error: 'MISSING_URL' });
      return;
    }

    let parsedInput: URL;
    try {
      parsedInput = new URL(rawUrl);
    } catch {
      res.status(400).json({ error: 'INVALID_URL' });
      return;
    }

    const host = parsedInput.hostname.toLowerCase();
    const isAllowedSource =
      parsedInput.protocol === 'https:' &&
      (host === 'xhub.network' ||
        host.endsWith('.xhub.network') ||
        host === 'streamxx.net' ||
        host.endsWith('.streamxx.net'));

    if (!isAllowedSource) {
      res.status(403).json({ error: 'UNSUPPORTED_HOST' });
      return;
    }

    try {
      const pageResp = await fetch(rawUrl, {
        redirect: 'follow',
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
          Referer: 'https://topxx.vip/',
        },
      });
      if (!pageResp.ok) {
        res.status(502).json({ error: `UPSTREAM_${pageResp.status}`, embedUrl: rawUrl });
        return;
      }

      const html = await pageResp.text();
      const extractConfigField = (key: string): string => {
        const re = new RegExp(`${key}\\s*:\\s*"([^"]+)"`, 'i');
        const m = re.exec(html);
        if (!m || !m[1]) return '';
        return m[1]
          .replace(/\\\//g, '/')
          .replace(/\\u0026/gi, '&')
          .trim();
      };

      const storageUrl = extractConfigField('storage_url');
      const hlsUrl = extractConfigField('hls_url');
      const cdnStreamingUrl = extractConfigField('cdn_streaming_url');
      const hlsFallbackUrl = extractConfigField('hls_fallback_url');

      const directMp4 = [storageUrl, hlsUrl, cdnStreamingUrl].find((u) =>
        u.toLowerCase().includes('.mp4')
      );
      const directM3u8 = [cdnStreamingUrl, hlsUrl, hlsFallbackUrl].find((u) =>
        u.toLowerCase().includes('.m3u8')
      );

      const streamUrl = directMp4 || directM3u8 || '';
      res.json({
        streamUrl,
        mp4Url: directMp4 || '',
        m3u8Url: directM3u8 || '',
        embedUrl: pageResp.url || rawUrl,
      });
    } catch (err) {
      res.status(502).json({
        error: 'RESOLVE_FAILED',
        message: String(err),
        embedUrl: rawUrl,
      });
    }
  });

  // CORS JSON proxy for MacCMS v10 18+ VOD sources (155api, lbapi9, apidanaizi, slapibf, etc.)
  // Video streams (.m3u8) are played directly from their CDNs (which send Access-Control-Allow-Origin: *).
  app.get('/api/adult/maccms-proxy', async (req, res) => {
    const rawBase = (req.query.base as string | undefined)?.trim() || '';
    if (!rawBase) {
      res.status(400).json({ error: 'MISSING_BASE' });
      return;
    }

    const check = validateSafeExternalUrl(rawBase);
    if (!check.ok) {
      res.status(403).json({ error: 'FORBIDDEN_URL', message: check.error });
      return;
    }

    if (!check.url.pathname.toLowerCase().includes('provide/vod')) {
      res.status(403).json({ error: 'UNSUPPORTED_ENDPOINT' });
      return;
    }

    const upstream = new URL(check.url.toString());
    const allowedParams = ['ac', 'pg', 'wd', 't', 'ids', 'h'];
    for (const key of allowedParams) {
      const val = (req.query[key] as string | undefined)?.trim();
      if (val) upstream.searchParams.set(key, val);
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10000);
    try {
      const upstreamResp = await fetch(upstream.toString(), {
        method: 'GET',
        signal: controller.signal,
        headers: {
          Accept: 'application/json, text/plain, */*',
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
        },
      });
      if (!upstreamResp.ok) {
        res.status(502).json({ error: `UPSTREAM_${upstreamResp.status}` });
        return;
      }
      const text = await upstreamResp.text();
      try {
        const json = JSON.parse(text);
        res.json(json);
      } catch {
        res.status(502).json({ error: 'INVALID_UPSTREAM_JSON' });
      }
    } catch (err) {
      res.status(502).json({ error: 'PROXY_FAILED', message: String(err) });
    } finally {
      clearTimeout(timer);
    }
  });

  app.get('/api/rooms/public', (_req, res) => {
    res.json({
      rooms: state.getPublicRooms(),
    });
  });

  // Dynamic WebRTC ICE servers (Cloudflare TURN with 12h cache + STUN fallback)
  const fallbackIceServers = [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
  ];
  let cachedTurnServers: { iceServers: unknown[]; expiresAt: number } | null = null;

  async function resolveIceServers(forceRefresh = false): Promise<{
    iceServers: unknown[];
    source: string;
    expiresAt: number | null;
    error?: string;
  }> {
    const turnKeyId = process.env.CLOUDFLARE_TURN_KEY_ID?.trim();
    const turnApiToken = process.env.CLOUDFLARE_TURN_API_TOKEN?.trim();

    if (!turnKeyId || !turnApiToken) {
      return { iceServers: fallbackIceServers, source: 'stun-fallback', expiresAt: null };
    }

    const now = Date.now();
    if (!forceRefresh && cachedTurnServers && cachedTurnServers.expiresAt > now) {
      return {
        iceServers: cachedTurnServers.iceServers,
        source: 'cloudflare-cache',
        expiresAt: cachedTurnServers.expiresAt,
      };
    }

    if (forceRefresh) {
      cachedTurnServers = null;
    }

    try {
      const cfResp = await fetch(
        `https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(turnKeyId)}/credentials/generate-ice-servers`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${turnApiToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ ttl: 86400 }),
        }
      );

      if (!cfResp.ok) {
        throw new Error(`Cloudflare TURN HTTP ${cfResp.status}`);
      }

      const data = (await cfResp.json()) as { iceServers?: unknown };
      const rawServers = Array.isArray(data.iceServers)
        ? data.iceServers
        : data.iceServers
          ? [data.iceServers]
          : [];

      if (rawServers.length > 0) {
        const merged = [...rawServers, ...fallbackIceServers];
        const expiresAt = now + 12 * 60 * 60 * 1000; // 12 hours
        cachedTurnServers = { iceServers: merged, expiresAt };
        logVoice('-', 'ICE_SERVERS', `fetched fresh Cloudflare TURN (${rawServers.length} entries)`);
        return { iceServers: merged, source: 'cloudflare', expiresAt };
      }
    } catch (err) {
      const errMsg = String(err);
      logVoice('-', 'ICE_SERVERS_ERROR', `Cloudflare TURN failed: ${errMsg}`, 'ERROR');
      console.warn('[WatchPartyServer] Cloudflare TURN fetch failed, falling back to STUN:', err);
      return { iceServers: fallbackIceServers, source: 'stun-fallback', expiresAt: null, error: errMsg };
    }

    return { iceServers: fallbackIceServers, source: 'stun-fallback', expiresAt: null };
  }

  app.get('/api/ice-servers', async (_req, res) => {
    const result = await resolveIceServers(false);
    res.json({ iceServers: result.iceServers, source: result.source });
  });

  app.get('/api/rooms/:roomId/info', (req, res) => {
    const roomId = req.params.roomId?.toUpperCase();
    const room = roomId ? state.roomsMap.get(roomId) : undefined;
    if (!room) {
      res.status(404).json({
        error: 'ROOM_NOT_FOUND',
        message: 'Room not found',
      });
      return;
    }
    res.json(state.serializeRoomInfo(room));
  });

  // Smart Share Invite Landing Page (clickable in Zalo / Messenger / SMS, opens Mobile App or Web)
  app.get('/join/:roomId', (req, res) => {
    const rawRoomId = (req.params.roomId || '').trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '');
    const room = rawRoomId ? state.roomsMap.get(rawRoomId) : undefined;
    const escapeHtml = (s: string) =>
      s
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');

    const title = room
      ? `Mời vào phòng "${room.roomName}" — Nét Lích`
      : `Vào phòng Xem Chung #${rawRoomId} — Nét Lích`;
    const desc = room
      ? `Đang chiếu: ${room.movieTitle || 'Phim Xem Chung'} (${room.members.size}/${room.maxMembers} người)`
      : 'Bấm để mở app Nét Lích và vào phòng Xem Chung ngay!';
    const poster = room?.posterUrl ? escapeHtml(room.posterUrl) : '';
    const appDeepLink = `netlich://watch-party/${encodeURIComponent(rawRoomId)}`;
    const androidIntentLink = `intent://watch-party/${encodeURIComponent(rawRoomId)}#Intent;scheme=netlich;package=com.example.netflix_clone;end`;
    const webBase = (process.env.WEB_APP_URL || '').trim().replace(/\/+$/, '');
    const webRoomUrl = webBase ? `${webBase}/watch-party/${encodeURIComponent(rawRoomId)}` : '';

    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(`<!DOCTYPE html>
<html lang="vi">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${escapeHtml(title)}</title>
  <meta property="og:title" content="${escapeHtml(title)}" />
  <meta property="og:description" content="${escapeHtml(desc)}" />
  ${poster ? `<meta property="og:image" content="${poster}" />` : ''}
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      min-height: 100vh;
      background: #0A0A0E;
      color: #fff;
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 20px;
    }
    .card {
      width: 100%;
      max-width: 390px;
      background: #16161D;
      border: 1px solid rgba(255,255,255,0.1);
      border-radius: 18px;
      padding: 24px 20px;
      text-align: center;
      box-shadow: 0 20px 50px rgba(0,0,0,0.6);
    }
    .brand { color: #E50914; font-size: 28px; font-weight: 900; letter-spacing: 1px; margin-bottom: 4px; }
    .sub { color: #A3A3B0; font-size: 12px; letter-spacing: 2px; margin-bottom: 18px; }
    .poster { width: 120px; height: 170px; object-fit: cover; border-radius: 10px; margin: 0 auto 14px; display: block; }
    h1 { font-size: 18px; margin-bottom: 6px; }
    p { color: #B8B8C8; font-size: 13.5px; margin-bottom: 16px; line-height: 1.45; }
    .code { display: inline-block; background: rgba(229,9,20,0.16); color: #ff5b63; border: 1px solid rgba(229,9,20,0.4); padding: 4px 12px; border-radius: 999px; font-weight: 700; font-size: 13px; margin-bottom: 18px; }
    .btn {
      display: block;
      width: 100%;
      padding: 13px 16px;
      border-radius: 12px;
      text-decoration: none;
      font-weight: 700;
      font-size: 14.5px;
      margin-bottom: 10px;
    }
    .btn-primary { background: #E50914; color: #fff; }
    .btn-secondary { background: #232332; color: #fff; border: 1px solid rgba(255,255,255,0.14); }
    .hint { color: #7E7E90; font-size: 11.5px; margin-top: 8px; }
  </style>
</head>
<body>
  <div class="card">
    <div class="brand">Nét Lích</div>
    <div class="sub">WATCH PARTY</div>
    ${poster ? `<img class="poster" src="${poster}" alt="Poster" />` : ''}
    <h1>${escapeHtml(room ? room.roomName : 'Phòng Xem Chung')}</h1>
    <p>${escapeHtml(desc)}</p>
    <div class="code">Mã phòng: #${escapeHtml(rawRoomId)}</div>
    <a id="openAppBtn" class="btn btn-primary" href="${escapeHtml(appDeepLink)}">Mở bằng App Nét Lích</a>
    ${webRoomUrl ? `<a class="btn btn-secondary" href="${escapeHtml(webRoomUrl)}">Xem ngay trên Web</a>` : ''}
    <div class="hint">Nếu Zalo không tự mở app, bấm dấu ⋯ góc trên → "Mở bằng trình duyệt" rồi bấm nút đỏ.</div>
  </div>
  <script>
    (function() {
      var ua = navigator.userAgent || '';
      var isAndroid = /Android/i.test(ua);
      var appLink = ${JSON.stringify(appDeepLink)};
      var intentLink = ${JSON.stringify(androidIntentLink)};
      var btn = document.getElementById('openAppBtn');
      if (isAndroid && btn) {
        btn.href = intentLink;
      }
      setTimeout(function() {
        window.location.href = isAndroid ? intentLink : appLink;
      }, 250);
    })();
  </script>
</body>
</html>`);
  });

  const httpServer = http.createServer(app);
  const io = new Server(httpServer, {
    pingInterval: 25000,
    pingTimeout: 60000,
    cors: {
      origin: '*',
      methods: ['GET', 'POST'],
    },
  });

  function clearHostTimer(room: WatchPartyRoom): void {
    if (room.hostDisconnectTimer) {
      clearTimeout(room.hostDisconnectTimer);
      room.hostDisconnectTimer = null;
    }
    room.disconnectedHostId = null;
  }

  function clearMemberDisconnectTimer(room: WatchPartyRoom, userId: string): void {
    const timer = room.memberDisconnectTimers?.get(userId);
    if (timer) {
      clearTimeout(timer);
      room.memberDisconnectTimers?.delete(userId);
    }
  }

  function clearAllMemberDisconnectTimers(room: WatchPartyRoom): void {
    if (!room.memberDisconnectTimers) return;
    for (const timer of room.memberDisconnectTimers.values()) {
      clearTimeout(timer);
    }
    room.memberDisconnectTimers.clear();
  }

  function notifyAdminRoomUpdated(room: WatchPartyRoom): void {
    if (io.of('/admin').sockets.size === 0) return;
    io.of('/admin').emit('ADMIN_ROOM_UPDATED', serializeRoomForAdmin(state, room));
  }

  function notifyAdminRoomRemoved(roomId: string): void {
    if (io.of('/admin').sockets.size === 0) return;
    io.of('/admin').emit('ADMIN_ROOM_REMOVED', { roomId });
  }

  function notifyAdminDeviceUpdated(device: unknown): void {
    if (!device || io.of('/admin').sockets.size === 0) return;
    io.of('/admin').emit('ADMIN_DEVICE_UPDATED', device);
  }

  function kickBannedTarget(
    target: string,
    banType: 'USER_ID' | 'IP',
    reason: string,
    expiresAt: number
  ): void {
    for (const rawSock of io.sockets.sockets.values()) {
      const sock = rawSock as WatchSocket;
      const sockIp = getSocketClientIp(sock);
      const match =
        (banType === 'USER_ID' && sock.data.userId === target) ||
        (banType === 'IP' && sockIp === target);
      if (!match) continue;

      sock.emit('USER_BANNED', { reason, expiresAt, banType, target });
      if (sock.data.userId && sock.data.roomId) {
        removeMemberFromRoom(sock.data.userId, sock.data.roomId, {
          migrateHostImmediately: true,
          notifyLeave: true,
        });
      }
      if (sock.data.userId) {
        const offline = adminStore.markDeviceOffline(sock.data.userId, sock.id);
        if (offline) notifyAdminDeviceUpdated(offline);
      }
      setTimeout(() => {
        try {
          sock.disconnect(true);
        } catch {
          // ignore
        }
      }, 150);
    }
  }

  function destroyRoom(room: WatchPartyRoom, reason?: string): void {
    clearHostTimer(room);
    clearAllMemberDisconnectTimers(room);
    if (reason) {
      io.to(room.roomId).emit('ROOM_CLOSED', { roomId: room.roomId, reason });
    }
    for (const member of room.members.values()) {
      if (state.userActiveRoomMap.get(member.userId) === room.roomId) {
        state.userActiveRoomMap.delete(member.userId);
      }
      const memberSocket = io.sockets.sockets.get(member.socketId) as WatchSocket | undefined;
      if (memberSocket) {
        memberSocket.leave(room.roomId);
        if (memberSocket.data.roomId === room.roomId) {
          memberSocket.data.roomId = undefined;
        }
      }
    }
    room.members.clear();
    state.roomsMap.delete(room.roomId);
    notifyAdminRoomRemoved(room.roomId);
  }

  function removeMemberFromRoom(
    userId: string,
    roomId: string,
    options: { migrateHostImmediately?: boolean; notifyLeave?: boolean } = {}
  ): void {
    const room = state.roomsMap.get(roomId);
    if (!room) {
      if (state.userActiveRoomMap.get(userId) === roomId) {
        state.userActiveRoomMap.delete(userId);
      }
      return;
    }

    const member = room.members.get(userId);
    clearMemberDisconnectTimer(room, userId);
    if (!member) {
      if (state.userActiveRoomMap.get(userId) === roomId) {
        state.userActiveRoomMap.delete(userId);
      }
      return;
    }

    const memberSocket = io.sockets.sockets.get(member.socketId) as WatchSocket | undefined;
    if (memberSocket) {
      memberSocket.leave(roomId);
      if (memberSocket.data.roomId === roomId) {
        memberSocket.data.roomId = undefined;
      }
    }

    room.members.delete(userId);
    if (state.userActiveRoomMap.get(userId) === roomId) {
      state.userActiveRoomMap.delete(userId);
    }

    if (room.members.size === 0) {
      if (room.isPinned) {
        room.hostId = 'admin';
        notifyAdminRoomUpdated(room);
      } else {
        destroyRoom(room);
      }
      return;
    }

    if (options.notifyLeave !== false) {
      io.to(roomId).emit('USER_LEFT', {
        roomId,
        userId,
        username: member.username,
        memberCount: room.members.size,
      });
      const leaveMsg = state.createSystemMessage(roomId, `${member.username} đã rời phòng`);
      pushRoomMessage(room, leaveMsg);
      io.to(roomId).emit('NEW_MESSAGE', leaveMsg);
    }

    if (room.hostId === userId && options.migrateHostImmediately !== false) {
      clearHostTimer(room);
      const remaining = Array.from(room.members.values());
      const activePool = remaining.filter(
        (m) => !room.memberDisconnectTimers?.has(m.userId)
      );
      const candidates = activePool.length > 0 ? activePool : remaining;
      const nextHost =
        candidates.length > 0
          ? candidates[Math.floor(Math.random() * candidates.length)]
          : null;
      if (nextHost) {
        const oldHostId = room.hostId;
        room.hostId = nextHost.userId;
        io.to(roomId).emit('HOST_MIGRATED', {
          roomId,
          oldHostId,
          newHostId: nextHost.userId,
          newHostName: nextHost.username,
        });
        const hostMsg = state.createSystemMessage(
          roomId,
          `${nextHost.username} đã trở thành chủ phòng mới`
        );
        pushRoomMessage(room, hostMsg);
        io.to(roomId).emit('NEW_MESSAGE', hostMsg);
      } else if (!room.isPinned) {
        destroyRoom(room);
        return;
      }
    }
    notifyAdminRoomUpdated(room);
  }

  function forceCloseOrLeaveUserRoom(userId: string, existingRoomId: string): void {
    const existingRoom = state.roomsMap.get(existingRoomId);
    if (!existingRoom) {
      state.userActiveRoomMap.delete(userId);
      return;
    }
    if (existingRoom.hostId === userId) {
      // Host explicitly chose to close old room and create a new one
      io.to(existingRoomId).emit('ROOM_CLOSED', {
        roomId: existingRoomId,
        reason: 'Host created a new room',
      });
      destroyRoom(existingRoom);
    } else {
      removeMemberFromRoom(userId, existingRoomId, {
        migrateHostImmediately: true,
        notifyLeave: true,
      });
    }
  }

  // Register Admin Panel REST APIs, Public Config APIs, Log Ingest & Socket.IO `/admin` namespace
  registerAdminAndConfigRoutes({
    app,
    io,
    state,
    auth: adminAuth,
    store: adminStore,
    logHub,
    destroyRoom,
    notifyAdminRoomUpdated,
    notifyAdminRoomRemoved,
    notifyAdminDeviceUpdated,
    kickBannedTarget,
    logIngestKey: options.logIngestKey,
    getTurnStatus: () => {
      const configured = Boolean(
        process.env.CLOUDFLARE_TURN_KEY_ID?.trim() && process.env.CLOUDFLARE_TURN_API_TOKEN?.trim()
      );
      const validCache = Boolean(cachedTurnServers && cachedTurnServers.expiresAt > Date.now());
      return {
        configured,
        usingTurn: configured && validCache,
        expiresAt: validCache ? cachedTurnServers!.expiresAt : null,
        serverCount: validCache ? cachedTurnServers!.iceServers.length : fallbackIceServers.length,
      };
    },
    forceRefreshTurn: async () => {
      const res = await resolveIceServers(true);
      return {
        ok: res.source === 'cloudflare' || !res.error,
        source: res.source,
        serverCount: res.iceServers.length,
        expiresAt: res.expiresAt,
        error: res.error,
      };
    },
  });

  // Periodic metrics broadcast to connected Admin Panel clients
  const metricsTimer = setInterval(() => {
    const adminNs = io.of('/admin');
    if (adminNs.sockets.size === 0) return;
    const builder = app.locals.__buildAdminOverview as (() => unknown) | undefined;
    if (builder) {
      adminNs.emit('ADMIN_METRICS_TICK', builder());
    }
  }, options.metricsIntervalMs ?? 5000);
  metricsTimer.unref?.();

  // Global Express error handler -> streams 500 errors to LogHub
  app.use((err: unknown, req: Request, res: Response, _next: NextFunction) => {
    const message = err instanceof Error ? err.message : String(err);
    logHub.log({
      server: 'watch-party',
      level: 'ERROR',
      event: 'HTTP_ERROR',
      message: `${req.method} ${req.path} -> ${message}`,
      meta: { stack: err instanceof Error ? err.stack : undefined },
    });
    if (!res.headersSent) {
      res.status(500).json({ error: 'INTERNAL_SERVER_ERROR', message: 'Lỗi máy chủ nội bộ' });
    }
  });

  function getSocketClientIp(socket: WatchSocket): string {
    const fwd = socket.handshake.headers['x-forwarded-for'];
    if (typeof fwd === 'string' && fwd.trim()) return fwd.split(',')[0].trim();
    return socket.handshake.address || 'unknown';
  }

  app.get('/api/device/status', (req: Request, res: Response) => {
    const deviceId = typeof req.query.deviceId === 'string' ? req.query.deviceId.trim() : undefined;
    const fwd = req.headers['x-forwarded-for'];
    const reqIp =
      typeof fwd === 'string' && fwd.trim()
        ? fwd.split(',')[0].trim()
        : req.ip || req.socket.remoteAddress || 'unknown';
    const activeBan = adminStore.findActiveBan(deviceId, reqIp);
    if (activeBan) {
      res.json({
        banned: true,
        reason: activeBan.reason,
        expiresAt: activeBan.expiresAt,
        banType: activeBan.banType,
      });
      return;
    }
    res.json({ banned: false });
  });

  io.on('connection', (rawSocket) => {
    const socket = rawSocket as WatchSocket;
    const clientIp = getSocketClientIp(socket);

    const ipBan = adminStore.findActiveBan(undefined, clientIp);
    if (ipBan) {
      socket.emit('USER_BANNED', {
        reason: ipBan.reason,
        expiresAt: ipBan.expiresAt,
        banType: ipBan.banType,
        target: ipBan.target,
      });
      setTimeout(() => socket.disconnect(true), 150);
      return;
    }

    socket.on('DEVICE_HELLO', (payload: any, cb?: (res: any) => void) => {
      const deviceId = typeof payload?.deviceId === 'string' ? payload.deviceId.trim() : '';
      if (!deviceId) {
        if (typeof cb === 'function') cb({ ok: false });
        return;
      }
      socket.data.userId = deviceId;
      const activeBan = adminStore.findActiveBan(deviceId, clientIp);
      if (activeBan) {
        const banPayload = {
          banned: true,
          reason: activeBan.reason,
          expiresAt: activeBan.expiresAt,
          banType: activeBan.banType,
        };
        socket.emit('USER_BANNED', banPayload);
        if (typeof cb === 'function') cb(banPayload);
        setTimeout(() => socket.disconnect(true), 150);
        return;
      }

      const rawPlatform = String(payload?.platform || 'unknown').toLowerCase();
      const platform = (
        ['web', 'android', 'ios', 'tv'].includes(rawPlatform) ? rawPlatform : 'unknown'
      ) as 'web' | 'android' | 'ios' | 'tv' | 'unknown';

      const device = adminStore.recordDeviceHello({
        deviceId,
        username: typeof payload?.username === 'string' ? payload.username : undefined,
        platform,
        deviceModel: typeof payload?.deviceModel === 'string' ? payload.deviceModel : undefined,
        appVersion: typeof payload?.appVersion === 'string' ? payload.appVersion : undefined,
        ip: clientIp,
        socketId: socket.id,
      });
      notifyAdminDeviceUpdated(adminStore.getDevice(device.deviceId));
      if (typeof cb === 'function') cb({ ok: true, banned: false });
    });

    socket.on('DEVICE_ACTIVITY', (payload: any) => {
      const deviceId =
        (typeof payload?.deviceId === 'string' ? payload.deviceId.trim() : '') ||
        socket.data.userId ||
        '';
      if (!deviceId) return;
      socket.data.userId = deviceId;

      const activeBan = adminStore.findActiveBan(deviceId, clientIp);
      if (activeBan) {
        socket.emit('USER_BANNED', {
          reason: activeBan.reason,
          expiresAt: activeBan.expiresAt,
          banType: activeBan.banType,
        });
        setTimeout(() => socket.disconnect(true), 150);
        return;
      }

      const rawStatus = String(payload?.status || 'browsing');
      const status = (
        ['browsing', 'watching', 'watch_party'].includes(rawStatus) ? rawStatus : 'browsing'
      ) as 'browsing' | 'watching' | 'watch_party';

      const updated = adminStore.updateDeviceActivity(
        deviceId,
        {
          status,
          movieSlug: typeof payload?.movieSlug === 'string' ? payload.movieSlug : undefined,
          movieTitle: typeof payload?.movieTitle === 'string' ? payload.movieTitle : undefined,
          episodeName: typeof payload?.episodeName === 'string' ? payload.episodeName : undefined,
          posterUrl: typeof payload?.posterUrl === 'string' ? payload.posterUrl : undefined,
          currentTimeSec:
            typeof payload?.currentTimeSec === 'number' ? Math.max(0, Math.floor(payload.currentTimeSec)) : undefined,
          durationSec:
            typeof payload?.durationSec === 'number' ? Math.max(0, Math.floor(payload.durationSec)) : undefined,
          roomId: typeof payload?.roomId === 'string' ? payload.roomId : undefined,
          roomName: typeof payload?.roomName === 'string' ? payload.roomName : undefined,
        },
        {
          username: typeof payload?.username === 'string' ? payload.username : undefined,
          ip: clientIp,
          socketId: socket.id,
        }
      );
      if (updated) {
        notifyAdminDeviceUpdated(adminStore.getDevice(updated.deviceId));
      }
    });

    socket.on('error', (err: unknown) => {
      logHub.log({
        server: 'watch-party',
        level: 'ERROR',
        event: 'SOCKET_ERROR',
        roomId: socket.data.roomId,
        userId: socket.data.userId,
        message: err instanceof Error ? err.message : String(err),
      });
    });

    socket.on('GET_LOBBY_ROOMS', (cb?: (res: { rooms: ReturnType<WatchPartyState['getPublicRooms']> }) => void) => {
      const rooms = state.getPublicRooms();
      socket.emit('LOBBY_ROOMS', { rooms });
      if (typeof cb === 'function') {
        cb({ rooms });
      }
    });

    socket.on('CREATE_ROOM', (payload: CreateRoomPayload, cb?: (res: any) => void) => {
      const remoteCfg = adminStore.getRemoteConfig();
      if (remoteCfg.maintenanceMode || !remoteCfg.features.watchPartyEnabled) {
        const err = {
          code: 'MAINTENANCE',
          message: remoteCfg.maintenanceMessage || 'Watch Party hiện đang bảo trì',
        };
        socket.emit('ROOM_ERROR', err);
        if (typeof cb === 'function') cb({ error: err });
        return;
      }

      const {
        userId,
        username,
        platform = 'unknown',
        movieId,
        episodeId,
        movieTitle,
        posterUrl,
        streamUrl,
        roomName,
        visibility = 'PUBLIC',
        passcode,
        forceCloseOldRoom = false,
      } = payload ?? {};

      const activeBan = adminStore.findActiveBan(userId, clientIp);
      if (activeBan) {
        const err = {
          code: 'BANNED',
          message: `Bạn đang bị tạm chặn: ${activeBan.reason}`,
        };
        socket.emit('ROOM_ERROR', err);
        if (typeof cb === 'function') cb({ error: err });
        return;
      }

      if (!userId || !username || !movieId || !roomName) {
        const err = { code: 'INVALID_PAYLOAD', message: 'Missing required room fields' };
        socket.emit('ROOM_ERROR', err);
        if (typeof cb === 'function') cb({ error: err });
        return;
      }

      if (visibility === 'PRIVATE' && (!passcode || !PASSCODE_REGEX.test(passcode))) {
        const err = {
          code: 'INVALID_PASSCODE_FORMAT',
          message: 'Passcode must be a 4-digit number',
        };
        socket.emit('ROOM_ERROR', err);
        if (typeof cb === 'function') cb({ error: err });
        return;
      }

      const existingRoomId = state.userActiveRoomMap.get(userId);
      if (existingRoomId && state.roomsMap.has(existingRoomId)) {
        if (!forceCloseOldRoom) {
          const err = {
            code: 'ALREADY_HAS_ROOM',
            existingRoomId,
            message: 'You already have an active room',
          };
          socket.emit('ROOM_ERROR', err);
          if (typeof cb === 'function') cb({ error: err });
          return;
        }
        forceCloseOrLeaveUserRoom(userId, existingRoomId);
      } else if (existingRoomId) {
        state.userActiveRoomMap.delete(userId);
      }

      const roomId = state.generateRoomId();
      const now = Date.now();
      const hostMember: RoomMember = {
        userId,
        username,
        socketId: socket.id,
        platform,
        ip: clientIp,
        isMuted: true,
        isForceMuted: false,
        isSpeaking: false,
        joinedAt: now,
      };

      const defaultMax = remoteCfg.watchPartyDefaults.defaultMaxMembers || MAX_ROOM_MEMBERS;
      const room: WatchPartyRoom = {
        roomId,
        roomName: roomName.trim(),
        hostId: userId,
        movieId,
        episodeId,
        movieTitle,
        posterUrl,
        streamUrl,
        visibility,
        passcode: visibility === 'PRIVATE' ? passcode : undefined,
        savedTime: 0,
        isPlaying: false,
        lastUpdatedAt: now,
        stateVersion: 1,
        maxMembers: defaultMax,
        members: new Map([[userId, hostMember]]),
        kickedUsers: new Set(),
        failedPasscodeAttempts: new Map(),
        hostDisconnectTimer: null,
        disconnectedHostId: null,
        recentMessages: [],
        createdAt: now,
      };

      state.roomsMap.set(roomId, room);
      state.userActiveRoomMap.set(userId, roomId);

      adminStore.recordDeviceHello({
        deviceId: userId,
        username,
        platform,
        ip: clientIp,
        socketId: socket.id,
      });
      const devAct = adminStore.updateDeviceActivity(userId, {
        status: 'watch_party',
        movieSlug: movieId,
        movieTitle: movieTitle || movieId,
        episodeName: episodeId,
        posterUrl,
        roomId,
        roomName: room.roomName,
      });
      if (devAct) notifyAdminDeviceUpdated(adminStore.getDevice(userId));

      socket.data.userId = userId;
      socket.data.username = username;
      socket.data.roomId = roomId;
      socket.join(roomId);

      const response = {
        room: state.serializeRoomForMember(room),
        projectedCurrentTime: 0,
        serverTimestamp: now,
      };

      socket.emit('ROOM_CREATED', response);
      if (typeof cb === 'function') cb(response);
      notifyAdminRoomUpdated(room);
      logHub.log({
        server: 'watch-party',
        level: 'INFO',
        event: 'ROOM_CREATED',
        roomId,
        userId,
        message: `${username} tạo phòng "${room.roomName}" (${visibility})`,
      });
    });

    socket.on('JOIN_ROOM', (payload: JoinRoomPayload, cb?: (res: any) => void) => {
      const remoteCfg = adminStore.getRemoteConfig();
      if (remoteCfg.maintenanceMode || !remoteCfg.features.watchPartyEnabled) {
        const err = {
          code: 'MAINTENANCE',
          message: remoteCfg.maintenanceMessage || 'Watch Party hiện đang bảo trì',
        };
        socket.emit('ROOM_ERROR', err);
        if (typeof cb === 'function') cb({ error: err });
        return;
      }

      const { userId, username, passcode, platform = 'unknown' } = payload ?? {};
      const roomId = payload?.roomId?.trim().toUpperCase();

      const activeBan = adminStore.findActiveBan(userId, clientIp);
      if (activeBan) {
        const err = {
          code: 'BANNED',
          message: `Bạn đang bị tạm chặn: ${activeBan.reason}`,
        };
        socket.emit('ROOM_ERROR', err);
        if (typeof cb === 'function') cb({ error: err });
        return;
      }

      if (!userId || !username || !roomId) {
        const err = { code: 'INVALID_PAYLOAD', message: 'Missing userId, username, or roomId' };
        socket.emit('ROOM_ERROR', err);
        if (typeof cb === 'function') cb({ error: err });
        return;
      }

      const room = state.roomsMap.get(roomId);
      if (!room) {
        const err = { code: 'ROOM_NOT_FOUND', message: 'Room not found' };
        socket.emit('ROOM_ERROR', err);
        if (typeof cb === 'function') cb({ error: err });
        return;
      }

      if (room.kickedUsers.has(userId)) {
        const err = { code: 'KICKED_FROM_ROOM', message: 'You have been kicked from this room' };
        socket.emit('ROOM_ERROR', err);
        if (typeof cb === 'function') cb({ error: err });
        return;
      }

      const existingMember = room.members.get(userId);
      const isReconnect = Boolean(existingMember);

      if (!isReconnect) {
        // Atomic capacity check
        if (room.members.size >= room.maxMembers) {
          const err = { code: 'ROOM_FULL', message: 'Room is full (max 5 members)' };
          socket.emit('ROOM_ERROR', err);
          if (typeof cb === 'function') cb({ error: err });
          return;
        }

        // Private passcode & rate-limit check
        if (room.visibility === 'PRIVATE') {
          const rateCheck = state.isPasscodeRateLimited(room, userId);
          if (rateCheck.limited) {
            const err = {
              code: 'RATE_LIMITED',
              message: 'Too many wrong passcode attempts. Locked for 60 seconds.',
              retryAfterMs: rateCheck.retryAfterMs,
            };
            socket.emit('ROOM_ERROR', err);
            if (typeof cb === 'function') cb({ error: err });
            return;
          }

          if (!passcode || passcode !== room.passcode) {
            const attemptResult = state.recordFailedPasscodeAttempt(
              room,
              userId,
              passcodeWindowMs,
              passcodeLockMs,
              maxPasscodeAttempts
            );
            const err = attemptResult.locked
              ? {
                  code: 'RATE_LIMITED',
                  message: 'Too many wrong passcode attempts. Locked for 60 seconds.',
                  retryAfterMs: attemptResult.retryAfterMs,
                }
              : {
                  code: 'INVALID_PASSCODE',
                  message: 'Invalid passcode',
                };
            socket.emit('ROOM_ERROR', err);
            if (typeof cb === 'function') cb({ error: err });
            return;
          }

          state.clearPasscodeAttempts(room, userId);
        }

        // Auto-leave previous room A before joining room B
        const previousRoomId = state.userActiveRoomMap.get(userId);
        if (previousRoomId && previousRoomId !== roomId) {
          removeMemberFromRoom(userId, previousRoomId, {
            migrateHostImmediately: true,
            notifyLeave: true,
          });
        }
      }

      const now = Date.now();
      let member: RoomMember;

      if (existingMember) {
        existingMember.socketId = socket.id;
        existingMember.username = username || existingMember.username;
        if (platform !== 'unknown') existingMember.platform = platform;
        existingMember.ip = clientIp;
        member = existingMember;

        clearMemberDisconnectTimer(room, userId);
        if (room.hostId === userId && room.disconnectedHostId === userId) {
          clearHostTimer(room);
        }
      } else {
        member = {
          userId,
          username,
          socketId: socket.id,
          platform,
          ip: clientIp,
          isMuted: true,
          isForceMuted: false,
          isSpeaking: false,
          joinedAt: now,
        };
        room.members.set(userId, member);
        if (room.hostId === 'admin') {
          room.hostId = userId;
        }
      }

      state.userActiveRoomMap.set(userId, roomId);
      socket.data.userId = userId;
      socket.data.username = username;
      socket.data.roomId = roomId;
      socket.join(roomId);

      // Zero-Disruption Unicast Join:
      // Send ROOM_STATE ONLY to the joining socket. NEVER emit PAUSE or SEEK to existing viewers.
      const projectedCurrentTime = state.computeProjectedTime(room, now);
      const roomStatePayload = {
        room: state.serializeRoomForMember(room),
        projectedCurrentTime,
        serverTimestamp: now,
        isReconnect,
      };
      socket.emit('ROOM_STATE', roomStatePayload);
      if (typeof cb === 'function') cb(roomStatePayload);

      logVoice(
        roomId,
        isReconnect ? 'REJOIN_ROOM' : 'JOIN_ROOM',
        `user=${username}(${userId}) sock=${socket.id} members=${room.members.size}`
      );

      if (isReconnect) {
        // Báo các thành viên khác reset peer cũ của user vừa reconnect để bắt tay voice mới sạch sẽ
        socket.to(roomId).emit('VOICE_PEER_DISCONNECT', {
          roomId,
          userId,
          reason: 'RECONNECT',
        });
      } else {
        socket.to(roomId).emit('USER_JOINED', {
          roomId,
          member,
          memberCount: room.members.size,
        });
        const joinMsg = state.createSystemMessage(roomId, `${username} đã tham gia phòng`);
        pushRoomMessage(room, joinMsg);
        socket.to(roomId).emit('NEW_MESSAGE', joinMsg);
      }
      notifyAdminRoomUpdated(room);

      adminStore.recordDeviceHello({
        deviceId: userId,
        username,
        platform,
        ip: clientIp,
        socketId: socket.id,
      });
      const devAct = adminStore.updateDeviceActivity(userId, {
        status: 'watch_party',
        movieSlug: room.movieId,
        movieTitle: room.movieTitle || room.movieId,
        episodeName: room.episodeId,
        posterUrl: room.posterUrl,
        roomId: room.roomId,
        roomName: room.roomName,
      });
      if (devAct) notifyAdminDeviceUpdated(adminStore.getDevice(userId));
    });

    socket.on('LEAVE_ROOM', (payload?: LeaveRoomPayload) => {
      const userId = socket.data.userId;
      const roomId = payload?.roomId?.trim().toUpperCase() || socket.data.roomId;
      if (!userId || !roomId) return;

      removeMemberFromRoom(userId, roomId, {
        migrateHostImmediately: true,
        notifyLeave: true,
      });
      const devAct = adminStore.updateDeviceActivity(userId, { status: 'browsing' });
      if (devAct) notifyAdminDeviceUpdated(adminStore.getDevice(userId));
    });

    socket.on('PLAYER_EVENT', (payload: PlayerEventPayload) => {
      const userId = socket.data.userId;
      const roomId = payload?.roomId?.trim().toUpperCase();
      if (!userId || !roomId) return;

      const room = state.roomsMap.get(roomId);
      if (!room) return;

      if (room.hostId !== userId) {
        socket.emit('ROOM_ERROR', {
          code: 'NOT_HOST',
          message: 'Only the host can control playback',
        });
        return;
      }

      const now = Date.now();
      room.savedTime = typeof payload.currentTime === 'number' ? payload.currentTime : room.savedTime;
      if (payload.type === 'PLAY') {
        room.isPlaying = true;
      } else if (payload.type === 'PAUSE') {
        room.isPlaying = false;
      }
      room.lastUpdatedAt = now;
      room.stateVersion += 1;

      socket.to(roomId).emit('SYNC_PLAYER', {
        roomId,
        type: payload.type,
        currentTime: room.savedTime,
        isPlaying: room.isPlaying,
        stateVersion: room.stateVersion,
        hostId: room.hostId,
        clientTimestamp: payload.clientTimestamp,
        serverTimestamp: now,
      });
      notifyAdminRoomUpdated(room);
    });

    socket.on('HOST_CHANGE_MOVIE', (payload: HostChangeMoviePayload) => {
      const userId = socket.data.userId;
      const roomId = payload?.roomId?.trim().toUpperCase();
      if (!userId || !roomId) return;

      const room = state.roomsMap.get(roomId);
      if (!room) return;

      if (room.hostId !== userId) {
        socket.emit('ROOM_ERROR', {
          code: 'NOT_HOST',
          message: 'Only the host can change the movie',
        });
        return;
      }

      const now = Date.now();
      room.movieId = payload.newMovieId;
      room.episodeId = payload.episodeId;
      room.movieTitle = payload.movieTitle;
      room.posterUrl = payload.posterUrl;
      room.streamUrl = payload.streamUrl;
      room.savedTime = 0;
      room.isPlaying = true;
      room.lastUpdatedAt = now;
      room.stateVersion += 1;

      io.to(roomId).emit('MOVIE_CHANGED', {
        roomId,
        movieId: room.movieId,
        episodeId: room.episodeId,
        movieTitle: room.movieTitle,
        posterUrl: room.posterUrl,
        streamUrl: room.streamUrl,
        savedTime: 0,
        isPlaying: true,
        stateVersion: room.stateVersion,
        serverTimestamp: now,
      });

      const titleLabel = room.movieTitle || room.movieId;
      const changeMsg = state.createSystemMessage(roomId, `Chủ phòng đã chuyển sang: ${titleLabel}`);
      pushRoomMessage(room, changeMsg);
      io.to(roomId).emit('NEW_MESSAGE', changeMsg);
      notifyAdminRoomUpdated(room);

      for (const m of room.members.values()) {
        const devAct = adminStore.updateDeviceActivity(m.userId, {
          status: 'watch_party',
          movieSlug: room.movieId,
          movieTitle: room.movieTitle || room.movieId,
          episodeName: room.episodeId,
          posterUrl: room.posterUrl,
          roomId: room.roomId,
          roomName: room.roomName,
        });
        if (devAct) notifyAdminDeviceUpdated(adminStore.getDevice(m.userId));
      }
    });

    socket.on('HOST_MODERATION', (payload: HostModerationPayload) => {
      const userId = socket.data.userId;
      const roomId = payload?.roomId?.trim().toUpperCase();
      const { targetUserId, action } = payload ?? {};
      if (!userId || !roomId || !targetUserId || !action) return;

      const room = state.roomsMap.get(roomId);
      if (!room) return;

      if (room.hostId !== userId) {
        socket.emit('ROOM_ERROR', {
          code: 'NOT_HOST',
          message: 'Only the host can moderate members',
        });
        return;
      }

      const target = room.members.get(targetUserId);
      if (!target) return;

      switch (action) {
        case 'MUTE_MIC': {
          target.isForceMuted = true;
          target.isMuted = true;
          target.isSpeaking = false;
          io.to(roomId).emit('MODERATION_APPLIED', {
            roomId,
            targetUserId,
            action: 'MUTE_MIC',
            byUserId: userId,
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
          target.isForceMuted = false;
          io.to(roomId).emit('MODERATION_APPLIED', {
            roomId,
            targetUserId,
            action: 'UNMUTE_MIC',
            byUserId: userId,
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
          if (targetUserId === userId) return;
          const targetSocket = io.sockets.sockets.get(target.socketId) as WatchSocket | undefined;

          room.kickedUsers.add(targetUserId);
          room.members.delete(targetUserId);
          if (state.userActiveRoomMap.get(targetUserId) === roomId) {
            state.userActiveRoomMap.delete(targetUserId);
          }

          const moderationPayload = {
            roomId,
            targetUserId,
            action: 'KICK' as const,
            byUserId: userId,
            memberCount: room.members.size,
          };

          if (targetSocket) {
            targetSocket.emit('MODERATION_APPLIED', moderationPayload);
            targetSocket.leave(roomId);
            if (targetSocket.data.roomId === roomId) {
              targetSocket.data.roomId = undefined;
            }
          }

          io.to(roomId).emit('MODERATION_APPLIED', moderationPayload);
          io.to(roomId).emit('VOICE_PEER_DISCONNECT', {
            roomId,
            userId: targetUserId,
          });
          io.to(roomId).emit(
            'NEW_MESSAGE',
            state.createSystemMessage(roomId, `${target.username} đã bị mời ra khỏi phòng`)
          );
          break;
        }
        case 'TRANSFER_HOST': {
          if (targetUserId === userId) return;
          const oldHostId = room.hostId;
          room.hostId = targetUserId;
          clearHostTimer(room);

          io.to(roomId).emit('MODERATION_APPLIED', {
            roomId,
            targetUserId,
            action: 'TRANSFER_HOST',
            byUserId: oldHostId,
          });
          io.to(roomId).emit('HOST_MIGRATED', {
            roomId,
            oldHostId,
            newHostId: targetUserId,
            newHostName: target.username,
          });
          io.to(roomId).emit(
            'NEW_MESSAGE',
            state.createSystemMessage(roomId, `${target.username} đã được chuyển quyền chủ phòng`)
          );
          break;
        }
      }
      notifyAdminRoomUpdated(room);
    });

    socket.on(
      'HOST_UPDATE_VISIBILITY',
      (payload: HostUpdateVisibilityPayload, cb?: (res: any) => void) => {
        const userId = socket.data.userId;
        const roomId = payload?.roomId?.trim().toUpperCase();
        const nextVisibility = payload?.visibility;
        const passcode = typeof payload?.passcode === 'string' ? payload.passcode.trim() : '';

        if (!userId || !roomId || (nextVisibility !== 'PUBLIC' && nextVisibility !== 'PRIVATE')) {
          const err = { code: 'INVALID_PAYLOAD', message: 'Thiếu thông tin chế độ phòng' };
          socket.emit('ROOM_ERROR', err);
          if (typeof cb === 'function') cb({ error: err });
          return;
        }

        const room = state.roomsMap.get(roomId);
        if (!room) {
          const err = { code: 'ROOM_NOT_FOUND', message: 'Phòng không tồn tại' };
          socket.emit('ROOM_ERROR', err);
          if (typeof cb === 'function') cb({ error: err });
          return;
        }

        if (room.hostId !== userId) {
          const err = {
            code: 'NOT_HOST',
            message: 'Chỉ chủ phòng mới có thể chuyển đổi chế độ phòng',
          };
          socket.emit('ROOM_ERROR', err);
          if (typeof cb === 'function') cb({ error: err });
          return;
        }

        if (nextVisibility === 'PRIVATE') {
          if (!PASSCODE_REGEX.test(passcode)) {
            const err = {
              code: 'INVALID_PASSCODE_FORMAT',
              message: 'Mã PIN phải gồm đúng 4 chữ số',
            };
            socket.emit('ROOM_ERROR', err);
            if (typeof cb === 'function') cb({ error: err });
            return;
          }
          room.visibility = 'PRIVATE';
          room.passcode = passcode;
        } else {
          room.visibility = 'PUBLIC';
          room.passcode = undefined;
        }

        room.failedPasscodeAttempts.clear();
        room.stateVersion += 1;
        const now = Date.now();

        const visibilityPayload = {
          roomId,
          visibility: room.visibility,
          requiresPasscode: room.visibility === 'PRIVATE',
          stateVersion: room.stateVersion,
          serverTimestamp: now,
        };

        io.to(roomId).emit('ROOM_VISIBILITY_CHANGED', visibilityPayload);

        const sysText =
          room.visibility === 'PRIVATE'
            ? 'Chủ phòng đã chuyển phòng sang Riêng tư (đã cài mã PIN & bật kho phim 18+)'
            : 'Chủ phòng đã chuyển phòng sang Công khai';
        const sysMsg = state.createSystemMessage(roomId, sysText);
        pushRoomMessage(room, sysMsg);
        io.to(roomId).emit('NEW_MESSAGE', sysMsg);

        notifyAdminRoomUpdated(room);
        logHub.log({
          server: 'watch-party',
          level: 'INFO',
          event: 'ROOM_VISIBILITY_CHANGED',
          roomId,
          userId,
          message: `Phòng "${room.roomName}" chuyển sang ${room.visibility}`,
        });

        if (typeof cb === 'function') {
          cb({ ok: true, ...visibilityPayload });
        }
      }
    );

    socket.on('HOST_HEARTBEAT', (payload: HostHeartbeatPayload) => {
      const userId = socket.data.userId;
      const roomId = payload?.roomId?.trim().toUpperCase();
      if (!userId || !roomId) return;

      const room = state.roomsMap.get(roomId);
      if (!room || room.hostId !== userId) return;

      if (typeof payload.currentTime === 'number') {
        room.savedTime = payload.currentTime;
      }
      if (typeof payload.isPlaying === 'boolean') {
        room.isPlaying = payload.isPlaying;
      }
      room.lastUpdatedAt = Date.now();
    });

    socket.on('CHAT_MESSAGE', (payload: ChatMessagePayload) => {
      const userId = socket.data.userId;
      const roomId = payload?.roomId?.trim().toUpperCase() || socket.data.roomId;
      if (!userId || !roomId || !payload?.content) return;

      const room = state.roomsMap.get(roomId);
      const member = room?.members.get(userId);
      if (!room || !member) return;

      const message = {
        id: uuidv4(),
        roomId,
        type: payload.type === 'REACTION' ? ('REACTION' as const) : ('TEXT' as const),
        content: payload.content,
        senderId: member.userId,
        senderName: member.username,
        userId: member.userId,
        username: member.username,
        timestamp: Date.now(),
      };

      pushRoomMessage(room, message);
      io.to(roomId).emit('NEW_MESSAGE', message);
      notifyAdminRoomUpdated(room);
    });

    socket.on('PING_SYNC', (payload: PingSyncPayload, cb?: (res: any) => void) => {
      const reply = {
        clientSentAt: payload?.clientSentAt ?? Date.now(),
        serverTimestamp: Date.now(),
      };
      socket.emit('PONG_SYNC', reply);
      if (typeof cb === 'function') {
        cb(reply);
      }
    });

    socket.on('VOICE_STATE', (payload: VoiceStatePayload) => {
      const userId = socket.data.userId;
      const roomId = payload?.roomId?.trim().toUpperCase() || socket.data.roomId;
      if (!userId || !roomId) return;

      const room = state.roomsMap.get(roomId);
      const member = room?.members.get(userId);
      if (!room || !member) return;

      if (member.isForceMuted) {
        member.isMuted = true;
        member.isSpeaking = false;
      } else {
        member.isMuted = Boolean(payload.isMuted);
        member.isSpeaking = member.isMuted ? false : Boolean(payload.isSpeaking);
      }

      logVoice(
        roomId,
        'VOICE_STATE',
        `user=${member.username}(${member.userId}) muted=${member.isMuted} speaking=${member.isSpeaking} forceMuted=${member.isForceMuted}`
      );

      io.to(roomId).emit('USER_VOICE_STATE', {
        roomId,
        userId: member.userId,
        isMuted: member.isMuted,
        isForceMuted: member.isForceMuted,
        isSpeaking: member.isSpeaking,
      });
      notifyAdminRoomUpdated(room);
    });

    socket.on('VOICE_SIGNAL', (payload: VoiceSignalPayload) => {
      const userId = socket.data.userId;
      const roomId = payload?.roomId?.trim().toUpperCase() || socket.data.roomId;
      const targetUserId = payload?.targetUserId;
      if (!userId || !roomId || !targetUserId) {
        logVoice(roomId || '-', 'VOICE_SIGNAL_DROP', `missing fields from=${userId} to=${targetUserId}`);
        return;
      }

      const room = state.roomsMap.get(roomId);
      if (!room || !room.members.has(userId)) {
        logVoice(roomId, 'VOICE_SIGNAL_DROP', `sender_not_in_room from=${userId} to=${targetUserId}`);
        return;
      }

      const targetMember = room.members.get(targetUserId);
      if (!targetMember) {
        logVoice(roomId, 'VOICE_SIGNAL_DROP', `target_not_found from=${userId} to=${targetUserId}`);
        return;
      }

      const sig = payload.signal as { type?: string; candidate?: { candidate?: string } } | undefined;
      const sigType = sig?.type || 'unknown';
      if (sigType === 'candidate') {
        const candStr = sig?.candidate?.candidate || '';
        const typMatch = /\btyp\s+(host|srflx|prflx|relay)\b/.exec(candStr);
        const candType = typMatch ? typMatch[1] : 'empty';
        if (candType === 'relay' || candType === 'srflx') {
          logVoice(roomId, 'VOICE_ICE', `${userId} -> ${targetUserId} (${candType})`);
        }
      } else {
        logVoice(roomId, 'VOICE_SIGNAL', `${sigType.toUpperCase()} ${userId} -> ${targetUserId} (targetSock=${targetMember.socketId})`);
      }

      io.to(targetMember.socketId).emit('VOICE_SIGNAL', {
        roomId,
        fromUserId: userId,
        targetUserId,
        signal: payload.signal,
      });
    });

    socket.on('disconnect', () => {
      const userId = socket.data.userId;
      const roomId = socket.data.roomId;
      if (userId) {
        const offline = adminStore.markDeviceOffline(userId, socket.id);
        if (offline) notifyAdminDeviceUpdated(adminStore.getDevice(userId));
      }
      if (!userId || !roomId) return;

      const room = state.roomsMap.get(roomId);
      if (!room) return;

      const member = room.members.get(userId);
      if (!member || member.socketId !== socket.id) {
        // Member already reconnected with a newer socket
        return;
      }

      logVoice(
        roomId,
        'DISCONNECT',
        `user=${member.username}(${userId}) role=${room.hostId === userId ? 'HOST' : 'VIEWER'} sock=${socket.id} graceMs=${room.hostId === userId ? hostMigrationGraceMs : viewerDisconnectGraceMs}`
      );

      if (room.hostId === userId) {
        // Mặc định chuyển quyền chủ phòng NGAY LẬP TỨC (graceMs = 0) cho member random khi chủ phòng mất kết nối / tắt app / reload web
        clearHostTimer(room);
        if (hostMigrationGraceMs <= 0) {
          removeMemberFromRoom(userId, roomId, {
            migrateHostImmediately: true,
            notifyLeave: true,
          });
          return;
        }
        room.disconnectedHostId = userId;
        room.hostDisconnectTimer = setTimeout(() => {
          room.hostDisconnectTimer = null;
          if (!state.roomsMap.has(roomId)) return;
          if (room.disconnectedHostId !== userId) return;
          removeMemberFromRoom(userId, roomId, {
            migrateHostImmediately: true,
            notifyLeave: true,
          });
        }, hostMigrationGraceMs);
      } else {
        // Viewer disconnected: wait grace period (45s default) for network/proxy reconnect
        // before kicking them out of the room
        clearMemberDisconnectTimer(room, userId);
        if (!room.memberDisconnectTimers) {
          room.memberDisconnectTimers = new Map();
        }
        const disconnectedSocketId = socket.id;
        const timer = setTimeout(() => {
          room.memberDisconnectTimers?.delete(userId);
          if (!state.roomsMap.has(roomId)) return;
          const current = room.members.get(userId);
          if (!current || current.socketId !== disconnectedSocketId) return;
          removeMemberFromRoom(userId, roomId, {
            migrateHostImmediately: false,
            notifyLeave: true,
          });
        }, viewerDisconnectGraceMs);
        room.memberDisconnectTimers.set(userId, timer);
      }
      notifyAdminRoomUpdated(room);
    });
  });

  function listen(port = Number(process.env.PORT) || 4000): Promise<number> {
    return new Promise((resolve) => {
      httpServer.listen(port, () => {
        const addr = httpServer.address();
        const boundPort = typeof addr === 'object' && addr ? addr.port : port;
        resolve(boundPort);
      });
    });
  }

  function close(): Promise<void> {
    clearInterval(metricsTimer);
    for (const room of state.roomsMap.values()) {
      clearHostTimer(room);
      clearAllMemberDisconnectTimers(room);
    }
    state.roomsMap.clear();
    state.userActiveRoomMap.clear();
    return new Promise((resolve, reject) => {
      io.close((err) => {
        if (err) {
          reject(err);
          return;
        }
        resolve();
      });
    });
  }

  return { app, httpServer, io, state, adminAuth, adminStore, logHub, listen, close };
}
