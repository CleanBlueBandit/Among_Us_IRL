// The floor plan (map/map.json): reading and checking it.
import path from 'path';
import { ROOT } from '../scripts/taskStore.js';
import fs from 'fs/promises';
import { logError } from './log.js';
import { isHostSession } from './players.js';
import { stepName } from './tasks.js';

// Read by the fuel_engine minigame: the tank counts as filled once this player has done every step
// before fuel_engine in its task (normally refuel_tank, bound to it in tasks.json).
// ---- floor plan editor (host only) ---------------------------------------------------------------
// The host draws the building in the editor (public/editor/). Saving checks the plan with the same rules
// the editor shows (public/editor/geometry.js), writes map/map.json, and updates tasks.json: every task
// placed in a room is switched on with that room as its location, every task left off the plan is
// switched off.
export const MAP_DIR = path.join(ROOT, 'map');
export const MAP_FILE = path.join(MAP_DIR, 'map.json');
export const REF_DIR = path.join(MAP_DIR, 'refs');
export const REF_NAME = /^[a-f0-9]{24}\.(png|jpg|webp|gif|svg)$/;
export const REF_TYPES = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif', 'image/svg+xml': 'svg' };

export function isHostRequest(req, data) {
    return isHostSession(data, req.cookies.session);
}

export async function readPlan() {
    try {
        return JSON.parse(await fs.readFile(MAP_FILE, 'utf-8'));
    } catch (e) {
        if (e.code !== 'ENOENT') logError('Could not read map/map.json:', e);
        return null;
    }
}

// Every task as the editor sees it: a unit (a single task, a bound chain or a repeating task) and its
// parts, one per QR code.
// Places on the plan that aren't tasks: the sabotage devices and the emergency button. Optional; shown on
// the tablets' map (O2 and reactor only while sabotaged).
const STATIONS = [
    { code: 'station:emergency', name: 'Emergency button' },
    { code: 'station:o2', name: 'O2 station' },
    { code: 'station:reactor', name: 'Reactor station' }
];

export function editorUnits(library) {
    return [...library.units.map(u => {
        const tasks = u.tasks.map(id => library.byId.get(id));
        const name = tasks.map(t => (t.repeat > 1 ? `${t.name} ×${t.repeat}` : t.name)).join(' → ');
        return {
            id: u.id, name, problem: u.usable ? '' : (tasks.every(t => !t.enabled) ? '' : u.problem),
            parts: u.steps.map(s => {
                const t = library.byId.get(s.task);
                return { code: t.steps[s.n - 1].label, task: s.task, name: stepName(t, s.n) };
            })
        };
    }), ...STATIONS.map(st => ({ id: st.code, name: st.name, station: true, problem: '', parts: [{ code: st.code, name: st.name }] }))];
}

// Strict shape check of a plan coming from the browser. Throws with a message on anything unexpected.
export function sanitizePlan(raw) {
    const fail = m => { throw new Error(m); };
    const id = v => (typeof v === 'string' && /^[\w-]{1,40}$/.test(v) ? v : fail('Bad id.'));
    const text = (v, max) => (typeof v === 'string' && v.length <= max ? v : fail('Bad text.'));
    const num = v => (typeof v === 'number' && Number.isFinite(v) && Math.abs(v) < 1e6 ? v : fail('Bad number.'));
    const pt = v => (Array.isArray(v) && v.length === 2 ? [num(v[0]), num(v[1])] : fail('Bad point.'));
    const group = v => (v === undefined || v === null ? undefined : id(v));
    const list = (v, max) => (Array.isArray(v) && v.length <= max ? v : fail('Too many items.'));
    if (!raw || typeof raw !== 'object') fail('No plan.');
    return {
        version: 1,
        floors: list(raw.floors, 50).map(f => ({
            id: id(f.id),
            name: text(f.name, 60),
            reference: f.reference ? {
                file: REF_NAME.test(f.reference.file) ? f.reference.file : fail('Bad reference image.'),
                x: num(f.reference.x), y: num(f.reference.y), w: num(f.reference.w), h: num(f.reference.h),
                opacity: Math.max(0, Math.min(1, num(f.reference.opacity))), visible: f.reference.visible !== false
            } : null,
            lines: list(f.lines, 5000).map(l => ({ id: id(l.id), type: l.type === 'door' ? 'door' : 'wall', a: pt(l.a), b: pt(l.b), group: group(l.group) })),
            rooms: list(f.rooms, 1000).map(r => ({ id: id(r.id), name: r.void === true ? '' : text(r.name, 60), at: pt(r.at), group: group(r.group), ...(r.void === true ? { void: true } : {}) })),
            pins: list(f.pins, 1000).map(p => ({ id: id(p.id), code: text(p.code, 80), at: pt(p.at), group: group(p.group) }))
        }))
    };
}
