-- Invite codes and their quotas. Only BLAKE2b-256 of the normalised code
-- is stored, so a code cannot be shown again after it was issued.
CREATE TABLE invites (
  id        BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  code_hash BYTEA NOT NULL UNIQUE,
  note      TEXT NOT NULL DEFAULT '',
  max_boxes BIGINT NOT NULL,
  max_bytes BIGINT NOT NULL,
  boxes     BIGINT NOT NULL DEFAULT 0,
  bytes     BIGINT NOT NULL DEFAULT 0,
  enabled   BOOLEAN NOT NULL DEFAULT TRUE,
  created   BIGINT NOT NULL
);
