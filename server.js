const express = require("express");
const QRCode = require("qrcode");
const pino = require("pino");
const fs = require("fs");
const path = require("path");
const { 
    default: makeWASocket, 
    useMultiFileAuthState, 
    DisconnectReason,
    Browsers
} = require("@whiskeysockets/baileys");

const app = express();
app.use(express.json());

// ✅ Use environment variable for sessions
const SESSIONS_DIR = process.env.SESSIONS_DIR || "./sessions";
if (!fs.existsSync(SESSIONS_DIR)) {
    fs.mkdirSync(SESSIONS_DIR, { recursive: true });
}
console.log(`📁 Sessions directory: ${SESSIONS_DIR}`);

const connections = {};

async function startWhatsApp(userId) {
    const sessionPath = path.join(SESSIONS_DIR, `user_${userId}`);
    if (!fs.existsSync(sessionPath)) {
        fs.mkdirSync(sessionPath, { recursive: true });
    }

    console.log(`📱 Starting WhatsApp for User ${userId}`);

    const { state, saveCreds } = await useMultiFileAuthState(sessionPath);
    
    const sock = makeWASocket({
        auth: state,
        logger: pino({ level: "silent" }),
        browser: Browsers.macOS("Desktop"),
        printQRInTerminal: true,
        syncFullHistory: false,
        markOnlineOnConnect: false
    });

    connections[userId] = { sock, connected: false, qr: null };

    sock.ev.on("creds.update", saveCreds);

    sock.ev.on("connection.update", async (update) => {
        const { connection, qr, lastDisconnect } = update;

        if (qr) {
            console.log(`📱 QR Generated for User ${userId}`);
            const qrDataUrl = await QRCode.toDataURL(qr);
            connections[userId].qr = qrDataUrl;
            connections[userId].connected = false;
        }

        if (connection === "open") {
            console.log(`✅ WhatsApp Connected for User ${userId}`);
            connections[userId].connected = true;
            connections[userId].qr = null;
        }

        if (connection === "close") {
            console.log(`❌ Disconnected for User ${userId}`);
            connections[userId].connected = false;
            const statusCode = lastDisconnect?.error?.output?.statusCode;
            const shouldReconnect = statusCode !== DisconnectReason.loggedOut;
            if (shouldReconnect) {
                setTimeout(() => startWhatsApp(userId), 5000);
            }
        }
    });

    return sock;
}

// ✅ QR Generate
app.get("/api/qr/:userId", async (req, res) => {
    const userId = req.params.userId;
    try {
        console.log(`📱 QR Request for User ${userId}`);
        
        if (!connections[userId]) {
            await startWhatsApp(userId);
        }
        
        let attempts = 0;
        while (attempts < 20) {
            if (connections[userId] && connections[userId].qr) {
                return res.json({ 
                    status: "qr", 
                    qr: connections[userId].qr 
                });
            }
            if (connections[userId] && connections[userId].connected) {
                return res.json({ 
                    status: "connected", 
                    connected: true 
                });
            }
            await new Promise(resolve => setTimeout(resolve, 1000));
            attempts++;
            console.log(`⏳ Waiting for QR... Attempt ${attempts}`);
        }
        
        res.json({ status: "waiting", message: "QR generation in progress..." });
        
    } catch (error) {
        console.error("Error:", error);
        res.status(500).json({ status: "error", error: error.message });
    }
});

// ✅ GET Status
app.get("/api/status/:userId", (req, res) => {
    const userId = req.params.userId;
    const conn = connections[userId];
    const sessionPath = path.join(SESSIONS_DIR, `user_${userId}`);
    res.json({
        userId: userId,
        connected: conn ? conn.connected : false,
        sessionExists: fs.existsSync(sessionPath)
    });
});

// ✅ DELETE Session (Fix: Duplicate removed)
app.get("/api/delete-session/:userId", async (req, res) => {
    const userId = req.params.userId;
    const sessionPath = path.join(SESSIONS_DIR, `user_${userId}`);
    
    try {
        if (fs.existsSync(sessionPath)) {
            fs.rmSync(sessionPath, { recursive: true, force: true });
            delete connections[userId];
            res.json({ success: true, message: `Session for user ${userId} deleted` });
        } else {
            res.json({ success: false, message: `Session for user ${userId} not found` });
        }
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// ✅ POST Send Bulk
app.post("/api/send-bulk", async (req, res) => {
    try {
        const { userId, contacts, message, campaignId, delay = 3000 } = req.body;

        if (!userId || !contacts || !Array.isArray(contacts) || contacts.length === 0 || !message) {
            return res.status(400).json({ success: false, error: "Missing required fields" });
        }

        if (!connections[userId] || !connections[userId].connected) {
            return res.status(400).json({ 
                success: false, 
                error: "WhatsApp not connected! Scan QR first." 
            });
        }

        const uniqueContacts = [];
        const seenNumbers = new Set();
        for (const contact of contacts) {
            let phone = contact.phone.toString().replace(/\s/g, '').replace(/[^0-9]/g, '');
            if (!seenNumbers.has(phone)) {
                seenNumbers.add(phone);
                uniqueContacts.push({ 
                    id: contact.id, 
                    phone: phone, 
                    original_phone: contact.phone 
                });
            }
        }

        const sock = connections[userId].sock;
        const results = [];
        let sent = 0, failed = 0;

        for (let i = 0; i < uniqueContacts.length; i++) {
            const contact = uniqueContacts[i];
            let number = contact.phone;

            try {
                const exists = await sock.onWhatsApp(number);
                if (!exists || exists.length === 0) {
                    failed++;
                    results.push({ 
                        contact_id: contact.id, 
                        phone: contact.original_phone || contact.phone,
                        status: 'failed',
                        error: 'Number not on WhatsApp'
                    });
                    continue;
                }

                const jid = exists[0].jid;
                await sock.sendMessage(jid, { text: message });
                sent++;
                results.push({ 
                    contact_id: contact.id, 
                    phone: contact.original_phone || contact.phone,
                    status: 'sent'
                });
                
                if (i < uniqueContacts.length - 1) {
                    await new Promise(resolve => setTimeout(resolve, 2000 + Math.random() * 1000));
                }
            } catch (error) {
                failed++;
                results.push({ 
                    contact_id: contact.id, 
                    phone: contact.original_phone || contact.phone,
                    status: 'failed',
                    error: error.message 
                });
            }
        }

        res.json({
            success: true,
            campaignId: campaignId,
            total: uniqueContacts.length,
            sent: sent,
            failed: failed,
            results: results
        });

    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// ✅ Home
app.get("/", (req, res) => {
    res.json({
        status: "running",
        message: "WhatsApp SaaS Server"
    });
});

const PORT = process.env.PORT || 3001;
app.listen(PORT, '0.0.0.0', () => {
    console.log(`🚀 Server running on port ${PORT}`);
});
