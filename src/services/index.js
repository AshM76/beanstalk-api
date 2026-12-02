const jwt = require('jwt-simple')
const moment = require('moment')

const { BEANSTALK_KEY_TOKEN } = process.env

// How long past expiry a token may still be exchanged for a fresh one via
// POST /api/auth/refresh. 7 days: a tester who reopens the app within a week
// of expiry is silently renewed; longer absences re-authenticate, and a leaked
// expired token is usable for at most this much longer. Override without a
// code change via BEANSTALK_TOKEN_REFRESH_GRACE_DAYS.
const REFRESH_GRACE_DAYS =
    parseInt(process.env.BEANSTALK_TOKEN_REFRESH_GRACE_DAYS, 10) || 7

function createToken(userId) {

    const payload = {
        sub: userId,
        iat: moment().unix(),
        // 30-day TTL: long enough that beta testers rarely hit a mid-session
        // expiry. The client auto-routes to login on 401 if one does expire.
        // Only affects newly issued tokens; there's no per-token revocation
        // (rotating BEANSTALK_KEY_TOKEN invalidates all tokens at once).
        exp: moment().add(30, 'days').unix(),
    }

    return jwt.encode(payload, BEANSTALK_KEY_TOKEN)
}

function decodeToken(token) {
    const decoded = new Promise((resolve, reject) => {
        try {
            const payload = jwt.decode(token, BEANSTALK_KEY_TOKEN)

            if (payload.exp <= moment().unix()) {
                reject({
                    status: 401,
                    message: 'The token has expired'
                })
            }
            resolve(payload.sub)

        } catch (error) {
            reject({
                status: 500,
                message: 'Invalid token'
            })
        }
    })
    return decoded
}

/**
 * Decode a token for the refresh endpoint: accepts a still-valid token OR one
 * expired within REFRESH_GRACE_DAYS, resolving the userId. Rejects with a
 * 401-shaped error for anything else — bad signature, malformed, or expired
 * beyond the grace window.
 *
 * Security: jwt-simple's decode() verifies the SIGNATURE before it checks exp,
 * throwing 'Signature verification failed' and 'Token expired' respectively.
 * Catching exactly 'Token expired' therefore proves the signature was already
 * valid, which is what makes the noVerify re-decode below safe — it only ever
 * reads a payload whose signature has passed. A token with a bad signature
 * never reaches the grace path, expired or not.
 */
function decodeForRefresh(token) {
    return new Promise((resolve, reject) => {
        const unauthorized = () =>
            reject({ status: 401, message: 'Token not refreshable' })

        let expiredWithValidSignature = false
        try {
            const payload = jwt.decode(token, BEANSTALK_KEY_TOKEN)
            // Valid signature, not expired (decode throws on either).
            if (payload.sub) return resolve(payload.sub)
            return unauthorized()
        } catch (error) {
            if (error && error.message === 'Token expired') {
                expiredWithValidSignature = true
            }
        }
        if (!expiredWithValidSignature) return unauthorized()

        try {
            // noVerify only skips the checks decode() already ran above: the
            // signature passed (expiry is checked after it), so this re-decode
            // exists purely to read the payload of an expired token.
            const payload = jwt.decode(token, BEANSTALK_KEY_TOKEN, true)
            const graceCutoff = moment().subtract(REFRESH_GRACE_DAYS, 'days').unix()
            if (typeof payload.exp === 'number' && payload.exp > graceCutoff && payload.sub) {
                return resolve(payload.sub)
            }
        } catch (_) {
            // Fall through to reject.
        }
        return unauthorized()
    })
}

module.exports = {
    createToken,
    decodeToken,
    decodeForRefresh
}