// deviceToken.service.js
//
// Registry of FCM/APNs device tokens, keyed by user. Push notifications look
// tokens up here instead of trusting a token passed in the request body.
//
// Storage is in-memory, matching the app's current demo/test store (users,
// portfolios, contests all live in process memory too). A token is therefore
// dropped on server restart — the client re-registers its token on every
// launch/login, so the registry repopulates on its own.
//
// PRODUCTION TODO: when the backend moves off the in-memory store to BigQuery,
// persist tokens in a `device_tokens` table keyed by (user_id, token) with a
// platform + updated_at, and swap the Maps below for table reads/writes.

const _byUser = new Map() // user_id -> Map(token -> { platform, updated_at })
const _owner = new Map()  // token -> user_id (a token belongs to one user)

/** Register (or refresh) a device token for a user. Idempotent. */
function registerToken(userId, token, platform = 'unknown') {
  if (!userId || !token) return
  // If this token was registered to a different user (shared device, re-login),
  // move it so a stale owner can't keep receiving the new user's pushes.
  const prevOwner = _owner.get(token)
  if (prevOwner && prevOwner !== userId) {
    _byUser.get(prevOwner)?.delete(token)
  }
  if (!_byUser.has(userId)) _byUser.set(userId, new Map())
  _byUser.get(userId).set(token, { platform, updated_at: new Date().toISOString() })
  _owner.set(token, userId)
}

/** All tokens registered for one user. */
function getTokensForUser(userId) {
  const m = _byUser.get(userId)
  return m ? [...m.keys()] : []
}

/** Deduplicated tokens across several users. */
function getTokensForUsers(userIds = []) {
  const out = new Set()
  for (const id of userIds) for (const t of getTokensForUser(id)) out.add(t)
  return [...out]
}

/** Remove a token (on logout, or when FCM reports it as no longer valid). */
function removeToken(token) {
  const owner = _owner.get(token)
  if (owner) _byUser.get(owner)?.delete(token)
  _owner.delete(token)
}

module.exports = {
  registerToken,
  getTokensForUser,
  getTokensForUsers,
  removeToken,
}
