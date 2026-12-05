-- Run in the separately provisioned append-only audit database.
-- The application event writer has INSERT and narrowly scoped read privileges only.
CREATE TABLE IF NOT EXISTS admin_audit_events (
  event_id BINARY(16) NOT NULL,
  request_id BINARY(16) NOT NULL,
  actor_id BINARY(16) NULL,
  action VARCHAR(96) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  target_type VARCHAR(48) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  target_id BINARY(16) NULL,
  outcome ENUM('success', 'denied', 'failure') NOT NULL,
  metadata JSON NOT NULL,
  occurred_at DATETIME(3) NOT NULL,
  stored_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (event_id),
  UNIQUE KEY audit_request_action_unique (request_id, action),
  KEY audit_actor_time (actor_id, occurred_at),
  KEY audit_action_time (action, occurred_at)
) ENGINE=InnoDB;
