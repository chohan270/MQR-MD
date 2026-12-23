/**
 * ⚡ MQR MD AUTOFORWARD BOT ⚡
 * Main Entry Point
 * MQR MD WhatsApp automation
 */
require('dotenv').config();
const {
    DisconnectReason,
    jidNormalizedUser,
    downloadMediaMessage,
} = require('@whiskeysockets/baileys');
const { Boom } = require('@hapi/boom');
const express = require('express');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const { malik_connectSession, malik_clearSession, malik_requestPairingCode } = require('./maliklib/session');
const { malik_connectDatabase, malik_getGroupSettings, malik_isDbConnected, malik_getGlobalAutoForward, malik_updateGlobalAutoForward, malik_getEpaperConfig } = require('./maliklib/database');
const epaperEngine = require('./maliklib/epaperEngine');
const pdfQueue = require('./maliklib/pdfQueue');
const config = require('./malik');
const qrcode = require('qrcode');

const malik_app = express();
const malik_port = process.env.PORT || 3000;

// -----------------------------------------------------------------------------
// PLUGIN LOADER (Only 4 specific commands)
// -----------------------------------------------------------------------------
const malik_plugins = new Map();

function malik_loadPlugins() {
    const pluginDir = path.join(__dirname, 'malikplugins');
    if (!fs.existsSync(pluginDir)) return;

    // We only want these specific filenames/commands as per user request
    const requested = ['autoforward.js', 'forward.js', 'gjids.js', 'jid.js', 'uptime.js', 'ping.js', 'menu.js'];
    
    for (const file of requested) {
        const filePath = path.join(pluginDir, file);
        if (fs.existsSync(filePath)) {
            try {
                const plugin = require(`./malikplugins/${file}`);
                if (plugin.name) {
                    const name = plugin.name.toLowerCase();
                    malik_plugins.set(name, plugin);
                    if (plugin.aliases && Array.isArray(plugin.aliases)) {
                        plugin.aliases.forEach(alias => malik_plugins.set(alias.toLowerCase(), plugin));
                    }
                }
            } catch (e) {
                console.error(`Failed to load plugin ${file}:`, e.message);
            }
        }
    }
    console.log(`✅ Loaded ${malik_plugins.size} core commands.`);
}

// -----------------------------------------------------------------------------
// TEXT REPLACEMENT & CLEANING CONFIG
// -----------------------------------------------------------------------------
const { processAndCleanMessage, buildRegexList } = require('./maliklib/cleaner');
const OrderedForwardQueue = require('./maliklib/orderedForwardQueue');

const malik_forwardQueue = new OrderedForwardQueue({
    maxRetries: process.env.AUTOFORWARD_MAX_RETRIES ? Number(process.env.AUTOFORWARD_MAX_RETRIES) : Infinity,
    retryDelayMs: Number(process.env.AUTOFORWARD_RETRY_DELAY_MS || 1000)
});
const malik_forwardConfigCache = new Map();
const MALIK_FORWARD_CONFIG_TTL_MS = 500;

async function malik_getCachedForwardConfig(sessionId, origin) {
    const cacheKey = `${sessionId}:${origin}`;
    const cached = malik_forwardConfigCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) return cached.value;

    const value = await Promise.all([
        malik_getGlobalAutoForward(sessionId),
        malik_getGroupSettings(sessionId, origin)
    ]);
    malik_forwardConfigCache.set(cacheKey, { value, expiresAt: Date.now() + MALIK_FORWARD_CONFIG_TTL_MS });
    return value;
}

function malik_clearForwardConfigCache(sessionId) {
    for (const key of malik_forwardConfigCache.keys()) {
        if (key.startsWith(`${sessionId}:`)) malik_forwardConfigCache.delete(key);
    }
}

// -----------------------------------------------------------------------------
// MEDIA TYPE DETECTION (Used by dashboard per-media forwarding switches)
// -----------------------------------------------------------------------------
function malik_getMediaType(messageObj) {
    if (!messageObj) return 'text';
    if (messageObj.imageMessage) return 'image';
    if (messageObj.videoMessage) return 'video';
    if (messageObj.documentMessage) return 'document';
    if (messageObj.stickerMessage) return 'sticker';
    if (messageObj.audioMessage) return 'audio';
    if (messageObj.conversation || messageObj.extendedTextMessage) return 'text';
    // Unwrap view-once containers before falling back to text
    if (messageObj.viewOnceMessageV2?.message) return malik_getMediaType(messageObj.viewOnceMessageV2.message);
    if (messageObj.viewOnceMessage?.message) return malik_getMediaType(messageObj.viewOnceMessage.message);
    return 'text';
}

