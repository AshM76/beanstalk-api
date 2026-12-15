const admin = require("firebase-admin");
const CronJob = require("node-cron");
const deviceTokens = require("../../../services/deviceToken.service");

// iOS bundle identifier — MUST match the app (ios/Runner) or APNs drops the push.
const APNS_TOPIC = process.env.IOS_BUNDLE_ID || "com.ashaanvi.beanstalk";

const session_cronjobs = {};

// ── Firebase Admin (lazy + guarded) ─────────────────────────────────────────
// Initialize on first use rather than at module load. This keeps the API
// booting even when the FIREBASE_* secrets are unset (the earlier top-level
// init crashed the whole server on boot because it called
// `process.env.FIREBASE_PRIVATE_KEY.replace(...)` on undefined). When creds are
// missing, sends return a clear 503 instead of taking the app down.
let _firebaseState = null; // null = untried, true = ready, false = unavailable
function firebaseReady() {
  if (_firebaseState !== null) return _firebaseState;
  const {
    FIREBASE_PROJECT_ID,
    FIREBASE_PRIVATE_KEY,
    FIREBASE_CLIENT_EMAIL,
  } = process.env;
  if (!FIREBASE_PROJECT_ID || !FIREBASE_PRIVATE_KEY || !FIREBASE_CLIENT_EMAIL) {
    console.warn("[notifications] Firebase not configured — push disabled (set FIREBASE_* secrets)");
    _firebaseState = false;
    return false;
  }
  try {
    if (!admin.apps.length) {
      admin.initializeApp({
        credential: admin.credential.cert({
          type: "service_account",
          project_id: FIREBASE_PROJECT_ID,
          private_key_id: process.env.FIREBASE_PRIVATE_KEY_ID,
          private_key: FIREBASE_PRIVATE_KEY.replace(/\\n/g, "\n"),
          client_email: FIREBASE_CLIENT_EMAIL,
          client_id: process.env.FIREBASE_CLIENT_ID,
          auth_uri: "https://accounts.google.com/o/oauth2/auth",
          token_uri: "https://oauth2.googleapis.com/token",
          auth_provider_x509_cert_url: "https://www.googleapis.com/oauth2/v1/certs",
          client_x509_cert_url: process.env.FIREBASE_CLIENT_X509_CERT_URL,
        }),
      });
    }
    _firebaseState = true;
  } catch (e) {
    console.error("[notifications] Firebase init failed:", e.message);
    _firebaseState = false;
  }
  return _firebaseState;
}

// FCM requires all `data` values to be strings.
function stringifyData(data = {}) {
  const out = {};
  for (const [k, v] of Object.entries(data)) out[k] = v == null ? "" : String(v);
  return out;
}

// Core send: fan a notification out to a list of device tokens. Prunes tokens
// FCM reports as permanently invalid so the registry self-cleans.
async function sendToTokens(tokens, notification, data = {}) {
  if (!firebaseReady()) {
    return { ok: false, error: "Firebase not configured", sent: 0, failed: 0 };
  }
  const unique = [...new Set((tokens || []).filter(Boolean))];
  if (unique.length === 0) {
    return { ok: true, sent: 0, failed: 0, note: "no registered device tokens" };
  }
  const messaging = admin.messaging();
  const results = await Promise.allSettled(
    unique.map((token) =>
      messaging.send({
        token,
        notification,
        data: stringifyData(data),
        android: { priority: "high" },
        apns: {
          payload: { aps: { sound: "default" } },
          headers: {
            "apns-push-type": "alert",
            "apns-priority": "10",
            "apns-topic": APNS_TOPIC,
          },
        },
      })
    )
  );
  let sent = 0;
  results.forEach((r, i) => {
    if (r.status === "fulfilled") {
      sent++;
    } else {
      const code = r.reason?.errorInfo?.code || r.reason?.code || "";
      if (
        code.includes("registration-token-not-registered") ||
        code.includes("invalid-registration-token") ||
        code.includes("invalid-argument")
      ) {
        deviceTokens.removeToken(unique[i]);
      }
    }
  });
  return { ok: true, sent, failed: unique.length - sent };
}

// Resolve the target tokens for a broadcast: explicit tokens win (back-compat),
// otherwise look up the registered tokens for the given user ids.
function resolveTokens(body = {}) {
  if (Array.isArray(body.userTokens) && body.userTokens.length) return body.userTokens;
  if (Array.isArray(body.userIds) && body.userIds.length) {
    return deviceTokens.getTokensForUsers(body.userIds);
  }
  return [];
}

function requireAdmin(req, res) {
  if (req.user && req.user.role === "admin") return true;
  res.status(403).json({ error: "Admin only" });
  return false;
}

// ── Token registration (called by the app after login) ──────────────────────

async function registerToken(req, res) {
  const userId = req.user && req.user.user_id;
  if (!userId) return res.status(401).json({ error: "Authentication required" });
  const { token, platform, device_id: deviceId } = req.body || {};
  if (!token) return res.status(400).json({ error: "token is required" });
  const { newDevice } = deviceTokens.registerToken(userId, token, platform, deviceId);

  // Security notice on a genuinely new device (not token rotation). Fire-and-
  // forget; a mail failure must never fail registration.
  if (newDevice) {
    Promise.resolve()
      .then(async () => {
        const userService = require("../../../services/user.service");
        const {
          sendNotificationEmail,
          buildNewDeviceEmail,
        } = require("../../../utils/notificationEmail");
        const user = await userService.getUserById(userId);
        if (!user || !user.email) return;
        const tpl = buildNewDeviceEmail({
          name: user.name,
          platform,
          when: new Date().toUTCString(),
        });
        await sendNotificationEmail({
          userId,
          to: user.email,
          category: "security",
          subject: tpl.subject,
          title: tpl.title,
          html: tpl.html,
        });
      })
      .catch((e) => console.error("[email] new-device notice failed:", e.message));
  }
  return res.status(200).json({ message: "Device token registered" });
}

