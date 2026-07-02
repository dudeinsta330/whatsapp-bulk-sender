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

// ✅ GET QR
app.get("/api/qr/:userId", async (req, res) => {
    const userId = req.params.userId;
    try {
        if (!connections[userId]) {
            await startWhatsApp(userId);
            await new Promise(resolve => setTimeout(resolve, 2000));
        }
        
        if (connections[userId].connected) {
            return res.json({ status: "connected", connected: true });
        }
        
        if (connections[userId].qr) {
            return res.json({ status: "qr", qr: connections[userId].qr });
        }
        
        res.json({ status: "waiting" });
    } catch (error) {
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

// ✅ DELETE Session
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

// ✅ POST Send Bulk - FINAL FIXED (All contacts get message)
app.post("/api/send-bulk", async (req, res) => {
    try {
        const { userId, contacts, message, campaignId, delay = 3000 } = req.body;

        console.log("========== 📥 RECEIVED ==========");
        console.log("User ID:", userId);
        console.log("Total Contacts Received:", contacts ? contacts.length : 0);
        console.log("Message:", message);
        console.log("==================================");

        // ✅ Validation
        if (!userId) {
            return res.status(400).json({ success: false, error: "Missing userId" });
        }

        if (!contacts || !Array.isArray(contacts) || contacts.length === 0) {
            return res.status(400).json({ success: false, error: "No contacts provided" });
        }

        if (!message) {
            return res.status(400).json({ success: false, error: "Missing message" });
        }

        if (!connections[userId] || !connections[userId].connected) {
            return res.status(400).json({ 
                success: false, 
                error: "WhatsApp not connected! Scan QR first." 
            });
        }

        // ✅ Show all contacts
        console.log("📋 All Contacts:");
        contacts.forEach((c, i) => {
            console.log(`  ${i+1}. ID: ${c.id}, Phone: ${c.phone}`);
        });

        // ✅ Remove duplicates (same phone number)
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

        console.log(`📊 Unique Contacts: ${uniqueContacts.length} (from ${contacts.length})`);

        const sock = connections[userId].sock;
        const results = [];
        let sent = 0, failed = 0;

        // ✅ LOOP - Send to EACH contact
        for (let i = 0; i < uniqueContacts.length; i++) {
            const contact = uniqueContacts[i];
            let number = contact.phone;
            
            console.log(`\n📤 [${i+1}/${uniqueContacts.length}] Processing: ${number}`);

            try {
                // ✅ Check if number exists on WhatsApp
                console.log(`  🔍 Checking if ${number} is on WhatsApp...`);
                const exists = await sock.onWhatsApp(number);
                
                if (!exists || exists.length === 0) {
                    console.log(`  ❌ Number not on WhatsApp: ${number}`);
                    failed++;
                    results.push({ 
                        contact_id: contact.id, 
                        phone: contact.original_phone || contact.phone,
                        status: 'failed',
                        error: 'Number not on WhatsApp'
                    });
                    continue;
                }

                // ✅ Get JID
                const jid = exists[0].jid;
                console.log(`  ✅ JID Found: ${jid}`);

                // ✅ Send message
                console.log(`  📤 Sending message to ${jid}...`);
                const result = await sock.sendMessage(jid, { text: message });
                console.log(`  ✅ Message sent! ID: ${result.key.id}`);
                
                sent++;
                results.push({ 
                    contact_id: contact.id, 
                    phone: contact.original_phone || contact.phone,
                    status: 'sent',
                    message_id: result.key.id
                });
                
                // ✅ Delay between messages
                if (i < uniqueContacts.length - 1) {
                    const waitTime = 2000 + Math.random() * 1000;
                    console.log(`  ⏳ Waiting ${Math.round(waitTime/1000)}s before next...`);
                    await new Promise(resolve => setTimeout(resolve, waitTime));
                }
                
            } catch (error) {
                console.log(`  ❌ Error: ${error.message}`);
                failed++;
                results.push({ 
                    contact_id: contact.id, 
                    phone: contact.original_phone || contact.phone,
                    status: 'failed',
                    error: error.message 
                });
            }
        }

        console.log("\n========== ✅ COMPLETE ==========");
        console.log(`Total: ${uniqueContacts.length}, Sent: ${sent}, Failed: ${failed}`);
        console.log("==================================\n");

        res.json({
            success: true,
            campaignId: campaignId,
            total: uniqueContacts.length,
            sent: sent,
            failed: failed,
            results: results
        });

    } catch (error) {
        console.error("❌ Error:", error);
        res.status(500).json({ 
            success: false, 
            error: error.message 
        });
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