function malik_unwrapMessage(messageObj) {
    let message = messageObj;
    while (message?.ephemeralMessage?.message || message?.viewOnceMessageV2?.message || message?.viewOnceMessage?.message || message?.documentWithCaptionMessage?.message) {
        message = message.ephemeralMessage?.message || message.viewOnceMessageV2?.message || message.viewOnceMessage?.message || message.documentWithCaptionMessage?.message;
    }
    return message || {};
}

function malik_getMessageText(messageObj) {
    const message = malik_unwrapMessage(messageObj);
    return message.conversation ||
        message.extendedTextMessage?.text ||
        message.imageMessage?.caption ||
        message.videoMessage?.caption ||
        message.documentMessage?.caption || '';
}

const MALIK_PDF_CACHE_TTL_MS = 30 * 60 * 1000;
const malik_pdfCache = new Map();
const malik_pdfReactionRuns = new Set();
let malik_pdfProcessingTail = Promise.resolve();

function malik_isPdfDocument(messageObj) {
    const message = malik_unwrapMessage(messageObj);
    const document = message.documentMessage;
    return Boolean(document && (
        document.mimetype === 'application/pdf' ||
        document.fileName?.toLowerCase().endsWith('.pdf')
    ));
}

function malik_pdfCacheKey(key) {
    return `${key.remoteJid || ''}:${key.id || ''}`;
}

function malik_isConfiguredOwner(jid, sock) {
    const ownerNumber = (process.env.OWNER_NUMBER || process.env.BOT_OWNER_NUMBER || config.ownerNumber || '').replace(/\D/g, '');
    const normalizedJid = jidNormalizedUser(jid || '');
    const connectedJid = jidNormalizedUser(sock?.user?.id || '');
    const senderNumber = normalizedJid.replace(/\D/g, '');
    const connectedNumber = connectedJid.replace(/\D/g, '');
    return Boolean(
        normalizedJid && connectedJid && (normalizedJid === connectedJid || (senderNumber && senderNumber === connectedNumber)) ||
        ownerNumber && senderNumber.includes(ownerNumber)
    );
}

function sanitizePdfFileName(fileName) {
    const raw = String(fileName || '').trim();
    if (!raw) return 'document.pdf';
    const match = raw.match(/(\.[A-Za-z0-9]+)$/);
    const extension = match ? match[1].toLowerCase() : '.pdf';
    const base = match ? raw.slice(0, -match[1].length) : raw;
    const cleaned = base
        .replace(/(?:^|[\s._-])mw(?:[\s._-]|$)/gi, ' ')
        .replace(/(?:^|[\s._-])m\.?w\.?(?:[\s._-]|$)/gi, ' ')
        .replace(/[\s._-]+/g, ' ')
        .replace(/^\s+|\s+$/g, '')
        .replace(/^[._-]+|[._-]+$/g, '');
    return `${cleaned || 'document'}${extension}`;
}

function malik_runPdfProcessor(inputPath, outputPath) {
    return new Promise((resolve, reject) => {
        const scriptPath = path.join(__dirname, 'scripts', 'mw.py');
        const python = process.env.PYTHON_BIN || 'python3';
        const child = spawn(python, [scriptPath, '--input', inputPath, '--output', outputPath], { cwd: __dirname });
        let stderr = '';
        child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
        child.on('error', reject);
        child.on('close', (code) => code === 0 ? resolve() : reject(new Error(stderr || `mw.py exited with ${code}`)));
    });
}

