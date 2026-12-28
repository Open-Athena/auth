/**
 * Anonymous visitors on a site with no sign-in, the way cookieless analytics count them: an id that is a daily-salted
 * hash of the IP address and user agent, computed in the Worker and never stored raw, so a visitor's tabs group into
 * one burst for the day and the browser keeps nothing; and a name from `request.cf` and the user agent.
 */
import { isBot } from '../core/bots.js'

export interface Visitor {
  /** `visitor:<16 hex>`: HMAC-SHA256 of the UTC day, IP and user agent, keyed by the site's secret. */
  id: string
  /** `visitor · Jersey City, NJ · Chrome/macOS`. */
  name: string
}

/** The slice of Cloudflare's `request.cf` a visitor's name uses. */
interface CfPlace {
  city?: string
  regionCode?: string
  country?: string
}

const hex = (bytes: ArrayBuffer, n: number): string =>
  [...new Uint8Array(bytes).slice(0, n)].map(b => b.toString(16).padStart(2, '0')).join('')

/** `Chrome/macOS`, `Safari/iOS`, `bot`: enough to tell visitors apart in a list, nothing finer. */
export function uaLabel(ua: string | null): string {
  if (!ua) return 'unknown browser'
  if (isBot(ua)) return 'bot'
  const browser = /Edg(?:e|A|iOS)?\//.test(ua) ? 'Edge'
    : /OPR\/|Opera/.test(ua) ? 'Opera'
    : /SamsungBrowser\//.test(ua) ? 'Samsung Internet'
    : /Firefox\/|FxiOS\//.test(ua) ? 'Firefox'
    : /Chrome\/|CriOS\//.test(ua) ? 'Chrome'
    : /Safari\//.test(ua) ? 'Safari'
    : 'unknown browser'
  // iOS user agents also say "Mac OS X", and Android ones "Linux": the specific ones first.
  const os = /iPhone|iPad|iPod/.test(ua) ? 'iOS'
    : /Android/.test(ua) ? 'Android'
    : /CrOS/.test(ua) ? 'ChromeOS'
    : /Mac OS X|Macintosh/.test(ua) ? 'macOS'
    : /Windows/.test(ua) ? 'Windows'
    : /Linux/.test(ua) ? 'Linux'
    : 'unknown OS'
  return `${browser}/${os}`
}

/** `Jersey City, NJ` in the US, `Paris, FR` elsewhere, the country alone without a city; null with neither. */
export function placeLabel(cf: CfPlace | undefined): string | null {
  if (!cf) return null
  const where = cf.country === 'US' ? cf.regionCode : cf.country
  if (cf.city) return where ? `${cf.city}, ${where}` : cf.city
  return cf.country ?? null
}

/** The request's client address, as Cloudflare reports it; empty when there's none (a local request). */
const clientIp = (req: Request): string =>
  req.headers.get('cf-connecting-ip') ?? req.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ?? ''

const keys = new Map<string, Promise<CryptoKey>>()
const keyFor = (secret: string): Promise<CryptoKey> => {
  let key = keys.get(secret)
  if (!key) {
    key = crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
    keys.set(secret, key)
  }
  return key
}

/** This request's visitor: the same id all UTC day for one address and browser, a new one the next day. */
export async function visitorOf(req: Request, secret: string, nowMs = Date.now()): Promise<Visitor> {
  const day = new Date(nowMs).toISOString().slice(0, 10)
  const ua = req.headers.get('user-agent')
  const mac = await crypto.subtle.sign('HMAC', await keyFor(secret), new TextEncoder().encode(JSON.stringify([day, clientIp(req), ua ?? ''])))
  const place = placeLabel((req as Request & { cf?: CfPlace }).cf)
  return { id: `visitor:${hex(mac, 8)}`, name: ['visitor', ...(place ? [place] : []), uaLabel(ua)].join(' · ') }
}

/** Cloudflare's rate-limiting binding, as `throttle` takes it. */
export interface RateLimitBinding {
  limit(o: { key: string }): Promise<{ success: boolean }>
}

/**
 * A per-key limit of `perMinute` per epoch minute, counted in D1 (`public_site_rate`): true when over. For a Workers
 * rate-limiting binding instead, pass the binding.
 */
export function d1Throttle(db: D1Database, perMinute: number) {
  if (!Number.isSafeInteger(perMinute) || perMinute < 1) throw new TypeError('telemetry: throttle perMinute must be a positive integer')
  return {
    async over(key: string, nowMs = Date.now()): Promise<boolean> {
      const r = await db.prepare(`INSERT INTO public_site_rate (key, minute, n) VALUES (?, ?, 1)
        ON CONFLICT(key, minute) DO UPDATE SET n = n + 1 WHERE n < ?`).bind(key, Math.floor(nowMs / 60_000), perMinute).run()
      return r.meta.changes !== 1
    },
    /** Forget minutes before the last one. */
    async purge(nowMs = Date.now()): Promise<void> {
      await db.prepare('DELETE FROM public_site_rate WHERE minute < ?').bind(Math.floor(nowMs / 60_000) - 1).run()
    },
  }
}
