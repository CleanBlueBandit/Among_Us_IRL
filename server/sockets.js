// Every socket.io event. Importing this file registers them.
import { btoActive } from './config.js';
import { logDebug, logError } from './log.js';
import { io } from './core.js';
import { state } from './state.js';
import { commsDown, loadGame, saveGame, withGameLock } from './store.js';
import { isHostSession, pidOf, removedSessions, selfView, sessionOfPid } from './players.js';
import { serversView, validateServer } from './devices.js';
import { alarmVoice, stationSoundsFor } from './sounds.js';
import { COMMS_FREQ_TOLERANCE, O2_LOCK_MS, O2_MAX_MISSES, commsDevices, commsSabotaged, completeFix, ensureCommsFreq, ensureO2Fix, evaluateReactorHold, inCrisis, o2CodeFor, o2Fix, o2Status, overrideNeed, reactorFix, reactorStatus, sabCooldownTime, sabEndTimeOf, startCommsCountdown, startSabotageCountdown, syncOverride } from './sabotage.js';
import { announceGather, beginMeeting, buildEmergencyRoster, checkGathered, emergencyVoterIds, emergencyVotes, gatherView, reportCandidates, resolveEmergencyMeeting, startEmergencyMeeting, tallyEmergencyVotes } from './meetings.js';
import { evaluateWinConditions } from './win.js';

function parseSocketCookies(cookieHeader) {
    const cookies = {};
    if (!cookieHeader) return cookies;

    cookieHeader.split(';').forEach(cookie => {
        const parts = cookie.split('=');
        const name = parts[0].trim();
        const value = parts[1] ? parts[1].trim() : '';
        cookies[name] = decodeURIComponent(value);
    });
    return cookies;
}

