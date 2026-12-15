/**
 * Per-user email notification preferences + signed unsubscribe tokens.
 *
 * Categories:
 *   contest_recap  — contest-ended recap emails
 *   weekly_digest  — Monday digest
 *   security       — new-device / password notices. NOT a real category here:
 *                    security notices are transactional and cannot be
 *                    unsubscribed, so they never consult this service.
 *
 * Storage is in-memory (same lifecycle as the demo store). Default is
 * opted-in for both categories; a row exists only once a user changes
 * something, so memory stays O(users-who-unsubscribed).
 *
 * Unsubscribe tokens are jwt-simple payloads signed with BEANSTALK_KEY_TOKEN
 * (same key as session tokens) carrying a distinct `purpose` so a leaked
 * unsubscribe link can never be replayed as a session token — the auth
 * middleware checks `sub`-only payloads, and verifyUnsubToken refuses
 * anything without the right purpose. No expiry: a years-old unsubscribe
 * link in an inbox must still work.
 */

const jwt = require('jwt-simple')

const { BEANSTALK_KEY_TOKEN } = process.env

const CATEGORIES = ['contest_recap', 'weekly_digest']
const PURPOSE = 'email-unsub'

const _prefs = new Map() // user_id -> { contest_recap: bool, weekly_digest: bool }

function getPrefs(userId) {
  const stored = _prefs.get(userId) || {}
  const out = {}
  for (const c of CATEGORIES) out[c] = stored[c] !== false
  return out
}

function setPref(userId, category, enabled) {
  if (!CATEGORIES.includes(category)) throw new Error(`Unknown category: ${category}`)
  const cur = _prefs.get(userId) || {}
  cur[category] = Boolean(enabled)
  _prefs.set(userId, cur)
  return getPrefs(userId)
}

function isEnabled(userId, category) {
  return getPrefs(userId)[category] !== false
}

function unsubToken(userId, category) {
  return jwt.encode({ purpose: PURPOSE, sub: userId, cat: category }, BEANSTALK_KEY_TOKEN)
}

/** Returns { userId, category } or throws on a bad/foreign token. */
function verifyUnsubToken(token) {
  const payload = jwt.decode(token, BEANSTALK_KEY_TOKEN) // throws on bad signature
  if (payload.purpose !== PURPOSE || !payload.sub || !CATEGORIES.includes(payload.cat)) {
    throw new Error('Not an unsubscribe token')
  }
  return { userId: payload.sub, category: payload.cat }
}

module.exports = { CATEGORIES, getPrefs, setPref, isEnabled, unsubToken, verifyUnsubToken }
