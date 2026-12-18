-- SPDX-License-Identifier: AGPL-3.0-only

CREATE TABLE character_energy (
  character_id INTEGER PRIMARY KEY CHECK (character_id BETWEEN 1 AND 9007199254740991),
  energy_level REAL NOT NULL,
  last_recharge_filetime INTEGER NOT NULL CHECK (last_recharge_filetime >= 0),
  recharge_per_tick REAL NOT NULL,
  recharge_period_seconds REAL NOT NULL,
  min_energy_level REAL NOT NULL,
  quiescent_energy_level REAL NOT NULL,
  updated_at_filetime INTEGER NOT NULL CHECK (updated_at_filetime >= 0)
) STRICT;

CREATE TABLE character_energy_metadata (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  format_version INTEGER NOT NULL CHECK (format_version = 1)
) STRICT;

CREATE TABLE character_energy_collection (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1)
) STRICT;

CREATE VIEW characterEnergyState AS
  SELECT 'characters' || char(31) || CAST(character_id AS TEXT) AS key,
    json_object(
      'energyLevel', energy_level,
      'lastRechargeTickTimestamp', CAST(last_recharge_filetime AS TEXT),
      'energyIncreasePerRechargeTick', recharge_per_tick,
      'rechargeTickPeriod', recharge_period_seconds,
      'minEnergyLevel', min_energy_level,
      'quiescentEnergyLevel', quiescent_energy_level,
      'updatedAtFiletime', CAST(updated_at_filetime AS TEXT)
    ) AS json
  FROM character_energy
  UNION ALL SELECT '_meta', json_object('version', format_version) FROM character_energy_metadata
  UNION ALL SELECT 'characters', '{}' FROM character_energy_collection;

CREATE TRIGGER character_energy_metadata_write INSTEAD OF INSERT ON characterEnergyState
WHEN NEW.key = '_meta' BEGIN
  SELECT CASE WHEN json_type(NEW.json) IS NOT 'object'
    OR json_type(NEW.json, '$.version') IS NOT 'integer'
    OR (SELECT count(*) FROM json_each(NEW.json)) <> 1
    THEN RAISE(ABORT, 'Invalid character energy metadata') END;
  INSERT INTO character_energy_metadata(singleton, format_version)
  VALUES (1, json_extract(NEW.json, '$.version'))
  ON CONFLICT(singleton) DO UPDATE SET format_version = excluded.format_version;
END;

CREATE TRIGGER character_energy_collection_write INSTEAD OF INSERT ON characterEnergyState
WHEN NEW.key = 'characters' BEGIN
  SELECT CASE WHEN json_type(NEW.json) IS NOT 'object' OR EXISTS (SELECT 1 FROM json_each(NEW.json))
    THEN RAISE(ABORT, 'Expected a split character energy collection') END;
  INSERT INTO character_energy_collection(singleton) VALUES (1) ON CONFLICT DO NOTHING;
END;

CREATE TRIGGER character_energy_write INSTEAD OF INSERT ON characterEnergyState
WHEN NEW.key IS NULL OR NEW.key NOT IN ('_meta', 'characters') BEGIN
  SELECT CASE WHEN NEW.key IS NULL OR substr(NEW.key, 1, 11) <> 'characters' || char(31)
    OR substr(NEW.key, 12) <> CAST(CAST(substr(NEW.key, 12) AS INTEGER) AS TEXT)
    THEN RAISE(ABORT, 'Invalid character energy row key') END;
  SELECT CASE WHEN json_type(NEW.json) IS NOT 'object'
    OR (SELECT count(*) FROM json_each(NEW.json)) <> 7
    OR (SELECT count(DISTINCT key) FROM json_each(NEW.json)
        WHERE type IN ('real', 'integer') AND key IN (
          'energyLevel', 'energyIncreasePerRechargeTick', 'rechargeTickPeriod',
          'minEnergyLevel', 'quiescentEnergyLevel'
        )) <> 5
    THEN RAISE(ABORT, 'Invalid character energy fields') END;
  SELECT CASE WHEN json_type(NEW.json, '$.lastRechargeTickTimestamp') IS NOT 'text'
    OR json_type(NEW.json, '$.updatedAtFiletime') IS NOT 'text'
    OR json_extract(NEW.json, '$.lastRechargeTickTimestamp') <>
      CAST(CAST(json_extract(NEW.json, '$.lastRechargeTickTimestamp') AS INTEGER) AS TEXT)
    OR json_extract(NEW.json, '$.updatedAtFiletime') <>
      CAST(CAST(json_extract(NEW.json, '$.updatedAtFiletime') AS INTEGER) AS TEXT)
    THEN RAISE(ABORT, 'Character energy FILETIME must be an exact signed 64-bit decimal string') END;

  INSERT INTO character_energy VALUES (
    CAST(substr(NEW.key, 12) AS INTEGER),
    json_extract(NEW.json, '$.energyLevel'),
    CAST(json_extract(NEW.json, '$.lastRechargeTickTimestamp') AS INTEGER),
    json_extract(NEW.json, '$.energyIncreasePerRechargeTick'),
    json_extract(NEW.json, '$.rechargeTickPeriod'),
    json_extract(NEW.json, '$.minEnergyLevel'),
    json_extract(NEW.json, '$.quiescentEnergyLevel'),
    CAST(json_extract(NEW.json, '$.updatedAtFiletime') AS INTEGER)
  ) ON CONFLICT(character_id) DO UPDATE SET
    energy_level = excluded.energy_level,
    last_recharge_filetime = excluded.last_recharge_filetime,
    recharge_per_tick = excluded.recharge_per_tick,
    recharge_period_seconds = excluded.recharge_period_seconds,
    min_energy_level = excluded.min_energy_level,
    quiescent_energy_level = excluded.quiescent_energy_level,
    updated_at_filetime = excluded.updated_at_filetime;
END;

CREATE TRIGGER character_energy_remove INSTEAD OF DELETE ON characterEnergyState BEGIN
  DELETE FROM character_energy WHERE substr(OLD.key, 1, 11) = 'characters' || char(31)
    AND character_id = CAST(substr(OLD.key, 12) AS INTEGER);
  DELETE FROM character_energy_metadata WHERE OLD.key = '_meta';
  DELETE FROM character_energy_collection WHERE OLD.key = 'characters';
END;
