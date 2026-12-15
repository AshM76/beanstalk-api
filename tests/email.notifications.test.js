/**
 * Email notification tests (in-memory, no SMTP).
 *
 * Covers the three slice-1 emails plus the preference layer:
 *  - unsubscribe token round-trip through GET /api/email/unsubscribe
 *  - prefs gate category emails; security notices bypass it
 *  - new-device detection in deviceToken.service (no false positive on
 *    token rotation, no notice for the first device)
 *  - contest recap fan-out builds one email per ranked participant
 *
 * Transport is never touched: BEANSTALK_ENVIRONMENT=test records every
 * attempted send in notificationEmail._outbox instead.
 */

process.env.BEANSTALK_ENVIRONMENT = 'test'
process.env.BEANSTALK_KEY_TOKEN = process.env.BEANSTALK_KEY_TOKEN || 'test-signing-secret'

const request = require('supertest')
const express = require('express')

jest.mock('../src/services/contest.service', () => ({
  getContest: jest.fn(),
  getLeaderboard: jest.fn(),
  listContests: jest.fn(),
  getContestParticipants: jest.fn(),
}))

const contestService = require('../src/services/contest.service')
const userService = require('../src/services/user.service')
const emailPrefs = require('../src/services/emailPrefs.service')
const deviceTokens = require('../src/services/deviceToken.service')
const notificationEmail = require('../src/utils/notificationEmail')
const emailNotifications = require('../src/services/emailNotifications.service')

const app = express()
app.use(express.json())
app.use('/api', require('../src/routes/api/email.route'))

function lastOutbox() {
  return notificationEmail._outbox[notificationEmail._outbox.length - 1]
}

async function makeUser(name, email) {
  return userService.createUser(name, email, 'x-hash')
}

beforeEach(() => {
  notificationEmail._outbox.length = 0
  jest.clearAllMocks()
})

describe('unsubscribe round-trip', () => {
  test('valid token flips the pref off; page confirms', async () => {
    const u = await makeUser('Unsub One', 'unsub1@test.local')
    expect(emailPrefs.isEnabled(u.user_id, 'weekly_digest')).toBe(true)

    const token = emailPrefs.unsubToken(u.user_id, 'weekly_digest')
    const res = await request(app).get('/api/email/unsubscribe').query({ token })

    expect(res.status).toBe(200)
    expect(res.text).toContain('Unsubscribed')
    expect(emailPrefs.isEnabled(u.user_id, 'weekly_digest')).toBe(false)
    // The other category is untouched.
    expect(emailPrefs.isEnabled(u.user_id, 'contest_recap')).toBe(true)
  })

  test('garbage and session tokens are rejected without changes', async () => {
    const res = await request(app).get('/api/email/unsubscribe').query({ token: 'nonsense' })
    expect(res.status).toBe(400)

    // A real SESSION token (purpose missing) must not work as an unsubscribe.
    const jwt = require('jwt-simple')
    const sessionLike = jwt.encode({ sub: 'some-user' }, process.env.BEANSTALK_KEY_TOKEN)
    const res2 = await request(app).get('/api/email/unsubscribe').query({ token: sessionLike })
    expect(res2.status).toBe(400)
  })
})

describe('preference gating', () => {
  test('category email is skipped for an unsubscribed user; security is not', async () => {
    const u = await makeUser('Pref User', 'pref@test.local')
    emailPrefs.setPref(u.user_id, 'contest_recap', false)

    await notificationEmail.sendNotificationEmail({
      userId: u.user_id,
      to: u.email,
      category: 'contest_recap',
      subject: 'skipped',
      title: 't',
      html: '<p>x</p>',
    })
    expect(notificationEmail._outbox).toHaveLength(0)

    await notificationEmail.sendNotificationEmail({
      userId: u.user_id,
      to: u.email,
      category: 'security',
      subject: 'always delivered',
      title: 't',
      html: '<p>x</p>',
    })
    expect(notificationEmail._outbox).toHaveLength(1)
    expect(lastOutbox().category).toBe('security')
  })
})

