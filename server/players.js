// Players: their public ids and views, names, removing someone, coming back after a restart.
import crypto from 'crypto';
import { logDebug } from './log.js';
import { io } from './core.js';
import { loadGame, saveGame, withGameLock } from './store.js';
import { announceGather, buildEmergencyRoster, checkGathered, emergencyVoterIds, emergencyVotes, resolveEmergencyMeeting, tallyEmergencyVotes } from './meetings.js';
import { evaluateTaskWin, evaluateWinConditions } from './win.js';

export const isOnline = s => (io.sockets.adapter.rooms.get(s) || new Set()).size > 0;

// ---- Coming back after a restart ----
// A restart marks every player (except the host and test players) as not back yet. Opening the lobby
// brings them back. Whoever still isn't back when the host starts the next game is taken out, and a
// new player who picks the name of someone not back yet takes their place.
export function markReturning(data) {
    for (const id of Object.keys(data.players)) {
        const p = data.players[id];
        if (id !== data.hostSession && p.role !== 'dummy') p.returning = true;
        else delete p.returning;
    }
    syncReturning(data);
}
// The names shown in the host lobby as not back yet.
export function syncReturning(data) {
    data.gameState.returning = Object.values(data.players).filter(p => p.returning).map(p => p.username);
}
// Sessions taken out of the game by the host ('kicked'), at the start for not coming back ('offline'),
// or by someone joining with their name ('replaced'), so their pages can say why when they come back.
// Only kept while the server runs.
export const removedSessions = new Map();
function markRemoved(session, reason) {
    removedSessions.set(session, reason);
    if (removedSessions.size > 500) removedSessions.delete(removedSessions.keys().next().value);
}

// ---- What other clients may see ----
// A player's id in game.json is their login session (the cookie). It never leaves the server:
// everyone else sees a public id derived from it. The secret is per server run, so public ids
// stay stable for as long as the server is up.
const PID_SECRET = crypto.randomBytes(32);
export function pidOf(session) {
    return crypto.createHmac('sha256', PID_SECRET).update(String(session)).digest('base64url').slice(0, 16);
}
export function sessionOfPid(data, pid) {
    if (typeof pid !== 'string' || !pid) return null;
    return Object.keys(data.players).find(id => pidOf(id) === pid) || null;
}
// A player's own data, as sent to that player: the session is swapped for the public id.
export function selfView(session, player) {
    return player ? { ...player, id: pidOf(session) } : player;
}

// The host is the session that logged in with the host password (data.hostSession). It is never
// sent to clients; gameState.host is only the host's name, for display. Names are not identity:
// anyone can pick any name.
export function isHostSession(data, session) {
    return typeof session === 'string' && !!session && session === data.hostSession && !!data.players[session];
}

// A player name: a string, trimmed, 1-24 characters, no control characters, no < or >.
// Returns the clean name, or { error } when it can't be used.
const NAME_MAX = 24;
export function cleanName(raw, fallback, data, exceptSession) {
    if (raw !== undefined && raw !== null && typeof raw !== 'string') return { error: 'That name is not valid.' };
    const name = (raw || '').replace(/[\u0000-\u001f\u007f<>]/g, '').replace(/\s+/g, ' ').trim() || fallback;
    if ([...name].length > NAME_MAX) return { error: `Names can be at most ${NAME_MAX} characters.` };
    const key = name.toLocaleLowerCase();
    const taken = Object.keys(data.players).some(id => id !== exceptSession && String(data.players[id].username || '').toLocaleLowerCase() === key);
    if (taken) return { error: 'Someone in the game already has that name. Pick another one.' };
    return { name };
}

// Take a player out of the game: they logged out, or the host removed them. Keeps the task and
// alive counters, the meeting (votes, who is present) and the win checks right. The caller saves,
// then calls afterPlayerRemoved().
export function removePlayer(data, session) {
    const leavingPlayer = data.players[session];
    if (!leavingPlayer) return false;
    // Only decrement alive-related counters if this player was actually still alive.
    const wasAlive = leavingPlayer.alive !== false;
    if (data.gameState.started && !leavingPlayer.impostor) {
        data.gameState.totalTasks = Math.max(0, data.gameState.totalTasks - (leavingPlayer.totalTasks || 0));
        data.gameState.completedTasks = Math.max(0, data.gameState.completedTasks - (leavingPlayer.tasksCompleted || 0));
    }
    delete data.players[session];
    data.gameState.playerCount = Math.max(0, data.gameState.playerCount - 1);

    // The meeting: their vote goes, votes for them count as skips, and they're no longer waited for.
    delete emergencyVotes[session];
    for (const voter of Object.keys(emergencyVotes)) if (emergencyVotes[voter] === session) emergencyVotes[voter] = 'skip';
    const g = data.gameState.meetingGather;
    if (g && Array.isArray(g.present)) g.present = g.present.filter(pid => pid !== pidOf(session));

    if (wasAlive) {
        data.gameState.alivePlayers = Math.max(0, data.gameState.alivePlayers - 1);
        if (leavingPlayer.impostor) {
            data.gameState.aliveImpostors = Math.max(0, data.gameState.aliveImpostors - 1);
        }
        evaluateWinConditions(data, {      // only acts while a game is running
            crewWin: "THE CREW ELIMINATED EVERY IMPOSTOR",
            impostorWin: "THE IMPOSTORS OVERWHELMED THE CREW"
        });
    }
    evaluateTaskWin(data);
    syncReturning(data);
    return true;
}
// Tell everyone after a removal has been saved: new counts, the meeting moving on, or the game ending.
export async function afterPlayerRemoved(data) {
    const gs = data.gameState;
    io.emit('game_data_request', gs);
    if (gs.started && gs.emergencyMeeting) {
        if (gs.meetingGather) {                 // one fewer to wait for
            announceGather(data);
            await checkGathered(data);
        } else {
            io.emit('emergency_vote_update', { players: buildEmergencyRoster(data) });
            const required = emergencyVoterIds(data);
            if (required.length > 0 && required.every(id => Object.hasOwn(emergencyVotes, id))) {
                logDebug("Everyone left has voted. Resolving emergency meeting early.");
                await resolveEmergencyMeeting({ votes: tallyEmergencyVotes() });
            }
        }
    }
    if (!gs.started && (gs.crewmatesWon || gs.impostorsWon)) {
        io.emit('game_over', {
            winner: gs.crewmatesWon ? 'crewmates' : 'impostors',
            reason: 'disconnect'
        });
    }
}
// Send a removed player's open pages to the start page, then close their connections.
export function sendAway(session, reason) {
    markRemoved(session, reason);
    io.to(session).emit('kicked', { reason });
    setTimeout(() => io.in(session).disconnectSockets(true), 1500);
}

// A player opened the lobby after a restart: they're back for the next game.
export async function comeBack(session) {
    await withGameLock(async () => {
        const data = await loadGame();
        const p = data.players[session];
        if (!p || !p.returning) return;
        delete p.returning;
        syncReturning(data);
        await saveGame(data);
        logDebug(`${p.username} is back in the lobby.`);
        io.emit('game_data_request', data.gameState);
    });
}

// ---- Players (host only): who is in the game, who is connected, and removing someone ----
export function playersAdminView(data) {
    return Object.keys(data.players).map(id => {
        const p = data.players[id], dummy = p.role === 'dummy';
        return { id: pidOf(id), name: p.username, host: id === data.hostSession, dummy, online: dummy ? null : isOnline(id), returning: !!p.returning };
    });
}
