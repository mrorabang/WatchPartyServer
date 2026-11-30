import fs from 'node:fs';
import path from 'node:path';
import { v4 as uuidv4 } from 'uuid';
import type {
  AuditLogEntry,
  LogEntry,
  MovieApiConfig,
  MovieApiScope,
  RemoteConfig,
  TempBanRecord,
} from './types.js';

export type PersistenceMode = 'supabase' | 'file' | 'memory';

export interface AdminStoreOptions {
  supabaseUrl?: string;
  supabaseServiceKey?: string;
  persistenceMode?: PersistenceMode;
  dataFilePath?: string;
}

const MAX_AUDIT_LOGS = 200;

export function createDefaultMovieApis(now = Date.now()): MovieApiConfig[] {
  return [
    {
      id: 'pub-phimapi-default',
      name: 'PhimAPI (KKPhim Chính)',
      scope: 'PUBLIC',
      adapterType: 'vsmov_phimapi',
      baseUrl: 'https://phimapi.com',
      imageCdnUrl: 'https://phimimg.com/',
      endpoints: {
        trending: '/danh-sach/phim-moi-cap-nhat',
        phimLe: '/v1/api/danh-sach/phim-le',
        phimBo: '/v1/api/danh-sach/phim-bo',
        hoatHinh: '/v1/api/danh-sach/hoat-hinh',
        tvShows: '/v1/api/danh-sach/tv-shows',
        detail: '/phim/',
        search: '/v1/api/tim-kiem',
        theLoai: '/v1/api/the-loai/',
        quocGia: '/v1/api/quoc-gia/',
      },
      headers: {},
      priority: 1,
      enabled: true,
      isDefault: true,
      lastHealth: null,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'pub-vsmov-backup',
      name: 'VSMov (Nguồn Dự Phòng)',
      scope: 'PUBLIC',
      adapterType: 'vsmov_phimapi',
      baseUrl: 'https://vsmov.com',
      imageCdnUrl: 'https://img.phimapi.com/',
      endpoints: {
        trending: '/api/danh-sach/phim-moi-cap-nhat',
        phimLe: '/api/danh-sach/phim-le',
        phimBo: '/api/danh-sach/phim-bo',
        hoatHinh: '/api/danh-sach/hoat-hinh',
        tvShows: '/api/danh-sach/tv-shows',
        detail: '/api/phim/',
        search: '/api/tim-kiem',
        theLoai: '/api/the-loai/',
        quocGia: '/api/quoc-gia/',
      },
      headers: {},
      priority: 2,
      enabled: true,
      isDefault: false,
      lastHealth: null,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'priv-topxx-default',
      name: 'TopXX VIP (18+ Private)',
      scope: 'PRIVATE_18PLUS',
      adapterType: 'topxx_v1',
      baseUrl: 'https://topxx.vip/api/v1',
      imageCdnUrl: 'https://topxx.vip',
      endpoints: {
        latest: '/movies/latest',
        search: '/movies/search',
        detail: '/movies/',
      },
      headers: {},
      priority: 1,
      enabled: true,
      isDefault: true,
      lastHealth: null,
      createdAt: now,
      updatedAt: now,
    },
  ];
}

export function createDefaultRemoteConfig(now = Date.now()): RemoteConfig {
  return {
    maintenanceMode: false,
    maintenanceMessage: 'Hệ thống đang bảo trì nâng cấp, vui lòng quay lại sau ít phút.',
    announcement: {
      enabled: false,
      message: '',
      level: 'info',
      linkUrl: '',
      expiresAt: null,
    },
    features: {
      watchPartyEnabled: true,
      voiceChatEnabled: true,
      privateAdultEnabled: true,
      clientErrorReportingEnabled: true,
    },
    watchPartyDefaults: {
      defaultMaxMembers: 5,
      hostMigrationGraceMs: 45_000,
      viewerDisconnectGraceMs: 45_000,
      maxPasscodeAttempts: 5,
    },
    mobileAppVersion: {
      latestVersion: '1.0.2',
      minRequiredVersion: '1.0.0',
      downloadUrl: '',
      changelog: '',
      forceUpdate: false,
    },
    updatedAt: now,
  };
}

