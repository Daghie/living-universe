"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { CORP_ID, advanceTo, buildOps, startFleetOp } = require("./helpers/playerCorp/opsHarness");

for (const baseAlreadyPaid of [true, false]) {
  test(`late gross credit retains the original ${baseAlreadyPaid ? "paid" : "unacknowledged"} receipt and the pending delta`, async t => {
    const attempts = [];
    const confirmed = new Map();
    let resolveWallet;
    const h = buildOps({ moneyFlowEnabled: () => true,
      corpWallet: { adjust(corporationID, division, delta, options) {
        assert.equal(corporationID, CORP_ID);
        assert.equal(division, 1000);
        assert.equal(options.requireExactCredit, true);
        attempts.push([options.idempotencyKey, delta]);
        return new Promise(resolve => { resolveWallet = resolve; });
      } },
    });
    t.after(() => h.ops.stop());
    const opID = startFleetOp(h, { attendeeSharePercent: 25 });
    assert.equal(h.ops.recall({ ...h.base, opID }).success, true);
    const key = `/ops/${CORP_ID}`;
    const baseKey = `pco:${opID}:gross`;
    const read = () => h.repo.read("playerCorpMembers", key).data;
    const saved = () => read().ops[opID];
    const record = change => {
      const row = read();
      change(row.ops[opID]);
      assert.equal(h.repo.write("playerCorpMembers", key, row).success, true);
    };
    const advance = () => assert.equal(advanceTo(h, opID, h.clock.nowMs).success, true);
    const settleWallet = async (outcome, posted = outcome.success) => {
      assert.ok(resolveWallet);
      if (posted) {
        const [id, delta] = attempts.at(-1);
        if (confirmed.has(id)) assert.equal(confirmed.get(id), delta);
        else confirmed.set(id, delta);
      }
      const finish = resolveWallet;
      resolveWallet = undefined;
      finish(outcome);
      await new Promise(resolve => setImmediate(resolve));
    };

    // Start from the saved first receipt. Later combat captures update the op
    // while the wallet is awaiting acknowledgement of its original transfer.
    record(op => {
      assert.equal(op.status, "returning");
      op.payoutTermsVersion = 2;
      op.combat.bounty = 10;
      op.combat.loot = 2.5;
      op.proceeds = { amount: 12.5, paid: baseAlreadyPaid, retryAtMs: 0 };
    });
    confirmed.set(baseKey, 12.5);
    if (!baseAlreadyPaid) advance();
    record(op => { op.combat.bounty = 13.5; });
    if (!baseAlreadyPaid) await settleWallet({ success: true });
    assert.equal(saved().proceeds.paid, true);
    advance();
    assert.equal(saved().proceeds.pendingThroughCents, 1600);
    record(op => { op.combat.bounty = 17.5; });
    await settleWallet({ success: false, errorMsg: "TEST_WALLET_ACK_PENDING" }, true);
    assert.equal(saved().proceeds.pendingThroughCents, 1600);
    assert.equal(saved().payment, undefined);
    h.clock.nowMs = saved().proceeds.retryAtMs;
    advance();
    await settleWallet({ success: true });
    assert.equal(saved().proceeds.throughCents, 1600);
    assert.equal(saved().proceeds.pendingThroughCents, undefined);
    advance();
    assert.equal(saved().proceeds.pendingThroughCents, 2000);
    await settleWallet({ success: true });
    assert.equal(saved().proceeds.throughCents, 2000);
    assert.deepEqual(attempts, [
      ...(!baseAlreadyPaid ? [[baseKey, 12.5]] : []),
      [`${baseKey}:1600`, 3.5], [`${baseKey}:1600`, 3.5], [`${baseKey}:2000`, 4],
    ]);
    assert.equal([...confirmed.values()].reduce((sum, value) => sum + value, 0), 20);
    assert.equal(saved().proceeds.amount, 12.5);
  });
}
