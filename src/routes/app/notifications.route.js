const { Router } = require('express')
const router = Router()

const auth = require('../../middlewares/auth.middleware')
const notificationsCtrl = require('../../controllers/app/notifications/notifications.controller')

// ── Device token registration (authenticated: the app registers its own token)
router.post('/notifications/register-token', auth, notificationsCtrl.registerToken)
router.post('/notifications/unregister-token', auth, notificationsCtrl.unregisterToken)

// ── Test send (authenticated: pushes to the caller's own device; admins may
//    target another user via { userId })
router.post('/notifications/test', auth, notificationsCtrl.sendTest)

// ── Legacy session tracking
router.post('/notifications/active', notificationsCtrl.activeSessionTrack)
router.post('/notifications/stop', notificationsCtrl.stopSessionTrack)

// ── Contest notifications (admin-triggered)
router.post('/notifications/contest-invite', auth, notificationsCtrl.sendContestInvite)
router.post('/notifications/leaderboard-update', auth, notificationsCtrl.sendLeaderboardUpdate)
router.post('/notifications/contest-winner', auth, notificationsCtrl.sendContestWinner)

module.exports = router
