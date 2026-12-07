// Sabotages: O2, reactor and communications, their countdowns and fixes.
import crypto from 'crypto';
import { DEFAULT_SABOTAGES, DEFAULT_SETTINGS } from './config.js';
import { logDebug, logError } from './log.js';
import { io } from './core.js';
import { state } from './state.js';
import { loadGame, saveGame, withGameLock } from './store.js';
import { alarmVoice, commsErrorSound, commsRestoredSound, pushStationSounds } from './sounds.js';

export let sabCooldownTime = Date.now();
export function commsSabotaged(data) {
    return !!(data && data.gameState && data.gameState.started && data.activeSabotages &&
        data.activeSabotages.comms && data.activeSabotages.comms.sabotaged && data.activeSabotages.comms.down);
}

const sabotageTimers = new Map();

// ---- Fixing a sabotage (only once the alarm is going off) ----
// O2: every living player's tablet shows their own override code. Two different players' codes typed
//     into the O2 keypad restore O2. Impostors' codes work too, so a code never gives anyone away.
// Reactor: the reactor screen shows a QR code, new for every meltdown. Scanning it opens the manual
//     override lever; two living players holding their levers at the same time for a few seconds stops it.
// Codes and the QR token live only in memory and only ever go to the one player / the reactor device.
const OVERRIDE_NEED = 2;
const REACTOR_HOLD_MS = 3000;
export const O2_MAX_MISSES = 3;        // wrong codes in a row before the keypad locks
export const O2_LOCK_MS = 10000;
export let o2Fix = null;      // { codes: Map(session -> code), accepted: Set(session), misses, lockUntil, total }
export let reactorFix = null; // { token, holders: Map(socketId -> session), timer, since, total }

