// Emergency meetings: gathering, voting and the result.
import { logDebug, logError } from './log.js';
import { io } from './core.js';
import { state } from './state.js';
import { loadGame, saveGame } from './store.js';
import { pidOf } from './players.js';
import { alarmVoice, commsRestoredSound } from './sounds.js';
import { clearCommsFor, commsSabotaged, sabCooldownTime } from './sabotage.js';
import { evaluateWinConditions } from './win.js';

// The game ended: a meeting that was gathering or voting is over too.
export function closeMeeting(gs) {
    gs.emergencyMeeting = false;
    gs.emergencyMeetingEndTime = 0;
    gs.meetingReport = null;
    gs.meetingGather = null;
    emergencyVotes = Object.create(null);
}

let emergencyMeetingTimer = null;
export let emergencyVotes = Object.create(null);

export function clearEmergencyMeetingTimer() {
    if (emergencyMeetingTimer) {
        logDebug("Clearing emergency meeting timer.");
        clearTimeout(emergencyMeetingTimer);
        emergencyMeetingTimer = null;
    }
}

export function buildEmergencyRoster(data) {
    return Object.entries(data.players).map(([id, p]) => ({
        id: pidOf(id),
        name: p.username,
        dead: p.alive === false,
        voted: Object.hasOwn(emergencyVotes, id)
    }));
}

export function tallyEmergencyVotes() {
    const tally = {};
    for (const target of Object.values(emergencyVotes)) {
        tally[target] = (tally[target] || 0) + 1;
    }
    return tally;
}

export function emergencyVoterIds(data) {
    return Object.keys(data.players).filter(id => {
        const p = data.players[id];
        return p.alive !== false && p.role !== 'dummy';
    });
}

// Players who can be named in a body report: everyone but the reporter, minus the dead whose
// death is already public (ejected, or shown crossed out at an earlier meeting).
// Whether someone is really dead is only checked when the report is made - the client is
// trusted not to probe it.
export function reportCandidates(data, reporterId) {
    return Object.entries(data.players)
        .filter(([id, p]) => id !== reporterId && !(p.alive === false && !p.body))
        .map(([id, p]) => ({ id: pidOf(id), name: p.username }));
}

// report: { reporterId, bodyId } for a reported body, or nothing for the emergency button.
// Returns '' when the meeting started, or the reason it didn't.
export async function startEmergencyMeeting(report) {
    const data = await loadGame();

    if (!data.gameState.started || data.gameState.impostorsWon || data.gameState.crewmatesWon) {
        logDebug("Emergency meeting rejected: Game not actively running.");
        if (!report) io.emit('Err', { error: 'cannot call an emergency meeting right now' });
        return 'The game is not running';
    }

    if (data.gameState.emergencyMeeting) {
        logDebug("Emergency meeting rejected: Meeting already underway.");
        return 'A meeting is already underway';
    }

    if (data.activeSabotages.o2.depleted || data.activeSabotages.reactor.meltdown) {
        logDebug("Emergency meeting rejected: Crisis is underway.");
        return 'The ship is in crisis';
    }
    if (!report && commsSabotaged(data)) {
        logDebug("Emergency meeting rejected: comms are sabotaged.");
        return 'Communications are sabotaged';
    }

    if (report) {
        const reporter = data.players[report.reporterId], body = data.players[report.bodyId];
        if (!reporter || reporter.alive === false) return 'Dead players cannot report';
        if (!body || report.bodyId === report.reporterId) return 'Unknown player';
        if (body.alive !== false) return `${body.username} is not dead`;
        if (!body.body) return `${body.username}'s body was already found`;
        data.gameState.meetingReport = { reporterId: pidOf(report.reporterId), reporter: reporter.username, bodyId: pidOf(report.bodyId), body: body.username };
        logDebug(`${reporter.username} reported ${body.username}'s body.`);
    } else {
        data.gameState.meetingReport = null;
    }
    // every meeting clears the bodies: the dead are public from here on, and can't be reported again
    for (const p of Object.values(data.players)) if (p.body) p.body = false;

    // First everyone comes to the emergency room: the meeting (and its countdown) starts once every
    // living player has tapped "I'm present" on their tablet. Tasks, kills and sabotage are off meanwhile.
    logDebug("Emergency meeting called: gathering.");
    clearEmergencyMeetingTimer();
    emergencyVotes = Object.create(null);

    data.gameState.emergencyMeeting = true;
    data.gameState.emergencyMeetingEndTime = 0;
    data.gameState.meetingGather = { calledAt: Date.now(), present: [] };
    const commsFixed = clearCommsFor(data);
    state.meetingCalling = true;   // the stations' meeting alarm (saveGame tells them)
    await saveGame(data);
    if (commsFixed) {
        io.emit('comms_state', { down: false });
        commsRestoredSound(data);
        io.emit('sabotage_fixed', { type: 'comms' });
        io.emit('sabotage_cooldown', { endTime: sabCooldownTime });
    }
    const view = gatherView(data);
    alarmVoice.meetingStart(report ? 'report' : 'button', gatherCounts(view)).catch(e => logError('Meeting call:', e));
    io.emit('meeting_gather', view);
    io.emit('game_data_request', data.gameState);
    await checkGathered(data);
    return '';
}

