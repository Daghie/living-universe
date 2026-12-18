"use strict";

// A timed-out fence still owns its queued after-image. Keep the distinction
// from a failed write all the way to the operation that owns the retry token.
const isPending = result => Boolean(result &&
  (result.pending === true || result.busy === true || result.timedOut === true));
function pendingError(result, message = "DURABLE_FLUSH_PENDING") {
  return Object.assign(new Error(result?.errorMsg || message), {
    pending: true, busy: true, timedOut: result?.timedOut === true,
  });
}
// b31 save-fence D-1 (R18): two pendings must stay distinguishable. (a) a fence that is still owed AFTER the op committed in
// the cache (today) and (b) an op REFUSED at its start by an owed mark, nothing staged (P3b). Both are retryable and both mean
// 'keep the intent, retry with the same token'; only (b) guarantees nothing was done.
const FENCE_OWED_REFUSED = "STOCK_FENCE_OWED_REFUSED";
function refusedError() {
  return Object.assign(new Error(FENCE_OWED_REFUSED), { pending: true, busy: true, notStaged: true, code: FENCE_OWED_REFUSED });
}
const isRefused = error => Boolean(error && error.code === FENCE_OWED_REFUSED && error.notStaged === true);
// b31 P3b F7 (R19 audit #7): a module's OWN waiting state that is named *_PENDING (a staged return, an issue waiting for stock)
// is pending in the same sense: it must reach failItem / reportEntry as pending (skipped), not as a counted failure.
const namedPending = name => Object.assign(new Error(name), { pending: true, busy: true });
module.exports = { namedPending, isPending, pendingError, refusedError, isRefused, FENCE_OWED_REFUSED };
