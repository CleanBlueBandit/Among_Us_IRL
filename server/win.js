// Win checks: impostors outnumber the crew, all impostors gone, all tasks done.
import { clearAllSabotageTimers } from './sabotage.js';
import { clearEmergencyMeetingTimer, closeMeeting } from './meetings.js';

// Crew wins once every crewmate task is done. Impostor tasks are never part of the total.
export function evaluateTaskWin(data) {
    const gs = data.gameState;
    if (!gs.started || gs.totalTasks <= 0 || gs.completedTasks < gs.totalTasks) return false;

    gs.crewmatesWon = true;
    gs.impostorsWon = false;
    gs.started = false;
    gs.winCondition = "THE CREW COMPLETED EVERY TASK";
    clearAllSabotageTimers();
    clearEmergencyMeetingTimer();
    closeMeeting(gs);
    return true;
}

// Shared win-condition check, used by anything that can change alive/impostor counts
// (ejection, direct death reports, and players logging out mid-game). Consolidating
// this in one place also means the sabotage/meeting timers always get cleaned up
// consistently whenever the game actually ends, no matter what triggered the win.
export function evaluateWinConditions(data, messages = {}) {
    if (!data.gameState.started) return false;

    const aliveImpostors = data.gameState.aliveImpostors;
    const aliveCrew = Math.max(0, data.gameState.alivePlayers - aliveImpostors);

    if (aliveImpostors <= 0) {
        data.gameState.crewmatesWon = true;
        data.gameState.impostorsWon = false;
        data.gameState.started = false;
        data.gameState.winCondition = messages.crewWin || "THE CREW ELIMINATED EVERY IMPOSTOR";
    } else if (aliveImpostors >= aliveCrew) {
        data.gameState.impostorsWon = true;
        data.gameState.crewmatesWon = false;
        data.gameState.started = false;
        data.gameState.winCondition = messages.impostorWin || "THE IMPOSTORS OVERWHELMED THE CREW";
    } else {
        return false;
    }

    clearAllSabotageTimers();
    clearEmergencyMeetingTimer();
    closeMeeting(data.gameState);
    return true;
}
