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

## `src/model-quality.js` + `src/probe.js` + `src/combos.js` + `packages/standalone/service.mjs` (quality gate, 2026-12-31)

Independent patch for the Chinese trading-analysis use case. It is OFF by
setting `OFM_QUALITY_GATE=0` (default enabled).

Motivation (measured 2026-12-31):
- `combo:auto-free` smart ordering only ranked on live/penalty/context; it did
  not know that 1.7B / mini / 45-52s-empty models are unusable for real work.
- The availability probe sent `ping`; a reasoning model answers HTTP 200 with an
  empty `content` under a tiny `max_tokens`, and the old probe called it live.
- `settings.hiddenModelIds` (picker visibility) was not consulted by the combo
  keeper or the routed chain, so hidden models were re-promoted as standbys.

Changes:
- New `src/model-quality.js`: `QUALITY_BLOCK_RE`
  (`lfm-3-1.7b|solar-mini|flint-v1.1|flint-latest|liquid/|stealth/`),
  `isQualityBlocked`, `hasChinese`, `qualityReject(content)`,
  `QUALITY_HOLD_MS`, `qualityGateEnabled()`.
- `src/probe.js`: after a successful `ping`, sends one short Chinese question
  (`QUALITY_PROMPT`, `max_tokens = 1024`, 30 s timeout) on the same wire
  (chat/messages/responses). Empty or non-Chinese content makes the verdict
  `unknown` with `detail` `quality: empty content` / `quality: no Chinese`
  instead of `available`.
- `src/combos.js`: `autoComboDraft` and `comboChain` drop quality-blocked model
  ids so a stored roster cannot route/auto-rebuild them.
- `packages/standalone/service.mjs`: combo keeper skips quality-blocked and
  `hiddenModelIds` members in its standby tail, filters them out of
  `writeAutoComboModels` (`live` and `previousRoster`), and its probe prompt is
  Chinese (max_tokens 1024) while keeping the non-empty check unchanged.

Verification (2026-12-31):
- `node test-quality-gate.mjs`: **15/15 passed**
  (block re, Chinese detect/reject, `comboChain` drops blocked member, keeps big models).
- `node test-probe-quality.mjs`: **3/3 passed**
  (fake upstream: empty → rejected, ASCII → rejected, Chinese → accepted).
- `node test-emergency-recovery.mjs`: **5/5 passed** (fake-upstream recovery unaffected).
- `node scripts/combo-advance-test.mjs` exit 0; `node scripts/smart-health-routing-test.mjs` 12 pass / 0 fail.
