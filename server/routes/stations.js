// Routes: the station devices, the reactor override and the station sound settings.
import QRCode from 'qrcode';
import { baseUrl } from '../../scripts/taskStore.js';
import fs from 'fs/promises';
import express from 'express';
import { btoActive, publicPath } from '../config.js';
import { logDebug, logError } from '../log.js';
import { io } from '../core.js';
import { state } from '../state.js';
import { loadGame, saveGame, withGameLock } from '../store.js';
import { isHostSession } from '../players.js';
import { SERVER_ROLES, serverStatus, serversView, validateServer } from '../devices.js';
import { SOUNDS_FILE, SOUND_IDS, SOUND_ROLES, alarmVoice, cleanRoutes, pushStationSounds, stationSoundsView } from '../sounds.js';
import { inCrisis, reactorFix } from '../sabotage.js';

const router = express.Router();

router.get("/server/status", async (req, res) => {
    const data = await loadGame();
    if (!validateServer(data.servers, req.cookies.session)) return res.status(401).json({ error: "401 unauthorised" });
    return res.json(serverStatus(data, req.cookies.session));
});

// Take, switch or release (setting "none") this device's role. A role held by another device
// can be taken over (e.g. that device died); the other device is told and drops back to the lobby.
router.post("/deviceFunc", async (req, res) => {
    await withGameLock(async () => {
        const data = await loadGame();
        const session = req.cookies.session;
        const sf = req.body && req.body.setting;

        if (!validateServer(data.servers, session)) {
            logDebug(`Unauthorised /deviceFunc request by ${session}`);
            return res.status(401).json({ ok: false, resp: "401 unauthorised" });
        }
        if (sf !== 'none' && !SERVER_ROLES.includes(sf)) {
            return res.status(400).json({ ok: false, resp: "Unknown server role." });
        }

        const holder = sf === 'none' ? null : Object.keys(data.servers).find(id => data.servers[id] === sf && id !== session);
        if (holder && !(req.body && req.body.takeover)) {
            logDebug(`${session} asked for the ${sf} role, held by ${holder}.`);
            return res.status(409).json({ ok: false, taken: true, resp: `Another device is already the ${sf} server.` });
        }
        if (holder) {
            data.servers[holder] = 'none';
            io.to(holder).emit('server_role', { role: 'none' });
            logDebug(`${session} took over the ${sf} role from ${holder}.`);
        }

        data.servers[session] = sf;
        logDebug(`Server ${session} is now: ${sf}`);
        await saveGame(data);
        pushStationSounds(data);

        io.emit('servers_data_request', serversView(data.servers));
        io.emit('server_lobby_update', {});

        return res.status(200).json({ ok: true, role: sf });
    });
});

router.get("/o2", async (req, res) => {
    const data = await loadGame();
    if (!validateServer(data.servers, req.cookies.session)) {
        return res.status(401).json({ err: "401 unauthorised" })
        
    }
    if(data.servers[req.cookies.session] != "o2"){
        const role = data.servers[req.cookies.session];
        return res.redirect(SERVER_ROLES.includes(role) ? "/" + role : "/waiting");
    }
    return res.status(200).sendFile(publicPath("o2"));
})

router.get("/reactor", async (req, res) => {
    const data = await loadGame();
    if (!validateServer(data.servers, req.cookies.session)) {
        return res.status(401).json({ err: "401 unauthorised" })
    }
    if(data.servers[req.cookies.session] != "reactor"){
        const role = data.servers[req.cookies.session];
        return res.redirect(SERVER_ROLES.includes(role) ? "/" + role : "/waiting");
    }
    return res.status(200).sendFile(publicPath("reactor"));
})

// the device page lives at /communications; /comms (the role's name) leads there
router.get("/comms", (req, res) => res.redirect("/communications"));
router.get("/communications", async (req, res) => {
    const data = await loadGame();
    if (!validateServer(data.servers, req.cookies.session)) {
        return res.status(401).json({ err: "401 unauthorised" })
    }
    if(data.servers[req.cookies.session] != "comms"){
        const role = data.servers[req.cookies.session];
        return res.redirect(SERVER_ROLES.includes(role) ? "/" + role : "/waiting");
    }
    return res.status(200).sendFile(publicPath("communications"));
})