io.on("connection", async (socket) => {
    // Clock sync for clients (public/servertime.js): reply with the server's time.
    socket.on('time_sync', (cb) => { if (typeof cb === 'function') cb(Date.now()); });
    const rawCookieHeader = socket.request.headers.cookie;
    const cookies = parseSocketCookies(rawCookieHeader);
    const data = await loadGame();
    
    logDebug(`Client connected via socket (session: ${cookies.session || 'unknown'})`);
    if (cookies.session) socket.join(cookies.session);
    socket.emit('comms_state', { down: commsDown });

    try {
        if (data.players[cookies.session]) {
            socket.emit("player_data_request", selfView(cookies.session, data.players[cookies.session]));
            // Not back in the lobby since the restart (the page was asleep and missed it): go there now.
            if (data.players[cookies.session].returning && !data.gameState.started) socket.emit('restart_game', {});
            socket.emit("game_data_request", data.gameState);

            const targetEndTimestamp = sabEndTimeOf(data);

            logDebug(`client requested sabotage data (sent via connect for ${cookies.session})`);
            socket.emit("sabotage_data_request", {
                sData: data.activeSabotages,
                endTime: targetEndTimestamp
            });
            socket.emit("sabotage_cooldown", { endTime: sabCooldownTime });
            if (inCrisis(data, 'o2') && !o2Fix) syncOverride(data);
            socket.emit('o2_override', o2CodeFor(data, cookies.session));
            socket.emit('o2_override_status', o2Status(data));
            socket.emit('reactor_override_status', reactorStatus(data));

            if (data.gameState.emergencyMeeting && data.gameState.meetingGather) {
                socket.emit('meeting_gather', gatherView(data));
            }
            if (data.gameState.emergencyMeeting && data.gameState.emergencyMeetingEndTime) {
                socket.emit("emergency_ack", {
                    countdown: Math.max(0, Math.round((data.gameState.emergencyMeetingEndTime - Date.now()) / 1000)),
                    endTime: data.gameState.emergencyMeetingEndTime,
                    players: buildEmergencyRoster(data),
                    report: data.gameState.meetingReport
                });
            }
        }
        else if (validateServer(data.servers, cookies.session)) {
            // Previously server/room devices (o2, reactor, emergency) fell through
            // to the "username not found" branch below and got an unwarranted Err on every connect.
            logDebug(`Server device connected via socket (session: ${cookies.session}, role: ${data.servers[cookies.session]})`);
            socket.emit("server_role", { role: data.servers[cookies.session] });

            const targetEndTimestamp = sabEndTimeOf(data);

            socket.emit("sabotage_data_request", {
                sData: data.activeSabotages,
                endTime: targetEndTimestamp
            });
            socket.emit("game_data_request", data.gameState);
            socket.emit('servers_data_request', serversView(data.servers));
            if ((inCrisis(data, 'o2') && !o2Fix) || (inCrisis(data, 'reactor') && !reactorFix)) syncOverride(data);
            if (data.servers[cookies.session] === 'comms' && commsSabotaged(data)) {
                socket.emit('comms_task', { freq: ensureCommsFreq(), tolerance: COMMS_FREQ_TOLERANCE });
            }
            socket.emit('o2_override_status', o2Status(data));
            socket.emit('reactor_override_status', reactorStatus(data));
            socket.emit('station_sounds', stationSoundsFor(data.servers[cookies.session]));
            if (data.gameState.emergencyMeeting && data.gameState.meetingGather) socket.emit('meeting_gather', gatherView(data));
        }
        else if (cookies.session && removedSessions.has(cookies.session)) {
            // Taken out of the game while this page was away: send it to the start page.
            socket.emit('kicked', { reason: removedSessions.get(cookies.session) });
        }
        else {
            logDebug(`Socket connection rejected: username not found for session ${cookies.session}`);
            socket.emit("Err", { error: "username not found." });
        }
        
        socket.on("sabotage", async (sabdata) => {
            const reject = (reason) => {
                socket.emit('Err', { error: reason });
                socket.emit('sabotage_ack', { ok: false, reason });
            };
            try {
                // Fresh data (not the connection-time snapshot), and the session is checked
                // inside the try so an unknown socket can't throw out of the handler.
                const freshData = await loadGame();
                const player = freshData.players[cookies.session];
                if (!player || !player.impostor) {
                    logDebug(`Unauthorised sabotage start request from ${cookies.session}. requested sabotage: ${sabdata ? sabdata.type : 'unknown'}`);
                    return reject('You are not impostor');
                }
                logDebug(`Client (${cookies.session}) requested sabotage: ${sabdata ? sabdata.type : 'unknown'}`);
                if (!freshData.gameState.started) return reject('The game is not running');
                if (freshData.gameState.emergencyMeeting) return reject('No sabotage during an emergency meeting');
                const isComms = sabdata && sabdata.type === 'comms';
                if (!sabdata || (sabdata.type !== 'o2' && sabdata.type !== 'reactor' && !isComms) ||
                    typeof sabdata.countdown !== 'number' || !Number.isFinite(sabdata.countdown)) {
                    return reject('invalid sabotage payload');
                }
                if (Date.now() < sabCooldownTime) {
                    logDebug("Sabotage request denied, cooldown not over yet");
                    return reject('Premature request, cooldown not over yet');
                }
                if (freshData.activeSabotages.o2.sabotaged || freshData.activeSabotages.reactor.sabotaged ||
                    freshData.activeSabotages.reactor.meltdown || freshData.activeSabotages.o2.depleted ||
                    freshData.activeSabotages.comms.sabotaged) {
                    return reject('already sabotaged');
                }
                // The delay is the impostor's choice, but the server keeps it in a sane range.
                const countdown = Math.min(120, Math.max(5, Math.round(sabdata.countdown)));
                if (isComms) {
                    // Comms can only be fixed at the comms device (or by a body report), so it has to exist.
                    if (!commsDevices(freshData).length) return reject('No communications server is connected');
                    await startCommsCountdown(countdown);
                    socket.emit('sabotage_ack', { ok: true });
                    return;
                }
                await startSabotageCountdown(sabdata.type, countdown);
                socket.emit('sabotage_ack', { ok: true });
            } catch (e) {
                logError("Sabotage error:", e);
                socket.emit('Err', { error: e.message });
            }
        });

        socket.on("emergency", async () => {
            try {
                // Results are never accepted from a client:
                // the server tallies votes itself (timer, or as soon as everyone has voted).
                // Only the emergency button device calls meetings this way (players report bodies instead).
                const d = await loadGame();
                if (d.servers[cookies.session] !== 'emergency') {
                    logDebug(`Unauthorised emergency meeting request from ${cookies.session || 'unknown'}`);
                    socket.emit('Err', { error: 'only the emergency button can call a meeting' });
                    return;
                }
                logDebug(`Client (${cookies.session}) triggered emergency meeting.`);
                if (commsDown) {
                    socket.emit('Err', { error: 'communications are sabotaged' });
                } else if (Date.now() >= state.cooldownTime) {
                    await startEmergencyMeeting();
                } else {
                    logDebug("Received premature emergency meeting request, denying.");
                    socket.emit('Err', { error: 'emergency meeting on cooldown' });
                }
            } catch (e) {
                logError("Emergency error:", e);
                socket.emit('Err', { error: e.message });
            }
        });

        // Body reports skip the button's cooldown, like the real thing.
        socket.on("report_candidates", async () => {
            try {
                const d = await loadGame();
                const me = d.players[cookies.session];
                if (!me) return socket.emit('report_candidates', { ok: false, reason: 'not part of this game' });
                if (me.alive === false) return socket.emit('report_candidates', { ok: false, reason: 'Dead players cannot report' });
                socket.emit('report_candidates', { ok: true, players: reportCandidates(d, cookies.session) });
            } catch (e) {
                logError("Report candidates error:", e);
                socket.emit('report_candidates', { ok: false, reason: e.message });
            }
        });

        socket.on("report_body", async (payload) => {
            try {
                const d = await loadGame();
                if (!d.players[cookies.session]) return socket.emit('report_ack', { ok: false, reason: 'not part of this game' });
                const target = sessionOfPid(d, payload && payload.target) || '';
                const reason = await withGameLock(() => startEmergencyMeeting({ reporterId: cookies.session, bodyId: target }));
                socket.emit('report_ack', reason ? { ok: false, reason } : { ok: true });
            } catch (e) {
                logError("Report body error:", e);
                socket.emit('report_ack', { ok: false, reason: e.message });
            }
        });

        socket.on("settings_data_request", async (payload) => {
            const data = await loadGame();
            // FIXED: Corrected typo in event name (was "settings_data_requst")
            socket.emit("settings_data_request", data.settings);
            logDebug(`Settings data sent to ${cookies.session}`);
        })
        socket.emit("settings_data_request", data.settings);
        
        socket.on("cast_vote", async (payload) => {
            try {
                // Under the game lock, so a player removed at the same moment can't be voted for (or vote).
                await withGameLock(async () => {
                    const voterId = cookies.session;
                    const d = await loadGame();

                    if (!d.gameState.emergencyMeeting || d.gameState.meetingGather) {
                        socket.emit('Err', { error: 'no emergency meeting in progress' });
                        socket.emit('vote_ack', { ok: false });
                        return;
                    }

                    const voter = d.players[voterId];
                    if (!voter) {
                        socket.emit('Err', { error: 'no player session' });
                        socket.emit('vote_ack', { ok: false });
                        return;
                    }
                    if (voter.alive === false) {
                        socket.emit('Err', { error: 'dead players cannot vote' });
                        socket.emit('vote_ack', { ok: false });
                        return;
                    }
                    if (Object.hasOwn(emergencyVotes, voterId)) {
                        socket.emit('Err', { error: 'you already voted' });
                        socket.emit('vote_ack', { ok: false });
                        return;
                    }

                    const targetIsSkip = payload && payload.target === 'skip';
                    const target = targetIsSkip ? 'skip' : sessionOfPid(d, payload && payload.target);
                    const targetPlayer = !targetIsSkip ? d.players[target] : null;

                    if (!targetIsSkip && (!targetPlayer || targetPlayer.alive === false)) {
                        socket.emit('Err', { error: 'invalid vote target' });
                        socket.emit('vote_ack', { ok: false });
                        return;
                    }

                    logDebug(`${voterId} cast a vote for ${targetIsSkip ? 'skip' : target}`);
                    emergencyVotes[voterId] = targetIsSkip ? 'skip' : target;
                    socket.emit('vote_ack', { ok: true });

                    io.emit('emergency_vote_update', { players: buildEmergencyRoster(d) });

                    const requiredVoters = emergencyVoterIds(d);
                    const allVoted = requiredVoters.length > 0 &&
                        requiredVoters.every(id => Object.hasOwn(emergencyVotes, id));

                    if (allVoted) {
                        logDebug("All votes have been cast. Resolving emergency meeting early.");
                        await resolveEmergencyMeeting({ votes: tallyEmergencyVotes() });
                    }
                });
            } catch (e) {
                logError("Cast vote error:", e);
                socket.emit('Err', { error: e.message });
                socket.emit('vote_ack', { ok: false });
            }
        });
        
        // "I'm present": this player is in the emergency room. The meeting starts once all the living are.
        socket.on("im_present", async () => {
            try {
                const reason = await withGameLock(async () => {
                    const d = await loadGame();
                    const me = d.players[cookies.session], g = d.gameState.meetingGather;
                    if (!me) return 'not part of this game';
                    if (!d.gameState.emergencyMeeting || !g) return 'No meeting is being called';
                    if (me.alive === false) return "Ghosts don't need to check in";
                    const pid = pidOf(cookies.session);
                    if (!g.present.includes(pid)) {
                        g.present.push(pid);
                        logDebug(`${me.username} is present for the meeting.`);
                        await saveGame(d);
                        announceGather(d);
                        await checkGathered(d);
                    }
                    return '';
                });
                socket.emit('present_ack', reason ? { ok: false, reason } : { ok: true });
            } catch (e) {
                logError("Present error:", e);
                socket.emit('present_ack', { ok: false, reason: e.message });
            }
        });

        // The host can start the meeting without waiting for everyone to check in.
        socket.on("force_meeting", async () => {
            try {
                const reason = await withGameLock(async () => {
                    const d = await loadGame();
                    if (!isHostSession(d, cookies.session)) return 'Only the host can do that';
                    if (!d.gameState.emergencyMeeting || !d.gameState.meetingGather || !d.gameState.started) return 'No meeting is being called';
                    logDebug('The host started the meeting without waiting for everyone.');
                    await beginMeeting(d);
                    return '';
                });
                socket.emit('force_meeting_ack', reason ? { ok: false, reason } : { ok: true });
            } catch (e) {
                logError("Force meeting error:", e);
                socket.emit('force_meeting_ack', { ok: false, reason: e.message });
            }
        });

        socket.on("im-dead", async () => {
            logDebug(`${cookies.session} requested death`);
            try {
                // Reload fresh instead of mutating the connection-scoped snapshot from
                // above - that snapshot could be stale by the time this fires and would
                // silently clobber anything else that changed in the meantime on save.
                const d = await loadGame();
                const player = d.players[cookies.session];

                if (!player) {
                    logDebug(`Death request failed: No user found for session ${cookies.session}`);
                    socket.emit("Err", { error: "No user found with associated session." });
                    socket.emit("imdead_ack", { ok: false });
                    return;
                }

                if (player.alive === false) {
                    socket.emit("imdead_ack", { ok: true });
                    return;
                }
                // impostors can't be killed: they only leave the game by being voted out
                if (player.impostor) {
                    logDebug(`Death request refused: ${player.username} is an impostor.`);
                    socket.emit("imdead_ack", { ok: false, reason: 'impostor' });
                    return;
                }
                // no killing once a meeting is called
                if (d.gameState.emergencyMeeting) {
                    socket.emit("imdead_ack", { ok: false, reason: 'No one can die during a meeting' });
                    return;
                }

                player.alive = false;
                player.body = true;   // a body to report, until the next meeting
                d.gameState.alivePlayers = Math.max(0, d.gameState.alivePlayers - 1);
                if (player.impostor) {
                    d.gameState.aliveImpostors = Math.max(0, d.gameState.aliveImpostors - 1);
                }

                evaluateWinConditions(d, {
                    crewWin: "THE CREW ELIMINATED EVERY IMPOSTOR",
                    impostorWin: "THE IMPOSTORS OVERWHELMED THE CREW"
                });

                await saveGame(d);
                logDebug(`${cookies.session} death confirmed`);

                socket.emit("imdead_ack", { ok: true });
                socket.emit("player_data_request", selfView(cookies.session, player));
                syncOverride(d);
                io.emit("game_data_request", d.gameState);

                if (!d.gameState.started && (d.gameState.crewmatesWon || d.gameState.impostorsWon)) {
                    io.emit('game_over', {
                        winner: d.gameState.crewmatesWon ? 'crewmates' : 'impostors',
                        reason: 'death'
                    });
                }
            } catch (e) {
                logError("im-dead error:", e);
                socket.emit("Err", { error: e.message });
                socket.emit("imdead_ack", { ok: false });
            }
        })
        
        // The O2 keypad: one override code per submit. Only the O2 device can submit.
        let o2Busy = false;
        socket.on("o2_code", async (payload) => {
            const ack = (r) => socket.emit('o2_code_ack', r);
            if (o2Busy) return ack({ ok: false, result: 'busy' });
            o2Busy = true;
            try {
                const d = await loadGame();
                if (d.servers[cookies.session] !== 'o2') {
                    logDebug(`Unauthorised O2 code from ${cookies.session}`);
                    return ack({ ok: false, result: 'denied' });
                }
                if (!inCrisis(d, 'o2')) return ack({ ok: false, result: 'inactive' });
                if (d.gameState.emergencyMeeting) return ack({ ok: false, result: 'meeting' });
                const fix = ensureO2Fix(d);
                if (Date.now() < fix.lockUntil) return ack({ ok: false, result: 'locked', lockUntil: fix.lockUntil });
                const code = payload && typeof payload.code === 'string' ? payload.code : '';
                let owner = null;
                if (/^\d{5}$/.test(code)) for (const [s, c] of fix.codes) if (c === code) { owner = s; break; }
                const p = owner && d.players[owner];
                if (!p || p.alive === false) {
                    fix.misses++;
                    if (fix.misses >= O2_MAX_MISSES) { fix.misses = 0; fix.lockUntil = Date.now() + O2_LOCK_MS; }
                    io.emit('o2_override_status', o2Status(d));
                    return ack({ ok: false, result: fix.lockUntil > Date.now() ? 'locked' : 'invalid', lockUntil: fix.lockUntil });
                }
                fix.misses = 0;
                if (fix.accepted.has(owner)) return ack({ ok: false, result: 'used' });
                fix.accepted.add(owner);
                alarmVoice.status('o2', { count: fix.accepted.size, need: overrideNeed(d) });
                logDebug(`O2 override code accepted (${fix.accepted.size}/${overrideNeed(d)}).`);
                io.to(owner).emit('o2_override', o2CodeFor(d, owner));
                const done = fix.accepted.size >= overrideNeed(d);
                ack({ ok: true, result: 'accepted', accepted: fix.accepted.size, need: overrideNeed(d), done });
                io.emit('o2_override_status', o2Status(d));
                if (done) await completeFix('o2');
            } catch (e) {
                logError("O2 code error:", e);
                ack({ ok: false, result: 'error' });
            } finally {
                o2Busy = false;
            }
        });

        // The comms device finished its repair: it sends back the frequency it tuned to.
        socket.on("comms_fix", async (payload) => {
            try {
                const d = await loadGame();
                if (d.servers[cookies.session] !== 'comms') {
                    logDebug(`Unauthorised comms fix from ${cookies.session}`);
                    return socket.emit('comms_fix_ack', { ok: false, reason: 'denied' });
                }
                if (!commsSabotaged(d)) return socket.emit('comms_fix_ack', { ok: false, reason: 'inactive' });
                const f = payload && Number(payload.freq);
                if (!Number.isFinite(f) || Math.abs(f - ensureCommsFreq()) > COMMS_FREQ_TOLERANCE) {
                    return socket.emit('comms_fix_ack', { ok: false, reason: 'frequency' });
                }
                const ok = await completeFix('comms');
                socket.emit('comms_fix_ack', { ok });
            } catch (e) {
                logError("Comms fix error:", e);
                socket.emit('comms_fix_ack', { ok: false, reason: 'error' });
            }
        });

        // The reactor manual override lever, on the phone of whoever scanned the reactor's QR code.
        socket.on("reactor_lever", async (payload) => {
            try {
                const d = await loadGame();
                const p = d.players[cookies.session];
                const token = payload && payload.token;
                let state = 'ok';
                if (!p) state = 'nologin';
                else if (!d.gameState.started) state = 'inactive';
                else if (!reactorFix || !inCrisis(d, 'reactor') || token !== reactorFix.token) state = 'expired';
                else if (p.alive === false) state = 'dead';
                else if (d.gameState.emergencyMeeting) state = 'meeting';
                if (state !== 'ok') {
                    if (reactorFix && reactorFix.holders.delete(socket.id)) evaluateReactorHold();
                    return socket.emit('reactor_lever_ack', { state, toggle: btoActive, status: reactorStatus(d) });
                }
                const before = reactorFix.holders.get(socket.id);
                if (payload.hold) reactorFix.holders.set(socket.id, cookies.session);
                else reactorFix.holders.delete(socket.id);
                socket.emit('reactor_lever_ack', { state, toggle: btoActive, holding: !!payload.hold, status: reactorStatus(d) });
                if (!!before !== !!payload.hold) await evaluateReactorHold();
            } catch (e) {
                logError("Reactor lever error:", e);
            }
        });

        socket.on("unstable", async (payload) => {
            const who = await loadGame();
            const role = who.servers[cookies.session];
            if (role !== 'o2' && role !== 'reactor') return;
            // This previously lived on io.on("unstable", ...) at module scope, outside any
            // connection handler - io never emits custom app events itself (only sockets do),
            // and "socket" wasn't even in scope there, so this could never actually fire.
            logDebug(`Received unstable signal from ${cookies.session}, rebroadcasting for emergency server.`);
            io.emit("unstable", { active: true });
        });
        
        socket.on('disconnect', () => {
            logDebug(`Client disconnected (session: ${cookies.session || 'unknown'}).`);
            if (reactorFix && reactorFix.holders.delete(socket.id)) evaluateReactorHold();
        });
    }
    catch (err) {
        logError("Socket connection error:", err);
        socket.emit("Err", { error: err.message });
    }
});
