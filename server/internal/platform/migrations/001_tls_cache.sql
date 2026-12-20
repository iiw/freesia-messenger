-- Certificates of the autocert TLS mode, so that restarts and redeploys
-- do not request new ones.
CREATE TABLE tls_cache (
  key  TEXT PRIMARY KEY,
  data BYTEA NOT NULL
);
