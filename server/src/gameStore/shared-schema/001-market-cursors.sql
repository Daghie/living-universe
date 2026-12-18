-- SPDX-License-Identifier: AGPL-3.0-only

CREATE TABLE market_event_cursors (
  cursor_kind TEXT PRIMARY KEY NOT NULL CHECK (cursor_kind IN ('order', 'expiry')),
  event_id INTEGER NOT NULL CHECK (event_id >= 0)
) STRICT;

-- The old reader starts with an order cursor of '0'. That string is truthy,
-- so an absent order row does not promote an older expiry-only cursor.
CREATE VIEW market_event_progress AS
  SELECT COALESCE((SELECT event_id FROM market_event_cursors WHERE cursor_kind = 'order'), 0)
    AS last_processed_event_id;

-- The gameStore write worker still transports legacy logical rows. This view
-- is a projection of the typed records and holds no additional persisted data.
CREATE VIEW marketRuntime AS
  SELECT CASE cursor_kind WHEN 'order' THEN 'lastProcessedOrderEventId'
      ELSE 'lastProcessedExpiryEventId' END AS key,
    json_quote(CAST(event_id AS TEXT)) AS json
  FROM market_event_cursors;

CREATE TRIGGER market_runtime_write INSTEAD OF INSERT ON marketRuntime BEGIN
  SELECT CASE WHEN NEW.key IS NULL OR NEW.key NOT IN (
    'lastProcessedOrderEventId', 'lastProcessedExpiryEventId'
  ) THEN RAISE(ABORT, 'Unknown market cursor field') END;
  SELECT CASE WHEN json_type(NEW.json) IS NOT 'text'
    OR json_extract(NEW.json, '$') <> CAST(CAST(json_extract(NEW.json, '$') AS INTEGER) AS TEXT)
    THEN RAISE(ABORT, 'Market cursor must be a canonical decimal string in the signed 64-bit range') END;

  INSERT INTO market_event_cursors(cursor_kind, event_id)
  VALUES (CASE NEW.key WHEN 'lastProcessedOrderEventId' THEN 'order' ELSE 'expiry' END,
    CAST(json_extract(NEW.json, '$') AS INTEGER))
  ON CONFLICT(cursor_kind) DO UPDATE SET event_id = excluded.event_id;
END;

CREATE TRIGGER market_runtime_remove INSTEAD OF DELETE ON marketRuntime BEGIN
  DELETE FROM market_event_cursors
  WHERE cursor_kind = CASE OLD.key WHEN 'lastProcessedOrderEventId' THEN 'order' ELSE 'expiry' END;
END;
