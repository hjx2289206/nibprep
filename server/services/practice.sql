CREATE TABLE exam_edit_receipts (
  attempt_id text NOT NULL REFERENCES attempts(attempt_id) ON DELETE CASCADE,
  action_id text NOT NULL,
  item_id text NOT NULL,
  edited_at_ms bigint,
  payload_hash text NOT NULL,
  response jsonb NOT NULL,
  PRIMARY KEY (attempt_id, action_id)
);
CREATE INDEX exam_edit_latest ON exam_edit_receipts(attempt_id, item_id, edited_at_ms DESC);
