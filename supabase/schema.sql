-- ============================================================
-- Nét Lích Admin Panel — Supabase PostgreSQL Schema
-- ============================================================
-- Chạy toàn bộ file này trong Supabase Dashboard -> SQL Editor.
-- Lưu ý bảo mật:
--   - Tất cả các bảng đều bật Row Level Security (RLS).
--   - KHÔNG cấp quyền cho role `anon` hoặc `authenticated`.
--   - Chỉ backend `WatchPartyServer` sử dụng `SUPABASE_SERVICE_ROLE_KEY`
--     mới có quyền đọc/ghi vào các bảng này.
-- ============================================================

-- 1. Bảng lưu danh sách API Phim (Public & Private 18+ tách biệt bằng cột scope)
create table if not exists public.admin_movie_apis (
  id text primary key,
  name text not null,
  scope text not null check (scope in ('PUBLIC', 'PRIVATE_18PLUS')),
  adapter_type text not null default 'vsmov_phimapi',
  base_url text not null,
  image_cdn_url text not null default '',
  endpoints jsonb not null default '{}'::jsonb,
  headers jsonb not null default '{}'::jsonb,
  priority integer not null default 10,
  enabled boolean not null default true,
  is_default boolean not null default false,
  last_health jsonb,
  created_at bigint not null,
  updated_at bigint not null
);

create index if not exists idx_admin_movie_apis_scope_priority
  on public.admin_movie_apis (scope, priority asc);

-- 2. Bảng lưu cấu hình hệ thống (Remote Config, Feature Flags, Banner, Mobile Version)
create table if not exists public.admin_remote_config (
  key text primary key,
  value jsonb not null,
  updated_at bigint not null
);

-- 3. Bảng lưu lịch sử Log lỗi (Voice Chat, Watch Party, TURN, Movie API, Client...)
create table if not exists public.admin_error_logs (
  id text primary key,
  ts bigint not null,
  server text not null,
  level text not null check (level in ('DEBUG', 'INFO', 'WARN', 'ERROR', 'FATAL')),
  event text not null,
  room_id text,
  user_id text,
  message text not null,
  meta jsonb
);

create index if not exists idx_admin_error_logs_ts
  on public.admin_error_logs (ts desc);

create index if not exists idx_admin_error_logs_server_level
  on public.admin_error_logs (server, level, ts desc);

create index if not exists idx_admin_error_logs_room
  on public.admin_error_logs (room_id, ts desc)
  where room_id is not null;

-- 4. Bảng lưu lệnh chặn tạm thời Guest ID / IP (không cần bảng tài khoản)
create table if not exists public.admin_temp_bans (
  id text primary key,
  target text not null,
  ban_type text not null check (ban_type in ('USER_ID', 'IP')),
  reason text not null default '',
  expires_at bigint not null,
  created_at bigint not null
);

create index if not exists idx_admin_temp_bans_target
  on public.admin_temp_bans (ban_type, target);

-- 5. Bảng lưu nhật ký thao tác của Admin (Audit Log)
create table if not exists public.admin_audit_logs (
  id text primary key,
  ts bigint not null,
  action text not null,
  target text not null default '',
  detail jsonb,
  ip text not null default ''
);

create index if not exists idx_admin_audit_logs_ts
  on public.admin_audit_logs (ts desc);

-- 6. Bảng lưu thông tin thiết bị truy cập & hoạt động xem phim gần nhất
create table if not exists public.admin_devices (
  device_id text primary key,
  username text not null default '',
  platform text not null default 'unknown',
  device_model text not null default '',
  app_version text not null default '',
  ip text not null default '',
  first_seen_at bigint not null,
  last_seen_at bigint not null,
  visit_count integer not null default 1,
  last_movie_title text not null default '',
  activity jsonb not null default '{"status":"browsing","updatedAt":0}'::jsonb
);

create index if not exists idx_admin_devices_last_seen
  on public.admin_devices (last_seen_at desc);

-- ============================================================
-- Bật RLS (Deny-All cho anon/authenticated; chỉ cấp quyền cho service_role)
-- ============================================================
alter table public.admin_movie_apis enable row level security;
alter table public.admin_remote_config enable row level security;
alter table public.admin_error_logs enable row level security;
alter table public.admin_temp_bans enable row level security;
alter table public.admin_audit_logs enable row level security;
alter table public.admin_devices enable row level security;

revoke all on public.admin_movie_apis from anon, authenticated;
revoke all on public.admin_remote_config from anon, authenticated;
revoke all on public.admin_error_logs from anon, authenticated;
revoke all on public.admin_temp_bans from anon, authenticated;
revoke all on public.admin_audit_logs from anon, authenticated;
revoke all on public.admin_devices from anon, authenticated;

grant usage on schema public to service_role;
grant all privileges on table public.admin_movie_apis to service_role;
grant all privileges on table public.admin_remote_config to service_role;
grant all privileges on table public.admin_error_logs to service_role;
grant all privileges on table public.admin_temp_bans to service_role;
grant all privileges on table public.admin_audit_logs to service_role;
grant all privileges on table public.admin_devices to service_role;
