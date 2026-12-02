/**
 * Token-refresh endpoint tests (in-memory store).
 *
 * POST /api/auth/refresh exchanges a still-valid, or expired-within-grace,
 * token for a fresh 30-day one. The security-critical case here is a token
 * with a BAD SIGNATURE that is also expired: decodeForRefresh's grace path
 * relies on jwt-simple checking the signature before the expiry, so that
 * token must be rejected, never refreshed.
 */

process.env.BEANSTALK_ENVIRONMENT = 'test'
process.env.BEANSTALK_KEY_TOKEN = process.env.BEANSTALK_KEY_TOKEN || 'test-signing-secret'

const request = require('supertest')
const express = require('express')
const jwt = require('jwt-simple')
const moment = require('moment')

const KEY = process.env.BEANSTALK_KEY_TOKEN
const WRONG_KEY = 'some-other-secret-entirely'

// Mount just the auth router (same rationale as auth.reset.test.js: the full
// app eagerly wires Firebase/Alpaca at require time).
const app = express()
app.use(express.json())
app.use('/api', require('../src/routes/api/auth.route'))

function uniqueEmail() {
  return `refresh-${Date.now()}-${Math.floor(Math.random() * 1e6)}@example.com`
}

/** Mint a token the way services.createToken does, but with a chosen exp/key. */
function mintToken(sub, { expiresInDays, key = KEY } = {}) {
  return jwt.encode(
    {
      sub,
      iat: moment().unix(),
      exp: moment().add(expiresInDays, 'days').unix(),
    },
    key
  )
}

async function registerUser() {
  const res = await request(app)
    .post('/api/auth/register')
    .send({ name: 'Refresh Tester', email: uniqueEmail(), password: 'origpass1' })
  expect(res.status).toBe(201)
  return res.body // { token, user_id, ... }
}

function refreshWith(token) {
  const req = request(app).post('/api/auth/refresh')
  return token == null ? req : req.set('Authorization', `Bearer ${token}`)
}

describe('POST /api/auth/refresh', () => {
  test('a still-valid token is exchanged for a fresh 30-day token', async () => {
    const { token, user_id } = await registerUser()

    const res = await refreshWith(token)
    expect(res.status).toBe(200)
    expect(res.body.user_id).toBe(user_id)
    expect(typeof res.body.token).toBe('string')

    const payload = jwt.decode(res.body.token, KEY)
    expect(payload.sub).toBe(user_id)
    // Fresh 30-day horizon (allow a minute of slack either side).
    const expected = moment().add(30, 'days').unix()
    expect(Math.abs(payload.exp - expected)).toBeLessThan(60)
  })

  test('a token expired within the 7-day grace window is refreshed', async () => {
    const { user_id } = await registerUser()
    const expired3DaysAgo = mintToken(user_id, { expiresInDays: -3 })

    const res = await refreshWith(expired3DaysAgo)
    expect(res.status).toBe(200)
    expect(res.body.user_id).toBe(user_id)
    expect(jwt.decode(res.body.token, KEY).sub).toBe(user_id)
  })

  test('a token expired beyond the grace window is rejected', async () => {
    const { user_id } = await registerUser()
    const expired10DaysAgo = mintToken(user_id, { expiresInDays: -10 })

    const res = await refreshWith(expired10DaysAgo)
    expect(res.status).toBe(401)
    expect(res.body.token).toBeUndefined()
  })

  test('an unexpired token with a bad signature is rejected', async () => {
    const { user_id } = await registerUser()
    const forged = mintToken(user_id, { expiresInDays: 30, key: WRONG_KEY })

    const res = await refreshWith(forged)
    expect(res.status).toBe(401)
    expect(res.body.token).toBeUndefined()
  })

  test('SECURITY: a bad-signature token that is ALSO expired is rejected, not grace-refreshed', async () => {
    // Load-bearing case: the grace path reads the payload of an expired token
    // with verification off, which is only safe because the signature check
    // runs first. A forged token must never slip through via the expired lane.
    const { user_id } = await registerUser()
    const forgedAndExpired = mintToken(user_id, { expiresInDays: -3, key: WRONG_KEY })

    const res = await refreshWith(forgedAndExpired)
    expect(res.status).toBe(401)
    expect(res.body.token).toBeUndefined()
  })

  test('a token for a user that does not exist is rejected', async () => {
    const ghost = mintToken('no-such-user-id', { expiresInDays: 30 })

    const res = await refreshWith(ghost)
    expect(res.status).toBe(401)
  })

  test('malformed and missing tokens are rejected', async () => {
    expect((await refreshWith('not-a-jwt-at-all')).status).toBe(401)
    expect((await refreshWith(null)).status).toBe(401)
  })
})
