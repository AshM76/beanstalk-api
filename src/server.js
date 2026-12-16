require('dotenv').config()

const https = require('https')
const fs = require('fs')

const app = require('./app')

const GoogleCloudPlatform = require('./GoogleCloudPlatform/GCP-BigQuery-Youkti')
const ChatController = require('./controllers/api/chat/chat.controller')

const DealsAutoProcess = require('./utils/deals_autoClosed')

const { BEANSTALK_ENVIRONMENT,
    BEANSTALK_SERVER_VERSION,
    BEANSTALK_GCP_BIGQUERY_PROJECTID,
    BEANSTALK_GCP_BIGQUERY_DATASETID } = process.env

GoogleCloudPlatform.connectBigQuery({ projectId: BEANSTALK_GCP_BIGQUERY_PROJECTID, datasetId: BEANSTALK_GCP_BIGQUERY_DATASETID })

app.listen(app.get('port'), () => {
    console.log('[Beanstalk] :: API Server running on port:', app.get('port'))
    console.log('[Beanstalk] :: API Version:', BEANSTALK_SERVER_VERSION)
})

console.log('[Beanstalk] :: Enviroment:', BEANSTALK_ENVIRONMENT)

// Restore any persisted in-memory snapshot (from the Fly volume) before
// seeding, then seed demo data only when there was nothing to restore — i.e.
// a fresh volume / first boot. This keeps tester accounts across deploys and
// restarts instead of re-seeding over them every time.
if (['test', 'demo'].includes(BEANSTALK_ENVIRONMENT)) {
    const memStore = require('./services/_memory_store')
    const { restored } = memStore.initPersistence()
    if (restored) {
        console.log('[Beanstalk] :: restored store from snapshot — skipping demo seed')
    } else if (BEANSTALK_ENVIRONMENT === 'demo') {
        require('../scripts/seed-demo')().catch(err => console.error('[Seed] FAILED:', err.message))
    }
}

// When TLS is terminated by an upstream proxy (Fly.io, Railway, any load
// balancer), the app must NOT try to read Let's Encrypt certs off local disk
// or bind :443 — the proxy already handles HTTPS and forwards plain HTTP to
// app.get('port'). Fly injects FLY_APP_NAME into every machine; the explicit
// BEANSTALK_TLS_TERMINATION=proxy flag lets other hosts opt in the same way.
const isBehindProxyTls =
    !!process.env.FLY_APP_NAME || process.env.BEANSTALK_TLS_TERMINATION === 'proxy'