export class AdminStore {
  private readonly mode: PersistenceMode;
  private readonly supabaseUrl: string;
  private readonly supabaseKey: string;
  private readonly dataFilePath: string;

  private movieApis: MovieApiConfig[] = [];
  private remoteConfig: RemoteConfig = createDefaultRemoteConfig();
  private tempBans: TempBanRecord[] = [];
  private auditLogs: AuditLogEntry[] = [];
  private supabaseHealthy = false;
  private lastSupabaseError: string | null = null;
  private initialized = false;

  constructor(options: AdminStoreOptions = {}) {
    this.supabaseUrl = (options.supabaseUrl ?? process.env.SUPABASE_URL ?? '')
      .trim()
      .replace(/\/rest\/v1\/?$/i, '')
      .replace(/\/+$/, '');
    this.supabaseKey = (
      options.supabaseServiceKey ??
      process.env.SUPABASE_SECRET_KEY ??
      process.env.SUPABASE_SERVICE_ROLE_KEY ??
      ''
    ).trim();

    if (options.persistenceMode) {
      this.mode = options.persistenceMode;
    } else if (this.supabaseUrl && this.supabaseKey) {
      this.mode = 'supabase';
    } else {
      this.mode = 'file';
    }

    this.dataFilePath =
      options.dataFilePath ?? path.resolve(process.cwd(), 'data', 'admin-store.json');

    this.movieApis = createDefaultMovieApis();
    this.remoteConfig = createDefaultRemoteConfig();
  }

  getPersistenceInfo(): {
    mode: PersistenceMode;
    supabaseConfigured: boolean;
    supabaseHealthy: boolean;
    lastError: string | null;
  } {
    return {
      mode: this.mode,
      supabaseConfigured: Boolean(this.supabaseUrl && this.supabaseKey),
      supabaseHealthy: this.mode === 'supabase' ? this.supabaseHealthy : false,
      lastError: this.lastSupabaseError,
    };
  }

  async init(): Promise<void> {
    if (this.initialized) return;
    this.initialized = true;

    if (this.mode === 'memory') {
      return;
    }

    if (this.mode === 'file') {
      this.loadFromFile();
      return;
    }

    // Supabase mode: hydrate from Supabase, seed if empty
    try {
      await this.hydrateFromSupabase();
      this.supabaseHealthy = true;
      this.lastSupabaseError = null;
    } catch (err) {
      this.supabaseHealthy = false;
      this.lastSupabaseError = err instanceof Error ? err.message : String(err);
      console.warn('[AdminStore] Supabase hydrate failed, using defaults in memory:', this.lastSupabaseError);
    }
  }

  private supabaseHeaders(extra: Record<string, string> = {}): Record<string, string> {
    const headers: Record<string, string> = {
      apikey: this.supabaseKey,
      'Content-Type': 'application/json',
      ...extra,
    };
    // Supabase Secret Key mới (sb_secret_...) KHÔNG phải JWT nên chỉ gửi qua header `apikey`.
    // Legacy service_role JWT (eyJ...) cần cả `apikey` và `Authorization: Bearer`.
    if (!this.supabaseKey.startsWith('sb_')) {
      headers.Authorization = `Bearer ${this.supabaseKey}`;
    }
    return headers;
  }

