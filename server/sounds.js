// Station sounds: which device plays what, the alarm voice and the win sound.
import path from 'path';
import { ROOT } from '../scripts/taskStore.js';
import fs from 'fs/promises';
import { createAlarmVoice } from '../scripts/alarmVoice.js';
import { logDebug, logError } from './log.js';
import { io } from './core.js';
import { state } from './state.js';
import { loadGame } from './store.js';
import { isOnline } from './players.js';
import { o2Fix, reactorFix } from './sabotage.js';

// ---- Station sounds: which server device plays which sound ----
// The host picks them in the lobby ("Station sounds"); kept in sounds.json, by role, so they survive a
// reset and a device swap. More than one station can play the same sound.
const SOUNDS = [
    { id: 'o2_alarm', label: 'O2 alarm', alarm: 'o2' },
    { id: 'reactor_alarm', label: 'Reactor alarm', alarm: 'reactor' },
    { id: 'crew_win', label: 'Crewmate win', win: 'crewmates' },
    { id: 'imp_win', label: 'Impostor win', win: 'impostors' },
    // plays once when communications go down (the recording glitches out by itself); `restored` plays
    // once on the same stations when they're back
    { id: 'comms_alarm', label: 'Communications error', url: '/sounds/critical_error_communications.mp3',
        restored: '/sounds/communications_restored.mp3' },
    // a meeting is called: the alarm, a spoken call to the emergency room and, now and then, how many are
    // there. Fades out once they all are.
    { id: 'meeting_alarm', label: 'Meeting call', alarm: 'meeting' }
];
export const SOUND_IDS = new Set(SOUNDS.map(s => s.id));
export const SOUND_ROLES = ['o2', 'reactor', 'emergency', 'comms'];
const DEFAULT_SOUND_ROUTES = { o2: ['o2_alarm'], reactor: ['reactor_alarm', 'crew_win', 'imp_win'], emergency: ['meeting_alarm'], comms: ['comms_alarm'] };
export const SOUNDS_FILE = path.join(ROOT, 'sounds.json');
// `known` lists the sounds the saved file already has a choice for; a sound added later starts on its
// default stations instead of on none.
export function cleanRoutes(r) {
    const out = {};
    const known = r ? (Array.isArray(r.known) ? r.known : ['o2_alarm', 'reactor_alarm', 'crew_win', 'imp_win']) : [];
    for (const role of SOUND_ROLES) {
        const list = r && Array.isArray(r[role]) ? r[role] : (r && r[role] !== undefined ? [] : DEFAULT_SOUND_ROUTES[role]);
        out[role] = SOUNDS.map(s => s.id).filter(id => known.includes(id) ? list.includes(id) : DEFAULT_SOUND_ROUTES[role].includes(id));
    }
    out.known = SOUNDS.map(s => s.id);
    return out;
}
// Called once at startup (server.js).
export async function loadSoundRoutes() {
    state.soundRoutes = cleanRoutes(null);
    try { state.soundRoutes = cleanRoutes(JSON.parse(await fs.readFile(SOUNDS_FILE, "utf-8"))); } catch (e) { /* no file yet: the defaults */ }
}
// The sessions of the server devices that play this sound.
function soundSessions(data, soundId) {
    return Object.entries(data.servers || {}).filter(([, role]) => (state.soundRoutes[role] || []).includes(soundId)).map(([s]) => s);
}

// Spoken O2 / reactor alarms (scripts/alarmVoice.js, tuned in voice.json). Lines go to the devices that
// play that alarm.
export const alarmVoice = createAlarmVoice({
    root: ROOT,
    send: async (type, event, payload) => {
        const data = await loadGame();
        for (const s of soundSessions(data, type + '_alarm')) io.to(s).emit(event, payload);
    },
    log: logDebug,
    logError
});
const ioEmitAll = io.emit.bind(io);
io.emit = (ev, ...args) => {
    if (ev === 'game_over') playWinSound(args[0]);
    return ioEmitAll(ev, ...args);
};

// ---- End of game: the win sound ----
// Played by every station set to play it. If a station is still announcing one of its alarms
// (e.g. "containment lost"), its sound waits until the line is over.
const WIN_SOUNDS = { crewmates: '/sounds/win_crewmates.mp3', impostors: '/sounds/win_impostors.mp3' };
let winSoundAt = 0;
async function playWinSound(info) {
    const url = info && WIN_SOUNDS[info.winner];
    if (!url || Date.now() - winSoundAt < 5000) return;   // one sound per game end
    winSoundAt = Date.now();
    try {
        const data = await loadGame();
        const sound = SOUNDS.find(s => s.win === info.winner);
        await Promise.all(soundSessions(data, sound.id).filter(isOnline).map(async s => {
            const alarms = SOUNDS.filter(a => a.alarm && state.soundRoutes[data.servers[s]].includes(a.id)).map(a => a.alarm);
            await Promise.all(alarms.map(t => alarmVoice.whenQuiet(t)));
            io.to(s).emit('win_sound', { winner: info.winner, url });
        }));
    } catch (e) {
        logError('Win sound:', e);
    }
}

// What each server device should be playing right now: its sounds, and which of its alarms are on
// (an alarm is on while its manual override runs). Sent on connect and whenever either changes.
const COMMS_SOUND = SOUNDS.find(s => s.id === 'comms_alarm');
export function stationSoundsFor(role) {
    const sounds = state.soundRoutes[role] || [];
    const on = { o2: !!o2Fix, reactor: !!reactorFix, meeting: state.meetingCalling };
    return { sounds, alarms: SOUNDS.filter(s => s.alarm && on[s.alarm] && sounds.includes(s.id)).map(s => s.alarm) };
}
// Communications went down: the error announcement, once.
export function commsErrorSound(data) {
    for (const s of soundSessions(data, COMMS_SOUND.id)) io.to(s).emit('play_sound', { id: COMMS_SOUND.id, url: COMMS_SOUND.url });
}
// Communications are back: the stations that played the error say so.
export function commsRestoredSound(data) {
    for (const s of soundSessions(data, COMMS_SOUND.id)) io.to(s).emit('play_sound', { id: 'comms_restored', url: COMMS_SOUND.restored });
}
export async function pushStationSounds(data) {
    try {
        data = data || await loadGame();
        for (const [s, role] of Object.entries(data.servers || {})) io.to(s).emit('station_sounds', stationSoundsFor(role));
    } catch (e) {
        logError('Station sounds:', e);
    }
}

// The host's "Station sounds" menu: every station, whether a device holds it, and what it plays.
export function stationSoundsView(data) {
    const stations = SOUND_ROLES.map(role => {
        const holders = Object.keys(data.servers || {}).filter(s => data.servers[s] === role);
        return { role, connected: holders.some(isOnline), held: holders.length > 0 };
    });
    return { sounds: SOUNDS.map(({ id, label }) => ({ id, label })), stations, routes: state.soundRoutes };
}
