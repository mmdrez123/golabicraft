CREATE TABLE submissions (
  id TEXT PRIMARY KEY NOT NULL,
  request_key TEXT NOT NULL,
  user_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('order', 'ticket')),
  player TEXT NOT NULL,
  details TEXT NOT NULL,
  total INTEGER,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'reviewing', 'closed')),
  created_at TEXT NOT NULL,
  response TEXT NOT NULL DEFAULT '',
  UNIQUE (user_id, request_key)
);
--> statement-breakpoint
CREATE INDEX submissions_by_user ON submissions (user_id, kind, created_at DESC);
--> statement-breakpoint
CREATE INDEX submissions_by_kind ON submissions (kind, created_at DESC);

CREATE TABLE request_limits (
  subject TEXT PRIMARY KEY NOT NULL,
  window_start INTEGER NOT NULL,
  attempts INTEGER NOT NULL
);
