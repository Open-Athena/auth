export interface Visitor {
    /** `visitor:<16 hex>`: HMAC-SHA256 of the UTC day, IP and user agent, keyed by the site's secret. */
    id: string;
    /** `visitor · Jersey City, NJ · Chrome/macOS`. */
    name: string;
}
/** The slice of Cloudflare's `request.cf` a visitor's name uses. */
interface CfPlace {
    city?: string;
    regionCode?: string;
    country?: string;
}
/** `Chrome/macOS`, `Safari/iOS`, `bot`: enough to tell visitors apart in a list, nothing finer. */
export declare function uaLabel(ua: string | null): string;
/** `Jersey City, NJ` in the US, `Paris, FR` elsewhere, the country alone without a city; null with neither. */
export declare function placeLabel(cf: CfPlace | undefined): string | null;
/** This request's visitor: the same id all UTC day for one address and browser, a new one the next day. */
export declare function visitorOf(req: Request, secret: string, nowMs?: number): Promise<Visitor>;
/** Cloudflare's rate-limiting binding, as `throttle` takes it. */
export interface RateLimitBinding {
    limit(o: {
        key: string;
    }): Promise<{
        success: boolean;
    }>;
}
/**
 * A per-key limit of `perMinute` per epoch minute, counted in D1 (`public_site_rate`): true when over. For a Workers
 * rate-limiting binding instead, pass the binding.
 */
export declare function d1Throttle(db: D1Database, perMinute: number): {
    over(key: string, nowMs?: number): Promise<boolean>;
    /** Forget minutes before the last one. */
    purge(nowMs?: number): Promise<void>;
};
export {};
