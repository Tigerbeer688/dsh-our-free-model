# Local patches (not in upstream)

Base: `bc467f2` (upstream `main`). Re-apply these two files after `git pull`.

## `src/forward.js`

- `deferStreamResponse(res, heartbeatMs)`: adds mutable `holdMs`, `arm()`, and `extendHold(ms)`; returns `{ response, commit, extendHold, dispose }`. `extendHold(ms)` only raises the hold when `pending && ms > holdMs`, and re-arms the 15 s automatic header commit timer.
- `serveCompletion`: replaces the single-shot dispatch with a delta-buffering attempt state machine (`emitChunk` / `tracedChunk` / `runAttempt` / `settleAttempt`). The first attempt runs with `hold=false`; when `complete.nextAttempt` returns `{hold:true}` (max 8 rounds), the hold is extended to 155 s, `{ ...request, comboRecoveryManaged: true }` is passed to `complete`, and deltas from failed attempts are discarded — only a successful attempt flushes its buffer and commits response headers.
- Exit normalization: for `model === 'combo:auto-free'` errors containing `exhausted every candidate` or `has no model available`, rewrites `failure` to `{ message, code: 'RATE_LIMIT' }`, stripping `providerRetryAfterMs` so long retry-after values do not disable host `llm-retry`.

## `packages/standalone/service.mjs`

- `runtime.complete` stays pure inference; `startForwardServer` receives `forwardComplete` with `forwardComplete.nextAttempt = autoComboNextAttempt`.
- Adds an emergency `combo:auto-free` keeper:
  - `COMBO_KEEPER_TOTAL_WINDOW_MS` (env `OFM_COMBO_RECOVERY_WINDOW_MS`, default 145 s), `COMBO_KEEPER_SINGLE_ROUND_CAP_MS`, `comboRecoveryTurnStart` WeakMap keyed by request `signal`.
  - `runComboKeeper(mode)`: urgent preempts periodic; urgent probes outside-chain candidates first; serial probes via local `/v1/chat/completions` with `max_tokens: 16` (urgent 10 s timeout / 800 ms gap, periodic 20 s / 1200 ms). Early promotion at `ok.length >= 3 || (ok.length >= 1 && elapsed >= 20_000)` calls `writeAutoComboModels([...ok])` + `notifyComboRecovery()`; full sweep finishes the roster in the background.
  - `writeAutoComboModels`: updates `combo:auto-free` in settings with `strategy: 'smart'`, `stickyLimit: 3`, `enabled: true`, flushes and calls `runtime.syncAggregateCatalog()`.
  - `autoComboNextAttempt(lastResult, { model, signal })`: only for `combo:auto-free` chain exhaustion; starts or shares one urgent sweep, waits up to the single-round cap or a promotion signal, and returns `{ hold: true }` until the total window elapses, then `null` (clean 429 for host retry).
  - `scheduleComboKeeper(true)` on startup (first periodic sweep after 30 s, then `max(15, probeIntervalMinutes * 2)` minutes); `clearTimeout(comboKeeperTimer)` on close.

## Verification

`test-emergency-recovery.mjs` (isolated fake-upstream harness, `OFM_COMBO_RECOVERY_WINDOW_MS=25000`): **3/3 passed**

- S1 streaming dead-chain in-place recovery: 200 in 3 s, `ANSWER_FROM_nemotron-3.5-lightning-free`, chain replaced with 3 live models.
- S2 non-streaming dead-chain in-place recovery: 200 in 18 s, `ANSWER_FROM_nemotron-3.5-lightning-free`.
- S3 all models unavailable: 429 in 32 s with no `retry-after` header and `"code":"RATE_LIMIT"`.
