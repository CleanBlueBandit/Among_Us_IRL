// Routes: the lobby, starting, ending and restarting a game, and the game pages.
import path from 'path';
import { ROOT } from '../../scripts/taskStore.js';
import { renderCrewmateWinHtml, renderImpostorWinHtml } from '../../winscreen.js';
import { renderRoleRevealHtml } from '../../rolereveal.js';
import express from 'express';
import { DEFAULT_GAME_STATE, DEFAULT_SABOTAGES, DEFAULT_SETTINGS, btoActive } from '../config.js';
import { logDebug } from '../log.js';
import { io } from '../core.js';
import { state } from '../state.js';
import { delay, loadGame, saveGame, withGameLock } from '../store.js';
import { comeBack, isHostSession, markReturning, removedSessions, sendAway, syncReturning } from '../players.js';
import { isGameOperational, validateServer } from '../devices.js';
import { eligibleUnits, loadTaskLibrary, pickRandomTasks, pinsOf } from '../tasks.js';
import { clearAllSabotageTimers } from '../sabotage.js';
import { clearEmergencyMeetingTimer, emergencyVotes } from '../meetings.js';
import { readPlan } from '../floorplan.js';

const router = express.Router();

router.post("/end", async (req, res) => {
    const data = await loadGame();
    const session = req.cookies.session;
    if (!isHostSession(data, session)) {
        logDebug(`Unauthorised game end attempt by session: ${session}`);
        return res.sendStatus(401);
    }

    data.gameState.started = false;
    logDebug("Host ended the game.");
    await saveGame(data);
    io.emit('game_data_request', data.gameState);
    res.sendStatus(200);
})

router.post("/restart", async (req, res) => {
    await withGameLock(async () => {
        const session = req.cookies.session;
        const data = await loadGame();

        if (!isHostSession(data, session)) {
            logDebug(`Unauthorised POST game restart attempt by session: ${session}`);
            return res.status(401).json({ message: "You are not the host.", failed: true });
        }

        logDebug("Host restarted the game via POST.");
        clearAllSabotageTimers();
        clearEmergencyMeetingTimer();

        for (const id of Object.keys(data.players)) {
            const p = data.players[id];
            const wasDummy = p.role === 'dummy';
            p.impostor = false;
            p.role = wasDummy ? 'dummy' : 'none';
            p.alive = true;
            p.tasksCompleted = 0;
            p.totalTasks = wasDummy ? 0 : data.settings.tasks;
            p.tasks = [];
        }

        const playerCount = Object.keys(data.players).length;

        data.gameState = {
            ...DEFAULT_GAME_STATE,
            host: data.gameState.host,
            playerCount,
            alivePlayers: playerCount
        };
        markReturning(data);   // everyone has to open the lobby again before the next game

        data.activeSabotages = {
            o2: { ...DEFAULT_SABOTAGES.o2 },
            reactor: { ...DEFAULT_SABOTAGES.reactor }
        };

        await saveGame(data);
        io.emit('restart_game', {});
        io.emit('game_data_request', data.gameState);

        return res.status(200).json({ message: "Game restarted.", failed: false });
    });
});

router.get('/dashboard', async (req, res) => {
    const data = await loadGame();
    const session = req.cookies.session;
    if (!data.players[session]) {
        return res.redirect(removedSessions.has(session) ? `/?removed=${removedSessions.get(session)}` : '/');
    }

    if (!data.gameState.started) {
        logDebug(`Player ${session} attempted to view dashboard before game start.`);
        let dynamicHtml = `
            <!DOCTYPE html>
            <html>
            <head><title>Please wait</title></head>
            <body>
                <p>Please be more patient, the game hasnt been started yet.</p>
                <a href="/waiting"><button>back to the waiting lobby</button></a>
            </body>
            </html>
        `;
        res.set('Content-Type', 'text/html');
        return res.send(dynamicHtml);
    }
    return res.sendFile(path.join(ROOT, 'public', 'crewmate.html'));
})

router.get('/impostor', async (req, res) => {
    const data = await loadGame();
    const session = req.cookies.session;
    if (!data.players[session]) {
        return res.redirect(removedSessions.has(session) ? `/?removed=${removedSessions.get(session)}` : '/');
    }
    const playerData = data.players[session];

    if (playerData.impostor) {
        return res.sendFile(path.join(ROOT, 'public', 'impostor.html'));
    }
    logDebug(`Non-impostor ${session} tried to access /impostor`);
    return res.sendFile(path.join(ROOT, 'public', 'crewmate.html'));
})

router.get('/emergency-client', async (req, res) => {
    const data = await loadGame();
    const session = req.cookies.session;
    if (!data.players[session]) {
        return res.status(401).json({ error: "401 unauthorised." });
    }
    return res.sendFile(path.join(ROOT, 'public', 'EM.html'));
})

