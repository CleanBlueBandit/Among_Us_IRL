// Usage: npm run reload-game
// Loads game.json, edited by hand, into the running server. Needs GAME_FILE_EDITS=true in .env.
import 'dotenv/config';

const port = process.env.PORT || 8080;
try {
    const res = await fetch(`http://127.0.0.1:${port}/game/reload`, { method: 'POST' });
    const body = await res.json().catch(() => ({ message: `HTTP ${res.status}` }));
    console.log(body.message || `HTTP ${res.status}`);
    process.exitCode = res.ok ? 0 : 1;
} catch (e) {
    console.log(`The server isn't reachable on port ${port} (${e.message}). Is it running?`);
    process.exitCode = 1;
}
