-- Sign-in and connection events, to diagnose an app that fails to connect.
-- Holds request paths, status codes, client names and error reasons only: never tokens, codes or query strings.
CREATE TABLE auth_events (
  seq     INTEGER PRIMARY KEY AUTOINCREMENT,
  at      TEXT NOT NULL,
  method  TEXT NOT NULL,
  path    TEXT NOT NULL,
  status  INTEGER NOT NULL,
  client  TEXT NOT NULL DEFAULT '',
  agent   TEXT NOT NULL DEFAULT '',
  detail  TEXT NOT NULL DEFAULT ''
);