// The living players who have to check in (ghosts don't), and who already has.
export function gatherView(data) {
    const g = data.gameState.meetingGather;
    if (!g) return null;
    return {
        calledAt: g.calledAt,
        elapsed: Date.now() - g.calledAt,   // the tablets' clocks needn't match the server's
        report: data.gameState.meetingReport,
        players: emergencyVoterIds(data).map(id => ({ id: pidOf(id), name: data.players[id].username, present: g.present.includes(pidOf(id)) }))
    };
}
function gatherCounts(view) {
    const players = (view && view.players) || [];
    return { present: players.filter(p => p.present).length, total: players.length };
}
// Someone checked in (or left): tell the tablets and the emergency station, and keep the spoken count current.
export function announceGather(data) {
    const view = gatherView(data);
    alarmVoice.meetingCounts(gatherCounts(view));
    io.emit('meeting_gather', view);
}
// Everyone's here: the meeting starts. Called after every check-in, and whenever a player leaves or dies.
export async function checkGathered(data) {
    const g = data.gameState.meetingGather;
    if (!data.gameState.emergencyMeeting || !g || !data.gameState.started) return false;
    if (!emergencyVoterIds(data).every(id => g.present.includes(pidOf(id)))) return false;
    await beginMeeting(data);
    return true;
}
export async function beginMeeting(data) {
    logDebug("Everyone is present: emergency meeting started.");
    const countdown = state.emergencyCountdownSeconds;
    const endTime = Date.now() + (countdown * 1000);
    data.gameState.meetingGather = null;
    data.gameState.emergencyMeetingEndTime = endTime;
    state.meetingCalling = false;
    alarmVoice.meetingEnd();
    await saveGame(data);

    io.emit('emergency_ack', { countdown, endTime, players: buildEmergencyRoster(data), report: data.gameState.meetingReport });
    io.emit('game_data_request', data.gameState);

    emergencyMeetingTimer = setTimeout(async () => {
        logDebug("Emergency meeting timer concluded.");
        emergencyMeetingTimer = null;
        await resolveEmergencyMeeting({ votes: tallyEmergencyVotes() });
    }, countdown * 1000);
}

export async function resolveEmergencyMeeting(resultData) {
    const data = await loadGame();

    if (!data.gameState.emergencyMeeting) {
        return;
    }

    clearEmergencyMeetingTimer();

    data.gameState.emergencyMeeting = false;
    data.gameState.emergencyMeetingEndTime = 0;
    data.gameState.meetingReport = null;
    data.gameState.meetingGather = null;
    emergencyVotes = Object.create(null);

    const votes = (resultData && typeof resultData.votes === 'object' && resultData.votes) ? resultData.votes : {};
    const entries = Object.entries(votes).filter(([, count]) => typeof count === 'number' && count > 0);

    let ejectedId = null;
    let _result = "tie"; // Default result if votes are empty or tied

    if (entries.length > 0) {
        const topCount = Math.max(...entries.map(([, count]) => count));
        const topEntries = entries.filter(([, count]) => count === topCount);

        // If there's a single winner
        if (topEntries.length === 1) {
            const winner = topEntries[0][0];
            
            if (winner === 'skip') {
                _result = "skip";
            } else {
                _result = "ejection";
                ejectedId = winner;
            }
        } else {
            // Multiple top vote-getters = Tie
            _result = "tie";
        }
    }

    // Process ejection if valid player
    if (ejectedId && data.players[ejectedId] && data.players[ejectedId].alive) {
        data.players[ejectedId].alive = false;
        data.gameState.alivePlayers = Math.max(0, data.gameState.alivePlayers - 1);
        if (data.players[ejectedId].impostor) {
            data.gameState.aliveImpostors = Math.max(0, data.gameState.aliveImpostors - 1);
        }

        evaluateWinConditions(data, {
            crewWin: "THE CREW EJECTED EVERY IMPOSTOR",
            impostorWin: "THE IMPOSTORS OVERWHELMED THE CREW"
        });
    }

    data.gameState.lastEjection = {
        result: _result,
        playerId: ejectedId ? pidOf(ejectedId) : null,
        playerName: ejectedId && data.players[ejectedId] ? data.players[ejectedId].username : null,
        wasImpostor: ejectedId && data.players[ejectedId] ? !!data.players[ejectedId].impostor : null
    };

    await saveGame(data);
    
    // FIXED: Calculate cooldown duration and convert to absolute end-timestamp
    const cooldownSeconds = data.settings.emergencyCooldown;
    state.cooldownTime = Date.now() + (cooldownSeconds * 1000);

    // Only the ejected player's role is revealed - never anyone else's.
    const ejectedPlayer = ejectedId && data.players[ejectedId] ? data.players[ejectedId] : null;
    io.emit('emergency_result', {
        ejected: ejectedId ? pidOf(ejectedId) : null,
        ejectedPlayer: ejectedPlayer ? { username: ejectedPlayer.username, impostor: !!ejectedPlayer.impostor } : null,
        impostorsRemaining: data.gameState.aliveImpostors,
        gameState: data.gameState,
        result: _result,
        cooldownEndTime: state.cooldownTime
    });

    // Always broadcast the fresh game state - alive/impostor counts and the
    // emergencyMeeting flag just changed regardless of whether anyone won.
    io.emit('game_data_request', data.gameState);

    if (!data.gameState.started && (data.gameState.crewmatesWon || data.gameState.impostorsWon)) {
        io.emit('game_over', {
            winner: data.gameState.crewmatesWon ? 'crewmates' : 'impostors',
            reason: 'emergency_meeting'
        });
    }
}
