import type { MovieApiConfig, MovieApiHealthCheck } from './types.js';

const PRIVATE_HOST_PATTERNS = [
  /^localhost$/i,
  /^127\./,
  /^10\./,
  /^192\.168\./,
  /^169\.254\./,
  /^0\.0\.0\.0$/,
  /^::1$/,
  /^fc00:/i,
  /^fe80:/i,
  /^172\.(1[6-9]|2\d|3[0-1])\./,
  /\.local$/i,
  /\.internal$/i,
];

export function validateSafeExternalUrl(rawUrl: string): { ok: true; url: URL } | { ok: false; error: string } {
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return { ok: false, error: 'URL phải dùng giao thức http:// hoặc https://' };
    }
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (PRIVATE_HOST_PATTERNS.some((re) => re.test(host))) {
      return { ok: false, error: 'Không cho phép trỏ API tới địa chỉ mạng nội bộ / localhost' };
    }
    return { ok: true, url: parsed };
  } catch {
    return { ok: false, error: 'URL không hợp lệ' };
  }
}

function buildProbeUrl(api: MovieApiConfig): string {
  const base = api.baseUrl.replace(/\/+$/, '');
  if (api.adapterType === 'maccms_vod') {
    const sep = base.includes('?') ? '&' : '?';
    return `${base}${sep}ac=detail&pg=1`;
  }
  if (api.scope === 'PRIVATE_18PLUS' || api.adapterType === 'topxx_v1') {
    const latestPath = api.endpoints?.latest || '/movies/latest';
    const sep = latestPath.includes('?') ? '&' : '?';
    return `${base}${latestPath.startsWith('/') ? '' : '/'}${latestPath}${sep}page=1&per_page=5`;
  }
  const trendingPath = api.endpoints?.trending || '/danh-sach/phim-moi-cap-nhat';
  const sep = trendingPath.includes('?') ? '&' : '?';
  return `${base}${trendingPath.startsWith('/') ? '' : '/'}${trendingPath}${sep}page=1`;
}

function extractSamples(body: any): { count: number; titles: string[] } {
  if (!body || typeof body !== 'object') return { count: 0, titles: [] };

  const candidates =
    (Array.isArray(body.items) && body.items) ||
    (Array.isArray(body.data?.items) && body.data.items) ||
    (Array.isArray(body.data) && body.data) ||
    (Array.isArray(body.list) && body.list) ||
    [];

  const titles = candidates
    .slice(0, 3)
    .map((item: any) => {
      if (!item || typeof item !== 'object') return '';
      if (typeof item.vod_name === 'string' && item.vod_name.trim()) return item.vod_name.trim();
      if (typeof item.name === 'string' && item.name.trim()) return item.name.trim();
      if (typeof item.title === 'string' && item.title.trim()) return item.title.trim();
      if (Array.isArray(item.trans)) {
        const vi = item.trans.find((t: any) => t?.locale === 'vi') || item.trans[0];
        if (vi?.title) return String(vi.title).trim();
      }
      if (typeof item.code === 'string') return item.code;
      return '';
    })
    .filter(Boolean);

  return { count: candidates.length, titles };
}

export async function testMovieApiHealth(api: MovieApiConfig): Promise<MovieApiHealthCheck> {
  const checkedAt = Date.now();
  const checkUrl = validateSafeExternalUrl(api.baseUrl);
  if (!checkUrl.ok) {
    return {
      ok: false,
      latencyMs: 0,
      error: checkUrl.error,
      checkedAt,
    };
  }

  const probeUrl = buildProbeUrl(api);
  const start = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 9000);

  try {
    const res = await fetch(probeUrl, {
      method: 'GET',
      signal: controller.signal,
      headers: {
        Accept: 'application/json',
        ...(api.headers || {}),
      },
    });
    const latencyMs = Date.now() - start;
    if (!res.ok) {
      return {
        ok: false,
        statusCode: res.status,
        latencyMs,
        error: `HTTP ${res.status} (${res.statusText || 'Error'})`,
        checkedAt,
      };
    }

    const json = await res.json().catch(() => null);
    const { count, titles } = extractSamples(json);
    return {
      ok: true,
      statusCode: res.status,
      latencyMs,
      sampleCount: count,
      sampleTitles: titles,
      checkedAt,
    };
  } catch (err) {
    return {
      ok: false,
      latencyMs: Date.now() - start,
      error: err instanceof Error ? err.message : String(err),
      checkedAt,
    };
  } finally {
    clearTimeout(timer);
  }
}
