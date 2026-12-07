// Routes: joining, host login and logout.
import crypto from 'crypto';
import path from 'path';
import { ROOT } from '../../scripts/taskStore.js';
import bcrypt from 'bcrypt';
import express from 'express';
import { host_pass } from '../config.js';
import { logDebug, logError } from '../log.js';
import { io } from '../core.js';
import { loadGame, saveGame, withGameLock } from '../store.js';
import { afterPlayerRemoved, cleanName, removePlayer, sendAway } from '../players.js';
import { serversView, validateServer } from '../devices.js';

const router = express.Router();

router.post('/enter', async (req, res) => {
    try {
        await withGameLock(async () => {
            const session = req.cookies.session;
            const data = await loadGame();

            if (session && typeof session === 'string' && data.players[session]) {
                logDebug(`Player re-entered with existing session: ${data.players[session].username}`);
                return res.status(200).json({ message: "username accepted!" })
            }

            // Someone not back since the restart has this name (most likely the same person on a new
            // device): they make way.
            if (!data.gameState.started && typeof req.body.username === 'string') {
                const key = req.body.username.replace(/[\u0000-\u001f\u007f<>]/g, '').replace(/\s+/g, ' ').trim().toLocaleLowerCase();
                const old = key && Object.keys(data.players).find(id => data.players[id].returning && String(data.players[id].username).toLocaleLowerCase() === key);
                if (old) {
                    logDebug(`${data.players[old].username} wasn't back since the restart; a new player takes the name.`);
                    removePlayer(data, old);
                    sendAway(old, 'replaced');
                }
            }
            const checked = cleanName(req.body.username, "Anonymous Crewmate", data);
            if (checked.error) return res.status(400).json({ error: checked.error });
            const username = checked.name;

            // New players only join in the lobby; a running game is closed to them.
            if (data.gameState.started) {
                logDebug(`Entry refused, the game has already started: ${username}`);
                return res.status(403).json({ error: "The game has already started. Wait for the next round." });
            }

            const UUID = crypto.randomUUID();
            res.cookie('session', UUID, {
                httpOnly: true,
                secure: false,
                sameSite: 'lax',
                maxAge: 1000 * 60 * 60 * 12
            });

            const playerData = {
                id: UUID,
                username: username,
                alive: true,
                tasksCompleted: 0,
                totalTasks: data.settings.tasks,
                tasks: [],
            };

            data.players[UUID] = playerData;
            data.gameState.playerCount = Object.keys(data.players).length;
            data.gameState.alivePlayers = Object.keys(data.players).length;

            await saveGame(data);
            io.emit('game_data_request', data.gameState);
            logDebug(`New player joined: ${username} with ID ${UUID}`);

            return res.status(200).json({ message: "username created!" })
        });
    } catch (error) {
        logError("Error managing game entry:", error);
        return res.status(500).json({ error: "Internal Server Error during lobby entry." });
    }
})

router.get("/host", (req, res) => {
    res.status(200).sendFile(path.join(ROOT, 'public', 'host-login.html'));
})

router.post('/enter-host', async (req, res) => {
    try {
        await withGameLock(async () => {
            const session = req.cookies.session;
            const data = await loadGame();
            const password = typeof req.body.password === 'string' ? req.body.password : "";

             if (!password || !host_pass) {
                logDebug(`Host login failed: missing credentials`);
                return res.status(401).json({ error: "invalid credentials" });
            }

            if (!(await bcrypt.compare(password, host_pass))) {
                logDebug(`Host login failed: invalid password`);
                return res.status(401).json({ error: "invalid credentials" })
            }

            if (req.body.server) {
                const UUID = crypto.randomUUID();
                res.cookie('session', UUID, {
                    httpOnly: true,
                    secure: false,
                    sameSite: 'lax',
                    maxAge: 1000 * 60 * 60 * 12
                });

                data.servers[UUID] = "none";
                await saveGame(data);
                // Let the host lobby know a new device just connected (relevant to isGameOperational()).
                io.emit('servers_data_request', serversView(data.servers));

                logDebug(`New server joined with ID ${UUID}`);
                return res.sendFile(path.join(ROOT, 'public', 'server.html'));
            }

            if (data.hostSession && data.players[data.hostSession]) {
                logDebug(`Host login denied: Host is already in the game.`);
                return res.status(400).json({ error: "Host is already in the game!" })
            }
            const checked = cleanName(req.body.username, "Host", data);
            if (checked.error) return res.status(400).json({ error: checked.error });
            const username = checked.name;

            const UUID = crypto.randomUUID();
            res.cookie('session', UUID, {
                httpOnly: true,
                secure: false,
                sameSite: 'lax',
                maxAge: 1000 * 60 * 60 * 12
            });

            const playerData = {
                id: UUID,
                username: username,
                alive: true,
                tasksCompleted: 0,
                totalTasks: data.settings.tasks,
                tasks: [],
            };

            data.players[UUID] = playerData;
            data.gameState.host = username;
            data.hostSession = UUID;
            data.gameState.playerCount = Object.keys(data.players).length;
            data.gameState.alivePlayers = Object.keys(data.players).length;

            await saveGame(data);
            io.emit('game_data_request', data.gameState);
            logDebug(`Host successfully joined: ${username} with ID ${UUID}`);

            return res.status(200).json({ message: "wellcome, host!" })
        });
    } catch (error) {
        logError("Error managing host entry:", error);
        return res.status(500).json({ error: "Internal Server Error during lobby entry." });
    }
})

router.get('/logout', async (req, res) => {
    const session = req.cookies.session;

    await withGameLock(async () => {
        const data = await loadGame();
        if (data.players[session]) {
            logDebug(`Player logged out: ${data.players[session].username} (${session})`);
            if (session === data.hostSession) {
                logDebug(`Host logged out! Stopping game.`);
                data.gameState.host = "";
                delete data.hostSession;
                data.gameState.started = false;
            }
            removePlayer(data, session);
            await saveGame(data);
            await afterPlayerRemoved(data);
        }

        if (validateServer(data.servers, session)) {
            logDebug(`Server device logged out: ${session}`);
            delete data.servers[session];
            await saveGame(data);
            io.emit('servers_data_request', serversView(data.servers));
        }
    });

    res.clearCookie('session', {
        httpOnly: true
    });

    res.redirect('/');
})

export default router;
