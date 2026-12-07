// The game state: kept in memory, backed up to game.json; saving broadcasts what changed. And the game lock.
import fs from 'fs/promises';
import { renameSync, rmSync, writeFileSync } from 'fs';
import { DEFAULT_GAME_STATE, DEFAULT_SABOTAGES, DEFAULT_SETTINGS, GAME_FILE_EDITS, GAME_SAVE_INTERVAL } from './config.js';
import { logDebug, logError } from './log.js';
import { io } from './core.js';
import { selfView } from './players.js';
import { serversView } from './devices.js';
import { pushStationSounds } from './sounds.js';
import { commsSabotaged, sabEndTimeOf } from './sabotage.js';

// ---- Comms sabotage: the tablets go dark ----
// While comms are sabotaged the tablets show nothing but "Report body" and "I'm dead" (comms_state tells
// them). They still get all their data as usual; they just don't display it.
export let commsDown = false;

let gameLock = Promise.resolve();
export const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function withGameLock(fn) {
    const previous = gameLock;
    let release;
    gameLock = new Promise((resolve) => { release = resolve; });
    await previous;
    try {
        return await fn();
    } finally {
        release();
    }
}

// Players and servers are keyed by session cookie. Kept in objects with no prototype, so a cookie
// like "__proto__" or "constructor" can never look up a built-in and pass as a player.
export function bareMap(obj) {
    return Object.assign(Object.create(null), obj && typeof obj === 'object' ? obj : {});
}



// ---- The game lives in memory ----
// game.json is read once at startup. After that loadGame() and saveGame() only touch this copy, and the
// file is a backup: written every GAME_SAVE_INTERVAL seconds when something changed, and on shutdown or a
// crash. It's kept as JSON text, so every loadGame() still gets its own fresh object, exactly like reading
// the file did: changes only count once they're saved.
let gameJson = null;
let unsaved = false;      // changed since the last write to game.json
// With GAME_FILE_EDITS on, every change is written straight away, so a hand edit starts from the live game
// and no timed backup can overwrite it before it's reloaded.
const writeEveryChange = GAME_FILE_EDITS || GAME_SAVE_INTERVAL === 0;

// Called once at startup (server.js): a fresh install starts from default.json.
export async function openGameStore() {
    try {
        await fs.access("./game.json");
        logDebug(`game.json detected, proceeding.`);
    } catch {
        await fs.copyFile("./default.json", "./game.json");
        logDebug(`game.json missing, copying data from default.json`);
    }
    gameJson = await fs.readFile('./game.json', 'utf-8');
    if (GAME_FILE_EDITS) {
        logDebug(`GAME_FILE_EDITS is on: game.json is written on every change. After editing it, run "npm run reload-game" (or type "reload" here).`);
    } else if (writeEveryChange) {
        logDebug(`GAME_SAVE_INTERVAL is 0: game.json is written on every change.`);
    } else {
        setInterval(backupGame, GAME_SAVE_INTERVAL * 1000).unref();
        logDebug(`The game is kept in memory; game.json is written every ${GAME_SAVE_INTERVAL}s when it changed, and on shutdown.`);
    }
}

export async function loadGame() {
    try {
        
        const rawData = gameJson ?? await fs.readFile('./game.json', 'utf-8');
        const data = JSON.parse(rawData);

        if (!data.players) data.players = {};
        if (!data.gameState) data.gameState = { ...DEFAULT_GAME_STATE };
        else data.gameState = { ...DEFAULT_GAME_STATE, ...data.gameState };
        
        if (!data.activeSabotages) {
            data.activeSabotages = {
                o2: { ...DEFAULT_SABOTAGES.o2 },
                reactor: { ...DEFAULT_SABOTAGES.reactor }
            };
        }
        if (!data.activeSabotages.comms) data.activeSabotages.comms = { ...DEFAULT_SABOTAGES.comms };
        commsDown = commsSabotaged(data);
        data.players = bareMap(data.players);
        data.servers = bareMap(data.servers);
        // Older game.json files knew the host only by name: adopt that player's session once.
        if (!data.hostSession && data.gameState.host) {
            const ids = Object.keys(data.players).filter(id => data.players[id].username === data.gameState.host);
            if (ids.length === 1) data.hostSession = ids[0];
        }
        // Merge over the defaults so older game.json files (missing newer keys) still work.
        data.settings = { ...DEFAULT_SETTINGS, ...(data.settings || {}) };
        
        logDebug("data loaded");
        return data;
    } catch (error) {
        logError("Failed to load game.json, returning defaults.", error);
        return {
            players: bareMap(),
            gameState: { ...DEFAULT_GAME_STATE },
            activeSabotages: {
                o2: { ...DEFAULT_SABOTAGES.o2 },
                reactor: { ...DEFAULT_SABOTAGES.reactor }
            },
            servers: bareMap(),
            settings: { ...DEFAULT_SETTINGS }
        };
    }
}