if (BEANSTALK_ENVIRONMENT == 'production' && !isBehindProxyTls) {
    // Self-hosted production: terminate TLS ourselves via Let's Encrypt certs.
    // Htmls
    const httpsServer = https.createServer({
        key: fs.readFileSync('/etc/letsencrypt/live/beanstalk.app/privkey.pem'),
        cert: fs.readFileSync('/etc/letsencrypt/live/beanstalk.app/fullchain.pem'),
    }, app)

    httpsServer.listen(443, () => {
        console.log('[Beanstalk] :: [HTTPS] Server running on port 443');
    });

    // Socket.io
    // const http = require('http').Server(app)
    const io = require('socket.io')(httpsServer, {
        cors: {
            origin: true,
            credentials: true,
            methods: ['GET', 'POST']
        }
    })

    const { joinRoom, getCurrentRoom, leaveRoom } = require('./utils/chat_rooms')

    io.on('connection', (socket) => {

        socket.on('joinPrivateChat', (chatId) => {

            const client = joinRoom(socket.id, chatId);

            socket.join(client.chatId);

            console.log(`[Beanstalk] :: [New connection detected... in SocketId (${chatId})]`)

            socket.emit('message', `Welcome to Beanstalk room -> [${chatId}]`);

            socket.broadcast.to(client.chatId).emit('message', `A Client has joined the chat room [${chatId}]`);

            socket.broadcast.to(client.chatId).emit('chatConnected', `Chat Dispensary Connected`);
        })

        socket.on("sendMessage", (message) => {
            
            const client = getCurrentRoom(socket.id)

            if (client !== undefined) {
                ChatController.chatSaveMessage(message.chatid, message.message);
                socket.to(client.chatId).emit("receiveMessage", message.message)
            }
        })

        socket.on('markReadMessage', (message) => {

            if (message !== undefined) {
                ChatController.chatMarkReadMessage(message.chatId, message.kind);
            }
        })

        socket.on('leavePrivateChat', () => {

            const client = leaveRoom(socket.id);

            if (client !== undefined) {
                socket.leave(client.chatId);
                io.to(client.chatId).emit('message', `A Client has left the chat room [${client.chatId}]`);
            }
        })

        socket.on('disconnect', () => {

            const client = leaveRoom(socket.id);

            if (client !== undefined) {
                io.to(client.chatId).emit('message', `A Client has left the chat room [${client.chatId}]`);
            }
        })
    })

} else {
    // Socket.io
    const http = require('http').Server(app)
    const io = require('socket.io')(http, {
        cors: {
            origin: true,
            credentials: true,
            methods: ['GET', 'POST']
        }
    })
    http.listen(3000, () => {
        console.log('[Beanstalk] :: [Socket.io] : listen port: 3000')
    })

    const { joinRoom, getCurrentRoom, leaveRoom } = require('./utils/chat_rooms')

    io.on('connection', (socket) => {

        socket.on('joinPrivateChat', (chatId) => {

            const client = joinRoom(socket.id, chatId);

            socket.join(client.chatId);

            console.log(`[Beanstalk] :: [New connection detected... in SocketId (${client})]`)

            socket.emit('message', `Welcome to Beanstalk room -> [${chatId}]`);

            // var clients = io.socket.clients(client.chatId);

            // var clients= io.sockets.adapter.rooms[client.chatId].sockets
            
            // console.log(clients)// all users from room

            // const sockets = Array.from(io.sockets.sockets).map(socket => socket[0]);
            // console.log(sockets);
            // console.log('SOCKET')
            // console.log(socket.rooms);
            // console.log(socket.clients);
            // console.log(socket);
            // console.log(socket[0]);
            // Object.keys(io.sockets.clients).length

            // var clients = io.sockets.adapter.clients(client.chatId);
            // console.log(clients);

            socket.broadcast.to(client.chatId).emit('message', `A Client has joined the chat room [${chatId}]`);
            
            socket.to(client.chatId).emit('chatConnected', `Chat Dispensary Connected Room: ${client}`);
        })

        socket.on("sendMessage", (message) => {

            const client = getCurrentRoom(socket.id)

            if (client !== undefined) {
                ChatController.chatSaveMessage(message.chatid, message.message);    
                socket.to(client.chatId).emit("receiveMessage", message.message)
            }
        })

        socket.on('markReadMessage', (message) => {

            if (message !== undefined) {
                ChatController.chatMarkReadMessage(message.chatId, message.kind);
            }
        })

        socket.on('leavePrivateChat', () => {

            const client = leaveRoom(socket.id);

            if (client !== undefined) {
                socket.leave(client.chatId);
                io.to(client.chatId).emit('message', `A Client has left the chat room [${client.chatId}]`);
            }
        })

        socket.on('disconnect', () => {

            const client = leaveRoom(socket.id);

            if (client !== undefined) {
                io.to(client.chatId).emit('message', `A Client has left the chat room [${client.chatId}]`);
            }
        })
    })
}

//
//Init AutoProcess
//
DealsAutoProcess.dealsAutoClosed();

// ── Weekly digest email ─────────────────────────────────────────
// Mondays 14:00 UTC (~9am ET) by default; override with
// BEANSTALK_DIGEST_CRON, disable with BEANSTALK_DIGEST_CRON=off.
// Harmless without SMTP secrets: every send no-ops with a log line.
{
    const digestCron = process.env.BEANSTALK_DIGEST_CRON || '0 14 * * 1'
    if (digestCron !== 'off') {
        const cron = require('node-cron')
        const { runWeeklyDigest } = require('./services/emailNotifications.service')
        cron.schedule(digestCron, () => {
            runWeeklyDigest().catch(err => console.error('[email] digest cron failed:', err.message))
        })
        console.log(`[Beanstalk] :: weekly digest scheduled (${digestCron})`)
    }
}


