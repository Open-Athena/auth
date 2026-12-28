-- `publicSiteTelemetry`'s per-client ingest limit (`d1Throttle`): batches per visitor hash per epoch minute.
CREATE TABLE public_site_rate (
  key TEXT NOT NULL,
  minute INTEGER NOT NULL,
  n INTEGER NOT NULL,
  PRIMARY KEY (key, minute)
);
