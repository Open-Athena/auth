import { type ActivityStore } from '../activity/types.js';
export interface D1ActivityOptions {
    /**
     * Fingerprints, their caps and the sink ceiling (`activityFeed({ caps, ceiling })`): needs
     * `migrations/activity/0005_caps.sql`. Off, the store never reads or writes those columns and tables.
     */
    caps?: boolean;
}
/**
 * Optional `migrations/activity/` track. All grouping/dedupe and delivery claims
 * use transactional batches, not isolate-local locks or read/modify/write JSON.
 * Use a primary/first-primary D1 session when read replication is enabled.
 */
export declare function d1ActivityStore(db: D1Database, options?: D1ActivityOptions): ActivityStore;
