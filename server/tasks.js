// Tasks: picking them at game start and checking a scanned QR code.
import { MINIGAMES_DIR, readLibrary } from '../scripts/taskStore.js';
import fs from 'fs/promises';
import path from 'path';
import { logError } from './log.js';

// Tasks are the .html files in the minigames/ folder (see scripts/taskStore.js). tasks.json can make a
// minigame repeat (several QR codes, done in order) and bind minigames into chains. Either way the
// player is handed "units", and each unit counts as ONE task.
//
// player.tasks entries (one per unit) keep the shape the tablets draw: { id, name, location, done },
// where name/location are those of the step the player has to do next. Plus:
//   steps: [{ task, n, of, name, location, done }]   one per QR code, in order
//   step:  index of the next step to do

export async function loadTaskLibrary() {
    try {
        return await readLibrary();
    } catch (error) {
        logError("Failed to read the minigames folder:", error);
        return { tasks: [], units: [], byId: new Map(), byToken: new Map() };
    }
}

// The units that can be handed out: every task in them switched on and present.
export function eligibleUnits(library) {
    return library.units.filter(u => u.usable);
}

export function stepName(task, n) {
    return task.repeat > 1 ? `${task.name} (${n}/${task.repeat})` : task.name;
}

// Points the unit's name/location/done at the step the player has to do next.
function refreshAssigned(entry) {
    const i = entry.steps.findIndex(s => !s.done);
    entry.done = i < 0;
    entry.step = i < 0 ? entry.steps.length - 1 : i;
    const cur = entry.steps[entry.step];
    entry.name = cur.name;
    entry.location = cur.location;
    return entry;
}

// Where each QR code is on the floor plan: code -> { floor, at }, from map/map.json.
export function pinsOf(plan) {
    const pins = new Map();
    for (const f of (plan && plan.floors) || []) for (const p of f.pins || []) pins.set(p.code, { floor: f.id, at: p.at });
    return pins;
}

export function pickRandomTasks(library, units, count, pins = new Map()) {
    const copy = [...units];
    for (let i = copy.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [copy[i], copy[j]] = [copy[j], copy[i]];
    }
    return copy.slice(0, count).map(u => refreshAssigned({
        id: u.id,
        steps: u.steps.map(s => {
            const task = library.byId.get(s.task);
            const step = task.steps[s.n - 1];
            return { task: s.task, n: s.n, of: s.of, name: stepName(task, s.n), location: step.location, pin: pins.get(step.label) || null, done: false };
        })
    }));
}

// Read-only validation of a scanned task link, shared by the GET (before showing the minigame)
// and the POST (which then applies it). Returns { outcome } when declined, otherwise
// { player, entry, stepIndex, libTask, shown }. The wording is identical for crewmates and impostors so
// a scan never reveals the role.
export function checkTaskScan(data, library, session, token) {
    const decline = (message, next = '/dashboard', task = null) =>
        ({ outcome: { accepted: false, status: 403, title: 'Task declined', message, next, task } });

    const player = session ? data.players[session] : null;
    if (!player) {
        return decline('You are not part of this game. Join from the login page first.', '/');
    }
    if (!data.gameState.started) {
        return decline('The game is not running.', '/waiting');
    }
    if (data.gameState.emergencyMeeting) {
        return decline('No tasks during an emergency meeting.');
    }
    if (data.activeSabotages.o2.sabotaged || data.activeSabotages.reactor.sabotaged) {
        return decline('A sabotage is in progress. Fix it first!');
    }

    const hit = token ? library.byToken.get(token) : null;
    if (!hit) {
        const d = decline('This code is not a valid task.');
        d.outcome.status = 404;
        return d;
    }
    const libTask = hit.task;
    const shown = { name: stepName(libTask, hit.step.n), location: hit.step.location };
    if (libTask.enabled === false) {
        return decline('This task is switched off.', '/dashboard', shown);
    }

    const mine = Array.isArray(player.tasks) ? player.tasks : [];
    let entry = null, stepIndex = -1;
    for (const e of mine) {
        if (!Array.isArray(e.steps)) continue;
        const i = e.steps.findIndex(s => s.task === libTask.id && s.n === hit.step.n);
        if (i >= 0) { entry = e; stepIndex = i; break; }
    }
    if (!entry) {
        return decline('This task is not assigned to you.', '/dashboard', shown);
    }
    if (entry.steps[stepIndex].done) {
        return decline('You already did this one.', '/dashboard', shown);
    }
    // Steps go in order: only the next one can be done.
    const next = entry.steps.findIndex(s => !s.done);
    if (stepIndex !== next) {
        const cur = entry.steps[next];
        return decline(`Not yet. First: ${cur.name}${cur.location ? ` (${cur.location})` : ''}.`, '/dashboard', shown);
    }

    return { player, entry, stepIndex, libTask, shown };
}

// Decides whether a scanned task link is accepted. Mutates `data` on success (caller saves it).
export function processTaskScan(data, library, session, token) {
    const check = checkTaskScan(data, library, session, token);
    if (check.outcome) return check.outcome;
    const { player, entry, stepIndex, shown } = check;

    entry.steps[stepIndex].done = true;
    // "Last scanned here" on the tablet map: where this player just was.
    const doneStep = entry.steps[stepIndex];
    if (doneStep.pin) player.lastScan = { floor: doneStep.pin.floor, at: doneStep.pin.at, name: doneStep.name, time: Date.now() };
    refreshAssigned(entry);
    if (!entry.done) {
        return { accepted: true, status: 200, title: 'Step done', message: `Next: ${entry.name}${entry.location ? ` (${entry.location})` : ''}.`, next: '/dashboard', task: shown };
    }
    if (!player.impostor) {
        player.tasksCompleted = (player.tasksCompleted || 0) + 1;
        data.gameState.completedTasks += 1;
    }
    return { accepted: true, status: 200, title: 'Task accepted', message: 'Task completed.', next: '/dashboard', task: shown };
}

// Injected into a minigame page: completeTask() POSTs the finished task back to the server once.
function completeTaskSnippet(token) {
    return `<script>window.TASK_TOKEN=${JSON.stringify(token)};window.completeTask=(function(){var sent=false;return function(delay){if(sent)return;sent=true;setTimeout(function(){var f=document.createElement('form');f.method='POST';f.action='/task/'+encodeURIComponent(window.TASK_TOKEN);document.body.appendChild(f);f.submit();},delay==null?1500:delay);};})();</script>`;
}

export async function renderMinigameHtml(task, token) {
    const html = await fs.readFile(path.join(MINIGAMES_DIR, task.file), 'utf-8');
    const snippet = completeTaskSnippet(token);
    return /<head[^>]*>/i.test(html) ? html.replace(/<head[^>]*>/i, m => m + snippet) : snippet + html;
}