async function unregisterToken(req, res) {
  const { token } = req.body || {};
  if (token) deviceTokens.removeToken(token);
  return res.status(200).json({ message: "Device token removed" });
}

// ── Test send (to the caller's own device, or an admin-specified user) ───────

async function sendTest(req, res) {
  const caller = req.user && req.user.user_id;
  let targetUserId = caller;
  if (req.body && req.body.userId && req.body.userId !== caller) {
    if (!requireAdmin(req, res)) return; // only admins may push to someone else
    targetUserId = req.body.userId;
  }
  if (!targetUserId) return res.status(400).json({ error: "userId required" });
  const tokens = deviceTokens.getTokensForUser(targetUserId);
  const result = await sendToTokens(
    tokens,
    {
      title: (req.body && req.body.title) || "Beanstalk 🌱",
      body: (req.body && req.body.body) || "This is a test push notification.",
    },
    { type: "test" }
  );
  return res.status(result.ok ? 200 : 503).json(result);
}

// ── Session tracking (legacy) ────────────────────────────────────────────────

function activeSessionTrack(req, res) {
  if (!firebaseReady()) {
    return res.status(503).json({ error: "Firebase not configured" });
  }
  const tracking = req.body.tracking;
  const timers = req.body.timer;

  const message = {
    token: tracking,
    data: { Beanstalk: "Beanstalk Application" },
    notification: {
      title: "How do you feel?",
      body: "Please visit your Beanstalk session in progress to update how you feel.",
    },
    android: { priority: "high" },
    apns: {
      payload: { aps: { sound: "default", contentAvailable: true } },
      headers: {
        "apns-push-type": "alert",
        "apns-priority": "5",
        "apns-topic": APNS_TOPIC,
      },
    },
  };

  const sessionTime = "" + timers + " * * * *";
  const sessionTrack = CronJob.schedule(sessionTime, function () {
    admin
      .messaging()
      .send(message)
      .then((response) => console.log("Successfully sent message:", response))
      .catch((error) => {
        console.log("Error sending message:", error);
        sessionTrack.stop();
      });
  });
  sessionTrack.start();
  session_cronjobs[tracking] = sessionTrack;

  return res.status(200).send({ message: "Start Session Track", timer: timers });
}

function stopSessionTrack(req, res) {
  const tracking = req.body.tracking;
  const my_session = session_cronjobs[tracking];
  if (my_session != null) my_session.stop();
  return res.status(200).send({ message: "Stop Session Track" });
}

// ── Contest notifications (admin-triggered) ──────────────────────────────────

async function sendContestInvite(req, res) {
  if (!requireAdmin(req, res)) return;
  try {
    const { contestId, contestName, message } = req.body;
    const tokens = resolveTokens(req.body);
    const result = await sendToTokens(
      tokens,
      {
        title: `Contest Invitation: ${contestName}`,
        body: message || `You've been invited to join the ${contestName} contest!`,
      },
      { type: "contest_invite", contestId, Beanstalk: "Beanstalk Application" }
    );
    return res.status(result.ok ? 200 : 503).json(result);
  } catch (error) {
    console.error("Contest invite notification error:", error);
    return res.status(500).json({ error: "Failed to send notifications" });
  }
}

async function sendLeaderboardUpdate(req, res) {
  if (!requireAdmin(req, res)) return;
  try {
    const { contestName, userRank, message } = req.body;
    const tokens = resolveTokens(req.body);
    const result = await sendToTokens(
      tokens,
      {
        title: `Leaderboard Update - ${contestName}`,
        body: message || `You're now ranked #${userRank} in ${contestName}!`,
      },
      { type: "leaderboard_update", contestName, userRank, Beanstalk: "Beanstalk Application" }
    );
    return res.status(result.ok ? 200 : 503).json(result);
  } catch (error) {
    console.error("Leaderboard notification error:", error);
    return res.status(500).json({ error: "Failed to send notifications" });
  }
}

async function sendContestWinner(req, res) {
  if (!requireAdmin(req, res)) return;
  try {
    const { contestName, prizeAmount, message } = req.body;
    const tokens = resolveTokens(req.body);
    const result = await sendToTokens(
      tokens,
      {
        title: `🏆 Contest Winner - ${contestName}`,
        body: message || `Congratulations! You've won ${contestName} with a prize of $${prizeAmount}!`,
      },
      { type: "contest_winner", contestName, prizeAmount, Beanstalk: "Beanstalk Application" }
    );
    return res.status(result.ok ? 200 : 503).json(result);
  } catch (error) {
    console.error("Winner notification error:", error);
    return res.status(500).json({ error: "Failed to send notifications" });
  }
}

module.exports = {
  registerToken,
  unregisterToken,
  sendTest,
  activeSessionTrack,
  stopSessionTrack,
  sendContestInvite,
  sendLeaderboardUpdate,
  sendContestWinner,
};
