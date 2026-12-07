// Routes: the floor plan editor and the tablets' map.
import path from 'path';
import { ROOT, updateTaskConfig } from '../../scripts/taskStore.js';
import express from 'express';
import fs from 'fs/promises';
import crypto from 'crypto';
import { validatePlan } from '../../public/editor/geometry.js';
import { logDebug, logError } from '../log.js';
import { loadGame, withGameLock } from '../store.js';
import { loadTaskLibrary } from '../tasks.js';
import { commsSabotaged } from '../sabotage.js';
import { MAP_DIR, MAP_FILE, REF_DIR, REF_NAME, REF_TYPES, editorUnits, isHostRequest, readPlan, sanitizePlan } from '../floorplan.js';

const router = express.Router();

router.get("/floorplan", async (req, res) => {
    const data = await loadGame();
    if (!isHostRequest(req, data)) return res.redirect('/host');
    return res.sendFile(path.join(ROOT, 'public', 'editor', 'floorplan.html'));
});

router.get("/floorplan/data", async (req, res) => {
    const data = await loadGame();
    if (!isHostRequest(req, data)) return res.status(401).json({ error: 'Only the host can edit the floor plan.' });
    const library = await loadTaskLibrary();
    return res.json({ plan: await readPlan(), units: editorUnits(library), gameRunning: !!data.gameState.started });
});

router.post("/floorplan/reference", express.raw({ type: Object.keys(REF_TYPES), limit: '15mb' }), async (req, res) => {
    const data = await loadGame();
    if (!isHostRequest(req, data)) return res.status(401).json({ error: 'Only the host can edit the floor plan.' });
    const ext = REF_TYPES[(req.headers['content-type'] || '').split(';')[0].trim()];
    if (!ext || !Buffer.isBuffer(req.body) || !req.body.length) return res.status(400).json({ error: 'Send a PNG, JPG, WebP, GIF or SVG image.' });
    await fs.mkdir(REF_DIR, { recursive: true });
    const file = `${crypto.randomBytes(12).toString('hex')}.${ext}`;
    await fs.writeFile(path.join(REF_DIR, file), req.body);
    return res.json({ file });
});

router.get("/floorplan/ref/:file", async (req, res) => {
    const data = await loadGame();
    if (!isHostRequest(req, data)) return res.sendStatus(401);
    if (!REF_NAME.test(req.params.file)) return res.sendStatus(404);
    res.set('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; img-src data:");
    return res.sendFile(path.join(REF_DIR, req.params.file), err => { if (err && !res.headersSent) res.sendStatus(404); });
});

router.post("/floorplan/save", express.json({ limit: '5mb' }), async (req, res) => {
    try {
        let result;
        await withGameLock(async () => {
            const data = await loadGame();
            if (!isHostRequest(req, data)) { result = { status: 401, body: { error: 'Only the host can edit the floor plan.' } }; return; }
            if (data.gameState.started) { result = { status: 409, body: { error: 'A game is running. Save the floor plan after it ends.' } }; return; }
            let plan;
            try { plan = sanitizePlan(req.body && req.body.plan); }
            catch (e) { result = { status: 400, body: { error: `The plan could not be read: ${e.message}` } }; return; }

            const library = await loadTaskLibrary();
            const units = editorUnits(library);
            const { problems, placements } = validatePlan(plan, units);
            if (problems.length) { result = { status: 422, body: { error: 'The plan has problems.', problems } }; return; }

            // map/map.json, written whole and then swapped in
            await fs.mkdir(MAP_DIR, { recursive: true });
            await fs.writeFile(MAP_FILE + '.tmp', JSON.stringify(plan, null, 1), 'utf-8');
            await fs.rename(MAP_FILE + '.tmp', MAP_FILE);
            const usedRefs = new Set(plan.floors.map(f => f.reference && f.reference.file).filter(Boolean));
            try {
                for (const f of await fs.readdir(REF_DIR)) if (REF_NAME.test(f) && !usedRefs.has(f)) await fs.unlink(path.join(REF_DIR, f));
            } catch (e) { if (e.code !== 'ENOENT') logError('Could not tidy map/refs:', e); }

            // tasks.json: placed -> on, with the room as location; not placed -> off
            const manyFloors = plan.floors.length > 1;
            const where = code => { const p = placements.get(code); return p ? (manyFloors ? `${p.room}, ${p.floorName}` : p.room) : null; };
            const updates = {}, enabled = [], disabled = [];
            for (const t of library.tasks) {
                const spots = t.steps.map(st => where(st.label));
                const on = spots.every(Boolean);
                updates[t.id] = on ? { enabled: true, location: t.repeat > 1 ? spots : spots[0] }
                    : { enabled: false, location: t.repeat > 1 ? t.steps.map(st => (st.locationFrom === 'tasks.json' ? st.location : '')) : (t.steps[0].locationFrom === 'tasks.json' ? t.steps[0].location : '') };
                (on ? enabled : disabled).push(t.id);
            }
            await updateTaskConfig(updates);
            logDebug(`Floor plan saved: ${plan.floors.length} floor(s); tasks on: ${enabled.join(', ') || 'none'}; off: ${disabled.join(', ') || 'none'}.`);
            result = { status: 200, body: { ok: true, enabled, disabled } };
        });
        return res.status(result.status).json(result.body);
    } catch (error) {
        logError('Error saving the floor plan:', error);
        return res.status(500).json({ error: 'Server error while saving. Nothing was changed.' });
    }
});

// ---- the tablets' map ----------------------------------------------------------------------------
// Everything a player's map needs: walls, doors and room names (never the reference images or other
// players' tasks), the station pins, the player's own tasks with their pins, and the sabotage state.
router.get("/map/data", async (req, res) => {
    const data = await loadGame();
    const player = req.cookies.session ? data.players[req.cookies.session] : null;
    if (!player) return res.status(401).json({ error: 'Join the game first.' });
    if (commsSabotaged(data)) return res.status(503).json({ error: 'Communications sabotaged', comms: true });
    const plan = await readPlan();
    const floors = plan ? plan.floors.map(f => ({
        id: f.id, name: f.name,
        lines: f.lines.map(l => ({ type: l.type, a: l.a, b: l.b })),
        rooms: f.rooms.map(r => (r.void ? { name: '', at: r.at, void: true } : { name: r.name, at: r.at }))
    })) : [];
    const stations = [];
    if (plan) for (const f of plan.floors) for (const p of f.pins) {
        if (p.code.startsWith('station:')) stations.push({ kind: p.code.slice(8), floor: f.id, at: p.at });
    }
    res.set('Cache-Control', 'no-store');
    return res.json({
        floors, stations,
        me: { tasks: player.tasks || [], lastScan: player.lastScan || null },
        sabotage: data.activeSabotages
    });
});

export default router;