  private async supabaseFetch(endpoint: string, init: RequestInit = {}): Promise<Response> {
    const url = `${this.supabaseUrl}/rest/v1/${endpoint}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    try {
      const res = await fetch(url, {
        ...init,
        signal: controller.signal,
        headers: {
          ...this.supabaseHeaders(),
          ...(init.headers as Record<string, string> | undefined),
        },
      });
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new Error(`Supabase HTTP ${res.status}: ${text.slice(0, 200)}`);
      }
      this.supabaseHealthy = true;
      this.lastSupabaseError = null;
      return res;
    } catch (err) {
      this.supabaseHealthy = false;
      this.lastSupabaseError = err instanceof Error ? err.message : String(err);
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  private async hydrateFromSupabase(): Promise<void> {
    // 1. Movie APIs
    const apisRes = await this.supabaseFetch('admin_movie_apis?select=*&order=priority.asc');
    const apiRows = (await apisRes.json()) as any[];
    if (Array.isArray(apiRows) && apiRows.length > 0) {
      this.movieApis = apiRows.map(this.rowToMovieApi);
    } else {
      // Seed defaults into Supabase
      for (const api of this.movieApis) {
        await this.upsertMovieApiInSupabase(api);
      }
    }

    // 2. Remote Config
    const cfgRes = await this.supabaseFetch("admin_remote_config?select=*&key=eq.global");
    const cfgRows = (await cfgRes.json()) as any[];
    if (Array.isArray(cfgRows) && cfgRows[0]?.value) {
      this.remoteConfig = {
        ...createDefaultRemoteConfig(),
        ...cfgRows[0].value,
        announcement: {
          ...createDefaultRemoteConfig().announcement,
          ...(cfgRows[0].value.announcement || {}),
        },
        features: {
          ...createDefaultRemoteConfig().features,
          ...(cfgRows[0].value.features || {}),
        },
        watchPartyDefaults: {
          ...createDefaultRemoteConfig().watchPartyDefaults,
          ...(cfgRows[0].value.watchPartyDefaults || {}),
        },
        mobileAppVersion: {
          ...createDefaultRemoteConfig().mobileAppVersion,
          ...(cfgRows[0].value.mobileAppVersion || {}),
        },
        updatedAt: Number(cfgRows[0].updated_at) || Date.now(),
      };
    } else {
      await this.saveRemoteConfigInSupabase(this.remoteConfig);
    }

    // 3. Temp Bans (non-expired)
    const now = Date.now();
    const banRes = await this.supabaseFetch(`admin_temp_bans?select=*&expires_at=gt.${now}`);
    const banRows = (await banRes.json()) as any[];
    if (Array.isArray(banRows)) {
      this.tempBans = banRows.map((r) => ({
        id: r.id,
        target: r.target,
        banType: r.ban_type,
        reason: r.reason || '',
        expiresAt: Number(r.expires_at),
        createdAt: Number(r.created_at),
      }));
    }

    // 4. Audit Logs
    const auditRes = await this.supabaseFetch(
      `admin_audit_logs?select=*&order=ts.desc&limit=${MAX_AUDIT_LOGS}`
    );
    const auditRows = (await auditRes.json()) as any[];
    if (Array.isArray(auditRows)) {
      this.auditLogs = auditRows.map((r) => ({
        id: r.id,
        ts: Number(r.ts),
        action: r.action,
        target: r.target || '',
        detail: r.detail || undefined,
        ip: r.ip || '',
      }));
    }
  }

  private rowToMovieApi(r: any): MovieApiConfig {
    return {
      id: r.id,
      name: r.name,
      scope: r.scope,
      adapterType: r.adapter_type || 'vsmov_phimapi',
      baseUrl: r.base_url,
      imageCdnUrl: r.image_cdn_url || '',
      endpoints: r.endpoints || {},
      headers: r.headers || {},
      priority: Number(r.priority ?? 10),
      enabled: Boolean(r.enabled),
      isDefault: Boolean(r.is_default),
      lastHealth: r.last_health || null,
      createdAt: Number(r.created_at) || Date.now(),
      updatedAt: Number(r.updated_at) || Date.now(),
    };
  }

  private movieApiToRow(a: MovieApiConfig): Record<string, unknown> {
    return {
      id: a.id,
      name: a.name,
      scope: a.scope,
      adapter_type: a.adapterType,
      base_url: a.baseUrl,
      image_cdn_url: a.imageCdnUrl,
      endpoints: a.endpoints,
      headers: a.headers,
      priority: a.priority,
      enabled: a.enabled,
      is_default: a.isDefault,
      last_health: a.lastHealth ?? null,
      created_at: a.createdAt,
      updated_at: a.updatedAt,
    };
  }

  private async upsertMovieApiInSupabase(api: MovieApiConfig): Promise<void> {
    if (this.mode !== 'supabase') return;
    await this.supabaseFetch('admin_movie_apis', {
      method: 'POST',
      headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
      body: JSON.stringify(this.movieApiToRow(api)),
    });
  }

  private async deleteMovieApiInSupabase(id: string): Promise<void> {
    if (this.mode !== 'supabase') return;
    await this.supabaseFetch(`admin_movie_apis?id=eq.${encodeURIComponent(id)}`, {
      method: 'DELETE',
      headers: { Prefer: 'return=minimal' },
    });
  }

  private async saveRemoteConfigInSupabase(cfg: RemoteConfig): Promise<void> {
    if (this.mode !== 'supabase') return;
    await this.supabaseFetch('admin_remote_config', {
      method: 'POST',
      headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
      body: JSON.stringify({
        key: 'global',
        value: cfg,
        updated_at: cfg.updatedAt,
      }),
    });
  }

  private loadFromFile(): void {
    try {
      if (!fs.existsSync(this.dataFilePath)) {
        this.saveToFile();
        return;
      }
      const raw = fs.readFileSync(this.dataFilePath, 'utf8');
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed.movieApis) && parsed.movieApis.length > 0) {
        this.movieApis = parsed.movieApis;
      }
      if (parsed.remoteConfig) {
        this.remoteConfig = {
          ...createDefaultRemoteConfig(),
          ...parsed.remoteConfig,
        };
      }
      if (Array.isArray(parsed.tempBans)) {
        this.tempBans = parsed.tempBans;
      }
      if (Array.isArray(parsed.auditLogs)) {
        this.auditLogs = parsed.auditLogs;
      }
    } catch (err) {
      console.warn('[AdminStore] Could not read local store file, using defaults:', err);
    }
  }

  private saveToFile(): void {
    if (this.mode !== 'file') return;
    try {
      const dir = path.dirname(this.dataFilePath);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        this.dataFilePath,
        JSON.stringify(
          {
            movieApis: this.movieApis,
            remoteConfig: this.remoteConfig,
            tempBans: this.tempBans,
            auditLogs: this.auditLogs,
          },
          null,
          2
        ),
        'utf8'
      );
    } catch (err) {
      console.warn('[AdminStore] Failed to write local store file:', err);
    }
  }

  // ─── Movie APIs CRUD ────────────────────────────────────────────────────────

  listMovieApis(scope?: MovieApiScope, onlyEnabled = false): MovieApiConfig[] {
    return this.movieApis
      .filter((a) => (!scope || a.scope === scope) && (!onlyEnabled || a.enabled))
      .sort((a, b) => a.priority - b.priority || a.createdAt - b.createdAt);
  }

  getMovieApi(id: string): MovieApiConfig | undefined {
    return this.movieApis.find((a) => a.id === id);
  }

  async createMovieApi(
    input: Omit<MovieApiConfig, 'id' | 'createdAt' | 'updatedAt' | 'lastHealth'>
  ): Promise<MovieApiConfig> {
    const now = Date.now();
    const api: MovieApiConfig = {
      ...input,
      id: `${input.scope === 'PRIVATE_18PLUS' ? 'priv' : 'pub'}-${uuidv4().slice(0, 8)}`,
      baseUrl: input.baseUrl.trim().replace(/\/+$/, ''),
      imageCdnUrl: (input.imageCdnUrl || '').trim(),
      endpoints: input.endpoints || {},
      headers: input.headers || {},
      lastHealth: null,
      createdAt: now,
      updatedAt: now,
    };

    if (api.isDefault) {
      for (const existing of this.movieApis) {
        if (existing.scope === api.scope && existing.isDefault) {
          existing.isDefault = false;
          existing.updatedAt = now;
          this.upsertMovieApiInSupabase(existing).catch(() => {});
        }
      }
    }

    this.movieApis.push(api);
    this.saveToFile();
    await this.upsertMovieApiInSupabase(api).catch((err) => {
      console.warn('[AdminStore] createMovieApi Supabase sync failed:', err);
    });
    return api;
  }

  async updateMovieApi(
    id: string,
    patch: Partial<Omit<MovieApiConfig, 'id' | 'createdAt'>>
  ): Promise<MovieApiConfig | null> {
    const target = this.movieApis.find((a) => a.id === id);
    if (!target) return null;

    const now = Date.now();
    const nextScope = patch.scope ?? target.scope;

    if (patch.isDefault) {
      for (const existing of this.movieApis) {
        if (existing.id !== id && existing.scope === nextScope && existing.isDefault) {
          existing.isDefault = false;
          existing.updatedAt = now;
          this.upsertMovieApiInSupabase(existing).catch(() => {});
        }
      }
    }

    Object.assign(target, {
      ...patch,
      baseUrl: patch.baseUrl !== undefined ? patch.baseUrl.trim().replace(/\/+$/, '') : target.baseUrl,
      imageCdnUrl: patch.imageCdnUrl !== undefined ? patch.imageCdnUrl.trim() : target.imageCdnUrl,
      updatedAt: now,
    });

    this.saveToFile();
    await this.upsertMovieApiInSupabase(target).catch((err) => {
      console.warn('[AdminStore] updateMovieApi Supabase sync failed:', err);
    });
    return target;
  }

  async deleteMovieApi(id: string): Promise<boolean> {
    const idx = this.movieApis.findIndex((a) => a.id === id);
    if (idx === -1) return false;
    this.movieApis.splice(idx, 1);
    this.saveToFile();
    await this.deleteMovieApiInSupabase(id).catch((err) => {
      console.warn('[AdminStore] deleteMovieApi Supabase sync failed:', err);
    });
    return true;
  }

  // ─── Remote Config ──────────────────────────────────────────────────────────

  getRemoteConfig(): RemoteConfig {
    return this.remoteConfig;
  }

  async updateRemoteConfig(patch: Partial<RemoteConfig>): Promise<RemoteConfig> {
    const now = Date.now();
    this.remoteConfig = {
      ...this.remoteConfig,
      ...patch,
      announcement: {
        ...this.remoteConfig.announcement,
        ...(patch.announcement || {}),
      },
      features: {
        ...this.remoteConfig.features,
        ...(patch.features || {}),
      },
      watchPartyDefaults: {
        ...this.remoteConfig.watchPartyDefaults,
        ...(patch.watchPartyDefaults || {}),
      },
      mobileAppVersion: {
        ...this.remoteConfig.mobileAppVersion,
        ...(patch.mobileAppVersion || {}),
      },
      updatedAt: now,
    };
    this.saveToFile();
    await this.saveRemoteConfigInSupabase(this.remoteConfig).catch((err) => {
      console.warn('[AdminStore] updateRemoteConfig Supabase sync failed:', err);
    });
    return this.remoteConfig;
  }

  // ─── Temp Bans ──────────────────────────────────────────────────────────────

  private pruneExpiredBans(): void {
    const now = Date.now();
    this.tempBans = this.tempBans.filter((b) => b.expiresAt > now);
  }

  listTempBans(): TempBanRecord[] {
    this.pruneExpiredBans();
    return [...this.tempBans].sort((a, b) => b.createdAt - a.createdAt);
  }

  findActiveBan(userId?: string, ip?: string): TempBanRecord | null {
    this.pruneExpiredBans();
    for (const ban of this.tempBans) {
      if (ban.banType === 'USER_ID' && userId && ban.target === userId) return ban;
      if (ban.banType === 'IP' && ip && ban.target === ip) return ban;
    }
    return null;
  }

  async createTempBan(
    target: string,
    banType: 'USER_ID' | 'IP',
    durationMinutes: number,
    reason: string
  ): Promise<TempBanRecord> {
    const now = Date.now();
    const record: TempBanRecord = {
      id: `ban-${uuidv4().slice(0, 8)}`,
      target: target.trim(),
      banType,
      reason: reason.trim() || 'Vi phạm quy định phòng xem chung',
      expiresAt: now + Math.max(1, durationMinutes) * 60_000,
      createdAt: now,
    };
    this.tempBans = this.tempBans.filter(
      (b) => !(b.banType === banType && b.target === record.target)
    );
    this.tempBans.push(record);
    this.saveToFile();

    if (this.mode === 'supabase') {
      await this.supabaseFetch('admin_temp_bans', {
        method: 'POST',
        headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
        body: JSON.stringify({
          id: record.id,
          target: record.target,
          ban_type: record.banType,
          reason: record.reason,
          expires_at: record.expiresAt,
          created_at: record.createdAt,
        }),
      }).catch(() => {});
    }
    return record;
  }

  async deleteTempBan(id: string): Promise<boolean> {
    const idx = this.tempBans.findIndex((b) => b.id === id);
    if (idx === -1) return false;
    this.tempBans.splice(idx, 1);
    this.saveToFile();

    if (this.mode === 'supabase') {
      await this.supabaseFetch(`admin_temp_bans?id=eq.${encodeURIComponent(id)}`, {
        method: 'DELETE',
        headers: { Prefer: 'return=minimal' },
      }).catch(() => {});
    }
    return true;
  }

  // ─── Audit Logs ─────────────────────────────────────────────────────────────

  listAuditLogs(limit = 100): AuditLogEntry[] {
    return this.auditLogs.slice(0, Math.min(limit, MAX_AUDIT_LOGS));
  }

  recordAudit(
    action: string,
    target: string,
    ip: string,
    detail?: Record<string, unknown>
  ): AuditLogEntry {
    const entry: AuditLogEntry = {
      id: `aud-${uuidv4().slice(0, 8)}`,
      ts: Date.now(),
      action,
      target,
      detail,
      ip,
    };
    this.auditLogs.unshift(entry);
    if (this.auditLogs.length > MAX_AUDIT_LOGS) {
      this.auditLogs.length = MAX_AUDIT_LOGS;
    }
    this.saveToFile();

    if (this.mode === 'supabase') {
      this.supabaseFetch('admin_audit_logs', {
        method: 'POST',
        headers: { Prefer: 'return=minimal' },
        body: JSON.stringify({
          id: entry.id,
          ts: entry.ts,
          action: entry.action,
          target: entry.target,
          detail: entry.detail ?? null,
          ip: entry.ip,
        }),
      }).catch(() => {});
    }
    return entry;
  }

  // ─── Error Log Persistence (Supabase) ───────────────────────────────────────

  persistErrorLog(entry: LogEntry): void {
    if (this.mode !== 'supabase') return;
    if (entry.level !== 'WARN' && entry.level !== 'ERROR' && entry.level !== 'FATAL') return;

    this.supabaseFetch('admin_error_logs', {
      method: 'POST',
      headers: { Prefer: 'return=minimal' },
      body: JSON.stringify({
        id: entry.id,
        ts: entry.ts,
        server: entry.server,
        level: entry.level,
        event: entry.event,
        room_id: entry.roomId ?? null,
        user_id: entry.userId ?? null,
        message: entry.message.slice(0, 2000),
        meta: entry.meta ?? null,
      }),
    }).catch(() => {});
  }

  async fetchPersistedErrorLogs(limit = 200): Promise<LogEntry[]> {
    if (this.mode !== 'supabase') return [];
    try {
      const res = await this.supabaseFetch(
        `admin_error_logs?select=*&order=ts.desc&limit=${Math.min(500, Math.max(1, limit))}`
      );
      const rows = (await res.json()) as any[];
      if (!Array.isArray(rows)) return [];
      return rows
        .map((r) => ({
          id: r.id,
          ts: Number(r.ts),
          server: r.server,
          level: r.level,
          event: r.event,
          roomId: r.room_id || undefined,
          userId: r.user_id || undefined,
          message: r.message,
          meta: r.meta || undefined,
        }))
        .reverse();
    } catch {
      return [];
    }
  }
}