describe('new-device detection', () => {
  test('first device: no notice; second device: notice; rotation: no notice', () => {
    const uid = 'device-user-1'
    expect(deviceTokens.registerToken(uid, 'tok-a', 'ios', 'device-1').newDevice).toBe(false)
    // Same device, rotated FCM token — not a new device.
    expect(deviceTokens.registerToken(uid, 'tok-b', 'ios', 'device-1').newDevice).toBe(false)
    // Genuinely new device.
    expect(deviceTokens.registerToken(uid, 'tok-c', 'android', 'device-2').newDevice).toBe(true)
    // Known device again — quiet.
    expect(deviceTokens.registerToken(uid, 'tok-d', 'android', 'device-2').newDevice).toBe(false)
    // Old clients that send no device_id never trip the notice.
    expect(deviceTokens.registerToken(uid, 'tok-e', 'ios').newDevice).toBe(false)
  })
})

describe('contest recap fan-out', () => {
  test('one email per ranked participant, subject carries the rank', async () => {
    const alice = await makeUser('Alice', 'alice-recap@test.local')
    const bob = await makeUser('Bob', 'bob-recap@test.local')

    contestService.getContest.mockResolvedValue({ contest_id: 'c1', name: 'Winter Cup' })
    contestService.getLeaderboard.mockResolvedValue({
      college: {
        rankings: [
          { rank: 1, user_id: alice.user_id, return_percent: 12.3456 },
          { rank: 2, user_id: bob.user_id, return_percent: -1.5 },
        ],
      },
    })

    const { attempted } = await emailNotifications.sendContestRecapEmails('c1')

    expect(attempted).toBe(2)
    expect(notificationEmail._outbox).toHaveLength(2)
    const subjects = notificationEmail._outbox.map((m) => m.subject)
    expect(subjects[0]).toBe('Winter Cup has ended — you finished 1st')
    expect(subjects[1]).toBe('Winter Cup has ended — you finished 2nd')
    const to = notificationEmail._outbox.map((m) => m.to)
    expect(to).toEqual(['alice-recap@test.local', 'bob-recap@test.local'])
  })

  test('unsubscribed participant is skipped', async () => {
    const carol = await makeUser('Carol', 'carol-recap@test.local')
    emailPrefs.setPref(carol.user_id, 'contest_recap', false)

    contestService.getContest.mockResolvedValue({ contest_id: 'c2', name: 'Spring Cup' })
    contestService.getLeaderboard.mockResolvedValue({
      college: { rankings: [{ rank: 1, user_id: carol.user_id, return_percent: 3 }] },
    })

    await emailNotifications.sendContestRecapEmails('c2')
    expect(notificationEmail._outbox).toHaveLength(0)
  })
})

describe('weekly digest', () => {
  test('digest goes to active participants with a rank line and upcoming contests', async () => {
    const dave = await makeUser('Dave', 'dave-digest@test.local')

    contestService.listContests.mockImplementation(async (filters) => {
      if (filters.status === 'active') {
        return [{ contest_id: 'c3', name: 'Autumn Cup' }]
      }
      return [{ contest_id: 'c4', name: 'Holiday Cup', start_date: new Date(Date.now() + 86400000) }]
    })
    contestService.getContestParticipants.mockResolvedValue([{ user_id: dave.user_id }])
    contestService.getLeaderboard.mockResolvedValue({
      college: { rankings: [{ rank: 4, user_id: dave.user_id, return_percent: 2.5 }] },
    })

    const { audience, sent } = await emailNotifications.runWeeklyDigest()

    expect(audience).toBe(1)
    // sent counts SMTP handoffs; without a transport it stays 0 — the outbox
    // records the attempt instead.
    expect(sent).toBe(0)
    expect(notificationEmail._outbox).toHaveLength(1)
    expect(lastOutbox().to).toBe('dave-digest@test.local')
    expect(lastOutbox().category).toBe('weekly_digest')
  })
})
