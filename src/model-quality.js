/**
 * Model quality gate for combo:auto-free (independent OFM patch).
 *
 * Why: `combo:auto-free` is picked by smart ordering on *availability* only
 * (live/penalty/context).  Several lanes answer HTTP 200 but are useless for
 * real work:
 *   - reasoning lanes under a tiny max_tokens budget return 200 with empty
 *     `content` (all budget spent on `reasoning`);
 *   - tiny models (1.7B) and 45–52s models are technically alive but cannot be
 *     used for trading analysis;
 *   - "alive" stats only see HTTP success, so slow/garbage lanes get no
 *     penalty and stay at the head of the chain.
 *
 * This module is the single source of truth for those rules.  probe.js and
 * service.mjs import it; nothing here touches the upstream OFM logic.
 */

/** Models that must never enter combo:auto-free (small / slow / empty). */
export const QUALITY_BLOCK_RE = /lfm-3-1\.7b|solar-mini|flint-v1\.1|flint-latest|liquid\/|stealth\//i

/** Environment knob: set OFM_QUALITY_GATE=0 to disable this patch entirely. */
export function qualityGateEnabled() {
  return process.env.OFM_QUALITY_GATE !== '0'
}

export function isQualityBlocked(id) {
  return QUALITY_BLOCK_RE.test(String(id ?? ''))
}

/** Text must contain CJK; pure ascii/noise is not a usable Chinese answer. */
export function hasChinese(text) {
  return /[\u4e00-\u9fff]/.test(String(text ?? ''))
}

/**
 * A model is quality-rejected when its reply is empty or lacks Chinese.
 * Used by the combo keeper probe (which asks a Chinese question).
 */
export function qualityReject(content) {
  const text = typeof content === 'string' ? content.trim() : ''
  if (text.length === 0) return 'EMPTY'
  if (!hasChinese(text)) return 'NO_ZH'
  return null
}

/** How long a quality-bad verdict keeps the model at the back of the chain. */
export const QUALITY_HOLD_MS = 6 * 60 * 60 * 1000
