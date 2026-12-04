// Each printer type gets an adapter with the same methods:
//   info()                         -> { id, name, model, camera }
//   status()                       -> { state, progress, file, remainingSec, nozzle, bed, message }
//      state is one of: idle, printing, paused, finished, error, offline
//   upload(buffer, filename, { start })
//   pause(), resume(), cancel()
//   snapshot()                     -> { contentType, data } or null
//   close()                        (optional; stops background connections)
//
// "model" is the slicer's printer preset id (k1c, ad5m, mk3s, a1), so the
// slicer can warn when G-code sliced for one printer is sent to another.

import { MoonrakerPrinter } from './moonraker.js';
import { OctoPrintPrinter } from './octoprint.js';
import { FlashforgePrinter } from './flashforge.js';
import { BambuPrinter } from './bambu.js';
import { MockPrinter } from './mock.js';

const TYPES = {
  moonraker: MoonrakerPrinter,
  octoprint: OctoPrintPrinter,
  flashforge: FlashforgePrinter,
  bambu: BambuPrinter,
  mock: MockPrinter,
};

export function createPrinter(cfg) {
  const T = TYPES[cfg.type];
  if (!T) throw new Error(`config: printer "${cfg.id}" has unknown type "${cfg.type}" (use ${Object.keys(TYPES).join(', ')})`);
  return new T(cfg);
}