async function malik_processPdfReaction(sock, cached, cacheKey, targets) {
    const workDir = '/tmp/mqr_reacted_pdfs';
    const baseName = `${Date.now()}-${String(cached.fileName || 'reacted.pdf').replace(/[^a-zA-Z0-9._-]/g, '_')}`;
    const inputPath = path.join(workDir, `input-${baseName}`);
    const outputPath = path.join(workDir, `output-${baseName}`);
    const thumbPath = outputPath.replace(/\.pdf$/i, '.thumb.jpg');
    try {
        await fs.promises.mkdir(workDir, { recursive: true });
        const source = await downloadMediaMessage(cached.message, 'buffer', {}, { logger: console });
        await fs.promises.writeFile(inputPath, source);
        await malik_runPdfProcessor(inputPath, outputPath);
        let jpegThumbnail;
        try {
            jpegThumbnail = await fs.promises.readFile(thumbPath);
        } catch {
            jpegThumbnail = undefined;
        }
        const outputFileName = sanitizePdfFileName(cached.fileName || 'processed.pdf');
        for (const targetJid of targets) {
            await sock.sendMessage(targetJid, {
                document: { url: outputPath },
                mimetype: 'application/pdf',
                fileName: outputFileName,
                ...(jpegThumbnail ? { jpegThumbnail } : {})
            });
        }
        console.log(`[PDF-REACTION] processed and sent ${cached.fileName || cacheKey} to ${targets.length} target(s)`);
    } catch (error) {
        console.error(`[PDF-REACTION] failed for ${cacheKey}:`, error.message);
    } finally {
        await fs.promises.rm(inputPath, { force: true }).catch(() => {});
        await fs.promises.rm(outputPath, { force: true }).catch(() => {});
        await fs.promises.rm(thumbPath, { force: true }).catch(() => {});
        malik_pdfCache.delete(cacheKey);
        malik_pdfReactionRuns.delete(cacheKey);
    }
}

async function malik_resolvePdfMessage(sock, targetKey, cacheKey) {
    const cached = malik_pdfCache.get(cacheKey);
    if (cached && Date.now() - cached.createdAt <= MALIK_PDF_CACHE_TTL_MS) return cached;
    malik_pdfCache.delete(cacheKey);

    let message;
    try {
        if (typeof sock.loadMessage === 'function') {
            message = await sock.loadMessage(targetKey.remoteJid, targetKey.id);
        }
    } catch (error) {
        console.warn(`[PDF-REACTION] stored message lookup failed: ${error.message}`);
    }

    if (!message && typeof sock.fetchMessageHistory === 'function') {
        try {
            const history = await sock.fetchMessageHistory(50, targetKey, 0);
            message = history?.find((item) => item.key?.id === targetKey.id && malik_isPdfDocument(item.message));
        } catch (error) {
            console.warn(`[PDF-REACTION] message history lookup failed: ${error.message}`);
        }
    }

    if (!message || !malik_isPdfDocument(message.message)) return null;
    const document = malik_unwrapMessage(message.message).documentMessage;
    const resolved = { message, fileName: document.fileName, createdAt: Date.now() };
    malik_pdfCache.set(cacheKey, resolved);
    return resolved;
}

async function malik_handlePdfReaction(sock, sessionId, reactionMessage) {
    const reaction = reactionMessage.reactionMessage;
    if (!reaction?.text || (!reactionMessage.key.fromMe && !malik_isConfiguredOwner(jidNormalizedUser(reactionMessage.key.participant || reactionMessage.key.remoteJid), sock))) return;

    const targetKey = { ...reaction.key, remoteJid: reaction.key.remoteJid || reactionMessage.key.remoteJid };
    const cacheKey = malik_pdfCacheKey(targetKey);
    if (malik_pdfReactionRuns.has(cacheKey)) return;
    const cached = await malik_resolvePdfMessage(sock, targetKey, cacheKey);
    if (!cached) {
        console.warn(`[PDF-REACTION] source PDF not available in cache/history: ${cacheKey}`);
        return;
    }

    malik_pdfReactionRuns.add(cacheKey);
    const cfg = await malik_getEpaperConfig(sessionId);
    const targets = cfg?.targetJids || [];
    if (!cfg?.enabled || !targets.length) {
        malik_pdfCache.delete(cacheKey);
        malik_pdfReactionRuns.delete(cacheKey);
        console.warn('[PDF-REACTION] epaper system is disabled or has no target groups');
        return;
    }

    const queued = malik_pdfProcessingTail.then(() => malik_processPdfReaction(sock, cached, cacheKey, targets));
    malik_pdfProcessingTail = queued.catch(() => {});
    await queued;
}

