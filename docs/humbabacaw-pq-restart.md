# Restart checkpoint and batch acceptance criteria

Recovery replays the signed synthetic ledger and matches a checkpoint of a
previously accepted prefix. Keep that checkpoint independently trusted.
A valid old snapshot must not restore old signing authority; the model also
rejects a queued old-key post arriving after rotation. This does not supply
durable atomic writes, trusted timestamps, consensus, or a deployment.

Related upstream discussion: [CAW PR #572](https://github.com/GilgameshCaw/Caw/pull/572).
Keep batch ordering, authorization and replay protection separate. Proposed
batch acceptance criteria for future integration: require the same strictly
contiguous ascending per-account sequence on every applicable route, bind
the entire ordered batch to the authorization, check current key/epoch at
acceptance, and commit state as a unit only after every check succeeds.
The restart tests exercise the synthetic ledger, not the upstream batch patch.

Run with Node.js 24.6+ using `node --test docs/humbabacaw-pq-restart.mjs`.
