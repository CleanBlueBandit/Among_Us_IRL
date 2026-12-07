// Routes: the host's Players page.
import path from 'path';
import { ROOT } from '../../scripts/taskStore.js';
import express from 'express';
import { logDebug } from '../log.js';
import { loadGame, saveGame, withGameLock } from '../store.js';
import { afterPlayerRemoved, isHostSession, playersAdminView, removePlayer, sendAway, sessionOfPid } from '../players.js';

const router = express.Router();

router.get('/players', async (req, res) => {
    const data = await loadGame();
    if (!isHostSession(data, req.cookies.session)) return res.redirect('/host');
    return res.sendFile(path.join(ROOT, 'public', 'players.html'));
});
router.get('/players/list', async (req, res) => {
    const data = await loadGame();
    if (!isHostSession(data, req.cookies.session)) return res.status(401).json({ error: 'Only the host can see this.' });
    res.set('Cache-Control', 'no-store');
    return res.json({ players: playersAdminView(data), started: !!data.gameState.started, over: !data.gameState.started && !!(data.gameState.crewmatesWon || data.gameState.impostorsWon) });
});
router.post('/players/kick', async (req, res) => {
    let result;
    await withGameLock(async () => {
        const data = await loadGame();
        if (!isHostSession(data, req.cookies.session)) { result = [401, { error: 'Only the host can remove players.' }]; return; }
        const target = sessionOfPid(data, req.body && req.body.id);
        if (!target) { result = [404, { error: 'That player is not in the game any more.' }]; return; }
        if (target === data.hostSession) { result = [400, { error: "You can't remove yourself. Use Leave instead." }]; return; }
        const name = data.players[target].username;
        removePlayer(data, target);
        await saveGame(data);
        logDebug(`Host removed ${name} from the game.`);
        sendAway(target, 'kicked');
        await afterPlayerRemoved(data);
        result = [200, { ok: true, name, players: playersAdminView(data) }];
    });
    return res.status(result[0]).json(result[1]);
});

export default router;
