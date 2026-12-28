/** Activity is staff-only data. Mount reads behind the application's admin authorization. */
export type ActivityMode = 'off' | 'count' | 'line'

export interface ActivityKind {
  record: ActivityMode
  /** Cannot retain or disclose more detail than `record`. */
  notify: ActivityMode
}

export type ActivityKinds = Readonly<Record<string, ActivityKind>>

export const DEFAULT_ACTIVITY_KINDS: ActivityKinds = {
  view: { record: 'line', notify: 'count' },
  nav: { record: 'line', notify: 'count' },
  click: { record: 'count', notify: 'count' },
  error: { record: 'line', notify: 'line' },
  access: { record: 'line', notify: 'line' },
  /** A tab picked up again after a gap: its earlier burst (and thread) continues, with this line. */
  resume: { record: 'line', notify: 'line' },
  /** A refused request: an expired, revoked or disabled link, a bad token (`accessLogActivity` maps `deny` rows here). */
  denied: { record: 'line', notify: 'line' },
  /** A link-preview bot fetched a share link (`accessLogActivity` maps `preview` rows here): kept, not posted, by default. */
  preview: { record: 'line', notify: 'off' },
}

/** Inactivity that ends a burst. Web analytics' usual session timeout is 30 minutes (Catledge & Pitkow, 1995). */
export const BATCH_GAP_S = 15 * 60
/** How far back a tab's session resumes its own earlier burst. */
export const RESUME_S = 7 * 86400

/** How events are grouped into bursts (one burst is one Slack thread). */
export interface ActivityGrouping {
  /** Inactivity timeout: an event more than this after the burst's last one starts a new burst. */
  gapS: number
  /** How long after a gap a tab's session still rejoins its own burst, with a `resume` line; 0 never. */
  resumeS: number
  /** The longest a burst may span, first event to last; past it a new one starts even without a gap. Null: no cap. */
  maxSpanS: number | null
  /** `actor`: one burst for a person across their tabs. `session`: one per tab (events with no session join the actor's latest). */
  by: 'actor' | 'session'
}
export const ACTIVITY_LINES = 100

export interface ActivityActor {
  /** Stable identity, not a display name. Include the grant ID for an unbound share link. */
  id: string
  name: string
  /** How they got in: `sso`, `grant`, or `service` for a service link (a job, not a person). */
  via: string
}

export interface ActivityEvent {
  /** Caller-supplied, stable replay key, unique within this store. Never a credential. */
  id: string
  actor: ActivityActor
  /** HTTP(S) origin; separates the same actor's activity on different sites. */
  origin: string
  /** Epoch seconds. Client bridges clamp future timestamps to receipt time. */
  ts: number
  kind: string
  line?: string
  /** Only a pathname is retained, never query strings or fragments. */
  path?: string
  sessionId?: string
  /**
   * An opaque client fingerprint (a hash of the IP hash and user agent, say; never a raw address). Stored at any
   * record level: a service link's burst from a client it hasn't used before is notable.
   */
  client?: string
  /**
   * What makes two events the same failure, in any visit (`errorFingerprint` for errors). Kept only by a feed with
   * `caps`, which posts one fingerprint's line in full in at most so many bursts per window.
   */
  fp?: string
}

export interface ActivityWrite extends ActivityEvent {
  policy: ActivityKind
  /** The `resume` kind's policy: a session rejoining its own earlier burst records a `resume` line when this records. */
  resumePolicy?: ActivityKind
}

export interface ActivityLine {
  id: string
  ts: number
  kind: string
  line: string | null
  path: string | null
  sessionId: string | null
  notify: ActivityMode
  /** The event's fingerprint, from a store with caps (else absent). */
  fp?: string | null
  /** Set for a send by a feed with `caps`: this line's fingerprint is past its cap, so it shows as a count. */
  capped?: ActivityCapped
}

/** A capped line: how many other bursts had the same fingerprint within the window, and where to see them. */
export interface ActivityCapped {
  others: number
  windowS: number
  href: string | null
}

/**
 * `activityFeed({ caps })`: one fingerprint (`ActivityEvent.fp`) posts its line in full in at most `perFingerprint`
 * bursts per `windowS`, per sink, across all actors and sessions; past that a burst's line shows as a count, linked.
 */
export interface ActivityCaps {
  /** Default 10. */
  perFingerprint?: number
  /** Default 24 h. */
  windowS?: number
  /** Per-kind overrides of `perFingerprint`. */
  kinds?: Readonly<Record<string, number>>
  /** Where a capped line links: every burst with that fingerprint, in your own admin UI. */
  href?: (fp: string) => string | null
}

/**
 * `activityFeed({ ceiling })`: at most `perMinute` sends (a thread's post or edit) per sink per minute. A burst over it
 * stays pending for the next drain or the cron. With `backlog`, a flush that finds more than that many bursts waiting
 * marks them all delivered with nothing posted, and posts one notice instead (`ActivitySink.notice`).
 */
export interface ActivityCeiling {
  perMinute: number
  backlog?: number
  /** Where the notice links: the bursts, in your own admin UI. */
  href?: string
}

export interface ActivityBurst {
  id: string
  actor: ActivityActor
  origin: string
  firstTs: number
  lastTs: number
  receivedTs: number
  version: number
  counts: Record<string, number>
  notifyCounts: Record<string, number>
  /** Latest `ACTIVITY_LINES` recorded lines, in timestamp/ID order. Count-only rows have no detail. */
  lines: ActivityLine[]
  omittedLines: number
  /** The burst's sessions (tabs), oldest first, at most `ACTIVITY_SESSIONS`. */
  sessionIds: string[]
  /** Set by the feed for a service link's burst it posts: red (notable, with why) or green (clean again after a red). */
  notice?: ActivityNotice
}

