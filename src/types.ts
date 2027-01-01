import type { AdminAuthOptions } from './admin/auth.js';
import type { AdminStoreOptions } from './admin/store.js';

export type RoomVisibility = 'PUBLIC' | 'PRIVATE';

export type PlayerEventType = 'PLAY' | 'PAUSE' | 'SEEK';

export type ModerationAction = 'MUTE_MIC' | 'UNMUTE_MIC' | 'KICK' | 'TRANSFER_HOST';

export type ChatMessageType = 'TEXT' | 'REACTION' | 'SYSTEM';

export interface RoomMember {
  userId: string;
  username: string;
  socketId: string;
  platform?: 'web' | 'android' | 'ios' | 'tv' | 'unknown';
  ip?: string;
  isMuted: boolean;
  isForceMuted: boolean;
  isSpeaking: boolean;
  joinedAt: number;
}

export interface PasscodeAttemptRecord {
  count: number;
  windowStart: number;
  lockedUntil?: number;
}

export interface WatchPartyRoom {
  roomId: string;
  roomName: string;
  hostId: string;
  movieId: string;
  episodeId?: string;
  movieTitle?: string;
  posterUrl?: string;
  streamUrl?: string;
  visibility: RoomVisibility;
  passcode?: string;
  savedTime: number;
  isPlaying: boolean;
  lastUpdatedAt: number;
  stateVersion: number;
  maxMembers: number;
  members: Map<string, RoomMember>;
  kickedUsers: Set<string>;
  failedPasscodeAttempts: Map<string, PasscodeAttemptRecord>;
  hostDisconnectTimer?: NodeJS.Timeout | null;
  disconnectedHostId?: string | null;
  memberDisconnectTimers?: Map<string, NodeJS.Timeout>;
  isPinned?: boolean;
  createdByAdmin?: boolean;
  recentMessages?: ChatMessage[];
  createdAt: number;
}

export interface PublicRoomSummary {
  roomId: string;
  roomName: string;
  hostId: string;
  hostName: string;
  movieId: string;
  episodeId?: string;
  movieTitle?: string;
  posterUrl?: string;
  visibility: RoomVisibility;
  memberCount: number;
  maxMembers: number;
  isPlaying: boolean;
  createdAt: number;
}

export interface RoomInfoResponse {
  roomId: string;
  roomName: string;
  hostId: string;
  hostName: string;
  movieId: string;
  episodeId?: string;
  movieTitle?: string;
  posterUrl?: string;
  visibility: RoomVisibility;
  requiresPasscode: boolean;
  memberCount: number;
  maxMembers: number;
  isPlaying: boolean;
}

export interface SerializedRoom {
  roomId: string;
  roomName: string;
  hostId: string;
  movieId: string;
  episodeId?: string;
  movieTitle?: string;
  posterUrl?: string;
  streamUrl?: string;
  visibility: RoomVisibility;
  requiresPasscode: boolean;
  savedTime: number;
  isPlaying: boolean;
  lastUpdatedAt: number;
  stateVersion: number;
  maxMembers: number;
  members: RoomMember[];
  createdAt: number;
}

export interface ChatMessage {
  id: string;
  roomId: string;
  type: ChatMessageType;
  content: string;
  senderId: string;
  senderName: string;
  timestamp: number;
}

export interface CreateRoomPayload {
  userId: string;
  username: string;
  platform?: 'web' | 'android' | 'ios' | 'tv' | 'unknown';
  movieId: string;
  episodeId?: string;
  movieTitle?: string;
  posterUrl?: string;
  streamUrl?: string;
  roomName: string;
  visibility: RoomVisibility;
  passcode?: string;
  forceCloseOldRoom?: boolean;
}

export interface JoinRoomPayload {
  userId: string;
  username: string;
  platform?: 'web' | 'android' | 'ios' | 'tv' | 'unknown';
  roomId: string;
  passcode?: string;
}

export interface LeaveRoomPayload {
  roomId?: string;
}

export interface PlayerEventPayload {
  roomId: string;
  type: PlayerEventType;
  currentTime: number;
  clientTimestamp?: number;
}

export interface HostChangeMoviePayload {
  roomId: string;
  newMovieId: string;
  episodeId?: string;
  movieTitle?: string;
  posterUrl?: string;
  streamUrl?: string;
}

export interface HostModerationPayload {
  roomId: string;
  targetUserId: string;
  action: ModerationAction;
}

export interface HostUpdateVisibilityPayload {
  roomId: string;
  visibility: RoomVisibility;
  passcode?: string;
}

export interface HostHeartbeatPayload {
  roomId: string;
  currentTime: number;
  isPlaying: boolean;
  serverSyncedTime?: number;
}

export interface ChatMessagePayload {
  roomId: string;
  content: string;
  type: 'TEXT' | 'REACTION';
}

export interface PingSyncPayload {
  clientSentAt: number;
}

export interface VoiceStatePayload {
  roomId: string;
  isMuted: boolean;
  isSpeaking: boolean;
}

export interface VoiceSignalPayload {
  roomId: string;
  targetUserId: string;
  signal: unknown;
}

export interface WatchPartyServerOptions {
  hostMigrationGraceMs?: number;
  viewerDisconnectGraceMs?: number;
  passcodeWindowMs?: number;
  passcodeLockMs?: number;
  maxPasscodeAttempts?: number;
  adminAuth?: AdminAuthOptions;
  adminStore?: AdminStoreOptions;
  logIngestKey?: string;
  metricsIntervalMs?: number;
}