// -----------------------------------------------------------------------------
// SESSION STATE
// -----------------------------------------------------------------------------
const sessions = new Map();

// Middleware
malik_app.use(express.json());
malik_app.use(express.static(path.join(__dirname, 'public')));

// Keep-Alive Route
malik_app.get('/ping', (req, res) => res.status(200).send('pong'));

// Dashboard APIs
malik_app.get('/api/status', async (req, res) => {
    const sessionId = config.sessionId || 'malik_session';
    const session = sessions.get(sessionId);
    res.json({
        connected: session?.isConnected || false,
        qr: session?.qr || null,
        dbConnected: malik_isDbConnected()
    });
});

malik_app.get('/api/config', async (req, res) => {
    try {
        const sessionId = config.sessionId || 'malik_session';
        const globalCfg = await malik_getGlobalAutoForward(sessionId);
        res.json({
            enabled: globalCfg?.enabled || false,
            sourceJids: globalCfg?.sourceJids || [],
            targetJids: globalCfg?.targetJids || [],
            oldTextRegex: globalCfg?.oldTextRegex || [],
            newText: globalCfg?.newText || "",
            mediaToggles: {
                text: globalCfg?.mediaToggles?.text !== false,
                image: globalCfg?.mediaToggles?.image !== false,
                video: globalCfg?.mediaToggles?.video !== false,
                document: globalCfg?.mediaToggles?.document !== false,
                sticker: globalCfg?.mediaToggles?.sticker !== false,
                audio: globalCfg?.mediaToggles?.audio !== false
            }
        });
    } catch (e) {
        console.error('GET /api/config Error:', e.message);
        res.status(500).json({ error: 'Failed to load config' });
    }
});

malik_app.post('/api/config', async (req, res) => {
    try {
        const sessionId = config.sessionId || 'malik_session';
        const body = req.body || {};

        const sourceJids = Array.isArray(body.sourceJids)
            ? body.sourceJids.map(j => String(j).trim()).filter(Boolean)
            : [];
        const targetJids = Array.isArray(body.targetJids)
            ? body.targetJids.map(j => String(j).trim()).filter(Boolean)
            : [];
        const oldTextRegex = Array.isArray(body.oldTextRegex)
            ? body.oldTextRegex.map(p => String(p).trim()).filter(Boolean)
            : [];
        const newText = typeof body.newText === 'string' ? body.newText : '';

        const mediaToggles = {
            text: body.mediaToggles?.text !== false,
            image: body.mediaToggles?.image !== false,
            video: body.mediaToggles?.video !== false,
            document: body.mediaToggles?.document !== false,
            sticker: body.mediaToggles?.sticker !== false,
            audio: body.mediaToggles?.audio !== false
        };

        const enabled = body.enabled !== false;

        const updated = await malik_updateGlobalAutoForward(sessionId, {
            sourceJids,
            targetJids,
            oldTextRegex,
            newText,
            mediaToggles,
            enabled
        });

        if (!updated) return res.status(500).json({ success: false, error: 'Database not connected' });
        malik_clearForwardConfigCache(sessionId);
        res.json({ success: true });
    } catch (e) {
        console.error('POST /api/config Error:', e.message);
        res.status(500).json({ success: false, error: e.message });
    }
});

// Pairing Code API — alternative to scanning the QR code
malik_app.post('/api/pairing-code', async (req, res) => {
    try {
        const sessionId = config.sessionId || 'malik_session';
        const session = sessions.get(sessionId);
        if (!session || !session.sock) {
            return res.status(400).json({ success: false, error: 'Session not ready yet. Please wait and try again.' });
        }
        const { phoneNumber } = req.body || {};
        const code = await malik_requestPairingCode(session.sock, phoneNumber);
        res.json({ success: true, code });
    } catch (e) {
        console.error('POST /api/pairing-code Error:', e.message);
        res.status(400).json({ success: false, error: e.message });
    }
});

// Reset Session / Re-Pair API
// Deletes ONLY the WhatsApp auth/session data (MongoDB) of the paired number and
// restarts the session so the dashboard shows a fresh QR / pairing code.
// Source/Target JIDs and all other dashboard config are NOT touched.
let malik_resetInProgress = false;

