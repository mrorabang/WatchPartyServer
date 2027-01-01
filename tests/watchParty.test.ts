import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { io as createClient, type Socket } from 'socket.io-client';
import { createWatchPartyServer, type WatchPartyServerInstance } from '../src/server.js';

function connectClient(port: number): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const client = createClient(`http://127.0.0.1:${port}`, {
      transports: ['websocket'],
      forceNew: true,
    });
    client.once('connect', () => resolve(client));
    client.once('connect_error', reject);
  });
}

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

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('WatchPartyServer Integration Tests', () => {
  let server: WatchPartyServerInstance;
  let port: number;
  const clients: Socket[] = [];

  async function spawnClient(): Promise<Socket> {
    const c = await connectClient(port);
    clients.push(c);
    return c;
  }

  beforeEach(async () => {
    server = createWatchPartyServer({
      hostMigrationGraceMs: 250,
      passcodeWindowMs: 60_000,
      passcodeLockMs: 60_000,
      maxPasscodeAttempts: 5,
    });
    port = await server.listen(0);
  });

  afterEach(async () => {
    for (const c of clients) {
      if (c.connected) c.disconnect();
    }
    clients.length = 0;
    await server.close();
  });

  it('REST endpoints: /health, /api/rooms/public, /api/rooms/:roomId/info (no passcode leak)', async () => {
    const healthRes = await fetch(`http://127.0.0.1:${port}/health`);
    assert.equal(healthRes.status, 200);
    const health = (await healthRes.json()) as any;
    assert.equal(health.status, 'ok');
    assert.equal(health.activeRooms, 0);

    const baseUrl = `http://127.0.0.1:${port}`;
    const host = await spawnClient();
    const pubPromise = waitForEvent(host, 'ROOM_CREATED');
    host.emit('CREATE_ROOM', {
      userId: 'u1',
      username: 'Alice',
      movieId: 'mov-1',
      movieTitle: 'Inception',
      roomName: 'Public Movie Night',
      visibility: 'PUBLIC',
    });
    const pubCreated = await pubPromise;

    const host2 = await spawnClient();
    const privPromise = waitForEvent(host2, 'ROOM_CREATED');
    host2.emit('CREATE_ROOM', {
      userId: 'u2',
      username: 'Bob',
      movieId: 'mov-2',
      movieTitle: 'Interstellar',
      roomName: 'Secret Room',
      visibility: 'PRIVATE',
      passcode: '4321',
    });
    const privCreated = await privPromise;

    // Lobby list contains both PUBLIC and PRIVATE rooms and never leaks passcode
    const publicRes = await fetch(`http://127.0.0.1:${port}/api/rooms/public`);
    assert.equal(publicRes.status, 200);
    const publicBody = (await publicRes.json()) as any;
    assert.equal(publicBody.rooms.length, 2);
    const pubItem = publicBody.rooms.find((r: any) => r.roomId === pubCreated.room.roomId);
    const privItem = publicBody.rooms.find((r: any) => r.roomId === privCreated.room.roomId);
    assert.ok(pubItem);
    assert.ok(privItem);
    assert.equal(pubItem.memberCount, 1);
    assert.equal(pubItem.maxMembers, 5);
    assert.equal('passcode' in pubItem, false);
    assert.equal('passcode' in privItem, false);

    // Private room info returns requiresPasscode: true and never passcode
    const infoRes = await fetch(`http://127.0.0.1:${port}/api/rooms/${privCreated.room.roomId}/info`);
    assert.equal(infoRes.status, 200);
    const infoBody = (await infoRes.json()) as any;
    assert.equal(infoBody.requiresPasscode, true);
    assert.equal('passcode' in infoBody, false);

    // Missing room returns 404
    const missingRes = await fetch(`http://127.0.0.1:${port}/api/rooms/NOPE99/info`);
    assert.equal(missingRes.status, 404);
  });

  it('Edge Case 1: 1-room-per-user (ALREADY_HAS_ROOM, forceCloseOldRoom, auto-leave on JOIN_ROOM)', async () => {
    const baseUrl = `http://127.0.0.1:${port}`;
    const host = await spawnClient();
    const viewer = await spawnClient();

    // Host creates Room A
    const createdAPromise = waitForEvent(host, 'ROOM_CREATED');
    host.emit('CREATE_ROOM', {
      userId: 'host1',
      username: 'HostOne',
      movieId: 'm1',
      roomName: 'Room A',
      visibility: 'PUBLIC',
    });
    const roomA = (await createdAPromise).room;

    // Viewer joins Room A
    const viewerStateA = waitForEvent(viewer, 'ROOM_STATE');
    viewer.emit('JOIN_ROOM', {
      userId: 'viewer1',
      username: 'ViewerOne',
      roomId: roomA.roomId,
    });
    await viewerStateA;

    // Host tries to create Room B without forceCloseOldRoom -> ALREADY_HAS_ROOM
    const errPromise = waitForEvent(host, 'ROOM_ERROR');
    host.emit('CREATE_ROOM', {
      userId: 'host1',
      username: 'HostOne',
      movieId: 'm2',
      roomName: 'Room B',
      visibility: 'PUBLIC',
    });
    const err = await errPromise;
    assert.equal(err.code, 'ALREADY_HAS_ROOM');
    assert.equal(err.existingRoomId, roomA.roomId);

    // Host creates Room B with forceCloseOldRoom: true -> viewer gets ROOM_CLOSED for Room A
    const closedPromise = waitForEvent(viewer, 'ROOM_CLOSED');
    const createdBPromise = waitForEvent(host, 'ROOM_CREATED');
    host.emit('CREATE_ROOM', {
      userId: 'host1',
      username: 'HostOne',
      movieId: 'm2',
      roomName: 'Room B',
      visibility: 'PUBLIC',
      forceCloseOldRoom: true,
    });
    const [closedEvt, createdB] = await Promise.all([closedPromise, createdBPromise]);
    assert.equal(closedEvt.roomId, roomA.roomId);
    assert.notEqual(createdB.room.roomId, roomA.roomId);

    // Host 2 creates Room C; Viewer joins Room B then joins Room C -> auto-leaves Room B
    const host2 = await spawnClient();
    const createdCPromise = waitForEvent(host2, 'ROOM_CREATED');
    host2.emit('CREATE_ROOM', {
      userId: 'host2',
      username: 'HostTwo',
      movieId: 'm3',
      roomName: 'Room C',
      visibility: 'PUBLIC',
    });
    const roomC = (await createdCPromise).room;

    const viewerJoinB = waitForEvent(viewer, 'ROOM_STATE');
    viewer.emit('JOIN_ROOM', { userId: 'viewer1', username: 'ViewerOne', roomId: createdB.room.roomId });
    await viewerJoinB;

    const leftBPromise = waitForEvent(host, 'USER_LEFT');
    const viewerJoinC = waitForEvent(viewer, 'ROOM_STATE');
    viewer.emit('JOIN_ROOM', { userId: 'viewer1', username: 'ViewerOne', roomId: roomC.roomId });
    const [leftEvt, stateC] = await Promise.all([leftBPromise, viewerJoinC]);
    assert.equal(leftEvt.userId, 'viewer1');
    assert.equal(leftEvt.roomId, createdB.room.roomId);
    assert.equal(stateC.room.roomId, roomC.roomId);
  });

  it('Edge Case 2: 5-member limit + private passcode + rate limiting (>5 wrong attempts -> 60s lock)', async () => {
    const baseUrl = `http://127.0.0.1:${port}`;
    const host = await spawnClient();
    const createdPromise = waitForEvent(host, 'ROOM_CREATED');
    host.emit('CREATE_ROOM', {
      userId: 'host',
      username: 'Host',
      movieId: 'm1',
      roomName: 'VIP Room',
      visibility: 'PRIVATE',
      passcode: '1234',
    });
    const room = (await createdPromise).room;

    // Rate limit test for user 'brute'
    const brute = await spawnClient();
    for (let i = 1; i <= 5; i++) {
      const errP = waitForEvent(brute, 'ROOM_ERROR');
      brute.emit('JOIN_ROOM', {
        userId: 'brute',
        username: 'Brute',
        roomId: room.roomId,
        passcode: '0000',
      });
      const err = await errP;
      assert.equal(err.code, 'INVALID_PASSCODE', `Attempt ${i} should be INVALID_PASSCODE`);
    }

    // 6th wrong attempt triggers RATE_LIMITED
    const rateLimitP = waitForEvent(brute, 'ROOM_ERROR');
    brute.emit('JOIN_ROOM', {
      userId: 'brute',
      username: 'Brute',
      roomId: room.roomId,
      passcode: '0000',
    });
    const rateErr = await rateLimitP;
    assert.equal(rateErr.code, 'RATE_LIMITED');

    // Even correct passcode is blocked while locked
    const stillLockedP = waitForEvent(brute, 'ROOM_ERROR');
    brute.emit('JOIN_ROOM', {
      userId: 'brute',
      username: 'Brute',
      roomId: room.roomId,
      passcode: '1234',
    });
    const stillLocked = await stillLockedP;
    assert.equal(stillLocked.code, 'RATE_LIMITED');

    // Fill room up to 5 members (1 host + 4 viewers)
    for (let i = 2; i <= 5; i++) {
      const v = await spawnClient();
      const stateP = waitForEvent(v, 'ROOM_STATE');
      v.emit('JOIN_ROOM', {
        userId: `u${i}`,
        username: `User${i}`,
        roomId: room.roomId,
        passcode: '1234',
      });
      const st = await stateP;
      assert.equal(st.room.members.length, i);
    }

    // 6th user rejected with ROOM_FULL
    const sixth = await spawnClient();
    const fullP = waitForEvent(sixth, 'ROOM_ERROR');
    sixth.emit('JOIN_ROOM', {
      userId: 'u6',
      username: 'User6',
      roomId: room.roomId,
      passcode: '1234',
    });
    const fullErr = await fullP;
    assert.equal(fullErr.code, 'ROOM_FULL');
  });

  it('Edge Case 3: Host moderation (MUTE_MIC, UNMUTE_MIC, KICK, TRANSFER_HOST) & voice signaling', async () => {
    const baseUrl = `http://127.0.0.1:${port}`;
    const host = await spawnClient();
    const v1 = await spawnClient();
    const v2 = await spawnClient();

    const createdP = waitForEvent(host, 'ROOM_CREATED');
    host.emit('CREATE_ROOM', {
      userId: 'host',
      username: 'Host',
      movieId: 'm1',
      roomName: 'Mod Room',
      visibility: 'PUBLIC',
    });
    const roomId = (await createdP).room.roomId;

    const v1State = waitForEvent(v1, 'ROOM_STATE');
    v1.emit('JOIN_ROOM', { userId: 'v1', username: 'Viewer1', roomId });
    await v1State;

    const v2State = waitForEvent(v2, 'ROOM_STATE');
    v2.emit('JOIN_ROOM', { userId: 'v2', username: 'Viewer2', roomId });
    await v2State;

    // WebRTC VOICE_SIGNAL relay
    const signalP = waitForEvent(v2, 'VOICE_SIGNAL');
    v1.emit('VOICE_SIGNAL', { roomId, targetUserId: 'v2', signal: { type: 'offer', sdp: 'fake' } });
    const relayed = await signalP;
    assert.equal(relayed.fromUserId, 'v1');
    assert.deepEqual(relayed.signal, { type: 'offer', sdp: 'fake' });

    // MUTE_MIC -> v1 is force-muted and cannot unmute self
    const muteModP = waitForEvent(v1, 'MODERATION_APPLIED');
    host.emit('HOST_MODERATION', { roomId, targetUserId: 'v1', action: 'MUTE_MIC' });
    const muteMod = await muteModP;
    assert.equal(muteMod.action, 'MUTE_MIC');

    const forcedVoiceP = waitForEvent(v1, 'USER_VOICE_STATE');
    v1.emit('VOICE_STATE', { roomId, isMuted: false, isSpeaking: true });
    const forcedVoice = await forcedVoiceP;
    assert.equal(forcedVoice.isMuted, true);
    assert.equal(forcedVoice.isForceMuted, true);
    assert.equal(forcedVoice.isSpeaking, false);

    // UNMUTE_MIC -> v1 can unmute
    const unmuteModP = waitForEvent(v1, 'MODERATION_APPLIED');
    host.emit('HOST_MODERATION', { roomId, targetUserId: 'v1', action: 'UNMUTE_MIC' });
    await unmuteModP;

    const unmutedVoiceP = waitForEvent(v1, 'USER_VOICE_STATE');
    v1.emit('VOICE_STATE', { roomId, isMuted: false, isSpeaking: true });
    const unmutedVoice = await unmutedVoiceP;
    assert.equal(unmutedVoice.isMuted, false);
    assert.equal(unmutedVoice.isForceMuted, false);
    assert.equal(unmutedVoice.isSpeaking, true);

    // KICK v1 -> v1 receives MODERATION_APPLIED, v2 receives VOICE_PEER_DISCONNECT, v1 cannot rejoin
    const kickedTargetP = waitForEvent(v1, 'MODERATION_APPLIED');
    const voiceDiscP = waitForEvent(v2, 'VOICE_PEER_DISCONNECT');
    host.emit('HOST_MODERATION', { roomId, targetUserId: 'v1', action: 'KICK' });
    const [kickedTarget, voiceDisc] = await Promise.all([kickedTargetP, voiceDiscP]);
    assert.equal(kickedTarget.action, 'KICK');
    assert.equal(voiceDisc.userId, 'v1');

    const rejoinErrP = waitForEvent(v1, 'ROOM_ERROR');
    v1.emit('JOIN_ROOM', { userId: 'v1', username: 'Viewer1', roomId });
    const rejoinErr = await rejoinErrP;
    assert.equal(rejoinErr.code, 'KICKED_FROM_ROOM');

    // TRANSFER_HOST to v2 -> v2 becomes host, old host loses host privileges
    const migratedP = waitForEvent(v2, 'HOST_MIGRATED');
    host.emit('HOST_MODERATION', { roomId, targetUserId: 'v2', action: 'TRANSFER_HOST' });
    const migrated = await migratedP;
    assert.equal(migrated.newHostId, 'v2');

    const notHostErrP = waitForEvent(host, 'ROOM_ERROR');
    host.emit('PLAYER_EVENT', { roomId, type: 'PAUSE', currentTime: 50 });
    const notHostErr = await notHostErrP;
    assert.equal(notHostErr.code, 'NOT_HOST');
  });

  it('Edge Case 4: Zero-disruption late join (unicast ROOM_STATE with projectedCurrentTime, no PAUSE/SEEK to existing)', async () => {
    const baseUrl = `http://127.0.0.1:${port}`;
    const host = await spawnClient();
    const existingViewer = await spawnClient();
    const lateJoiner = await spawnClient();

    const createdP = waitForEvent(host, 'ROOM_CREATED');
    host.emit('CREATE_ROOM', {
      userId: 'host',
      username: 'Host',
      movieId: 'm1',
      roomName: 'Zero Disruption',
      visibility: 'PUBLIC',
    });
    const roomId = (await createdP).room.roomId;

    const existingStateP = waitForEvent(existingViewer, 'ROOM_STATE');
    existingViewer.emit('JOIN_ROOM', { userId: 'v1', username: 'Existing', roomId });
    await existingStateP;

    // Host starts playing at 100s
    const syncP = waitForEvent(existingViewer, 'SYNC_PLAYER');
    host.emit('PLAYER_EVENT', { roomId, type: 'PLAY', currentTime: 100, clientTimestamp: Date.now() });
    await syncP;

    // Wait 150ms so projectedCurrentTime advances
    await delay(150);

    // Track any unexpected SYNC_PLAYER or ROOM_STATE on existingViewer during late join
    let disruptionEvents = 0;
    existingViewer.on('SYNC_PLAYER', () => {
      disruptionEvents += 1;
    });
    existingViewer.on('ROOM_STATE', () => {
      disruptionEvents += 1;
    });

    const userJoinedP = waitForEvent(existingViewer, 'USER_JOINED');
    const lateStateP = waitForEvent(lateJoiner, 'ROOM_STATE');
    lateJoiner.emit('JOIN_ROOM', { userId: 'v2', username: 'LateJoiner', roomId });

    const [userJoined, lateState] = await Promise.all([userJoinedP, lateStateP]);
    assert.equal(userJoined.member.userId, 'v2');
    assert.equal(lateState.room.isPlaying, true);
    assert.ok(
      lateState.projectedCurrentTime >= 100.1,
      `Expected projectedCurrentTime >= 100.1, got ${lateState.projectedCurrentTime}`
    );

    // Give a brief moment to ensure no stray SYNC_PLAYER was emitted
    await delay(50);
    assert.equal(disruptionEvents, 0, 'Existing viewer must NOT receive SYNC_PLAYER or ROOM_STATE on late join');
  });

  it('Edge Case 5: HOST_CHANGE_MOVIE resets savedTime=0, isPlaying=true, broadcasts MOVIE_CHANGED + system message', async () => {
    const baseUrl = `http://127.0.0.1:${port}`;
    const host = await spawnClient();
    const viewer = await spawnClient();

    const createdP = waitForEvent(host, 'ROOM_CREATED');
    host.emit('CREATE_ROOM', {
      userId: 'host',
      username: 'Host',
      movieId: 'm1',
      movieTitle: 'Old Movie',
      roomName: 'Cinema',
      visibility: 'PUBLIC',
    });
    const roomId = (await createdP).room.roomId;

    const vStateP = waitForEvent(viewer, 'ROOM_STATE');
    viewer.emit('JOIN_ROOM', { userId: 'v1', username: 'Viewer', roomId });
    await vStateP;

    // Host seeks to 120s
    const syncP = waitForEvent(viewer, 'SYNC_PLAYER');
    host.emit('PLAYER_EVENT', { roomId, type: 'SEEK', currentTime: 120 });
    await syncP;

    // Host changes movie
    const movieChangedP = waitForEvent(viewer, 'MOVIE_CHANGED');
    const sysMsgP = waitForEvent(viewer, 'NEW_MESSAGE');
    host.emit('HOST_CHANGE_MOVIE', {
      roomId,
      newMovieId: 'm2',
      episodeId: 'ep-5',
      movieTitle: 'New Series Ep 5',
      streamUrl: 'https://example.com/stream.m3u8',
    });

    const [movieChanged, sysMsg] = await Promise.all([movieChangedP, sysMsgP]);
    assert.equal(movieChanged.movieId, 'm2');
    assert.equal(movieChanged.episodeId, 'ep-5');
    assert.equal(movieChanged.savedTime, 0);
    assert.equal(movieChanged.isPlaying, true);
    assert.equal(sysMsg.type, 'SYSTEM');
  });

  it('Edge Case 6: Host disconnect migration (grace period cancel on reconnect, migrate on timeout)', async () => {
    const baseUrl = `http://127.0.0.1:${port}`;
    const host = await spawnClient();
    const v1 = await spawnClient();
    const v2 = await spawnClient();

    const createdP = waitForEvent(host, 'ROOM_CREATED');
    host.emit('CREATE_ROOM', {
      userId: 'host',
      username: 'Host',
      movieId: 'm1',
      roomName: 'Migration Room',
      visibility: 'PUBLIC',
    });
    const roomId = (await createdP).room.roomId;

    const v1State = waitForEvent(v1, 'ROOM_STATE');
    v1.emit('JOIN_ROOM', { userId: 'v1', username: 'FirstViewer', roomId });
    await v1State;
    await delay(15);

    const v2State = waitForEvent(v2, 'ROOM_STATE');
    v2.emit('JOIN_ROOM', { userId: 'v2', username: 'SecondViewer', roomId });
    await v2State;

    // Part A: Host disconnects and reconnects before 250ms grace expires
    let migratedEarly = false;
    v1.on('HOST_MIGRATED', () => {
      migratedEarly = true;
    });
    host.disconnect();
    await delay(80);

    const hostReconnect = await spawnClient();
    const reStateP = waitForEvent(hostReconnect, 'ROOM_STATE');
    hostReconnect.emit('JOIN_ROOM', { userId: 'host', username: 'Host', roomId });
    const reState = await reStateP;
    assert.equal(reState.room.hostId, 'host');

    await delay(250);
    assert.equal(migratedEarly, false, 'Host reconnect should cancel migration timer');

    // Part B: Host disconnects and does NOT reconnect -> migrates to a random remaining viewer (v1 or v2)
    const migratedP = waitForEvent(v1, 'HOST_MIGRATED');
    hostReconnect.disconnect();
    const migrated = await migratedP;
    assert.equal(migrated.oldHostId, 'host');
    assert.ok(['v1', 'v2'].includes(migrated.newHostId));
    assert.ok(['FirstViewer', 'SecondViewer'].includes(migrated.newHostName));
  });

  it('PING_SYNC & CHAT_MESSAGE work as expected', async () => {
    const baseUrl = `http://127.0.0.1:${port}`;
    const host = await spawnClient();
    const createdP = waitForEvent(host, 'ROOM_CREATED');
    host.emit('CREATE_ROOM', {
      userId: 'host',
      username: 'Host',
      movieId: 'm1',
      roomName: 'Ping & Chat',
      visibility: 'PUBLIC',
    });
    const roomId = (await createdP).room.roomId;

    const sentAt = Date.now();
    const pongP = waitForEvent(host, 'PONG_SYNC');
    host.emit('PING_SYNC', { clientSentAt: sentAt });
    const pong = await pongP;
    assert.equal(pong.clientSentAt, sentAt);
    assert.equal(typeof pong.serverTimestamp, 'number');

    const msgP = waitForEvent(host, 'NEW_MESSAGE');
    host.emit('CHAT_MESSAGE', { roomId, content: 'Hello Watch Party!', type: 'TEXT' });
    const msg = await msgP;
    assert.equal(msg.type, 'TEXT');
    assert.equal(msg.content, 'Hello Watch Party!');
    assert.equal(msg.senderName, 'Host');
  });

  it('HOST_UPDATE_VISIBILITY switches PUBLIC <-> PRIVATE with PIN validation and syncs private 18+ API access', async () => {
    const baseUrl = `http://127.0.0.1:${port}`;
    const host = await spawnClient();
    const viewer = await spawnClient();
    const lateJoiner = await spawnClient();

    const createdP = waitForEvent(host, 'ROOM_CREATED');
    host.emit('CREATE_ROOM', {
      userId: 'vis-host',
      username: 'Host',
      movieId: 'm1',
      roomName: 'Toggle Room',
      visibility: 'PUBLIC',
    });
    const roomId = (await createdP).room.roomId;

    const viewerStateP = waitForEvent(viewer, 'ROOM_STATE');
    viewer.emit('JOIN_ROOM', { userId: 'vis-viewer', username: 'Viewer', roomId });
    const viewerState = await viewerStateP;
    assert.equal(viewerState.isReconnect, false);

    // Non-host cannot change visibility
    const nonHostErrP = waitForEvent(viewer, 'ROOM_ERROR');
    viewer.emit('HOST_UPDATE_VISIBILITY', { roomId, visibility: 'PRIVATE', passcode: '1234' });
    const nonHostErr = await nonHostErrP;
    assert.equal(nonHostErr.code, 'NOT_HOST');

    // Switching PUBLIC -> PRIVATE without valid 4-digit PIN fails
    const badPinErrP = waitForEvent(host, 'ROOM_ERROR');
    host.emit('HOST_UPDATE_VISIBILITY', { roomId, visibility: 'PRIVATE', passcode: '12' });
    const badPinErr = await badPinErrP;
    assert.equal(badPinErr.code, 'INVALID_PASSCODE_FORMAT');

    // Public room cannot access private 18+ movie API endpoint
    const blockedResp = await fetch(
      `${baseUrl}/api/config/movie-apis/private?roomId=${encodeURIComponent(roomId)}`
    );
    assert.equal(blockedResp.status, 403);

    // Host switches PUBLIC -> PRIVATE with valid 4-digit PIN
    const visChangedHostP = waitForEvent(host, 'ROOM_VISIBILITY_CHANGED');
    const visChangedViewerP = waitForEvent(viewer, 'ROOM_VISIBILITY_CHANGED');
    host.emit('HOST_UPDATE_VISIBILITY', { roomId, visibility: 'PRIVATE', passcode: '5678' });
    const [hostVis, viewerVis] = await Promise.all([visChangedHostP, visChangedViewerP]);
    assert.equal(hostVis.visibility, 'PRIVATE');
    assert.equal(hostVis.requiresPasscode, true);
    assert.equal(viewerVis.visibility, 'PRIVATE');
    assert.equal(viewerVis.passcode, undefined, 'Passcode must never be leaked in broadcast');

    // Private 18+ API endpoint is now unlocked for this room
    const allowedResp = await fetch(
      `${baseUrl}/api/config/movie-apis/private?roomId=${encodeURIComponent(roomId)}`
    );
    assert.equal(allowedResp.status, 200);

    // New viewer joining now must provide the new PIN
    const wrongPinP = waitForEvent(lateJoiner, 'ROOM_ERROR');
    lateJoiner.emit('JOIN_ROOM', { userId: 'vis-late', username: 'Late', roomId, passcode: '0000' });
    const wrongPin = await wrongPinP;
    assert.equal(wrongPin.code, 'INVALID_PASSCODE');

    // Host switches PRIVATE -> PUBLIC without needing a passcode
    const pubChangedP = waitForEvent(viewer, 'ROOM_VISIBILITY_CHANGED');
    host.emit('HOST_UPDATE_VISIBILITY', { roomId, visibility: 'PUBLIC' });
    const pubVis = await pubChangedP;
    assert.equal(pubVis.visibility, 'PUBLIC');
    assert.equal(pubVis.requiresPasscode, false);

    // Private 18+ API endpoint is blocked again
    const blockedAgainResp = await fetch(
      `${baseUrl}/api/config/movie-apis/private?roomId=${encodeURIComponent(roomId)}`
    );
    assert.equal(blockedAgainResp.status, 403);

    // Late joiner can now join without PIN
    const lateJoinP = waitForEvent(lateJoiner, 'ROOM_STATE');
    lateJoiner.emit('JOIN_ROOM', { userId: 'vis-late', username: 'Late', roomId });
    const lateState = await lateJoinP;
    assert.equal(lateState.room.visibility, 'PUBLIC');

    // Reconnect flag is set when an existing member rejoins
    const rejoinP = waitForEvent(viewer, 'ROOM_STATE');
    viewer.emit('JOIN_ROOM', { userId: 'vis-viewer', username: 'Viewer', roomId });
    const rejoinState = await rejoinP;
    assert.equal(rejoinState.isReconnect, true);
  });
});
