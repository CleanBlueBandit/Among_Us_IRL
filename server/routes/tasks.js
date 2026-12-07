// Routes: scanning a task QR code and completing the minigame.
import { renderTaskResultHtml } from '../../taskresult.js';
import express from 'express';
import { logDebug, logError } from '../log.js';
import { io } from '../core.js';
import { loadGame, saveGame, withGameLock } from '../store.js';
import { checkTaskScan, loadTaskLibrary, processTaskScan, renderMinigameHtml } from '../tasks.js';
import { commsSabotaged } from '../sabotage.js';
import { evaluateTaskWin } from '../win.js';

const router = express.Router();

// Players scan a QR code (links are in tasks.txt, made by the server) which opens /task/<token> in their browser.
// GET validates the scan but never changes state, so link previewers, QR apps and prefetching can't
// complete a task by accident. It then shows the task's minigame, which POSTs back to the same URL
// (via completeTask()) to actually complete the task.
const COMMS_TASK_OUTCOME = { accepted: false, status: 503, title: 'Communications sabotaged',
    message: 'No signal. Tasks are offline until communications are fixed.', next: '/dashboard' };
router.get("/task/:token", async (req, res) => {
    try {
        const data = await loadGame();
        if (commsSabotaged(data) && data.players[req.cookies.session]) {
            return res.status(503).send(renderTaskResultHtml(COMMS_TASK_OUTCOME));
        }
        const library = await loadTaskLibrary();
        const check = checkTaskScan(data, library, req.cookies.session, String(req.params.token || ''));
        if (check.outcome) {
            return res.status(check.outcome.status).send(renderTaskResultHtml(check.outcome));
        }
        return res.send(await renderMinigameHtml(check.libTask, String(req.params.token || '')));
    } catch (error) {
        logError("Error showing task page:", error);
        return res.status(500).send(renderTaskResultHtml({
            accepted: false, title: 'Task declined', message: 'Server error, try scanning again.', next: '/dashboard'
        }));
    }
});

router.post("/task/:token", async (req, res) => {
    let outcome;
    try {
        await withGameLock(async () => {
            const data = await loadGame();
            if (commsSabotaged(data) && data.players[req.cookies.session]) { outcome = COMMS_TASK_OUTCOME; return; }
            const library = await loadTaskLibrary();
            const session = req.cookies.session;

            outcome = processTaskScan(data, library, session, String(req.params.token || ''));
            logDebug(`Task scan by ${session || 'unknown'}: ${outcome.accepted ? 'ACCEPTED' : 'DECLINED'} - ${outcome.message}`);
            if (!outcome.accepted) return;

            const crewWon = evaluateTaskWin(data);
            await saveGame(data);
            io.emit('game_data_request', data.gameState);

            if (crewWon) {
                logDebug("All crew tasks completed. Crewmates win!");
                io.emit('game_over', { winner: 'crewmates', reason: 'tasks' });
            }
        });
    } catch (error) {
        logError("Error processing task scan:", error);
        outcome = { accepted: false, status: 500, title: 'Task declined', message: 'Server error, try scanning again.', next: '/dashboard' };
    }
    return res.status(outcome.status).send(renderTaskResultHtml(outcome));
});

export default router;
