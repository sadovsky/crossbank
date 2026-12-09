// Runs the music scan off the main thread so the decks keep playing.
import { scanRom } from "./music-scan";

self.onmessage = (e: MessageEvent) => {
  const { rom, startState } = e.data;
  try {
    const result = scanRom(rom, (p, msg) => self.postMessage({ type: "progress", p, msg }), { startState });
    self.postMessage({ type: "done", result });
  } catch (err) {
    self.postMessage({ type: "error", message: (err as Error).message });
  }
};