export function inCrisis(data, type) {
    const sab = data.activeSabotages && data.activeSabotages[type];
    if (!sab || !sab.sabotaged) return false;
    return type === 'o2' ? !!sab.depleted : !!sab.meltdown;
}
// Always two: two different crewmates' codes for O2, two crewmates on the levers for the reactor.
export function overrideNeed() {
    return OVERRIDE_NEED;
}
function newO2Code(taken) {
    let c;
    do { c = String(crypto.randomInt(0, 100000)).padStart(5, '0'); } while (taken.has(c));
    taken.add(c);
    return c;
}
// Every living player gets a code (impostors included), made on first need.
export function ensureO2Fix(data) {
    if (!o2Fix) o2Fix = { codes: new Map(), accepted: new Set(), misses: 0, lockUntil: 0, total: state.meltdownCountdownSeconds };
    const taken = new Set(o2Fix.codes.values());
    for (const [s, p] of Object.entries(data.players)) {
        if (p.alive !== false && !o2Fix.codes.has(s)) o2Fix.codes.set(s, newO2Code(taken));
    }
    return o2Fix;
}
export function o2CodeFor(data, session) {
    const p = data.players[session];
    if (!p) return null;
    if (!o2Fix || !inCrisis(data, 'o2')) return { active: false };
    if (p.alive === false) return { active: true, code: null, dead: true };
    ensureO2Fix(data);
    return { active: true, code: o2Fix.codes.get(session), accepted: o2Fix.accepted.has(session) };
}
function sendO2Codes(data) {
    for (const s of Object.keys(data.players)) io.to(s).emit('o2_override', o2CodeFor(data, s));
}
export function o2Status(data) {
    if (!o2Fix || !inCrisis(data, 'o2')) return { active: false };
    return { active: true, accepted: o2Fix.accepted.size, need: overrideNeed(data), lockUntil: o2Fix.lockUntil, total: o2Fix.total };
}
function reactorHolding(data) {
    if (!reactorFix) return 0;
    const crew = new Set();
    for (const s of reactorFix.holders.values()) {
        const p = data.players[s];
        if (p && p.alive !== false) crew.add(s);   // impostors count too, or their lever would expose them
    }
    return crew.size;
}
export function reactorStatus(data) {
    if (!reactorFix || !inCrisis(data, 'reactor')) return { active: false };
    return {
        active: true, holding: reactorHolding(data), need: overrideNeed(data),
        since: reactorFix.since, holdMs: REACTOR_HOLD_MS, total: reactorFix.total,
        qr: reactorFix.id   // tells the reactor screen when to load a new QR code; not the token
    };
}
function startOverride(data, type) {
    clearOverride(type);
    if (type === 'o2') {
        ensureO2Fix(data);
        sendO2Codes(data);
        io.emit('o2_override_status', o2Status(data));
    } else {
        reactorFix = { token: crypto.randomBytes(18).toString('base64url'), id: crypto.randomBytes(6).toString('hex'),
            holders: new Map(), timer: null, since: 0, total: state.meltdownCountdownSeconds };
        io.emit('reactor_override_status', reactorStatus(data));
    }
    logDebug(`Override started for ${type}.`);
    const sab = data.activeSabotages && data.activeSabotages[type];
    if (data.gameState.started) alarmVoice.start(type, sab && sab.timeLeft > 0 ? sab.timeLeft : state.meltdownCountdownSeconds).catch(e => logError('Alarm voice:', e));
    pushStationSounds(data);
}
function clearOverride(type) {
    if (type === 'o2') {
        if (!o2Fix) return;
        o2Fix = null;
        io.emit('o2_override', { active: false });
        io.emit('o2_override_status', { active: false });
    } else {
        if (!reactorFix) return;
        if (reactorFix.timer) clearTimeout(reactorFix.timer);
        reactorFix = null;
        io.emit('reactor_override_status', { active: false });
    }
    pushStationSounds();
}
// The fix itself, then the sabotage cooldown.
export function completeFix(type) {
    return withGameLock(() => completeFixNow(type));
}
async function completeFixNow(type) {
    const fixed = await fixSabotage(type);
    if (!fixed) return false;
    const freshData = await loadGame();
    const cooldownEndTime = Date.now() + ((freshData.settings.sabotageCooldown ?? DEFAULT_SETTINGS.sabotageCooldown) * 1000);
    sabCooldownTime = cooldownEndTime;
    freshData.activeSabotages.cooldown = cooldownEndTime;
    await saveGame(freshData);
    io.emit("sabotage_cooldown", { endTime: cooldownEndTime });
    return true;
}
// Re-check the levers whenever someone grabs or lets go: two crewmates holding starts the clock,
// anyone letting go stops it.
export async function evaluateReactorHold() {
    if (!reactorFix) return;
    const data = await loadGame();
    if (!reactorFix) return;
    const ok = inCrisis(data, 'reactor') && !data.gameState.emergencyMeeting &&
        reactorHolding(data) >= overrideNeed(data);
    if (ok && !reactorFix.timer) {
        reactorFix.since = Date.now();
        const fix = reactorFix;
        fix.timer = setTimeout(async () => {
            if (reactorFix !== fix) return;
            fix.timer = null;
            const d = await loadGame();
            if (inCrisis(d, 'reactor') && !d.gameState.emergencyMeeting && reactorHolding(d) >= overrideNeed(d)) {
                logDebug('Reactor stabilised by the manual override.');
                await completeFix('reactor');
            } else {
                fix.since = 0;
                io.emit('reactor_override_status', reactorStatus(d));
            }
        }, REACTOR_HOLD_MS);
    } else if (!ok && reactorFix.timer) {
        clearTimeout(reactorFix.timer);
        reactorFix.timer = null;
        reactorFix.since = 0;
    }
    alarmVoice.status('reactor', { count: reactorHolding(data), need: overrideNeed(data) });
    io.emit('reactor_override_status', reactorStatus(data));
}
// When the server restarted mid-crisis, or a player joined/died, bring the override state up to date.
export function syncOverride(data) {
    if (inCrisis(data, 'o2')) { if (!o2Fix) startOverride(data, 'o2'); else sendO2Codes(data); io.emit('o2_override_status', o2Status(data)); }
    if (inCrisis(data, 'reactor')) { if (!reactorFix) startOverride(data, 'reactor'); else evaluateReactorHold(); }
}
export function sabEndTimeOf(data) {
    const { o2, reactor, comms } = data.activeSabotages || {};
    if (o2 && o2.sabotaged) return Date.now() + (o2.timeLeft * 1000);
    if (reactor && reactor.sabotaged) return Date.now() + (reactor.timeLeft * 1000);
    if (comms && comms.sabotaged && !comms.down) return Date.now() + (comms.timeLeft * 1000);
    return 0;
}

