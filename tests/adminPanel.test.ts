import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { io as createClient, type Socket } from 'socket.io-client';
import { createWatchPartyServer, type WatchPartyServerInstance } from '../src/server.js';

function waitForEvent<T = any>(socket: Socket, event: string, timeoutMs = 3000): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.off(event, handler);
      reject(new Error(`Timed out waiting for event "${event}"`));
    }, timeoutMs);
    const handler = (data: T) => {
      clearTimeout(timer);
      resolve(data);
    };
    socket.once(event, handler);
  });
}

describe('Admin Panel API & Realtime Integration Tests', () => {
  let server: WatchPartyServerInstance;
  let port: number;
  const sockets: Socket[] = [];

  function trackSocket(s: Socket): Socket {
    sockets.push(s);
    return s;
  }

  async function adminLogin(passcode = 'super-secret-999'): Promise<string> {
    const res = await fetch(`http://127.0.0.1:${port}/api/admin/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ passcode }),
    });
    assert.equal(res.status, 200);
    const data = (await res.json()) as { token: string };
    return data.token;
  }

  beforeEach(async () => {
    server = createWatchPartyServer({
      hostMigrationGraceMs: 250,
      adminAuth: {
        passcode: 'super-secret-999',
        jwtSecret: 'test-jwt-secret-key',
        privatePin: '8899',
        maxLoginAttempts: 3,
        lockoutMs: 30_000,
      },
      adminStore: {
        persistenceMode: 'memory',
      },
      logIngestKey: 'ingest-secret-key',
    });
    port = await server.listen(0);
  });

  afterEach(async () => {
    for (const s of sockets) {
      if (s.connected) s.disconnect();
    }
    sockets.length = 0;
    await server.close();
  });

  it('Security: blocks unauthenticated requests, enforces brute-force lockout, and revokes token on logout', async () => {
    // Unauthenticated request -> 401
    const unauth = await fetch(`http://127.0.0.1:${port}/api/admin/rooms`);
    assert.equal(unauth.status, 401);

    // Unauthenticated /admin socket -> rejected
    const badSock = trackSocket(
      createClient(`http://127.0.0.1:${port}/admin`, {
        transports: ['websocket'],
        reconnection: false,
      })
    );
    const sockErr = await waitForEvent<Error>(badSock, 'connect_error');
    assert.match(String(sockErr?.message || sockErr), /UNAUTHORIZED/);

    // Brute-force protection (maxLoginAttempts = 3)
    for (let i = 1; i <= 2; i++) {
      const r = await fetch(`http://127.0.0.1:${port}/api/admin/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ passcode: 'wrong' }),
      });
      assert.equal(r.status, 401);
    }
    const locked = await fetch(`http://127.0.0.1:${port}/api/admin/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ passcode: 'wrong' }),
    });
    assert.equal(locked.status, 429);

    // Clear rate-limit for subsequent valid login test
    server.adminAuth.clearLoginAttempts('::ffff:127.0.0.1');
    server.adminAuth.clearLoginAttempts('127.0.0.1');
    server.adminAuth.clearLoginAttempts('::1');

    const token = await adminLogin();
    const okRes = await fetch(`http://127.0.0.1:${port}/api/admin/overview`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(okRes.status, 200);

    // Logout immediately revokes token
    const logoutRes = await fetch(`http://127.0.0.1:${port}/api/admin/auth/logout`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(logoutRes.status, 200);

    const afterLogout = await fetch(`http://127.0.0.1:${port}/api/admin/overview`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(afterLogout.status, 401);
  });

  it('Room Management: Admin creates room, inspects joined users realtime, moderates, and closes room', async () => {
    const token = await adminLogin();

    // Connect realtime /admin socket
    const adminSock = trackSocket(
      createClient(`http://127.0.0.1:${port}/admin`, {
        transports: ['websocket'],
        auth: { token },
      })
    );
    await waitForEvent(adminSock, 'ADMIN_ROOMS_SNAPSHOT');

    // Admin creates a PRIVATE pinned room
    const createRes = await fetch(`http://127.0.0.1:${port}/api/admin/rooms`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        roomName: 'Admin VIP Cinema',
        visibility: 'PRIVATE',
        passcode: '5678',
        maxMembers: 12,
        movieTitle: 'Dune Part Two',
        streamUrl: 'https://example.com/dune.m3u8',
        isPinned: true,
      }),
    });
    assert.equal(createRes.status, 201);
    const { room } = (await createRes.json()) as any;
    assert.equal(room.passcode, '5678');
    assert.equal(room.maxMembers, 12);
    assert.equal(room.isPinned, true);

    // Client joins Admin-created room
    const viewer = trackSocket(
      createClient(`http://127.0.0.1:${port}`, { transports: ['websocket'] })
    );
    await waitForEvent(viewer, 'connect');

    const adminUpdateP = waitForEvent(adminSock, 'ADMIN_ROOM_UPDATED');
    const joinedP = waitForEvent(viewer, 'ROOM_STATE');
    viewer.emit('JOIN_ROOM', {
      userId: 'guest-42',
      username: 'Minh',
      platform: 'web',
      roomId: room.roomId,
      passcode: '5678',
    });
    const [updatedRoom] = await Promise.all([adminUpdateP, joinedP]);
    assert.equal(updatedRoom.members.length, 1);
    assert.equal(updatedRoom.members[0].username, 'Minh');
    assert.equal(updatedRoom.members[0].platform, 'web');

    // Admin inspects room detail
    const detailRes = await fetch(`http://127.0.0.1:${port}/api/admin/rooms/${room.roomId}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(detailRes.status, 200);
    const detailBody = (await detailRes.json()) as any;
    assert.equal(detailBody.room.members.length, 1);

    // Admin closes room -> viewer receives ROOM_CLOSED
    const closedP = waitForEvent(viewer, 'ROOM_CLOSED');
    const removedP = waitForEvent(adminSock, 'ADMIN_ROOM_REMOVED');
    const delRes = await fetch(`http://127.0.0.1:${port}/api/admin/rooms/${room.roomId}`, {
      method: 'DELETE',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ reason: 'Bảo trì phòng' }),
    });
    assert.equal(delRes.status, 200);
    const [closedEvt, removedEvt] = await Promise.all([closedP, removedP]);
    assert.equal(closedEvt.reason, 'Bảo trì phòng');
    assert.equal(removedEvt.roomId, room.roomId);
  });

  it('Movie APIs: CRUD + strict isolation between PUBLIC and PRIVATE_18PLUS + SSRF guard', async () => {
    const token = await adminLogin();

    // SSRF guard blocks localhost
    const ssrfRes = await fetch(`http://127.0.0.1:${port}/api/admin/movie-apis`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        name: 'Bad SSRF',
        scope: 'PUBLIC',
        baseUrl: 'http://127.0.0.1:8080/internal',
      }),
    });
    assert.equal(ssrfRes.status, 400);

    // Create a new PRIVATE_18PLUS API
    const privCreate = await fetch(`http://127.0.0.1:${port}/api/admin/movie-apis`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        name: 'Private Source 2',
        scope: 'PRIVATE_18PLUS',
        adapterType: 'topxx_v1',
        baseUrl: 'https://private-example.test/api/v1',
        priority: 2,
      }),
    });
    assert.equal(privCreate.status, 201);
    const { api: privApi } = (await privCreate.json()) as any;

    // Public bootstrap MUST NEVER leak PRIVATE_18PLUS APIs
    const bootRes = await fetch(`http://127.0.0.1:${port}/api/config/bootstrap`);
    assert.equal(bootRes.status, 200);
    const boot = (await bootRes.json()) as any;
    assert.ok(boot.movieApis.length >= 1);
    assert.equal(
      boot.movieApis.some((a: any) => a.scope === 'PRIVATE_18PLUS' || a.id === privApi.id),
      false
    );

    // Private API endpoint rejects without valid PRIVATE roomId
    const privNoRoom = await fetch(`http://127.0.0.1:${port}/api/config/movie-apis/private`);
    assert.equal(privNoRoom.status, 403);

    // Create a PRIVATE room -> now /api/config/movie-apis/private?roomId=... succeeds
    const roomRes = await fetch(`http://127.0.0.1:${port}/api/admin/rooms`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        roomName: 'Private Test',
        visibility: 'PRIVATE',
        passcode: '1111',
      }),
    });
    const { room } = (await roomRes.json()) as any;
    const privOk = await fetch(
      `http://127.0.0.1:${port}/api/config/movie-apis/private?roomId=${room.roomId}`
    );
    assert.equal(privOk.status, 200);
    const privList = (await privOk.json()) as any;
    assert.ok(privList.apis.some((a: any) => a.id === privApi.id));

    // Delete the added API
    const delApi = await fetch(`http://127.0.0.1:${port}/api/admin/movie-apis/${privApi.id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(delApi.status, 200);
  });

  it('Realtime Error Logs & Temp-Ban enforcement', async () => {
    const token = await adminLogin();

    const adminSock = trackSocket(
      createClient(`http://127.0.0.1:${port}/admin`, {
        transports: ['websocket'],
        auth: { token },
      })
    );
    await waitForEvent(adminSock, 'ADMIN_ROOMS_SNAPSHOT');

    // Stream client Voice Chat error realtime
    const logEventP = waitForEvent(adminSock, 'ADMIN_LOG_NEW');
    const reportRes = await fetch(`http://127.0.0.1:${port}/api/logs/client-error`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        platform: 'web',
        category: 'voice',
        level: 'ERROR',
        event: 'WEBRTC_ICE_FAILED',
        roomId: 'ROOM99',
        message: 'ICE failed for peer-1',
      }),
    });
    assert.equal(reportRes.status, 201);
    const streamed = await logEventP;
    assert.equal(streamed.server, 'voice-chat');
    assert.equal(streamed.level, 'ERROR');
    assert.equal(streamed.roomId, 'ROOM99');

    // External server log ingest requires valid key
    const badIngest = await fetch(`http://127.0.0.1:${port}/api/logs/ingest`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-log-ingest-key': 'wrong' },
      body: JSON.stringify({ server: 'relay-1', message: 'boom' }),
    });
    assert.equal(badIngest.status, 401);

    const goodIngest = await fetch(`http://127.0.0.1:${port}/api/logs/ingest`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-log-ingest-key': 'ingest-secret-key' },
      body: JSON.stringify({ server: 'relay-1', level: 'FATAL', event: 'CRASH', message: 'OOM' }),
    });
    assert.equal(goodIngest.status, 201);

    // Temp-ban blocks user from creating rooms
    const banRes = await fetch(`http://127.0.0.1:${port}/api/admin/bans`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        target: 'troll-user',
        banType: 'USER_ID',
        durationMinutes: 10,
        reason: 'Spam',
      }),
    });
    assert.equal(banRes.status, 201);

    const trollSock = trackSocket(
      createClient(`http://127.0.0.1:${port}`, { transports: ['websocket'] })
    );
    await waitForEvent(trollSock, 'connect');
    const banErrP = waitForEvent(trollSock, 'ROOM_ERROR');
    trollSock.emit('CREATE_ROOM', {
      userId: 'troll-user',
      username: 'Troll',
      movieId: 'm1',
      roomName: 'Spam Room',
      visibility: 'PUBLIC',
    });
    const banErr = await banErrP;
    assert.equal(banErr.code, 'BANNED');
  });
});
