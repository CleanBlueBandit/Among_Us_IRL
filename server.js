import 'dotenv/config';
import express from 'express';
import cookieParser from 'cookie-parser';
import readline from 'readline';
import bcrypt from 'bcrypt';   // only for the password hash step below
import { baseUrl } from './scripts/taskStore.js';
import { GAME_FILE_EDITS, IP, PORT, protocol } from './server/config.js';
import { logDebug, logError, logWarn } from './server/log.js';
import { eligibleUnits, loadTaskLibrary } from './server/tasks.js';
import { app, httpServer } from './server/core.js';
import { alarmVoice, loadSoundRoutes } from './server/sounds.js';
import { flushGameSync, openGameStore, reloadGameFromFile } from './server/store.js';
import { blockHtmlFiles, jsonBody, scanDefence } from './server/middleware.js';
import './server/sockets.js';   // registers the socket.io events
import authRoutes from './server/routes/auth.js';
import gameRoutes from './server/routes/game.js';
import stationsRoutes from './server/routes/stations.js';
import playersRoutes from './server/routes/players.js';
import tasksRoutes from './server/routes/tasks.js';
import floorplanRoutes from './server/routes/floorplan.js';
import minigamesRoutes from './server/routes/minigames.js';
import helpRoutes from './server/routes/help.js';
import devRoutes from './server/routes/dev.js';

async function haltScript(){
    while(true){};
}

// Uncomment after this line

// const h = await bcrypt.hash("YOUR PASSWORD HERE", 10); // <-- Your password there
// console.log(`Your hash: ${h}`);

// await haltScript();

// Up to this line

await openGameStore();
await loadSoundRoutes();

// ---- Middleware (order matters) ----
app.use(blockHtmlFiles);
app.use(express.static('public'));
app.use(jsonBody);
app.use(cookieParser());

// ---- Routes ----
app.use(authRoutes);   // Login, host login, logout
app.use(gameRoutes);   // The lobby, starting / ending / restarting a game, the game pages
app.use(stationsRoutes);   // The station devices (O2, reactor, communications, emergency) and their sounds
app.use(playersRoutes);   // The host's Players page
app.use(tasksRoutes);   // Scanning a task QR code
app.use(floorplanRoutes);   // The floor plan editor and the tablets' map
app.use(minigamesRoutes);   // The minigame test bench
app.use(helpRoutes);   // The help pages
app.use(devRoutes);   // Test players / stations and the full reset

// Last: requests no route answered.
app.use(scanDefence);

// GAME_FILE_EDITS: type "reload" in this terminal after editing game.json.
if (GAME_FILE_EDITS && process.stdin.isTTY) {
    readline.createInterface({ input: process.stdin }).on('line', async line => {
        if (line.trim().toLowerCase() === 'reload') logDebug((await reloadGameFromFile()).message);
    });
}

// ---- Shutting down ----
// The game is kept in memory (server/store.js), so write it to game.json before exiting.
function shutdown(reason, code) {
    logDebug(`${reason}: saving game.json and shutting down.`);
    flushGameSync();
    process.exit(code);
}
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK']) process.on(signal, () => shutdown(signal, 0));
// nodemon restarts the server with SIGUSR2 and waits for it to come back.
process.once('SIGUSR2', () => { logDebug('SIGUSR2 (nodemon restart): saving game.json.'); flushGameSync(); process.kill(process.pid, 'SIGUSR2'); });
// A crash still ends the server, but the last saved game is written first.
process.on('uncaughtException', e => { logError('Crashed:', e); shutdown('Crash', 1); });
process.on('unhandledRejection', e => { logError('Crashed (unhandled promise rejection):', e); shutdown('Crash', 1); });

// With TASK_LINK_BASE and REDIRECT_API_TOKEN set, tell the redirect service where this server is,
// so the printed task QR codes follow it to a new IP or port without editing anything on Vercel.
async function announceToRedirect() {
    const base = (process.env.TASK_LINK_BASE || '').trim().replace(/\/+$/, '');
    const token = process.env.REDIRECT_API_TOKEN;
    if (!base || !token) return;
    try {
        const res = await fetch(`${base}/api/url`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ API_TOKEN: token, url: baseUrl() }),
            signal: AbortSignal.timeout(10000)
        });
        if (res.ok) logDebug(`Redirect service now sends task QR scans to ${baseUrl()}`);
        else logWarn(`Redirect service refused the address update (HTTP ${res.status}${res.status === 401 ? ', check REDIRECT_API_TOKEN' : ''}). Task QR codes may point at an old address.`);
    } catch (e) {
        logWarn(`Could not reach the redirect service at ${base} (${e.message}). Task QR codes may point at an old address.`);
    }
}

httpServer.listen(PORT, () => {
    logDebug(`Server connected. Express server running on ${protocol}://${IP}:${PORT}`);
    alarmVoice.warmUp().catch(e => logError('Alarm voice:', e));
    announceToRedirect();
    loadTaskLibrary().then(lib => {
        const label = u => u.steps.length === 1 ? u.id
            : u.tasks.map(id => { const t = lib.byId.get(id); return t.repeat > 1 ? `${id} x${t.repeat}` : id; }).join(' > ');
        const usable = eligibleUnits(lib);
        const off = lib.tasks.filter(t => !t.enabled);
        const blocked = lib.units.filter(u => !u.usable && !(u.tasks.length === 1 && !lib.byId.get(u.tasks[0]).enabled));
        logDebug(`Tasks loaded from minigames/: ${usable.map(label).join(', ') || 'none'} (QR links in tasks.txt)`);
        if (off.length) logDebug(`Switched off in tasks.json: ${off.map(t => t.id).join(', ')}`);
        if (blocked.length) logWarn(`Not handed out: ${blocked.map(u => `${label(u)} (${u.problem})`).join(', ')}`);
        // Locations are per QR code: a repeating task has one per code.
        const codes = lib.tasks.filter(t => t.enabled).flatMap(t => t.steps.map(s => ({ t, s })));
        const fromMeta = codes.filter(c => c.s.locationFrom === 'meta');
        const none = codes.filter(c => !c.s.location);
        if (fromMeta.length || none.length) {
            logWarn(`${fromMeta.length + none.length} of ${codes.length} QR codes have no location in tasks.json.`
                + (fromMeta.length ? ` Using the minigame's <meta name="location"> for ${fromMeta.length}: ${fromMeta.map(c => `${c.s.label} (${c.s.location})`).join(', ')}.` : '')
                + (none.length ? ` No location at all for ${none.length}: ${none.map(c => c.s.label).join(', ')} - players will see them without one.` : ''));
        }
    });
});
