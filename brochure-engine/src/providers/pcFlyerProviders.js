// providers/pcFlyerProviders.js — the stores whose flyer is read from their own
// site on the owner's PC (src/pcFlyer.js). pc-reader/flyer.mjs reads this list;
// index.js registers each provider like any other.
import { vivaProvider } from './viva.js';

export const PC_FLYER_PROVIDERS = [vivaProvider];