malik_app.post('/api/reset-session', async (req, res) => {
    // Guard against double clicks / parallel resets
    if (malik_resetInProgress) {
        return res.status(429).json({ success: false, error: 'Reset already in progress. Please wait a few seconds.' });
    }
    malik_resetInProgress = true;

    const sessionId = config.sessionId || 'malik_session';
    try {
        const session = sessions.get(sessionId);
        const sock = session?.sock;

        if (sock) {
            // 1. Detach listeners so no auto-reconnect / creds save / message handling happens
            try {
                sock.ev.removeAllListeners('connection.update');
                sock.ev.removeAllListeners('creds.update');
                sock.ev.removeAllListeners('messages.upsert');
            } catch (e) {
                console.warn('[RESET] listener removal failed:', e.message);
            }

            // 2. Logout from WhatsApp if connected (5 second timeout), then close the socket
            if (session.isConnected) {
                let logoutTimer;
                try {
                    await Promise.race([
                        sock.logout(),
                        new Promise((_, reject) => {
                            logoutTimer = setTimeout(() => reject(new Error('logout timeout (5s)')), 5000);
                        })
                    ]);
                } catch (e) {
                    console.warn('[RESET] logout failed/timed out:', e.message);
                } finally {
                    clearTimeout(logoutTimer);
                }
            }
            try {
                sock.end(undefined);
            } catch (e) {
                console.warn('[RESET] sock.end failed:', e.message);
            }
        }

        // 3. Remove the session from memory
        sessions.delete(sessionId);

        // 4. Delete session (auth) data from MongoDB. Short pause first so any
        //    in-flight key writes from the old socket cannot recreate stale data.
        await new Promise((resolve) => setTimeout(resolve, 500));
        await malik_clearSession(sessionId);
        console.log(`♻️ [RESET] Session data cleared for ${sessionId}`);

        // 5. Respond, then start a fresh session after 1.5s so a new QR is generated
        res.json({ success: true });
        setTimeout(() => {
            startSession(sessionId)
                .catch((err) => console.error('[RESET] restart failed:', err.message))
                .finally(() => { malik_resetInProgress = false; });
        }, 1500);
    } catch (e) {
        malik_resetInProgress = false;
        console.error('POST /api/reset-session Error:', e.message);
        res.status(500).json({ success: false, error: e.message });
    }
});

