-- Boxes and their records. Every record of every size lives here.
CREATE TABLE boxes (
  id         BYTEA PRIMARY KEY,
  gen        BIGINT NOT NULL,
  token_hash BYTEA NOT NULL,
  owner_hash BYTEA,
  invite     BIGINT NOT NULL REFERENCES invites(id),
  head       BIGINT NOT NULL DEFAULT 0,
  bytes      BIGINT NOT NULL DEFAULT 0,
  created    BIGINT NOT NULL
);
CREATE INDEX boxes_invite ON boxes(invite);

CREATE TABLE records (
  box  BYTEA NOT NULL,
  seq  BIGINT NOT NULL,
  ts   BIGINT NOT NULL,
  size INTEGER NOT NULL,
  data BYTEA NOT NULL,
  PRIMARY KEY (box, seq)
);
-- Records are already encrypted: compressing them only costs time.
ALTER TABLE records ALTER COLUMN data SET STORAGE EXTERNAL;
