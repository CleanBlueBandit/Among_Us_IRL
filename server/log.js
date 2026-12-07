// Logging to the console, debug.log and error.log.
import path from 'path';
import { ROOT } from '../scripts/taskStore.js';
import fs from 'fs/promises';

const DEBUG_LOG = path.join(ROOT, 'debug.log');
const ERROR_LOG = path.join(ROOT, 'error.log');

export function logDebug(message) {
    const timestamp = new Date().toISOString();
    const logMsg = `[DEBUG] [${timestamp}] ${message}`;
    console.log(logMsg);
    fs.appendFile(DEBUG_LOG, logMsg + '\n', 'utf-8').catch(e => console.error("Logger error:", e));
}

export function logWarn(message) {
    const timestamp = new Date().toISOString();
    const logMsg = `[WARN] [${timestamp}] ${message}`;
    console.warn(logMsg);
    fs.appendFile(DEBUG_LOG, logMsg + '\n', 'utf-8').catch(e => console.error("Logger error:", e));
}

export function logError(message, error = "") {
    const timestamp = new Date().toISOString();
    const errorStr = error instanceof Error ? (error.stack || error.message) : String(error);
    const logMsg = `[ERROR] [${timestamp}] ${message} ${errorStr}`;
    console.error(logMsg);
    fs.appendFile(ERROR_LOG, logMsg + '\n', 'utf-8').catch(e => console.error("Logger error:", e));
}