router.get("/win", async (req, res) => {
    const data = await loadGame();
    const session = req.cookies.session;
    const isHost = isHostSession(data, session);
    const gs = data.gameState;
    // Only after a game has ended with a winner (the page lists the impostors), and only for
    // players and station devices.
    if (gs.started || !(gs.crewmatesWon || gs.impostorsWon)) return res.redirect(data.players[session] ? '/waiting' : '/');
    if (!data.players[session] && !validateServer(data.servers, session)) return res.redirect('/');

    // ?embed=1: shown inside a server device's page, which handles restarts itself
    const embedded = req.query.embed === '1';
    logDebug(`Client (${session}) fetching win screen${embedded ? ' (embedded)' : ''}.`);
    if (data.gameState.crewmatesWon) {
        return res.send(renderCrewmateWinHtml(data, isHost && !embedded, embedded));
    }
    return res.send(renderImpostorWinHtml(data, isHost && !embedded, embedded));
})

router.get('/reveal', async (req, res) => {
    let data = await loadGame();
    const session = req.cookies.session;
    const player = data.players[session];

    if(btoActive){
        return res.redirect(`/dashboard${player.impostor ? "?impostor=true" : ""}`);
    }

    if (!player) {
        return res.status(401).json({ error: "401 unauthorized" });
    }

    if (!data.gameState.started) {
        await delay(1000);
        data = await loadGame();
        
        if (!data.gameState.started) {
            return res.redirect("/waiting");
        }
    }

    logDebug(`Client (${session}) fetched role reveal. Role: ${player.impostor ? 'Impostor' : 'Crewmate'}`);
    return res.send(renderRoleRevealHtml(player.impostor));
});

router.get("/waiting", async (req, res) => {
    const session = req.cookies.session;
    const data = await loadGame();
    if (session) {
        if (data.players[session]) {
            if (isHostSession(data, session)) {
                return res.sendFile(path.join(ROOT, 'public', 'host_lobby.html'));
            }
        }

        if (validateServer(data.servers, session)) {
            return res.sendFile(path.join(ROOT, 'public', 'server.html'));
        }
        else {
            logDebug(`Server tried to log in, denied access for session ${session}`);
        }

        if (data.players[session]) {
            if (data.players[session].returning) await comeBack(session);
            return res.sendFile(path.join(ROOT, 'public', 'waiting_lobby.html'));
        }
    }

    // Not in the game (any more): back to the start page, saying why when we know.
    logDebug("Access to /waiting without a player session.");
    return res.redirect(removedSessions.has(session) ? `/?removed=${removedSessions.get(session)}` : '/');
})

function parseSettingsArray(rawSettings, playerCount) {
    if (!Array.isArray(rawSettings)) return null;

    const [impostorsRaw, cdRaw, tasksRaw, emergencyRaw, sabotageCdRaw, emergencyCdRaw] = rawSettings;

    const impostors = parseInt(impostorsRaw, 10);
    const meltdownCountdown = parseInt(cdRaw, 10);
    const tasks = parseInt(tasksRaw, 10);
    const emergencyCountdown = emergencyRaw === undefined
        ? DEFAULT_SETTINGS.emergencyCountdown
        : parseInt(emergencyRaw, 10);
    const sabotageCooldown = sabotageCdRaw === undefined
        ? DEFAULT_SETTINGS.sabotageCooldown
        : parseInt(sabotageCdRaw, 10);

    const emergencyCooldown = emergencyCdRaw === undefined
        ? DEFAULT_SETTINGS.emergencyCooldown
        : parseInt(emergencyCdRaw, 10);

    if (isNaN(impostors) || isNaN(meltdownCountdown) || isNaN(tasks) || isNaN(emergencyCountdown) ||
        isNaN(sabotageCooldown) || isNaN(emergencyCooldown)) return null;
    if (impostors < 0 || meltdownCountdown < 0 || tasks < 0 || emergencyCountdown < 0 ||
        sabotageCooldown < 0 || emergencyCooldown < 0) return null;
    if (playerCount !== undefined && impostors >= playerCount) return null;

    return { impostors, meltdownCountdown, tasks, emergencyCountdown, sabotageCooldown, emergencyCooldown };
}


