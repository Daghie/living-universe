# Browser service-call policy

The web gateway checks browser service calls before looking up or invoking a game
service. Its authorization module owns the verdict for ordinary calls, character
selection, bound-object creation and bound-object invocation. Unknown pairs and
unsupported dispatch paths are refused. Retail TCP calls are unchanged.

## Companion compatibility

- Select a character through `POST /_evejs-web/v1/session/select`. Send the returned
  `bridgeSessionID` with subsequent character calls. Supplying character fields in
  a standalone request does not establish a live character session. Account-level
  character-selection and creation calls remain available before selection.
- Send `confirm: true` at the top level of every mutation request. The gateway
  returns HTTP 403 with `CALL_CONFIRMATION_REQUIRED` when confirmation is missing
  or false. A non-boolean confirmation is `CALL_INVALID`, HTTP 400. Confirmation
  inside `args` or `kwargs` does not count. The companion must forward the user's
  confirmation through to the gateway, including a mutation nested inside a bind.
- Create handles through `/bound/bind`, then invoke them through `/bound/call`.
  A `MachoBindObject` call through `/call` is refused. Character selection is also
  restricted to its dedicated endpoint. Fleet methods require an owned fleet
  handle, and that handle stops working when the session leaves or changes fleet.
- A bind's optional nested method receives the same policy checks as a later
  invocation. Nested inventory-handle creation remains supported; recursive
  `MachoBindObject` and malformed nested envelopes are refused.

This is a wire-contract change. An older companion that checks confirmation only
in its own routes must forward that flag before its writes will work. No companion
UI or external companion repository was changed here. Live companion use has not
been verified by the isolated tests.

The gateway token remains a trusted operator credential. When no token is configured,
HTTP requests from loopback remain trusted under the existing gateway rule. Policy confirmation is
an acknowledgement, not proof of a human click or a substitute for authentication.
The trusted companion supplies the authenticated account ID; held sessions and
handles are checked against that account. Never expose the gateway token or held
handles to browser JavaScript. Existing handlers still enforce game rules,
ownership and corporation roles after gateway authorization.

## Ownership constraints

The policy restricts the audit's caller-selected ship, character and corporation
arguments to the live session's own identity. This covers ship configuration,
planet colony networks, station standing checks, corporation information-window
details, ally costs, shareholder ledgers and share transfers. Supplying a foreign
identity or kwargs on these scoped calls is refused. Fleet binds accept only the
session's fleet; captured handle scope is checked again on every invocation.

Some audit findings cannot be made safe by matching one argument to the session.
Their declarations remain visible but are blocked, even with confirmation:

- Inventory `GetItem`, `GetItems`, `GetContainerContents`, `FitFitting` and
  `DeliverToCorpHangar` lack reliable ownership checks on the audited paths.
- Planet command-pin and extractor lists include other owners' colonies.
- Sovereignty fuel-access changes, skyhook destruction and skyhook acquisition
  lack an audited ownership or privilege gate.
- War-negotiation detail, accept/decline/retract/set operations and alliance
  `UpdateAlliance` lack a reliable party check on their target IDs.
- Character gender and bloodline updates accept another character's ID.
- The unrestricted slash console and contract GM expiry are privileged tools,
  without a declared browser-safe authority boundary.

Restore one of these calls only with an ownership or privilege check and focused
cross-owner refusal tests. Confirmation alone is insufficient.

## Maintaining the policy

[webCallPolicies.js](../server/src/_secondary/express/webCallPolicies.js) contains
the 718 existing audited pairs (730 after EveJS 261126.2) with explicit kind, account/character scope and
dispatch paths. No method-name inference runs at authorization time. Blocked pairs
carry a refusal reason, and identity-sensitive pairs declare the argument index and
session field that constrain them. Fleet-bound pairs declare `fleetScope: true`,
which is what makes the authorizer check the session still owns the fleet — the
rule used to be a comparison against the literal name `fleetObjectHandler` inside
the authorizer, where a second fleet-bound service would not have found it.

**Confirmation is derived, not declared.** It is exactly `kind === "mutation"`, and
`declare()` throws on an entry that writes it, so the two can no longer disagree.

**Every listed pair is proved to name a real handler.**
`webCallAuthorization.test.js` resolves all 730 against the `Handle_` methods it
reads out of `server/src/services/`, so a renamed or deleted handler fails on the
next save instead of when a browser calls it. Methods on a listed service that the
table deliberately does not list are reported as a count, not a failure. The same
file proves `server/contracts/evejs-web-bridge-contract.json` still mirrors the
table — that file's allowlist was a hand-maintained second copy, with a sha256
nothing computed and nothing checked.

The adjacent historical audit is retained as evidence, including its original
"kept plumbed" decisions and companion-only confirmation notes. Those historical
decisions are superseded by the executable declarations. The policy module imports
no world, database or web-server code.

[webCallAuthorization.js](../server/src/_secondary/express/webCallAuthorization.js)
returns `{ allowed, code, reason, policy }`. The gateway constructs its context
after resolving account-owned sessions and handles; request session fields must
never be substituted for a held live session. Its throwing adapter preserves
typed gateway errors before service dispatch.

Run the focused policy and real-dispatch tests without starting a server:

```sh
node --test server/tests/webCallAuthorization.test.js server/tests/webCallDispatch.test.js
```

The dispatch tests run the gateway with inert world dependencies. They verify
refusals before lookup, account and handle isolation, nested bind checks,
confirmation, and stale fleet scope. They do not validate every stock handler's
argument schema or replace live companion testing.
