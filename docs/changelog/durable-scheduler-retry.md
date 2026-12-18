# The durable scheduler survives a failed save

The durable scheduler is a helper process that owns the `scheduledJobs` table and wakes the
server when a job is due: bills, expiry, timed jobs and global sites all run through it.

## What was wrong

In a four-day run the disk was slow and the database answered `database is locked`. Two things
then went wrong, one after the other.

1. **The helper ended on one failed save.** When jobs came due, the helper marked them as
   running and saved that mark before telling the server. The save failed, the error
   (`SCHEDULED_JOB_COMMIT_AMBIGUOUS`, message `FLUSH_ERROR`) was thrown out of the helper's wake
   timer, and the process exited with code 1.
2. **The server gave up after three restarts.** Each restart met the same lock and failed during
   startup. After `startup restart limit reached` nothing tried again, so the server ran the
   rest of the time with no scheduler.

## What happens now

**A failed save is retried, inside the helper.** The helper stays alive and tries the save again
after 250 ms, then 500 ms, 1 s and so on, doubling up to one try every 30 seconds. It does not
stop trying. Each failed try writes one warning to the log:

```
[DurableScheduler] scheduled job save failed (FLUSH_ERROR); jobs stay queued, retry 3 in 1000 ms
[DurableScheduler] scheduled job save recovered after 3 failed attempts
```

While the save is failing the helper starts no jobs. The first save that works starts
everything that came due in the meantime.

**Past the restart limit the server keeps trying, slowly.** The first three restarts are still
fast (250 ms apart). After that the server starts the helper again every 30 seconds until it
comes up, with one log line per try:

```
[DurableScheduler] process exited unexpectedly (previousState=starting code=1 signal=none); startup restart limit reached; scheduled jobs are paused, slow retry 4 in 30000 ms
[DurableScheduler] process recovered after 4 slow retries; scheduled jobs resume
```

`getHealth().slowRestartAttempts` counts the slow tries since the helper last ran.

## Why no job runs twice

The rules for a job did not change. They are:

- **A job is handed to the server only after its "running" mark is saved.** The mark carries a
  fresh token and a two-minute lease. If the save fails, no token leaves the helper, so no
  handler can be running. The helper puts each job back exactly as it was (still queued, the
  attempt not counted) and takes a new token on the next pass.
- **The server checks the token before it runs the handler,** and again when it reports the
  job done or failed. A token the helper no longer holds is refused.
- **A command whose save failed still answers `SCHEDULED_JOB_COMMIT_AMBIGUOUS`.** That covers
  scheduling a job, cancelling one, and reporting one done or failed. The caller is told the
  change may not be on disk, as before. What is new is that the helper keeps the change and the
  back-off saves it. Before, it sat unsaved until some later command happened to save.
- **A job can still run again after a crash, as before.** A finished job is removed and that
  removal is saved. If the helper dies after the handler ran and before the removal reached the
  disk, the job is still on disk and runs again once its lease runs out. This is the
  at-least-once rule the scheduler has always had; handlers are written for it. The retry makes
  that window shorter, because the removal is saved as soon as the disk allows.

## Files and tests

- `server/src/services/scheduler/durableSchedulerProcess.worker.js`: the save retry.
- `server/src/services/scheduler/durableScheduler.js`: the slow restart.
- `server/tests/durableSchedulerCommitRetry.test.js` with
  `server/tests/fixtures/schedulerCommitFailure.js`: a real helper process whose saves fail four
  times and then work (alive, same process, each job once); a finished job whose removal save
  fails (saved by the back-off, not run again); a startup that fails six times (recovers on the
  seventh); no slow retry after shutdown.

`EVEJS_SCHEDULER_COMMIT_RETRY_BASE_MS` and `EVEJS_SCHEDULER_COMMIT_RETRY_MAX_MS` exist so the
test does not wait out real back-off. Do not set them on a played server.

## Still open

- The wallet helper has the same three-restart limit (`persistenceOwnerSupervisor.js`) and was
  not changed here.
- Nothing here makes the disk faster. A lock that never clears now gives a warning every
  30 seconds instead of a silent stop.
- The lock in the run was not reproduced with a real second writer. The test makes the save
  answer the way a locked database does.
