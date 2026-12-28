-- Caps across sessions and a per-sink Slack ceiling (`activityFeed({ caps, ceiling })`, `d1ActivityStore(db, { caps: true })`).
-- Apply once; a deployment without either option needn't apply it.
-- An event's fingerprint (`errorFingerprint` for errors): the same failure in any visit shares one.
ALTER TABLE activity_events ADD COLUMN fp TEXT;
CREATE INDEX activity_events_fp ON activity_events(fp, ts) WHERE fp IS NOT NULL;
-- The bursts a fingerprint's line was posted in full, per sink: at most the cap per window; a burst keeps its slot.
CREATE TABLE activity_fp_slots (
  fp TEXT NOT NULL,
  sink TEXT NOT NULL,
  burst_id TEXT NOT NULL,
  ts INTEGER NOT NULL,
  PRIMARY KEY (fp, sink, burst_id)
);
CREATE INDEX activity_fp_slots_ts ON activity_fp_slots(fp, sink, ts);
-- Sends per sink per minute (epoch minute), for the ceiling.
CREATE TABLE activity_sink_budget (
  sink TEXT NOT NULL,
  minute INTEGER NOT NULL,
  n INTEGER NOT NULL,
  PRIMARY KEY (sink, minute)
);
