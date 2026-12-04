CREATE TABLE zibal_payments (
  order_id TEXT PRIMARY KEY NOT NULL REFERENCES submissions(id),
  amount_rial INTEGER NOT NULL CHECK (amount_rial > 0),
  mode TEXT NOT NULL CHECK (mode IN ('sandbox', 'live')),
  merchant_fingerprint TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('creating', 'ready', 'paid', 'review')),
  claim TEXT,
  claim_until INTEGER,
  track_id INTEGER UNIQUE,
  bank_reference TEXT,
  verified_at TEXT
);