// game.json is written to a temporary file first and then swapped in, so a loadGame() running at the
// same moment never reads a half-written file (that read used to fail and come back as an empty game:
// no players, no stations).
let saveSeq = 0;
async function writeGameFile(json) {
    const tmp = `./game.json.${process.pid}.${++saveSeq}.tmp`;
    await fs.writeFile(tmp, json, 'utf-8');
    for (let i = 0; ; i++) {
        try { await fs.rename(tmp, './game.json'); return; }
        catch (e) {
            // Windows refuses the swap while another read has the file open: try again a moment later
            if (i < 8 && (e.code === 'EPERM' || e.code === 'EACCES' || e.code === 'EBUSY')) { await new Promise(r => setTimeout(r, 15)); continue; }
            await fs.rm(tmp, { force: true }).catch(() => {});
            await fs.writeFile('./game.json', json, 'utf-8');
            return;
        }
    }
}

// One write at a time, in order, so an older copy never lands after a newer one.
let writing = Promise.resolve();
function queueWrite(json) {
    writing = writing.then(() => writeGameFile(json)).catch(e => { unsaved = true; logError('Writing game.json failed (will try again):', e); });
    return writing;
}

// GAME_FILE_EDITS: load game.json (edited by hand) into the running server, and send it to every page.
// A file that isn't valid JSON is refused, so the live game is never swapped for the defaults.
export async function reloadGameFromFile() {
    if (!GAME_FILE_EDITS) return { ok: false, message: 'Reloading is off. Set GAME_FILE_EDITS=true in .env and restart the server.' };
    return withGameLock(async () => {
        let text;
        try {
            text = await fs.readFile('./game.json', 'utf-8');
            JSON.parse(text);
        } catch (e) {
            return { ok: false, message: `game.json can't be loaded (${e.message}). The running game is unchanged.` };
        }
        gameJson = text;
        await saveGame(await loadGame());   // tidies it up like any load, and updates every page
        logDebug('Reloaded game.json (edited by hand).');
        return { ok: true, message: 'Reloaded game.json.' };
    });
}

// The timed backup: writes game.json if anything changed since the last write.
export async function backupGame() {
    if (!unsaved || gameJson === null) return;
    unsaved = false;
    await queueWrite(gameJson);
}

// On shutdown or a crash (server.js): there's no time to wait, so this writes synchronously.
export function flushGameSync() {
    if (!unsaved || gameJson === null) return;
    const tmp = `./game.json.${process.pid}.final.tmp`;
    try {
        writeFileSync(tmp, gameJson, 'utf-8');
        renameSync(tmp, './game.json');
    } catch (e) {
        try { rmSync(tmp, { force: true }); writeFileSync('./game.json', gameJson, 'utf-8'); } catch (e2) { console.error('Could not write game.json:', e2); return; }
    }
    unsaved = false;
}

export async function saveGame(data) {
    commsDown = commsSabotaged(data);
    gameJson = JSON.stringify(data, null, 2);
    if (writeEveryChange) await queueWrite(gameJson);
    else unsaved = true;
    pushStationSounds(data);   // the alarms follow the saved state
    io.emit('game_data_request', data.gameState);
    io.emit('servers_data_request', serversView(data.servers));

    const sabEndTime = sabEndTimeOf(data);


    // I know this is insecure, but i dont want to write multiple step handshakes and authentication
    io.emit('sabotage_data_request', { sData: data.activeSabotages, endTime: sabEndTime });
    // Each player has a private socket room named after their session id.
    for (const [playerId, player] of Object.entries(data.players)) {
        io.to(playerId).emit('player_data_request', selfView(playerId, player));
    }
    logDebug("data saved and brodcasted");
}
