-- Web Push subscriptions: which device endpoints to wake for a box.
CREATE TABLE push (
  box      BYTEA NOT NULL,
  endpoint TEXT NOT NULL,
  PRIMARY KEY (box, endpoint)
);
CREATE INDEX push_endpoint ON push(endpoint);
