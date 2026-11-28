import { v4 as uuidv4 } from 'uuid';
import type {
  ChatMessage,
  PublicRoomSummary,
  RoomInfoResponse,
  RoomMember,
  SerializedRoom,
  WatchPartyRoom,
} from './types.js';

export const MAX_ROOM_MEMBERS = 5;
export const DEFAULT_HOST_MIGRATION_GRACE_MS = 15_000;
export const DEFAULT_PASSCODE_WINDOW_MS = 60_000;
export const DEFAULT_PASSCODE_LOCK_MS = 60_000;
export const DEFAULT_MAX_PASSCODE_ATTEMPTS = 5;

export class WatchPartyState {
  readonly roomsMap = new Map<string, WatchPartyRoom>();
  readonly userActiveRoomMap = new Map<string, string>();

  generateRoomId(): string {
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    for (let attempt = 0; attempt < 20; attempt++) {
      let code = '';
      for (let i = 0; i < 6; i++) {
        code += chars[Math.floor(Math.random() * chars.length)];
      }
      if (!this.roomsMap.has(code)) {
        return code;
      }
    }
    return uuidv4().slice(0, 8).toUpperCase();
  }

  getHostName(room: WatchPartyRoom): string {
    const host = room.members.get(room.hostId);
    if (host) return host.username;
    const first = room.members.values().next().value as RoomMember | undefined;
    return first?.username ?? 'Host';
  }

  /**
   * Public lobby summary — NEVER includes passcode or streamUrl.
   */
  serializeRoomForLobby(room: WatchPartyRoom): PublicRoomSummary {
    return {
      roomId: room.roomId,
      roomName: room.roomName,
      hostId: room.hostId,
      hostName: this.getHostName(room),
      movieId: room.movieId,
      episodeId: room.episodeId,
      movieTitle: room.movieTitle,
      posterUrl: room.posterUrl,
      visibility: room.visibility,
      memberCount: room.members.size,
      maxMembers: room.maxMembers,
      isPlaying: room.isPlaying,
      createdAt: room.createdAt,
    };
  }

  /**
   * Safe room info metadata for pre-join inspection — NEVER includes passcode.
   */
  serializeRoomInfo(room: WatchPartyRoom): RoomInfoResponse {
    return {
      roomId: room.roomId,
      roomName: room.roomName,
      hostId: room.hostId,
      hostName: this.getHostName(room),
      movieId: room.movieId,
      episodeId: room.episodeId,
      movieTitle: room.movieTitle,
      posterUrl: room.posterUrl,
      visibility: room.visibility,
      requiresPasscode: room.visibility === 'PRIVATE',
      memberCount: room.members.size,
      maxMembers: room.maxMembers,
      isPlaying: room.isPlaying,
    };
  }

  /**
   * Full room state for authenticated room members — NEVER includes passcode.
   */
  serializeRoomForMember(room: WatchPartyRoom): SerializedRoom {
    return {
      roomId: room.roomId,
      roomName: room.roomName,
      hostId: room.hostId,
      movieId: room.movieId,
      episodeId: room.episodeId,
      movieTitle: room.movieTitle,
      posterUrl: room.posterUrl,
      streamUrl: room.streamUrl,
      visibility: room.visibility,
      requiresPasscode: room.visibility === 'PRIVATE',
      savedTime: room.savedTime,
      isPlaying: room.isPlaying,
      lastUpdatedAt: room.lastUpdatedAt,
      stateVersion: room.stateVersion,
      maxMembers: room.maxMembers,
      members: Array.from(room.members.values()),
      createdAt: room.createdAt,
    };
  }

  getPublicRooms(): PublicRoomSummary[] {
    const result: PublicRoomSummary[] = [];
    for (const room of this.roomsMap.values()) {
      if (room.visibility === 'PUBLIC') {
        result.push(this.serializeRoomForLobby(room));
      }
    }
    result.sort((a, b) => b.createdAt - a.createdAt);
    return result;
  }

  computeProjectedTime(room: WatchPartyRoom, now = Date.now()): number {
    if (!room.isPlaying) {
      return room.savedTime;
    }
    const elapsedSec = Math.max(0, (now - room.lastUpdatedAt) / 1000);
    return room.savedTime + elapsedSec;
  }

  createSystemMessage(roomId: string, content: string): ChatMessage {
    return {
      id: uuidv4(),
      roomId,
      type: 'SYSTEM',
      content,
      senderId: 'system',
      senderName: 'System',
      timestamp: Date.now(),
    };
  }

  getEarliestRemainingMember(room: WatchPartyRoom, excludeUserId?: string): RoomMember | undefined {
    let earliest: RoomMember | undefined;
    for (const member of room.members.values()) {
      if (excludeUserId && member.userId === excludeUserId) continue;
      if (!earliest || member.joinedAt < earliest.joinedAt) {
        earliest = member;
      }
    }
    return earliest;
  }

  isPasscodeRateLimited(
    room: WatchPartyRoom,
    userId: string,
    now = Date.now()
  ): { limited: boolean; retryAfterMs?: number } {
    const key = `${userId}:${room.roomId}`;
    const record = room.failedPasscodeAttempts.get(key);
    if (!record) return { limited: false };
    if (record.lockedUntil && now < record.lockedUntil) {
      return { limited: true, retryAfterMs: record.lockedUntil - now };
    }
    if (record.lockedUntil && now >= record.lockedUntil) {
      room.failedPasscodeAttempts.delete(key);
      return { limited: false };
    }
    return { limited: false };
  }

  recordFailedPasscodeAttempt(
    room: WatchPartyRoom,
    userId: string,
    windowMs: number,
    lockMs: number,
    maxAttempts: number,
    now = Date.now()
  ): { locked: boolean; retryAfterMs?: number; attempts: number } {
    const key = `${userId}:${room.roomId}`;
    const existing = room.failedPasscodeAttempts.get(key);
    if (!existing || now - existing.windowStart > windowMs) {
      room.failedPasscodeAttempts.set(key, { count: 1, windowStart: now });
      return { locked: false, attempts: 1 };
    }
    existing.count += 1;
    if (existing.count > maxAttempts) {
      existing.lockedUntil = now + lockMs;
      return { locked: true, retryAfterMs: lockMs, attempts: existing.count };
    }
    return { locked: false, attempts: existing.count };
  }

  clearPasscodeAttempts(room: WatchPartyRoom, userId: string): void {
    const key = `${userId}:${room.roomId}`;
    room.failedPasscodeAttempts.delete(key);
  }
}