export interface ActivityNotice {
  color: 'red' | 'green'
  reasons: string[]
}

export const ACTIVITY_SESSIONS = 50

export type ActivityRecordResult =
  | { status: 'off'; burstId: null }
  | { status: 'stored' | 'duplicate'; burstId: string }

/**
 * A threaded sink's progress on one burst: the parent message, its replies by slot (`details`, `kind:<kind>`), each
 * with a hash of what was last sent, and a post that started but wasn't recorded. Structurally thrds' `SlotState` (a
 * test pins the equality), so this file needn't import thrds.
 */
export interface ActivityThreadState {
  /** The channel the thread lives in. */
  channel?: string
  parent?: ActivityThreadState['slots'][string]
  /** A `{ ts }` parent's ts, which thrds records; this feed's parent is a record (`parent`), so it leaves this unset. */
  thread?: string
  /** Where each reply lives, and a hash of what was last sent there (`""`: unknown, so the next send edits once). */
  slots: Record<string, {
    ts: string
    hash: string
    /** Attached files' ids and content hashes (thrds' `Msg.files`); this feed attaches none. */
    files?: string[]
    fileHashes?: string[]
  }>
  /** `slot` null is the parent; `at` is epoch seconds. */
  pending?: { slot: string | null; hash: string; at: number }
}

export interface ActivityClaim {
  token: string
  messageId: string | null
  /** Consecutive failed sends of this burst to this sink. */
  failures: number
  /** A threaded sink's saved progress (see `ActivitySendContext`). */
  state: ActivityThreadState
}

/** After the nth consecutive failure, a burst waits `min(2^(n-1) × 30s, 15 min)` before its next send to that sink. */
export const ACTIVITY_RETRY_S = 30
export const ACTIVITY_RETRY_MAX_S = 15 * 60

export interface ActivityFilter {
  actorId?: string
  origin?: string
  since?: number
  limit?: number
}

/** Implementations must make append and claim atomic across independent callers. */
export interface ActivityStore {
  readKinds(): Promise<Record<string, ActivityKind>>
  writeKind(kind: string, policy: ActivityKind): Promise<void>
  append(event: ActivityWrite, nowS: number, grouping: ActivityGrouping): Promise<Exclude<ActivityRecordResult, { status: 'off' }>>
  get(id: string): Promise<ActivityBurst | null>
  list(filter?: ActivityFilter): Promise<ActivityBurst[]>
  pending(sink: string, limit: number): Promise<string[]>
  claim(burstId: string, sink: string, nowS: number, leaseS: number): Promise<ActivityClaim | null>
  complete(burstId: string, sink: string, token: string, messageId: string, version: number): Promise<boolean>
  release(burstId: string, sink: string, token: string): Promise<void>
  /** This burst's clients that the same actor (and origin) never used in an earlier burst; empty when it has no earlier burst. */
  newClients(burstId: string): Promise<string[]>
  /** Whether the actor's last service notice (on this origin, in this sink) was red. */
  serviceRed(actorId: string, origin: string, sink: string): Promise<boolean>
  setServiceRed(actorId: string, origin: string, sink: string, red: boolean, nowS: number): Promise<void>
  /**
   * Save a send's progress under its lease, so a failure partway through doesn't post the parent twice; the parent's
   * ts (`state.parent`) is also the burst's message id. False when the lease is lost.
   */
  checkpoint(burstId: string, sink: string, token: string, state: ActivityThreadState): Promise<boolean>
  /** Drop the claim after a failed send, count the failure, and refuse claims until `retryAtS`. */
  defer(burstId: string, sink: string, token: string, retryAtS: number): Promise<void>
  /**
   * Caps (`d1ActivityStore(db, { caps: true })`): give `burstId` one of the fingerprint's `limit` slots in this sink if
   * one is free within the window (a burst that has one keeps it), and count the other bursts with that fingerprint in
   * the window.
   */
  fpSlot?(fp: string, sink: string, burstId: string, nowS: number, windowS: number, limit: number): Promise<{ full: boolean; others: number }>
  /** Ceiling: spend one of the sink's `perMinute` sends this minute; false when none is left. */
  spend?(sink: string, nowS: number, perMinute: number): Promise<boolean>
  /** Bounded incremental purge by server receipt time; no remote messages are deleted. */
  purge(cutoffS: number, nowS: number, limit?: number): Promise<{ events: number; bursts: number; posts: number }>
}

/** A stable sink ID identifies one destination; change it when changing channel/webhook. */
export interface ActivitySink {
  id: string
  /** Explicit acknowledgement: every sink receives private staff-facing activity. */
  staffOnly: true
  /**
   * Post the burst (`messageId` null) or edit its message, returning the message id. A threaded sink posts
   * replies too, keeping its progress in `ctx.state` and saving it with `ctx.put` as it goes.
   */
  send(burst: ActivityBurst, messageId: string | null, ctx?: ActivitySendContext): Promise<string>
  /** One message in place of a skipped backlog (`ActivityCeiling.backlog`); a sink without it never skips one. */
  notice?(n: { skipped: number; backlog: number; href: string | null }): Promise<void>
}

export interface ActivitySendContext {
  /** The thread's saved progress: its parent, its replies by slot (`details`, or `kind:<kind>`), a pending post. */
  state: Readonly<ActivityThreadState>
  /** Persist progress under the delivery lease; false once the lease is lost. */
  put(state: ActivityThreadState): Promise<boolean>
  /** The feed's clock, epoch seconds. */
  nowS(): number
}
