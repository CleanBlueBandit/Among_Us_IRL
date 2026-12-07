// Settings from .env, the game defaults, and paths.
import path from 'path';
import { ROOT } from '../scripts/taskStore.js';
import 'dotenv/config';
import { logDebug, logError, logWarn } from './log.js';

export const btoActive = true;

export let PORT = process.env.PORT;
export let IP = process.env.IP;
export let host_pass = process.env.PASSWORD_HASH;
export let protocol = process.env.PROTOCOL;

let ic = 0;
if(!process.env.PORT){
    logError("PORT variable missing in .env, defaulting to 8080");
    PORT = 8080
    ic++;
}
if(!process.env.IP){
    logError("IP variable missing in .env, defaulting to localhost");
    IP = "localhost";
    ic++
}
if(!process.env.PASSWORD_HASH){
    logError("PASSWORD_HASH variable missing in .env, defaulting to the password \"Amogus\"");
    host_pass = "$2b$10$uKDD79durabBkvd2X6fH.OhkyPc4jW/jNiwoQwYBqM/FbLXJoI5.i";
    ic++;
}
if(!process.env.PROTOCOL){
    logError("PROTOCOL variable missing in .env, defaulting to http");
    protocol = "http";
    ic++;
}

if(ic > 0){
    logError(`${ic}/4 .env variables missing. (Did you create the .env file?)`);
}
else{
    logDebug("All .env variables present.");
}

// How often (in seconds) the game, kept in memory, is backed up to game.json. Optional, default 60.
// 0 writes game.json on every change instead.
export const GAME_SAVE_INTERVAL = (() => {
    const raw = (process.env.GAME_SAVE_INTERVAL ?? '').trim();
    if (raw === '') return 60;
    const n = Number(raw);
    if (!Number.isFinite(n) || n < 0) {
        logWarn(`GAME_SAVE_INTERVAL must be a number of seconds (0 or more), not "${raw}". Using 60.`);
        return 60;
    }
    return n;
})();

// GAME_FILE_EDITS=true: for testing by editing game.json by hand. game.json is then written on every
// change (so it always shows the live game), and `npm run reload-game` (or typing "reload" in the server's
// terminal) loads your edited file into the running server.
export const GAME_FILE_EDITS = /^(1|true|yes|on)$/i.test((process.env.GAME_FILE_EDITS ?? '').trim());

export const DEFAULT_SETTINGS = {
    impostors: 2,
    meltdownCountdown: 90,   // how long the crew has to fix a sabotage once the alarm goes off
    tasks: 5,
    emergencyCountdown: 120,
    emergencyCooldown : 30,
    sabotageCooldown: 60     // after a fix, before the impostors can sabotage again
};

export const DEFAULT_GAME_STATE = {
    started: false,
    winCondition: "",
    impostorsWon: false,
    crewmatesWon: false,
    emergencyMeeting: false,
    emergencyMeetingEndTime: 0,
    totalTasks: 0,
    completedTasks: 0,
    host: "",
    aliveImpostors: 0,
    playerCount: 0,
    alivePlayers: 0,
    lastEjection: null,
    meetingReport: null,  // { reporterId, reporter, bodyId, body } while a reported-body meeting runs
    meetingGather: null   // { calledAt, present: [player ids] } while everyone is coming to the emergency room
};


export const DEFAULT_SABOTAGES = {
    cooldown : 0,
    o2: { sabotaged: false, depleted: false, timeLeft: 0 },
    reactor: { sabotaged: false, meltdown: false, timeLeft: 0 },
    comms: { sabotaged: false, down: false, timeLeft: 0 }   // sabotaged during the delay, down once it hits
};

export function publicPath(fileName) {
    return path.join(ROOT, 'public', fileName + '.html');
}
