// Routes: test players and stations, and the full reset.
import crypto from 'crypto';
import express from 'express';
import { DEFAULT_GAME_STATE, DEFAULT_SABOTAGES, DEFAULT_SETTINGS, IP, PORT, btoActive } from '../config.js';
import { logDebug } from '../log.js';
import { io } from '../core.js';
import { state } from '../state.js';
import { bareMap, loadGame, reloadGameFromFile, saveGame } from '../store.js';
import { isHostSession } from '../players.js';
import { serversView } from '../devices.js';
import { clearAllSabotageTimers } from '../sabotage.js';
import { clearEmergencyMeetingTimer } from '../meetings.js';

const router = express.Router();

router.post(`/env`, (req, res) => {
    return res.json({ip:IP, port:PORT});
})

// GAME_FILE_EDITS: `npm run reload-game` calls this on the server's own computer. The host can call it too.
const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
router.post('/game/reload', async (req, res) => {
    if (!LOOPBACK.has(req.socket.remoteAddress) && !isHostSession(await loadGame(), req.cookies.session)) return res.sendStatus(403);
    const result = await reloadGameFromFile();
    return res.status(result.ok ? 200 : 409).json(result);
});

router.post("/addDummyPlayers", async (req, res) => {
    const data = await loadGame();

    let amnt = parseInt(req.body.amnt);

    if (isNaN(amnt)) {
        logDebug(`Dummy player request failed: Invalid amount provided.`);
        return res.status(400).json({ message: "Invalid amount provided." });
    }

    if (!isHostSession(data, req.cookies.session)) {
        logDebug(`Unauthorised dummy player request by ${req.cookies.session}`);
        return res.status(401).json({ message: "401 Unauthorized" });
    }

    const currentCount = Object.keys(data.players).length;
    const maxSlots = 20;
    const availableSlots = maxSlots - currentCount;

    const toAdd = Math.min(amnt, availableSlots);

    if (toAdd <= 0) {
        return res.status(200).json({ message: "No more slots available." });
    }

    for (let i = 1; i <= toAdd; i++) {
        const id = crypto.randomUUID();
        const dmnKey = crypto.randomUUID();   // a session nobody can guess

        data.players[dmnKey] = {
            id: id,
            username: `dummy_${currentCount + i}`,
            role: "dummy",
            alive: true,
            tasksCompleted: 0,
            totalTasks: data.settings.tasks,
            tasks: []
        };
    }

    const totalCount = Object.keys(data.players).length;
    data.gameState.playerCount = totalCount;
    data.gameState.alivePlayers = totalCount;

    await saveGame(data);
    io.emit('game_data_request', data.gameState);
    logDebug(`Host successfully added ${toAdd} dummy players.`);
    res.status(200).json({ message: `Successfully added ${toAdd} dummy players.` });
});


router.post("/addDummyServers", async (req, res) => {
    const data = await loadGame();


    if (!isHostSession(data, req.cookies.session)) {
        logDebug(`Unauthorised dummy server request by ${req.cookies.session}`);
        return res.status(401).json({ message: "401 Unauthorized." });
    }

    // Each stand-in station gets a random session, so nobody can take it over by setting a known cookie.
    const existingValues = Object.values(data.servers);
    for (const role of ['o2', 'reactor', 'emergency']) {
        if (!existingValues.includes(role)) data.servers[crypto.randomUUID()] = role;
    }
    await saveGame(data);

    io.emit('game_data_request', data.gameState);
    logDebug(`Host successfully added servers.`);
    res.status(200).json({ message: `Successfully added dummy servers` });
});

async function reset(req, res){
    let data = await loadGame();

    if (!req.cookies.session || !data.players[req.cookies.session]) {
        logDebug("Unauthorised reset attempt: No valid session.");
        let dynamicHtml = `
            <!DOCTYPE html>
            <html>
            <head><title>401</title></head>
            <body>
                <h1>401 forbidden</h1>
                <p>the user has no associated session.</p>
                <a href="/"><button>back to login</button></a>
            </body>
            </html>
        `;

        res.set('Content-Type', 'text/html');
        return res.status(401).send(dynamicHtml);
    }
    if (!isHostSession(data, req.cookies.session)) {
        logDebug(`Unauthorised reset attempt by non-host: ${req.cookies.session}`);
        let dynamicHtml = `
            <!DOCTYPE html>
            <html>
            <head><title>401</title></head>
            <body>
                <h1>401 forbidden</h1>
                <p>You are not host</p>
                <a href="/"><button>back to login</button></a>
            </body>
            </html>
        `;

        res.set('Content-Type', 'text/html');
        return res.status(401).send(dynamicHtml);
    }

    logDebug("Host initiated full reset of game state.");
    for (const id of Object.keys(data.servers || {})) io.to(id).emit('server_role', { role: null });
    clearAllSabotageTimers();
    clearEmergencyMeetingTimer();
    state.meltdownCountdownSeconds = DEFAULT_SETTINGS.meltdownCountdown;
    state.emergencyCountdownSeconds = DEFAULT_SETTINGS.emergencyCountdown;

    data = {
        gameState: { ...DEFAULT_GAME_STATE },
        servers: bareMap(),
        players: bareMap(),
        activeSabotages: {
            o2: { ...DEFAULT_SABOTAGES.o2 },
            reactor: { ...DEFAULT_SABOTAGES.reactor }
        },
        settings: { ...DEFAULT_SETTINGS }
    };

    await saveGame(data);
    // Everything just got wiped - make sure every connected client (players, host, and
    // room devices) hears about it instead of being left showing stale state.
    io.emit('game_data_request', data.gameState);
    io.emit('servers_data_request', serversView(data.servers));
    io.emit('sabotage_data_request', { sData: data.activeSabotages, endTime: 0 });
    io.emit('restart_game', {});

    let dynamicHtml = `
        <!DOCTYPE html>
        <html>
        <head><title>Status</title></head>
        <body>
            <p>Json file is now reset.</p>
            <a href="/"><button>back to login</button></a>
        </body>
        </html>
    `;

    res.set('Content-Type', 'text/html');
    return res.send(dynamicHtml);
}

router.post("/reset", async (req, res) => {
    return reset(req, res);
})


router.get("/reset", async (req, res) => {
    if(!btoActive){
        return res.sendStatus(405);
    }
    return reset(req, res);
})

export default router;
