/**
 * Orchestration for notification emails: who gets what, built from contest
 * and user data. Rendering/transport lives in utils/notificationEmail.js.
 *
 * Everything here is fire-and-forget safe: failures are logged per-recipient
 * and never propagate into the calling request or cron tick.
 */

const contestService = require('./contest.service')
const userService = require('./user.service')
const {
  sendNotificationEmail,
  buildRecapEmail,
  buildDigestEmail,
} = require('../utils/notificationEmail')

/** Flatten getLeaderboard()'s { ageGroup: { rankings } } shape. */
function allRankings(leaderboards) {
  const out = []
  for (const group of Object.values(leaderboards || {})) {
    for (const r of group.rankings || []) out.push(r)
  }
  return out
}

/**
 * Email every participant of a just-concluded contest their final rank.
 * Returns { attempted, sent } for logging/tests.
 */
async function sendContestRecapEmails(contestId) {
  const contest = await contestService.getContest(contestId)
  if (!contest) throw new Error('Contest not found')
  const leaderboards = await contestService.getLeaderboard(contestId)
  const rankings = allRankings(leaderboards)

  let attempted = 0
  let sent = 0
  for (const r of rankings) {
    try {
      const user = await userService.getUserById(r.user_id)
      if (!user || !user.email) continue
      attempted++
      const tpl = buildRecapEmail({
        contestName: contest.name,
        rank: r.rank,
        totalParticipants: rankings.length,
        returnPercent: r.return_percent,
      })
      const ok = await sendNotificationEmail({
        userId: user.user_id,
        to: user.email,
        category: 'contest_recap',
        subject: tpl.subject,
        title: tpl.title,
        html: tpl.html,
        footerLabel: `you competed in ${contest.name}`,
      })
      if (ok) sent++
    } catch (e) {
      console.error(`[email] recap to ${r.user_id} failed: ${e.message}`)
    }
  }
  console.log(`[email] contest recap ${contestId}: attempted=${attempted} sent=${sent}`)
  return { attempted, sent }
}

/**
 * Build one user's weekly digest from live contest data. Returns null when
 * there is nothing worth sending (no active membership, nothing upcoming).
 */
async function buildDigestForUser(user, activeContests, upcomingContests) {
  const activeLines = []
  for (const c of activeContests) {
    try {
      const leaderboards = await contestService.getLeaderboard(c.contest_id)
      const rankings = allRankings(leaderboards)
      const mine = rankings.find((r) => r.user_id === user.user_id)
      if (!mine) continue
      const pct = Number(mine.return_percent || 0).toFixed(2)
      const sign = pct >= 0 ? '+' : ''
      activeLines.push(
        `<strong>${c.name}</strong>: rank ${mine.rank} of ${rankings.length} (${sign}${pct}%)`
      )
    } catch (_) {
      /* per-contest failure: leave it out of the digest */
    }
  }

  const upcomingLines = upcomingContests.map((c) => {
    const when = c.start_date ? new Date(c.start_date).toDateString() : 'soon'
    return `<strong>${c.name}</strong> — starts ${when}`
  })

  if (activeLines.length === 0 && upcomingLines.length === 0) return null
  return buildDigestEmail({ name: user.name, activeLines, upcomingLines })
}

/**
 * Send the weekly digest to every user who is in an active contest, plus
 * nothing-active users only when there is at least one upcoming contest to
 * announce. Audience source is contest participation (works in both store
 * modes); a full all-users audience can come later with a listUsers API.
 */
async function runWeeklyDigest() {
  const started = Date.now()
  try {
    const [active, upcoming] = await Promise.all([
      contestService.listContests({ status: 'active' }, { limit: 50, offset: 0 }),
      contestService.listContests({ status: 'draft' }, { limit: 10, offset: 0 }),
    ])
    const activeContests = active.contests || active || []
    // 'draft' is the pre-active lifecycle state; only announce ones that
    // haven't started yet (a stale old draft isn't "starting soon").
    const upcomingContests = (upcoming.contests || upcoming || []).filter(
      (c) => !c.start_date || new Date(c.start_date) > new Date()
    )

    // Audience: distinct participants across active contests.
    const audience = new Map() // user_id -> membership contests
    for (const c of activeContests) {
      try {
        const participants = await contestService.getContestParticipants(c.contest_id)
        for (const p of participants || []) {
          if (!audience.has(p.user_id)) audience.set(p.user_id, [])
          audience.get(p.user_id).push(c)
        }
      } catch (_) {}
    }

    let sent = 0
    for (const [userId, memberContests] of audience) {
      try {
        const user = await userService.getUserById(userId)
        if (!user || !user.email) continue
        const tpl = await buildDigestForUser(user, memberContests, upcomingContests)
        if (!tpl) continue
        const ok = await sendNotificationEmail({
          userId,
          to: user.email,
          category: 'weekly_digest',
          subject: tpl.subject,
          title: tpl.title,
          html: tpl.html,
          footerLabel: 'you asked for a weekly Beanstalk summary',
        })
        if (ok) sent++
      } catch (e) {
        console.error(`[email] digest to ${userId} failed: ${e.message}`)
      }
    }
    console.log(
      `[email] weekly digest: audience=${audience.size} sent=${sent} in ${Date.now() - started}ms`
    )
    return { audience: audience.size, sent }
  } catch (e) {
    console.error(`[email] weekly digest run failed: ${e.message}`)
    return { audience: 0, sent: 0 }
  }
}

module.exports = { sendContestRecapEmails, runWeeklyDigest, buildDigestForUser }