// -----------------------------------------------------------------------------
// SESSION MANAGEMENT
// -----------------------------------------------------------------------------
async function startSession(sessionId) {
    if (sessions.has(sessionId)) {
        const existing = sessions.get(sessionId);
        if (existing.isConnected && existing.sock) return;
        if (existing.sock) {
            existing.sock.ev.removeAllListeners('connection.update');
            existing.sock.end(undefined);
            sessions.delete(sessionId);
        }
    }

    console.log(`🚀 Starting session: ${sessionId}`);
    const sessionState = { sock: null, isConnected: false };
    sessions.set(sessionId, sessionState);

    const { malik_sock, saveCreds } = await malik_connectSession(false, sessionId);
    sessionState.sock = malik_sock;

    // Register listeners immediately to avoid missing events
    console.log(`📡 [${sessionId}] Socket created, listening for events...`);

    malik_sock.ev.on('connection.update', async (update) => {
        const { connection, lastDisconnect, qr } = update;

        if (qr) {
            try {
                sessionState.qr = await qrcode.toDataURL(qr);
            } catch (e) {
                console.error('Failed to generate QR:', e.message);
            }
        }

        if (connection === 'close') {
            sessionState.isConnected = false;
            sessionState.qr = null;
            const statusCode = (lastDisconnect?.error instanceof Boom) ?
                lastDisconnect.error.output.statusCode : 500;
            const shouldReconnect = statusCode !== DisconnectReason.loggedOut && statusCode !== 440;

            console.log(`Session ${sessionId}: Connection closed, reconnecting: ${shouldReconnect}`);
            if (shouldReconnect) {
                setTimeout(() => startSession(sessionId), 3000);
            } else {
                sessions.delete(sessionId);
                await malik_clearSession(sessionId);
            }
        } else if (connection === 'open') {
            sessionState.isConnected = true;
            sessionState.qr = null;
            console.log(`✅ ${sessionId}: Connected to WhatsApp`);
            pdfQueue.processRecentItems(malik_sock, sessionId)
                .then((results) => {
                    const sent = results.filter((result) => result.status === 'sent').length;
                    if (results.length) {
                        console.log(`[PDF-QUEUE] startup recovery finished: ${sent}/${results.length} recent PDF(s) sent or handled`);
                    }
                })
                .catch((error) => {
                    console.error(`[PDF-QUEUE] startup recovery failed: ${error.message}`);
                });
            try {
                epaperEngine.init(malik_sock, sessionId);
                epaperEngine.updateSocket(malik_sock);
            } catch (e) {
                console.error('[epaper] init error:', e.message);
            }
        }
    });

    malik_sock.ev.on('creds.update', saveCreds);

    // -------------------------------------------------------------------------
    // MESSAGE HANDLER
    // -------------------------------------------------------------------------
    malik_sock.ev.on('messages.upsert', async malik_m => {
        const incomingMessages = malik_m.messages || [];
        if (!incomingMessages.length) return;

        for (const malik_msg of incomingMessages) {
            try {
                await handleIncomingMessage(malik_sock, sessionId, malik_msg, malik_m.type);
            } catch (error) {
                console.error(`[MESSAGE] unhandled message error: ${error.message}`);
            }
        }
    });

    async function handleIncomingMessage(malik_sock, sessionId, malik_msg, upsertType) {
        if (!malik_msg?.message) return;

        const malik_origin = malik_msg.key.remoteJid;
        const malik_sender = jidNormalizedUser(malik_msg.key.participant || malik_origin);
        
        const malik_text = malik_getMessageText(malik_msg.message);

        if (malik_unwrapMessage(malik_msg.message).reactionMessage) {
            // Reactions are intentionally ignored; PDF processing is handled
            // on message arrival or through the owner's private .mw commands.
            return;
        }

        if (!malik_msg.key.fromMe && malik_isPdfDocument(malik_msg.message)) {
            const queuePdf = upsertType === 'notify'
                ? pdfQueue.processIncomingPdf(malik_sock, sessionId, malik_msg)
                : pdfQueue.rememberAndQueue(sessionId, malik_msg);
            queuePdf
                .then((result) => {
                    if (result?.status === 'failed') {
                        console.error(`[PDF-QUEUE] automatic processing failed for ${malik_msg.key.id}: ${result.error}`);
                    } else if (result?.status === 'duplicate') {
                        console.log(`[PDF-QUEUE] skipped 24-hour duplicate: ${result.fileName}`);
                    } else if (result?.status === 'reference-image-skipped') {
                        console.log(`[PDF-QUEUE] skipped reference ad image: ${result.fileName}`);
                    } else if (result?.status === 'source-is-only-target') {
                        console.log(`[PDF-QUEUE] skipped sending ${result.fileName} back to its source group`);
                    }
                })
                .catch((error) => {
                    console.error(`[PDF-QUEUE] could not queue/process ${malik_msg.key.id}: ${error.message}`);
                });
        }

        let globalCfg = null;
        let groupSettings = null;
        if (malik_origin.endsWith('@g.us') && !malik_msg.key.fromMe) {
            try {
                [globalCfg, groupSettings] = await malik_getCachedForwardConfig(sessionId, malik_origin);
            } catch (err) {
                console.error('[FORWARD-CONFIG] lookup failed:', err.message);
            }
        }

        // 1. GLOBAL AUTO FORWARD LOGIC (Background)
        if (malik_origin.endsWith('@g.us') && !malik_msg.key.fromMe) {
            try {
                if (!malik_isPdfDocument(malik_msg.message) && globalCfg?.enabled && globalCfg.sourceJids?.includes(malik_origin) && globalCfg.targetJids?.length > 0) {
                    // Per-media-type forwarding switches (Video/Image/Document/Text/Sticker/Audio) — set from the dashboard
                    const malik_mediaType = malik_getMediaType(malik_msg.message);
                    const malik_toggles = globalCfg.mediaToggles || {};
                    const malik_mediaAllowed = malik_toggles[malik_mediaType] !== false;

                    if (malik_mediaAllowed) {
                        // Dynamic Old-Text-Regex / New-Text replacement, set from the dashboard
                        const malik_dynamicRegex = buildRegexList(globalCfg.oldTextRegex);
                        let relayMsg = processAndCleanMessage(malik_msg.message, {
                            oldTextRegex: malik_dynamicRegex,
                            newText: globalCfg.newText
                        });

                        // Unwrap View Once
                        if (relayMsg.viewOnceMessageV2) relayMsg = relayMsg.viewOnceMessageV2.message;
                        if (relayMsg.viewOnceMessage) relayMsg = relayMsg.viewOnceMessage.message;

                        // Apply timestamp if enabled
                        if (globalCfg.autoForwardTimestamp && relayMsg.conversation) {
                            const time = new Date().toLocaleTimeString();
                            relayMsg.conversation = `${relayMsg.conversation}\n\n_[${time}]_`;
                        }

                        for (const targetJid of globalCfg.targetJids) {
                            malik_forwardQueue.enqueue(targetJid, relayMsg, (message) => {
                                const activeSock = sessions.get(sessionId)?.sock || malik_sock;
                                return activeSock.relayMessage(targetJid, message, {
                                    messageId: activeSock.generateMessageTag()
                                });
                            });
                        }
                    }
                }
            } catch (err) { }
        }

        // 2. GROUP-SPECIFIC AUTO FORWARD LOGIC (Background)
        if (malik_origin.endsWith('@g.us') && !malik_msg.key.fromMe) {
            try {
                if (!malik_isPdfDocument(malik_msg.message) && groupSettings && groupSettings.autoForward && groupSettings.autoForwardTargets?.length > 0) {
                    let relayMsg = processAndCleanMessage(malik_msg.message);
                    
                    // Unwrap View Once
                    if (relayMsg.viewOnceMessageV2) relayMsg = relayMsg.viewOnceMessageV2.message;
                    if (relayMsg.viewOnceMessage) relayMsg = relayMsg.viewOnceMessage.message;

                    for (const targetJid of groupSettings.autoForwardTargets) {
                        malik_forwardQueue.enqueue(targetJid, relayMsg, (message) => {
                            const activeSock = sessions.get(sessionId)?.sock || malik_sock;
                            return activeSock.relayMessage(targetJid, message, {
                                messageId: activeSock.generateMessageTag()
                            });
                        });
                    }
                }
            } catch (err) { }
        }

        // 3. COMMAND HANDLER
        const prefix = '.'; 
        if (malik_text.trim().startsWith(prefix)) {
            const malik_parts = malik_text.trim().slice(prefix.length).trim().split(/\s+/);
            const malik_cmd_input = malik_parts[0].toLowerCase();
            const malik_args = malik_parts.slice(1);

            if (malik_plugins.has(malik_cmd_input)) {
                const plugin = malik_plugins.get(malik_cmd_input);
                try {
                    // Minimal Context
                    const isGroup = malik_origin.endsWith('@g.us');
                    let malik_isAdmin = false;
                    if (isGroup) {
                        try {
                            const groupMetadata = await malik_sock.groupMetadata(malik_origin);
                            const senderMod = groupMetadata.participants.find(p => jidNormalizedUser(p.id) === malik_sender);
                            malik_isAdmin = (senderMod?.admin === 'admin' || senderMod?.admin === 'superadmin');
                        } catch (e) { }
                    }

                    // For simplicity, we define isOwner as true if it's the bot itself or listed in config
                    const isOwner = malik_msg.key.fromMe || malik_isConfiguredOwner(malik_sender, malik_sock);

                    await plugin.malik_handler(malik_sock, malik_origin, {
                        malik_sender,
                        malik_msg,
                        malik_args,
                        malik_command: malik_cmd_input,
                        sessionId,
                        malik_text,
                        malik_isGroup: isGroup,
                        malik_isAdmin,
                        malik_isOwner: isOwner,
                        malik_isSudo: isOwner,
                        malik_plugins
                    });
                } catch (err) {
                    console.error(`Error in plugin ${malik_cmd_input}:`, err.message);
                }
            }
            else {
                // Unknown command — let the user know
                try {
                    await malik_sock.sendMessage(malik_origin, { text: `❓ Unknown command: *.${malik_cmd_input}*\nType *.menu* to see available commands.` });
                } catch (e) { }
            }
        }
    }
}

