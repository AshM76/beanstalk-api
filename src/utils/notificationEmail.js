/**
 * Notification email sender: contest recaps, weekly digests, security notices.
 *
 * Mirrors resetEmail.js's fail-soft Gmail/nodemailer transport: without
 * BEANSTALK_ACCOUNT_EMAIL + BEANSTALK_ACCOUNT_PASS nothing sends, nothing
 * throws, and every attempt is logged — so the demo env (no SMTP secrets)
 * keeps working and a prod misconfiguration is visible in the logs.
 *
 * Category emails (contest_recap, weekly_digest) consult emailPrefs and get
 * an unsubscribe footer. Security notices skip both: they are transactional.
 *
 * In test mode (BEANSTALK_ENVIRONMENT=test) every send attempt — even when
 * SMTP is not configured — is recorded in `_outbox` so tests can assert on
 * recipient/subject/category without a transport.
 */

const nodemailer = require('nodemailer')
const emailPrefs = require('../services/emailPrefs.service')

const {
  BEANSTALK_ACCOUNT_EMAIL,
  BEANSTALK_ACCOUNT_PASS,
  BEANSTALK_HOST,
  BEANSTALK_PUBLIC_URL,
  BEANSTALK_ENVIRONMENT,
} = process.env

const PUBLIC_URL = (BEANSTALK_PUBLIC_URL || 'https://beanstalk-api.fly.dev').replace(/\/$/, '')

let _transporter = null
function transporter() {
  if (!BEANSTALK_ACCOUNT_EMAIL || !BEANSTALK_ACCOUNT_PASS) return null
  if (!_transporter) {
    _transporter = nodemailer.createTransport({
      service: 'gmail',
      host: BEANSTALK_HOST,
      auth: { user: BEANSTALK_ACCOUNT_EMAIL, pass: BEANSTALK_ACCOUNT_PASS },
    })
  }
  return _transporter
}

function isMailerConfigured() {
  return Boolean(BEANSTALK_ACCOUNT_EMAIL && BEANSTALK_ACCOUNT_PASS)
}

/** Test-only capture of send attempts (capped; test env only). */
const _outbox = []

// ── Shared layout ────────────────────────────────────────────────────────────

const GREEN = '#2E7D32'

function layout(title, bodyHtml, footerHtml) {
  return `<!DOCTYPE html>
<html><body style="margin:0;padding:0;background:#f4f6f4;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;">
  <div style="max-width:560px;margin:0 auto;padding:24px 16px;">
    <div style="background:${GREEN};border-radius:14px 14px 0 0;padding:20px 24px;">
      <span style="font-size:22px;">🌱</span>
      <span style="color:#fff;font-size:18px;font-weight:700;vertical-align:middle;">&nbsp;Beanstalk</span>
    </div>
    <div style="background:#fff;border-radius:0 0 14px 14px;padding:24px;">
      <h2 style="margin:0 0 12px;font-size:17px;color:#1b1b1b;">${title}</h2>
      ${bodyHtml}
    </div>
    <div style="padding:14px 8px;color:#8a8a8a;font-size:11px;line-height:1.5;">
      ${footerHtml}
    </div>
  </div>
</body></html>`
}

function unsubFooter(userId, category, label) {
  const url = `${PUBLIC_URL}/api/email/unsubscribe?token=${encodeURIComponent(
    emailPrefs.unsubToken(userId, category)
  )}`
  return `You're receiving this because ${label}.<br>
<a href="${url}" style="color:#8a8a8a;">Unsubscribe from these emails</a> · Beanstalk — Learn. Trade. Win.`
}

// ── Templates ────────────────────────────────────────────────────────────────

function ordinal(n) {
  const s = ['th', 'st', 'nd', 'rd']
  const v = n % 100
  return n + (s[(v - 20) % 10] || s[v] || s[0])
}

