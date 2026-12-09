# Crossbank

**A live DJ tool for remixing music from NES ROMs.** Load two cartridges, mix
them with a crossfader, slice and chop the audio, slow it down until it's
screwed, and bank whole moments of your set in registers.

**Run it:** https://manvsmidi.com/play/crossbank/ (project page:
https://manvsmidi.com/projects/crossbank/), or the GitHub Pages build at
https://sadovsky.github.io/crossbank/. Chrome or Edge recommended, on Windows
or anywhere else.

Two original demo cartridges come preloaded so you can start mixing right
away. Drop your own `.nes` ROM dumps onto a deck to play those.

## What it does

**Two decks.** Each deck is a full NES emulator ([jsnes](https://github.com/bfirsh/jsnes)).
The emulator runs only as fast as its audio is played, so the screen and the
music are always in step: slow the music down and the game slows down with it.

- **Game screen** with CRT scanlines. Click it to play the game (arrows, X = A,
  Z = B, Enter = Start, Right Shift = Select, or a gamepad); Esc releases.
- **APU channels**: live meters and note names for Pulse 1, Pulse 2, Triangle,
  Noise and DMC. Click to mute, right-click to solo. Take the drums from one
  cart and the melody from the other.
- **Piano roll** of what the sound chip is playing, and a **waveform** of the
  last 40 seconds with a beat grid, the loop region and its 8 slices. Drag
  across the waveform to loop that part (snaps to beats). Scroll to zoom.
- **Speed** 0.25x to 2x (pitch and tempo together, like a turntable).
  **SCREW** glides down to 0.70x, **BRAKE** winds to a stop while held,
  **SPIN** spins back the last two beats, **REV** plays in reverse.
- **Tempo**: TAP, AUTO (detects the beat from the last 8 seconds), and SYNC to
  match the other deck.
- **Hot cues** 1-4 are emulator save states: the first press saves, later
  presses jump the game (and its music) back to that frame.
- **Loops** of 1-16 beats. While a loop plays the game keeps running
  underneath, so EXIT drops you back where the track would have been.
- **Slice pads** 1-8 play the eighths of the loop (or of the last 8 beats)
  while held. **Stutter** repeats the last 1/2 to 1/32 note while held.
- **Chop patterns** re-sequence the 8 slices in time: STUTTER, BOUNCE,
  BACKSPIN, HOUSE, ROLL.

**Finding the music in real games.** Many games are silent until you press
Start, so each deck has **AUTO-START** (on by default): while the game is
silent it taps Start, then A, a couple of seconds apart, and stops as soon as
music plays or you press a game button yourself. When music starts, hot cue 1
is set to just before it, and after 8 seconds the tempo is detected.

**FIND MUSIC** rips the songs out of the cartridge. It finds the game's
"play song" variable the way NSF rippers do by hand: it logs which RAM bytes
were written as the music started, then pokes values into them from a save
state and listens, headless and in a background worker (about 10 seconds).
Each distinct tune becomes a numbered track button; press one to jump straight
to that song. Results are cached per ROM. It scans from where your deck found
music, so if a game needs more than Start/A to get going, play into it first.
Tested on Super Mario Bros. (7 tracks), Super Mario Bros. 3 (8) and 1942 (16);
some "tracks" may be jingles or sound effects, and games with unusual sound
engines may find none.

**Mixer.** Per deck: trim, 3-band EQ with kill (full left removes the band
completely), a one-knob filter (left = low-pass, right = high-pass), a channel
fader and a level meter. Crossfader with smooth, linear and cut (scratch)
curves. Master echo synced to the tempo, a bit-crusher, a limiter, an
oscilloscope and spectrum display, and **REC** to save your set as an audio file.

**Registers $00-$07.** Each register stores a whole moment:

- both emulator save states, the mixer settings, a thumbnail of the two games
  blended by the crossfader, and the last 4-32 beats of the master output as a clip.
- **RCL** (or click the thumbnail) jumps both games back to that moment and
  restores the mixer. If a deck has a different ROM loaded, Crossbank loads the
  right one from your crate.
- **PLAY** plays the clip over the mix, **>A / >B** drops it into a deck as a
  loop so you can chop and screw your own mix, **WAV** downloads it.

**VJ stage.** Press **V** for a full-screen WebGL output of both games blended
by the crossfader (BLEND, WIPE and KEY modes, M to cycle), with CRT warp and
chroma split that react to the bass. Shift+V or double-click for fullscreen;
drag the window to a projector first.

**MIDI.** Press **MIDI**, click any knob, fader, pad or button, then move or hit
something on your controller. Right-click a control in learn mode to unbind it.
Mappings are saved.

**Crate.** ROMs you load are kept in your browser (IndexedDB), along with the
tempo you set for each. Registers and MIDI mappings persist too. Nothing is
uploaded anywhere.

## Keys

| Key | Action |
| --- | --- |
| `1`-`8` / `Q`-`I` | Hold a slice pad on deck A / B |
| `Shift` + `1`-`5` / `Q`-`T` | Mute a channel: pulse 1, pulse 2, triangle, noise, DMC |
| `A S D F G H J K` | Recall register $00-$07 |
| `Shift` + `A`...`K` | Store a register |
| `Left` / `Right` | Nudge the crossfader (`Shift` slams, `Down` centers) |
| `Z` / `X` | Screw deck A / B |
| `C` / `N` | Spinback deck A / B |
| `Backspace` | Exit loops and chops on both decks |
| `V`, `Shift+V`, `M` | VJ stage, fullscreen, blend mode |
| `?` | Help |

## On Windows

Open the site in Edge or Chrome and choose **Install Crossbank** (the install
icon in the address bar, or the menu, then Apps). It then runs in its own
window from the Start menu, and it keeps working offline after the first
visit. For a gig, set Windows to your audio interface before opening it;
Crossbank uses the default output with interactive (low) latency.

## Develop

```sh
npm install
npm run dev          # http://localhost:5173
npm run build        # type-check and build to dist/
npm test             # Playwright smoke test against the production build
npm run demo-roms    # rebuild the demo cartridges in public/demo/
```

How it fits together:

- `src/deck.ts` runs one emulator, feeds its audio to the deck's AudioWorklet
  only as fast as it is consumed, records a 45-second capture ring, and keeps
  an APU history for the visuals.
- `src/audio/processors.ts` holds the AudioWorklet processors: the deck player
  (variable rate, loops, slices, reverse, chop patterns, slip), the master
  crusher, and the tap that feeds register clips.
- `src/audio/engine.ts` is the mixer graph.
- `src/music-scan.ts` is auto-start, music detection and the song scanner
  (run in `src/scan-worker.ts`).
- `src/registers.ts` is the register bank; `src/store.ts` is IndexedDB.
- `src/ui/` holds the views and canvas/WebGL visualizers.
- `tools/make-demo-roms.mjs` assembles the two demo cartridges with a tiny
  6502 assembler (`tools/asm6502.mjs`): original code, tiles and music.

## ROMs

Crossbank doesn't include or download any commercial games. Only load ROMs you
have the right to use. The demo cartridges in `public/demo/` are original
works under this repository's license.

## License

MIT. See [LICENSE](LICENSE). jsnes is Apache-2.0.
