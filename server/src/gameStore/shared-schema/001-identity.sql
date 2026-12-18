-- SPDX-License-Identifier: AGPL-3.0-only

CREATE TABLE identity_counters (
  namespace TEXT PRIMARY KEY NOT NULL CHECK (namespace IN ('account', 'character', 'item', 'fleet')),
  next_id INTEGER NOT NULL CHECK (next_id BETWEEN 1 AND 9007199254740991)
) STRICT;

CREATE TABLE identity_store_metadata (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  format_version INTEGER NOT NULL CHECK (format_version = 1)
) STRICT;

CREATE VIEW identityState AS
  SELECT CASE namespace WHEN 'account' THEN 'nextAccountID'
    WHEN 'character' THEN 'nextCharacterID' WHEN 'item' THEN 'nextItemID'
    WHEN 'fleet' THEN 'nextFleetSerial' END AS key,
    CAST(next_id AS TEXT) AS json
  FROM identity_counters
  UNION ALL
  SELECT 'version', CAST(format_version AS TEXT) FROM identity_store_metadata;

CREATE TRIGGER identity_write INSTEAD OF INSERT ON identityState BEGIN
  SELECT CASE WHEN NEW.key IS NULL OR NEW.key NOT IN (
    'version', 'nextAccountID', 'nextCharacterID', 'nextItemID', 'nextFleetSerial'
  ) THEN RAISE(ABORT, 'Unknown identity state field') END;
  SELECT CASE WHEN json_type(NEW.json) IS NOT 'integer'
    OR typeof(json_extract(NEW.json, '$')) <> 'integer'
    THEN RAISE(ABORT, 'Identity state requires an exact integer') END;

  INSERT INTO identity_counters(namespace, next_id)
  SELECT CASE NEW.key WHEN 'nextAccountID' THEN 'account'
    WHEN 'nextCharacterID' THEN 'character' WHEN 'nextItemID' THEN 'item'
    WHEN 'nextFleetSerial' THEN 'fleet' END,
    json_extract(NEW.json, '$')
  WHERE NEW.key <> 'version'
  ON CONFLICT(namespace) DO UPDATE SET next_id = excluded.next_id;

  INSERT INTO identity_store_metadata(singleton, format_version)
  SELECT 1, json_extract(NEW.json, '$')
  WHERE NEW.key = 'version'
  ON CONFLICT(singleton) DO UPDATE SET format_version = excluded.format_version;
END;

CREATE TRIGGER identity_remove INSTEAD OF DELETE ON identityState BEGIN
  DELETE FROM identity_counters WHERE namespace = CASE OLD.key WHEN 'nextAccountID' THEN 'account'
    WHEN 'nextCharacterID' THEN 'character' WHEN 'nextItemID' THEN 'item'
    WHEN 'nextFleetSerial' THEN 'fleet' END;
  DELETE FROM identity_store_metadata WHERE OLD.key = 'version';
END;
