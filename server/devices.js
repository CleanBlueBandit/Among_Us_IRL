// The station devices (O2, reactor, emergency, communications): roles and status.

// Server devices are listed by role only; their sessions stay private too.
export function serversView(servers) {
    return { roles: Object.values(servers || {}).filter(r => r && r !== 'none'), operational: isGameOperational(servers) };
}

export function validateServer(servers, session) {
    if (!servers || typeof session !== 'string' || !session) return false;
    return Object.hasOwn(servers, session);
}

export function isGameOperational(servers) {
    if (!servers || typeof servers !== 'object') {
        return false;
    }
    const activeRoles = Object.values(servers);
    return activeRoles.includes('o2') && activeRoles.includes('reactor') && activeRoles.includes('emergency');
}

export const SERVER_ROLES = ['o2', 'reactor', 'emergency', 'comms'];   // comms is optional: the game runs without it

// What a server device needs for its lobby: its own role and who holds each role.
export function serverStatus(data, session) {
    const roles = {};
    for (const r of SERVER_ROLES) {
        const holder = Object.keys(data.servers).find(id => data.servers[id] === r);
        roles[r] = !holder ? 'free' : holder === session ? 'me' : 'other';
    }
    const gs = data.gameState;
    return { role: data.servers[session], roles, started: !!gs.started, over: !gs.started && !!(gs.impostorsWon || gs.crewmatesWon) };
}