export async function startSabotageCountdown(type, seconds) {
    if (!type || typeof seconds !== 'number' || seconds <= 0) return;
    if (type !== 'o2' && type !== 'reactor') return;

    if (sabotageTimers.has(type)) {
        clearInterval(sabotageTimers.get(type));
        sabotageTimers.delete(type);
    }

    const data = await loadGame();

    logDebug(`Sabotage started: ${type} with initial delay of ${seconds} seconds.`);
    data.activeSabotages[type].sabotaged = true;
    data.activeSabotages[type].timeLeft = seconds;

    if (type === 'o2') data.activeSabotages.o2.depleted = false;
    else data.activeSabotages.reactor.meltdown = false;

    await saveGame(data);

    // Broadcast immediately instead of waiting for the first 1s tick, so every
    // connected client (not just the one that triggered it) finds out right away.
    io.emit('sabotage_data_request', {
        sData: data.activeSabotages,
        endTime: Date.now() + (seconds * 1000)
    });

    // The countdown runs against the clock (a deadline), not one step per tick: a slow save (a busy disk,
    // antivirus) must not stretch it. Ticks never overlap, and take turns with fixes (withGameLock), so a
    // tick that is still saving can't undo a fix or repeat a second.
    let deadline = Date.now() + seconds * 1000, lastTick = Date.now(), busy = false;
    const timer = setInterval(async () => {
        if (busy) return;
        busy = true;
        try {
            await withGameLock(async () => {
                if (sabotageTimers.get(type) !== timer) return;   // fixed or reset meanwhile
                const d = await loadGame();
                const sab = d.activeSabotages[type];
                const now = Date.now();

                if (!sab || !sab.sabotaged) {
                    logDebug(`Sabotage timer cancelled naturally for: ${type}`);
                    clearInterval(timer);
                    sabotageTimers.delete(type);
                    return;
                }

                // Sabotage countdowns pause while a meeting is running and carry on afterwards.
                if (d.gameState.emergencyMeeting) { deadline += now - lastTick; lastTick = now; return; }
                lastTick = now;

                const left = Math.max(0, Math.ceil((deadline - now) / 1000));
                if (left === sab.timeLeft && left > 0) return;   // same second: nothing to save
                sab.timeLeft = left;
                if (left > 0) await saveGame(d);   // at 0 the step below saves
                io.emit('sabotage_tick', { type, timeLeft: sab.timeLeft });
                if (sab.depleted || sab.meltdown) alarmVoice.tick(type, sab.timeLeft);

                if (sab.timeLeft <= 0) {
                    const isCrisisPhase = (type === 'o2' && sab.depleted) ||
                                          (type === 'reactor' && sab.meltdown);

                    if (!isCrisisPhase) {
                        logDebug(`Sabotage ${type} reached crisis phase!`);
                        if (type === 'o2') sab.depleted = true;
                        else sab.meltdown = true;

                        sab.timeLeft = state.meltdownCountdownSeconds;
                        deadline = Date.now() + state.meltdownCountdownSeconds * 1000;
                        await saveGame(d);
                        startOverride(d, type);

                        io.emit('sabotage_data_request', {
                            sData: d.activeSabotages,
                            endTime: deadline
                        });

                    } else {
                        logDebug(`Sabotage ${type} failed to be fixed. Impostors win!`);
                        alarmVoice.failed(type);
                        d.gameState.impostorsWon = true;
                        d.gameState.crewmatesWon = false;
                        d.gameState.started = false;
                    
                        if(sab.depleted){
                            d.gameState.winCondition = "OXYGEN DEPRIVATION KILLED THE CREW"
                        }
                        else{
                            d.gameState.winCondition = "REACTOR EXPLOSION DESTROYED THE SHIP"
                        }
                    
                        await saveGame(d);

                        io.emit('sabotage_data_request', {
                            sData: d.activeSabotages,
                            endTime: 0
                        });

                        io.emit('game_data_request', d.gameState);

                        if (type === 'o2') {
                            io.emit('game_over', { winner: 'impostors', reason: 'o2' });
                        } else {
                            io.emit('reactor_meltdown', {});
                            io.emit('game_over', { winner: 'impostors', reason: 'reactor' });
                        }

                        clearInterval(timer);
                        sabotageTimers.delete(type);
                        clearOverride(type);
                    }
                }
            });
        } catch (e) {
            logError(`Error in sabotage timer for ${type}:`, e);
        } finally {
            busy = false;
        }
    }, 250);

    sabotageTimers.set(type, timer);
}

async function fixSabotage(type) {
    if (!type || (type !== 'o2' && type !== 'reactor' && type !== 'comms')) return false;

    if (sabotageTimers.has(type)) {
        clearInterval(sabotageTimers.get(type));
        sabotageTimers.delete(type);
    }

    const d = await loadGame();
    if (!d.activeSabotages[type] || !d.activeSabotages[type].sabotaged) {
        logDebug(`Ignored fix for non-active sabotage: ${type}`);
        return false;
    }

    logDebug(`Sabotage fixed by crew: ${type}`);
    clearOverride(type);
    d.activeSabotages[type] = { ...DEFAULT_SABOTAGES[type] };
    if (type === 'comms') commsFreq = null;
    await saveGame(d);   // lifts the comms blackout before anything below goes out

    if (type === 'comms') { io.emit('comms_state', { down: false }); commsRestoredSound(d); }
    else alarmVoice.fixed(type);
    io.emit('sabotage_fixed', { type });
    io.emit("sabotage_data_request", { sData: d.activeSabotages, timeLeft:0})
    return true;
}


