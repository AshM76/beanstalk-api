/**
 * Email notification preference routes.
 *
 *   GET  /api/email/unsubscribe?token=…  — public one-click unsubscribe (the
 *        link in every category email). Token is signed; a bad token cannot
 *        change anything. Returns a tiny HTML confirmation page.
 *   GET  /api/email/prefs                — (auth) current user's preferences
 *   POST /api/email/prefs                — (auth) { category, enabled }
 *
 * Mounted ABOVE the market router in app.js: /unsubscribe must stay public
 * (email clients don't send Authorization headers).
 */

const { Router } = require('express')
const router = Router()

const auth = require('../../middlewares/auth.middleware')
const emailPrefs = require('../../services/emailPrefs.service')

const page = (title, body) => `<!DOCTYPE html>
<html><head><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title></head>
<body style="font-family:-apple-system,Segoe UI,Roboto,sans-serif;background:#f4f6f4;margin:0;padding:48px 16px;text-align:center;">
  <div style="max-width:420px;margin:0 auto;background:#fff;border-radius:14px;padding:32px 24px;">
    <div style="font-size:40px;">🌱</div>
    <h2 style="color:#1b1b1b;font-size:18px;">${title}</h2>
    <p style="color:#555;font-size:14px;">${body}</p>
  </div>
</body></html>`

const LABELS = {
  contest_recap: 'contest recap emails',
  weekly_digest: 'the weekly digest',
}

router.get('/email/unsubscribe', (req, res) => {
  try {
    const { userId, category } = emailPrefs.verifyUnsubToken(String(req.query.token || ''))
    emailPrefs.setPref(userId, category, false)
    return res
      .status(200)
      .send(page('Unsubscribed', `You will no longer receive ${LABELS[category] || category}.
        You can turn them back on any time in the Beanstalk app.`))
  } catch (_) {
    return res
      .status(400)
      .send(page('Link not valid', 'This unsubscribe link is invalid or incomplete. Nothing was changed.'))
  }
})

router.get('/email/prefs', auth, (req, res) => {
  const userId = req.user && req.user.user_id
  if (!userId) return res.status(401).json({ error: 'Authentication required' })
  return res.json({ prefs: emailPrefs.getPrefs(userId) })
})

router.post('/email/prefs', auth, (req, res) => {
  const userId = req.user && req.user.user_id
  if (!userId) return res.status(401).json({ error: 'Authentication required' })
  const { category, enabled } = req.body || {}
  try {
    return res.json({ prefs: emailPrefs.setPref(userId, category, enabled) })
  } catch (e) {
    return res.status(400).json({ error: e.message })
  }
})

module.exports = router