// -----------------------------------------------------------------------------
// PERIODIC CACHE / GARBAGE CLEANUP (every 5 minutes)
// -----------------------------------------------------------------------------
// This NEVER disconnects the WhatsApp session, NEVER touches the sessions Map,
// and NEVER removes stored sourceJids/targetJids from the database. It only
// clears leftover temp files and nudges garbage collection so the bot keeps
// running fast and light over long uptimes.
const MALIK_CLEANUP_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes
const MALIK_TEMP_DIR = path.join(__dirname, 'temp');
const MALIK_TEMP_FILE_MAX_AGE_MS = 10 * 60 * 1000; // 10 minutes
let malik_cacheCleanupRunning = false;

async function malik_performCacheCleanup() {
    if (malik_cacheCleanupRunning) return;
    malik_cacheCleanupRunning = true;
    try {
        const expiry = Date.now() - MALIK_PDF_CACHE_TTL_MS;
        for (const [key, cached] of malik_pdfCache.entries()) {
            if (cached.createdAt < expiry) {
                malik_pdfCache.delete(key);
                malik_pdfReactionRuns.delete(key);
            }
        }

        // 1. Clean stale temp files (leftover partial downloads, .part/.ytdl fragments, etc.)
        if (fs.existsSync(MALIK_TEMP_DIR)) {
            const now = Date.now();
            const files = fs.readdirSync(MALIK_TEMP_DIR);
            for (const file of files) {
                try {
                    const filePath = path.join(MALIK_TEMP_DIR, file);
                    const stat = fs.statSync(filePath);
                    if (stat.isFile() && (now - stat.mtimeMs) > MALIK_TEMP_FILE_MAX_AGE_MS) {
                        fs.unlinkSync(filePath);
                    }
                } catch (e) { /* ignore individual file errors */ }
            }
        }

        await pdfQueue.cleanupTemporaryFiles();
        for (const [sessionId, sessionState] of sessions) {
            if (!sessionState.isConnected) continue;
            try {
                await pdfQueue.cleanupExpiredItems(sessionId);
            } catch (error) {
                console.error(`[PDF-QUEUE] retention cleanup failed for ${sessionId}: ${error.message}`);
            }
        }

        // 2. Nudge garbage collection if Node was started with --expose-gc
        if (typeof global.gc === 'function') {
            global.gc();
        }

        console.log(`🧹 [Cache Cleanup] Cache & garbage cleaned. Session, SourceJids & TargetJids untouched — bot stays connected and fast.`);
    } catch (e) {
        console.error('Cache Cleanup Error:', e.message);
    } finally {
        malik_cacheCleanupRunning = false;
    }
}

