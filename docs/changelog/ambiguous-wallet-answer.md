# An ambiguous wallet answer is "pending", not "not made"

The wallet authority is a helper process. It can apply a corporation wallet command and
then fail to confirm the save: the batch commits, but the answer that comes back is an error
(`WALLET_AUTHORITY_COMMIT_AMBIGUOUS`, message `FLUSH_ERROR`, after the 5 s wait).

## What was wrong

In a 10-minute 10,000-pilot run the Blueprint Fund asked for a 36,450,000 ISK move into its
division. The answer was `FLUSH_ERROR` after 5 s, but the batch committed afterwards. The fund
read the error as "not made": it cleared its pending record, put its fill time back and did not
count the ISK as held. The division then held 36.45 M ISK the fund never counted, so it was
never given back, and the next pass filled again early. No ISK was created or destroyed; the
fund's books no longer matched the wallet.

## What happens now

- **Blueprint Fund.** Only a definite refusal (such as `INSUFFICIENT_FUNDS`) clears the pending
  move and puts the fill time back. A thrown error, no answer, or an answer marked uncertain,
  pending, busy or timed out keeps the pending move and the new fill time, and logs
  `fund move of <amount> ISK unsure: <error>`. The next passes read the fund's balance: if it
  moved by the amount the move was made and held is set from it; for 120 seconds the fund
  waits instead of judging "not made", because the commit can land after the next pass starts.
- **Reprocessing tax reversal.** When the corporation credit that returns the tax is answered
  uncertain or with no answer, the member is not given the ISK back (the corporation may also
  have it) and the reversal is retried under the same command ID. Only a definite refusal
  undoes the member's debit.
- **Every other wallet caller** already retries with a fixed command ID and never compensates on
  an uncertain answer: the wallet authority answers a repeated ID from its receipt.

The rule for a new wallet caller: an error from the wallet is "may have happened". Keep the
intent, retry under the same command ID, or settle from the balance. Never undo or repeat on it.