router.get("/emergency", async (req, res) => {
    const data = await loadGame();
    if (!validateServer(data.servers, req.cookies.session)) {
        return res.status(401).json({ err: "401 unauthorised" })
        
    }
    if(data.servers[req.cookies.session] != "emergency"){
        const role = data.servers[req.cookies.session];
        return res.redirect(SERVER_ROLES.includes(role) ? "/" + role : "/waiting");
    }
    return res.status(200).sendFile(publicPath("emergency"));
})

router.get("/reactor/qr.svg", async (req, res) => {
    const data = await loadGame();
    if (data.servers[req.cookies.session] !== 'reactor') return res.status(401).json({ err: "401 unauthorised" });
    if (!reactorFix || !inCrisis(data, 'reactor')) return res.status(404).json({ err: "no meltdown" });
    const svg = await QRCode.toString(`${baseUrl()}/override/${reactorFix.token}`, {
        type: 'svg', margin: 1, errorCorrectionLevel: 'M', color: { dark: '#000000', light: '#ffffff' }
    });
    res.set('Cache-Control', 'no-store');
    res.type('image/svg+xml').send(svg);
});

// How the reactor screen should show the override: a QR code, or (while testing, btoActive) the plain link.
router.get("/reactor/override", async (req, res) => {
    const data = await loadGame();
    if (data.servers[req.cookies.session] !== 'reactor') return res.status(401).json({ err: "401 unauthorised" });
    if (!reactorFix || !inCrisis(data, 'reactor')) return res.status(404).json({ err: "no meltdown" });
    res.set('Cache-Control', 'no-store');
    if (btoActive) return res.json({ mode: 'link', url: `${baseUrl()}/override/${reactorFix.token}` });
    return res.json({ mode: 'qr' });
});

// What the reactor QR opens on a player's phone. The page checks the token over the socket.
router.get("/override/:token", (req, res) => {
    res.set('Cache-Control', 'no-store');
    return res.sendFile(publicPath("override"));
});

// The O2 / reactor station's alarm sound and mix, and the spoken lines it is sent.
router.get("/alarm/settings", async (req, res) => {
    const data = await loadGame();
    if (!validateServer(data.servers, req.cookies.session)) return res.status(401).json({ err: "401 unauthorised" });
    const type = req.query.type || data.servers[req.cookies.session];
    if (type !== 'o2' && type !== 'reactor' && type !== 'meeting') return res.status(400).json({ err: "unknown alarm" });
    res.set('Cache-Control', 'no-store');
    return res.json(await alarmVoice.settings(type));
});
router.get("/sounds/routes", async (req, res) => {
    const data = await loadGame();
    if (!isHostSession(data, req.cookies.session)) return res.status(401).json({ err: "401 unauthorised" });
    res.set('Cache-Control', 'no-store');
    return res.json(stationSoundsView(data));
});
router.post("/sounds/routes", async (req, res) => {
    const data = await loadGame();
    if (!isHostSession(data, req.cookies.session)) return res.status(401).json({ err: "401 unauthorised" });
    const r = req.body && req.body.routes;
    if (!r || typeof r !== 'object' || SOUND_ROLES.some(role => r[role] !== undefined &&
        (!Array.isArray(r[role]) || r[role].some(id => !SOUND_IDS.has(id))))) {
        return res.status(400).json({ err: "bad routes" });
    }
    state.soundRoutes = cleanRoutes({ ...state.soundRoutes, ...r });
    try {
        await fs.writeFile(SOUNDS_FILE, JSON.stringify(state.soundRoutes, null, 4) + '\n', 'utf-8');
    } catch (e) {
        logError('Could not save sounds.json:', e);
    }
    logDebug(`Station sounds: ${SOUND_ROLES.map(role => `${role}=[${state.soundRoutes[role].join(', ')}]`).join(' ')}`);
    pushStationSounds(data);
    return res.json(stationSoundsView(data));
});
router.get("/alarm/voice/:id.wav", (req, res) => {
    const clip = /^[0-9a-f]{16}$/.test(req.params.id) ? alarmVoice.clip(req.params.id) : null;
    if (!clip) return res.sendStatus(404);
    res.set('Cache-Control', 'private, max-age=600');
    return res.type('audio/wav').send(clip);
});

export default router;