// ---- Comms: start, and the fix on the comms device ----
// The comms device runs the repair itself (scrub the virus, then retune the dial). The new frequency
// is picked here and only goes to the comms device; it has to send it back to fix comms.
let commsFreq = null;
export const COMMS_FREQ_TOLERANCE = 0.5;
export function commsDevices(data) { return Object.keys(data.servers || {}).filter(s => data.servers[s] === 'comms'); }
export function ensureCommsFreq() {
    if (commsFreq === null) commsFreq = Math.round((110 + Math.random() * 80) * 20) / 20;   // 110.00-190.00, 0.05 steps
    return commsFreq;
}
function sendCommsTask(data) {
    if (!commsSabotaged(data)) return;
    for (const s of commsDevices(data)) io.to(s).emit('comms_task', { freq: ensureCommsFreq(), tolerance: COMMS_FREQ_TOLERANCE });
}
// Like O2 and reactor, the impostor picks a delay first; comms only go down when it runs out
// (paused during meetings).
export async function startCommsCountdown(seconds) {
    if (sabotageTimers.has('comms')) { clearInterval(sabotageTimers.get('comms')); sabotageTimers.delete('comms'); }
    const data = await loadGame();
    data.activeSabotages.comms = { sabotaged: true, down: false, timeLeft: seconds };
    logDebug(`Sabotage started: comms with initial delay of ${seconds} seconds.`);
    await saveGame(data);
    // against the clock, like the O2 / reactor countdown
    let deadline = Date.now() + seconds * 1000, lastTick = Date.now(), busy = false;
    const timer = setInterval(async () => {
        if (busy) return;
        busy = true;
        try {
            await withGameLock(async () => {
                if (sabotageTimers.get('comms') !== timer) return;
                const d = await loadGame();
                const c = d.activeSabotages.comms;
                const now = Date.now();
                if (!d.gameState.started || !c || !c.sabotaged || c.down) {
                    clearInterval(timer); sabotageTimers.delete('comms'); return;
                }
                if (d.gameState.emergencyMeeting) { deadline += now - lastTick; lastTick = now; return; }
                lastTick = now;
                const left = Math.max(0, Math.ceil((deadline - now) / 1000));
                if (left === c.timeLeft && left > 0) return;
                c.timeLeft = left;
                if (c.timeLeft > 0) { await saveGame(d); io.emit('sabotage_tick', { type: 'comms', timeLeft: c.timeLeft }); return; }
                clearInterval(timer); sabotageTimers.delete('comms');
                await startCommsSabotage(d);
            });
        } catch (e) {
            logError('Error in comms sabotage timer:', e);
        } finally {
            busy = false;
        }
    }, 250);
    sabotageTimers.set('comms', timer);
}
async function startCommsSabotage(data) {
    data.activeSabotages.comms = { sabotaged: true, down: true, timeLeft: 0 };
    commsFreq = null;
    logDebug('Sabotage started: comms.');
    await saveGame(data);   // the blackout starts here
    io.emit('comms_state', { down: true });
    sendCommsTask(data);
    commsErrorSound(data);
}
// A body report brings comms back before the meeting starts (the meeting needs them).
export function clearCommsFor(data) {
    if (!commsSabotaged(data)) return false;
    data.activeSabotages.comms = { ...DEFAULT_SABOTAGES.comms };
    commsFreq = null;
    const cooldownEndTime = Date.now() + ((data.settings.sabotageCooldown ?? DEFAULT_SETTINGS.sabotageCooldown) * 1000);
    sabCooldownTime = cooldownEndTime;
    data.activeSabotages.cooldown = cooldownEndTime;
    logDebug('Comms restored by a body report.');
    return true;
}

export function clearAllSabotageTimers() {
    logDebug("Clearing all sabotage timers.");
    alarmVoice.reset();
    state.meetingCalling = false;
    clearOverride('o2');
    clearOverride('reactor');
    for (const t of sabotageTimers.values()) {
        clearInterval(t);
    }
    sabotageTimers.clear();
}