router.post("/start", async (req, res) => {
    await withGameLock(async () => {
        const session = req.cookies.session;
        const data = await loadGame();

        if (!isHostSession(data, session)) {
            logDebug(`Unauthorised game start attempt by ${session}`);
            return res.status(401).json({ message: "Get outa here you dont have credentials clown.", failed: true });
        }

        if (!isGameOperational(data.servers)) {
            logDebug("Game start blocked: Operational servers are missing.");
            return res.status(202).json({ message: "Cant start the game - o2, reactor or emergency server is missing. (Or all of them idk)", failed: true })
        }

        // Players who haven't opened the lobby since the restart are taken out when the game starts.
        const notBack = Object.keys(data.players).filter(id => data.players[id].returning);
        const allPlayerIds = Object.keys(data.players).filter(id => !data.players[id].returning);
        const totalRealPlayers = allPlayerIds.length;

        const parsedSettings = parseSettingsArray(req.body.settings, totalRealPlayers);
        if (!parsedSettings && Array.isArray(req.body.settings) && parseInt(req.body.settings[0], 10) >= totalRealPlayers) {
            const asked = parseInt(req.body.settings[0], 10);
            logDebug(`Game start blocked: ${asked} impostors requested but only ${totalRealPlayers} players.`);
            return res.status(400).json({ message: `Too many impostors: you set ${asked} but only ${totalRealPlayers} player${totalRealPlayers === 1 ? '' : 's'} joined. Impostors must be fewer than players.`, failed: true });
        }
        if (!parsedSettings) {
            logDebug("Game start blocked: Invalid or missing settings.");
            return res.status(400).json({ message: "Invalid or missing settings.", failed: true });
        }

        const taskLibrary = await loadTaskLibrary();
        const taskPool = eligibleUnits(taskLibrary);
        const taskPins = pinsOf(await readPlan());
        if (parsedSettings.tasks > 0 && taskPool.length === 0) {
            logDebug("Game start blocked: no tasks with generated links.");
            return res.status(202).json({ message: "Cant start the game - no tasks available. Add minigame .html files to the minigames folder (or set tasks to 0).", failed: true });
        }
        const tasksPerPlayer = Math.min(parsedSettings.tasks, taskPool.length);
        const taskWarning = tasksPerPlayer < parsedSettings.tasks
            ? ` (Only ${taskPool.length} tasks exist, so everyone got ${tasksPerPlayer} instead of ${parsedSettings.tasks}.)`
            : '';

        if (notBack.length) logDebug(`Start: taking out ${notBack.length} player(s) not back since the restart: ${notBack.map(id => data.players[id].username).join(', ')}`);
        for (const id of notBack) { delete data.players[id]; delete emergencyVotes[id]; sendAway(id, 'offline'); }
        syncReturning(data);

        logDebug(`Starting game with ${totalRealPlayers} players.`);
        
        clearEmergencyMeetingTimer();

        data.settings = { ...DEFAULT_SETTINGS, ...data.settings, ...parsedSettings };
        const targetImpostors = data.settings.impostors;
        state.meltdownCountdownSeconds = data.settings.meltdownCountdown;
        state.emergencyCountdownSeconds = data.settings.emergencyCountdown;

        let roleDeck = [];
        for (let i = 0; i < allPlayerIds.length; i++) {
            if (i < targetImpostors) {
                roleDeck.push("impostor");
            } else {
                roleDeck.push("crewmate");
            }
        }

        for (let i = roleDeck.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1));
            const temp = roleDeck[i];
            roleDeck[i] = roleDeck[j];
            roleDeck[j] = temp;
        }

        let totalTasks = 0;

        allPlayerIds.forEach((id, index) => {
            const assignedRole = roleDeck[index];
            data.players[id].impostor = (assignedRole === "impostor");
            data.players[id].role = assignedRole === "impostor" ? "impostor" : "crewmate";
            data.players[id].totalTasks = tasksPerPlayer;
            data.players[id].tasksCompleted = 0;
            data.players[id].tasks = pickRandomTasks(taskLibrary, taskPool, tasksPerPlayer, taskPins);
            delete data.players[id].lastScan;
            // Impostors get tasks too (cover), but theirs never count towards the crew total.
            if (assignedRole !== "impostor") totalTasks += tasksPerPlayer;
            
            logDebug(`${id} is now ${assignedRole}`);
        });


        data.gameState.started = true;
        data.gameState.impostorsWon = false;
        data.gameState.crewmatesWon = false;
        data.gameState.aliveImpostors = targetImpostors;
        data.gameState.playerCount = totalRealPlayers;
        data.gameState.alivePlayers = totalRealPlayers;
        data.gameState.totalTasks = totalTasks;
        data.gameState.completedTasks = 0;
        data.gameState.emergencyMeeting = false;
        data.gameState.emergencyMeetingEndTime = 0;
        data.gameState.meetingReport = null;
        data.gameState.meetingGather = null;
        data.gameState.lastEjection = null;

        data.activeSabotages = {
            o2: { ...DEFAULT_SABOTAGES.o2 },
            reactor: { ...DEFAULT_SABOTAGES.reactor }
        };

        await saveGame(data);
        
        const meetingCooldownSeconds = data.settings.emergencyCooldown + 20;
        state.cooldownTime = Date.now() + (meetingCooldownSeconds * 1000);
        
        logDebug("Game successfully started.");
        io.emit("start", {started:true})
        io.emit("game_data_request", data.gameState);
        return res.status(200).json({ message: "May a fine game take place, among us!" + taskWarning, failed: false });
    });
});

export default router;
