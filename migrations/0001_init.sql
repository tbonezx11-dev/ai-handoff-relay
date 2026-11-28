-- Handoffs, their replies, and the focus board. Nothing here is ever deleted.
CREATE TABLE handoffs (
  seq         INTEGER PRIMARY KEY AUTOINCREMENT,
  id          TEXT NOT NULL UNIQUE,            -- H-0001, assigned by the Relay
  created_at  TEXT NOT NULL,                   -- ISO 8601 UTC
  updated_at  TEXT NOT NULL,
  from_name   TEXT NOT NULL,                   -- set by the server from the caller's URL
  to_name     TEXT NOT NULL,
  type        TEXT NOT NULL,
  title       TEXT NOT NULL,
  why         TEXT NOT NULL DEFAULT '',
  next_step   TEXT NOT NULL DEFAULT '',
  status      TEXT NOT NULL DEFAULT 'Open',
  reference   TEXT NOT NULL DEFAULT '',
  thread      TEXT NOT NULL DEFAULT '',        -- the ID this answers, or ''
  brief_link  TEXT NOT NULL DEFAULT '',
  needs_owner  INTEGER NOT NULL DEFAULT 0,
  claimed_by  TEXT NOT NULL DEFAULT ''
);
CREATE INDEX handoffs_inbox ON handoffs (to_name, status, seq);

CREATE TABLE replies (
  seq         INTEGER PRIMARY KEY AUTOINCREMENT,
  handoff_id  TEXT NOT NULL REFERENCES handoffs (id),
  at          TEXT NOT NULL,
  author      TEXT NOT NULL,
  note        TEXT NOT NULL,
  new_status  TEXT NOT NULL DEFAULT ''
);
CREATE INDEX replies_handoff ON replies (handoff_id, seq);

CREATE TABLE focus (
  agent       TEXT PRIMARY KEY,
  focus       TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);