// -----------------------------------------------------------------------------
// MAIN STARTUP
// -----------------------------------------------------------------------------
async function main() {
    // 1. Start Dashboard Server IMMEDIATELY (Prevents Heroku timeout)
    malik_app.listen(malik_port, () => {
        console.log(`🌐 Dashboard running on port ${malik_port}`);
    });

    // 2. Load Core Commands
    malik_loadPlugins();

    // 3. Initialize Bot in Background
    (async () => {
        try {
            // Connect Database
            if (config.mongoDbUrl) {
                const dbResult = await malik_connectDatabase(config.mongoDbUrl);
                if (dbResult) console.log('✅ Database connected');
            }

            await pdfQueue.cleanupTemporaryFiles();

            // Start default session
            const sessionId = config.sessionId || 'malik_session';
            try {
                await pdfQueue.cleanupExpiredItems(sessionId);
            } catch (error) {
                console.error(`[PDF-QUEUE] startup retention cleanup failed for ${sessionId}: ${error.message}`);
            }
            await startSession(sessionId);

            // 4. Start the 5-minute cache/garbage cleanup loop (session-safe, non-disruptive)
            setInterval(() => { void malik_performCacheCleanup(); }, MALIK_CLEANUP_INTERVAL_MS);
        } catch (err) {
            console.error('❌ Initialization Error:', err);
        }
    })();
}

main();
