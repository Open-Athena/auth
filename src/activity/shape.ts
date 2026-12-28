import type { ActivityEvent, ActivityGrouping, ActivityKind, ActivityKinds, ActivityWrite } from './types.js'

export function activityText(value: string, field: string, max = 512): void {
  if (typeof value !== 'string' || !value.trim() || value.length > max || /[\u0000-\u001f]/.test(value)) {
    throw new TypeError(`activity: invalid ${field}`)
  }
}

export function activityInteger(value: number, field: string, min = 0): void {
  if (!Number.isSafeInteger(value) || value < min) throw new TypeError(`activity: invalid ${field}`)
}

export function checkActivityKind(kind: string, policy: ActivityKind): void {
  if (!/^[a-z][a-z0-9_.-]{0,63}$/.test(kind)) throw new TypeError('activity: invalid kind')
  const modes = ['off', 'count', 'line']
  const record = modes.indexOf(policy.record)
  const notify = modes.indexOf(policy.notify)
  if (record < 0 || notify < 0 || notify > record) throw new TypeError('activity: notify exceeds recording policy')
}

export function checkActivityKinds(kinds: ActivityKinds): void {
  for (const [kind, policy] of Object.entries(kinds)) checkActivityKind(kind, policy)
}

/** URL parsing rather than string concatenation prevents token-bearing queries reaching storage or sinks. */
export function activityPath(value: string): string {
  const url = new URL(value, 'https://activity.invalid')
  if (!['http:', 'https:'].includes(url.protocol)) throw new TypeError('activity: invalid path')
  return url.pathname.slice(0, 1024)
}

export function checkActivityEvent(e: ActivityEvent): void {
  activityText(e.id, 'event id')
  activityText(e.actor.id, 'actor id')
  activityText(e.actor.name, 'actor name', 200)
  activityText(e.actor.via, 'actor via', 64)
  activityInteger(e.ts, 'timestamp')
  const url = new URL(e.origin)
  if (!['http:', 'https:'].includes(url.protocol) || url.origin !== e.origin) throw new TypeError('activity: invalid origin')
  if (e.line !== undefined && (typeof e.line !== 'string' || e.line.length > 2000)) throw new TypeError('activity: invalid line')
  if (e.path !== undefined && typeof e.path !== 'string') throw new TypeError('activity: invalid path')
  if (e.sessionId !== undefined) activityText(e.sessionId, 'session id', 128)
  if (e.client !== undefined) activityText(e.client, 'client', 128)
  if (e.fp !== undefined) activityText(e.fp, 'fingerprint', 128)
}

export function checkActivityWrite(e: ActivityWrite): void {
  checkActivityEvent(e)
  checkActivityKind(e.kind, e.policy)
  if (e.policy.record === 'off') throw new TypeError('activity: cannot append an off kind')
}

export function checkActivityGrouping(g: ActivityGrouping): ActivityGrouping {
  activityInteger(g.gapS, 'gap', 1)
  activityInteger(g.resumeS, 'resume window')
  if (g.maxSpanS !== null) activityInteger(g.maxSpanS, 'max span', 1)
  if (g.by !== 'actor' && g.by !== 'session') throw new TypeError('activity: group by actor or session')
  return g
}