function buildRecapEmail({ contestName, rank, totalParticipants, returnPercent }) {
  const pct = Number(returnPercent || 0).toFixed(2)
  const sign = pct >= 0 ? '+' : ''
  return {
    subject: `${contestName} has ended — you finished ${ordinal(rank)}`,
    title: `${contestName} is a wrap! 🏁`,
    html: `
      <p style="font-size:14px;color:#333;">You finished
        <strong>${ordinal(rank)} of ${totalParticipants}</strong>
        with a <strong>${sign}${pct}%</strong> return.</p>
      <p style="font-size:14px;color:#333;">Your full recap — best trade, what moved your
        portfolio, and lessons to take into the next contest — is waiting in the app.</p>
      <p style="font-size:14px;color:${GREEN};font-weight:700;">Open Beanstalk → Contests → Recap</p>`,
  }
}

function buildDigestEmail({ name, activeLines, upcomingLines }) {
  const active = activeLines.length
    ? `<p style="font-size:13px;color:#555;margin:14px 0 4px;font-weight:700;">Your contests</p>
       <ul style="font-size:14px;color:#333;padding-left:18px;margin:4px 0;">
         ${activeLines.map((l) => `<li>${l}</li>`).join('')}
       </ul>`
    : ''
  const upcoming = upcomingLines.length
    ? `<p style="font-size:13px;color:#555;margin:14px 0 4px;font-weight:700;">Starting soon</p>
       <ul style="font-size:14px;color:#333;padding-left:18px;margin:4px 0;">
         ${upcomingLines.map((l) => `<li>${l}</li>`).join('')}
       </ul>`
    : ''
  return {
    subject: 'Your Beanstalk week 🌱',
    title: `Hey ${name || 'there'} — here's your week`,
    html: `${active}${upcoming}
      <p style="font-size:14px;color:#333;margin-top:16px;">Keep your money tree growing — a
        lesson a day adds up fast.</p>`,
  }
}

function buildNewDeviceEmail({ name, platform, when }) {
  return {
    subject: 'New sign-in to your Beanstalk account',
    title: 'New device signed in',
    html: `
      <p style="font-size:14px;color:#333;">Hi ${name || 'there'} — your Beanstalk account was
        just used on a new ${platform || 'device'} (${when}).</p>
      <p style="font-size:14px;color:#333;">If this was you, no action is needed.</p>
      <p style="font-size:14px;color:#333;">If it <strong>wasn't</strong> you, reset your
        password from the app's sign-in screen right away.</p>`,
  }
}

// ── Send ─────────────────────────────────────────────────────────────────────

/**
 * Send a notification email. `category` of 'security' skips prefs and the
 * unsubscribe footer; other categories are skipped (resolved false) when the
 * user has unsubscribed. Resolves true only when the message was handed to
 * SMTP. Never throws.
 */
async function sendNotificationEmail({ userId, to, category, subject, title, html, footerLabel }) {
  if (!to) return false
  const isSecurity = category === 'security'
  if (!isSecurity && userId && !emailPrefs.isEnabled(userId, category)) {
    console.log(`[email] skip (unsubscribed) cat=${category} user=${userId}`)
    return false
  }

  const footer = isSecurity
    ? 'This is a security notice about your account; it is sent to every account owner. · Beanstalk'
    : unsubFooter(userId, category, footerLabel || 'you have a Beanstalk account')
  const body = layout(title, html, footer)

  if (BEANSTALK_ENVIRONMENT === 'test' && _outbox.length < 200) {
    _outbox.push({ to, category, subject })
  }

  const t = transporter()
  if (!t) {
    console.log(`[email] not configured — would send cat=${category} to=${to} subj="${subject}"`)
    return false
  }
  try {
    await t.sendMail({ from: BEANSTALK_ACCOUNT_EMAIL, to, subject, html: body })
    console.log(`[email] sent cat=${category} to=${to} subj="${subject}"`)
    return true
  } catch (e) {
    console.error(`[email] FAILED cat=${category} to=${to}: ${e.message}`)
    return false
  }
}

module.exports = {
  isMailerConfigured,
  sendNotificationEmail,
  buildRecapEmail,
  buildDigestEmail,
  buildNewDeviceEmail,
  _outbox,
}
