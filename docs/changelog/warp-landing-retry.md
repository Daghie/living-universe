# Warp arrival retries after a stall

A pending warp arrival kept its original delivery timestamp across retries. Once that timestamp
expired, the server closed the pilot's connection with
`PILOT_WARP_POST_DROPOUT_DEMOTION_STAMP_EXPIRED`. This guard also exists in v0.3.2.

On 12 September 2026, the server logged that error eight seconds after a directional scan.
Nearby tick intervals reached 46 seconds. The log establishes the disconnect condition, but
does not establish that directional scan caused the timestamp to expire.

The landing reconciler now checks that the pending arrival still belongs to the current ship,
session and destination before refreshing an expired timestamp. It rebuilds the complete landing
at the existing four-tick future boundary. The new stamp invalidates older delivery plans and
demotion capabilities. Arrival remains pending until the delivery transaction commits.
Future timestamps outside the safe window and a failed clock refresh still fail the safety check.

The change is in [runtime.js](../../server/src/space/runtime.js).
[pilotWarpLandingRetry.test.js](../../server/tests/pilotWarpLandingRetry.test.js) covers expiry,
repeated rejection, stale callbacks, timestamp rollover, replacement handoffs and safety checks.
It also exercises the real clock selection and notification transaction through rejection and
successful retry. Run it from `server/` with
`node --env-file=tests/world.env --test tests/pilotWarpLandingRetry.test.js`.

This fixes recovery from expired pending arrivals. It does not reduce server tick stalls.
An in-client repeat of the reported play session remains necessary to verify the visible result.
