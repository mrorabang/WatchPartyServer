export type MovieApiScope = 'PUBLIC' | 'PRIVATE_18PLUS';

export type MovieApiAdapterType =
  | 'vsmov_phimapi'
  | 'ophim_v1'
  | 'nguonc'
  | 'topxx_v1'
  | 'maccms_vod'
  | 'avdb_v1'
  | 'custom';

export interface MovieApiHealthCheck {
  ok: boolean;
  statusCode?: number;
  latencyMs: number;
  sampleCount?: number;
  sampleTitles?: string[];
  error?: string;
  checkedAt: number;
}

export interface MovieApiConfig {
  id: string;
  name: string;
  scope: MovieApiScope;
  adapterType: MovieApiAdapterType;
  baseUrl: string;
  imageCdnUrl: string;
  endpoints: Record<string, string>;
  headers: Record<string, string>;
  priority: number;
  enabled: boolean;
  isDefault: boolean;
  lastHealth?: MovieApiHealthCheck | null;
  createdAt: number;
  updatedAt: number;
}

export interface AnnouncementConfig {
  enabled: boolean;
  message: string;
  level: 'info' | 'warning' | 'danger';
  linkUrl?: string;
  expiresAt?: number | null;
}

export interface FeatureFlagsConfig {
  watchPartyEnabled: boolean;
  voiceChatEnabled: boolean;
  privateAdultEnabled: boolean;
  clientErrorReportingEnabled: boolean;
}

export interface WatchPartyDefaultsConfig {
  defaultMaxMembers: number;
  hostMigrationGraceMs: number;
  viewerDisconnectGraceMs: number;
  maxPasscodeAttempts: number;
}

export interface MobileAppVersionConfig {
  latestVersion: string;
  minRequiredVersion: string;
  downloadUrl: string;
  changelog: string;
  forceUpdate: boolean;
}

export interface RemoteConfig {
  maintenanceMode: boolean;
  maintenanceMessage: string;
  announcement: AnnouncementConfig;
  features: FeatureFlagsConfig;
  watchPartyDefaults: WatchPartyDefaultsConfig;
  mobileAppVersion: MobileAppVersionConfig;
  updatedAt: number;
}

export type LogLevel = 'DEBUG' | 'INFO' | 'WARN' | 'ERROR' | 'FATAL';

export interface LogEntry {
  id: string;
  ts: number;
  server: string;
  level: LogLevel;
  event: string;
  roomId?: string;
  userId?: string;
  message: string;
  meta?: Record<string, unknown>;
}

export interface ServerSourceSummary {
  server: string;
  lastSeenAt: number;
  totalCount: number;
  errorCount: number;
  warnCount: number;
}

export type BanType = 'USER_ID' | 'IP';

export interface TempBanRecord {
  id: string;
  target: string;
  banType: BanType;
  reason: string;
  expiresAt: number;
  createdAt: number;
}

export interface AuditLogEntry {
  id: string;
  ts: number;
  action: string;
  target: string;
  detail?: Record<string, unknown>;
  ip: string;
}

export type DevicePlatform = 'web' | 'android' | 'ios' | 'tv' | 'unknown';

export type DeviceActivityStatus = 'browsing' | 'watching' | 'watch_party';

export interface DeviceActivity {
  status: DeviceActivityStatus;
  movieSlug?: string;
  movieTitle?: string;
  episodeName?: string;
  posterUrl?: string;
  currentTimeSec?: number;
  durationSec?: number;
  roomId?: string;
  roomName?: string;
  updatedAt: number;
}

export interface DeviceRecord {
  deviceId: string;
  username: string;
  platform: DevicePlatform;
  deviceModel: string;
  appVersion?: string;
  ip: string;
  firstSeenAt: number;
  lastSeenAt: number;
  visitCount: number;
  online: boolean;
  socketId?: string;
  activity: DeviceActivity;
  lastMovieTitle?: string;
}

export interface AdminStoreSnapshot {
  movieApis: MovieApiConfig[];
  remoteConfig: RemoteConfig;
  tempBans: TempBanRecord[];
  auditLogs: AuditLogEntry[];
}
