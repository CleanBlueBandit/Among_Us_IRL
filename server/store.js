// game.json: loading, saving (and broadcasting what changed) and the game lock.
import fs from 'fs/promises';
import { DEFAULT_GAME_STATE, DEFAULT_SABOTAGES, DEFAULT_SETTINGS } from './config.js';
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



// Called once at startup (server.js): a fresh install starts from default.json.
export async function ensureGameFile() {
    try {
        await fs.access("./game.json");
        logDebug(`game.json detected, proceeding.`);
    } catch {
        await fs.copyFile("./default.json", "./game.json");
        logDebug(`game.json missing, copying data from default.json`);
    }
}

export async function loadGame() {
    try {
        
        const rawData = await fs.readFile('./game.json', 'utf-8');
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

export async function saveGame(data) {
    commsDown = commsSabotaged(data);
    await writeGameFile(JSON.stringify(data, null, 2));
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
