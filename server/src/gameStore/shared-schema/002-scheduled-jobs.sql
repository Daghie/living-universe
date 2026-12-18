-- SPDX-License-Identifier: AGPL-3.0-only

CREATE TABLE scheduled_jobs (
  job_key TEXT PRIMARY KEY NOT NULL CHECK (length(job_key) BETWEEN 1 AND 320),
  job_type TEXT NOT NULL CHECK (length(job_type) BETWEEN 1 AND 160),
  due_unix_ms INTEGER NOT NULL CHECK (due_unix_ms BETWEEN 0 AND 9007199254740991),
  state TEXT NOT NULL CHECK (state IN ('scheduled', 'running', 'dead-letter')),
  attempts INTEGER NOT NULL CHECK (attempts BETWEEN 0 AND 9007199254740991),
  lease_token TEXT,
  lease_until_unix_ms INTEGER NOT NULL CHECK (lease_until_unix_ms BETWEEN 0 AND 9007199254740991),
  last_error TEXT,
  dead_lettered_unix_ms INTEGER NOT NULL CHECK (dead_lettered_unix_ms BETWEEN 0 AND 9007199254740991),
  created_unix_ms INTEGER NOT NULL CHECK (created_unix_ms BETWEEN 0 AND 9007199254740991),
  updated_unix_ms INTEGER NOT NULL CHECK (updated_unix_ms BETWEEN 0 AND 9007199254740991),
  payload_version INTEGER NOT NULL DEFAULT 1 CHECK (payload_version = 1),
  payload_json TEXT NOT NULL CHECK (json_valid(payload_json))
) STRICT;

CREATE INDEX scheduled_jobs_due ON scheduled_jobs (state, due_unix_ms, job_key);

CREATE VIEW scheduledJobs AS
  SELECT job_key AS key,
    json_object(
      'jobID', job_key,
      'type', job_type,
      'dueAtMs', due_unix_ms,
      'state', state,
      'attempt', attempts,
      'leaseToken', lease_token,
      'leaseUntilMs', lease_until_unix_ms,
      'lastError', last_error,
      'deadLetteredAtMs', dead_lettered_unix_ms,
      'createdAtMs', created_unix_ms,
      'updatedAtMs', updated_unix_ms,
      'payload', json(payload_json)
    ) AS json
  FROM scheduled_jobs;

CREATE TRIGGER scheduled_jobs_write INSTEAD OF INSERT ON scheduledJobs BEGIN
  SELECT CASE WHEN json_type(NEW.json) IS NOT 'object'
    OR (SELECT count(*) FROM json_each(NEW.json)) <> 12
    OR (SELECT count(DISTINCT key) FROM json_each(NEW.json) WHERE
        (type = 'integer' AND key IN (
          'dueAtMs', 'attempt', 'leaseUntilMs', 'deadLetteredAtMs', 'createdAtMs', 'updatedAtMs'
        )) OR (type = 'text' AND key IN ('jobID', 'type', 'state'))
        OR (type IN ('text', 'null') AND key IN ('leaseToken', 'lastError'))
        OR key = 'payload'
      ) <> 12
    OR NEW.key IS NOT json_extract(NEW.json, '$.jobID')
    THEN RAISE(ABORT, 'Invalid scheduled job or mismatched job key') END;

  INSERT INTO scheduled_jobs(
    job_key, job_type, due_unix_ms, state, attempts, lease_token, lease_until_unix_ms,
    last_error, dead_lettered_unix_ms, created_unix_ms, updated_unix_ms, payload_json
  ) VALUES (
    NEW.key,
    json_extract(NEW.json, '$.type'),
    json_extract(NEW.json, '$.dueAtMs'),
    json_extract(NEW.json, '$.state'),
    json_extract(NEW.json, '$.attempt'),
    json_extract(NEW.json, '$.leaseToken'),
    json_extract(NEW.json, '$.leaseUntilMs'),
    json_extract(NEW.json, '$.lastError'),
    json_extract(NEW.json, '$.deadLetteredAtMs'),
    json_extract(NEW.json, '$.createdAtMs'),
    json_extract(NEW.json, '$.updatedAtMs'),
    NEW.json -> '$.payload'
  ) ON CONFLICT(job_key) DO UPDATE SET
    job_type = excluded.job_type,
    due_unix_ms = excluded.due_unix_ms,
    state = excluded.state,
    attempts = excluded.attempts,
    lease_token = excluded.lease_token,
    lease_until_unix_ms = excluded.lease_until_unix_ms,
    last_error = excluded.last_error,
    dead_lettered_unix_ms = excluded.dead_lettered_unix_ms,
    created_unix_ms = excluded.created_unix_ms,
    updated_unix_ms = excluded.updated_unix_ms,
    payload_json = excluded.payload_json;
END;

CREATE TRIGGER scheduled_jobs_remove INSTEAD OF DELETE ON scheduledJobs BEGIN
  DELETE FROM scheduled_jobs WHERE job_key = OLD.key;
END;
