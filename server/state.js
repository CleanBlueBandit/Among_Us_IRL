// Runtime values that more than one module changes. They live on one object because a module can't
// assign to a variable it imported (state.x = ... works, x = ... doesn't).
import { DEFAULT_SETTINGS } from './config.js';

export const state = {
    cooldownTime: Date.now(),   // no emergency meeting can be called before this time
    soundRoutes: null,   // which station plays which sound, by role; set by loadSoundRoutes() in sounds.js
    meetingCalling: false,   // the meeting call is on while everyone is coming to the emergency room
    meltdownCountdownSeconds: DEFAULT_SETTINGS.meltdownCountdown,   // this game's settings (set at /start)
    emergencyCountdownSeconds: DEFAULT_SETTINGS.emergencyCountdown,
};
