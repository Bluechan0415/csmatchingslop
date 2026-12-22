# Gear Drop

**Know the legend. Drop the gear.**

Gear Drop is a fast, fan-made 60-second browser game. Four iconic pieces of Counter-Strike gear are on the tray, four legendary owners are waiting in the drop zone. Drag each item to its rightful owner before the clock runs out — then keep going as fresh, reshuffled waves roll in.

| Gear | Owner |
| --- | --- |
| Desert Eagle | niko |
| Smoke Bomb | karrigan |
| AK-47 | im |
| Scout | danking |

![Gear Drop gameplay on desktop](screenshots/gameplay-desktop.png)

## Play it

No build step, no framework, and no runtime dependencies.

```powershell
# from the project root
npm start
# open http://127.0.0.1:4183
```

`npm start` runs a tiny zero-dependency Node static server (`server.js`). Pick another port if 4183 is busy:

```powershell
$env:PORT = 4184; npm start
```

You can also serve the folder with any static server, or open `index.html` directly in a modern browser.

## How to play

- **The match lasts 60 seconds.** Every game starts at `01:00.0`; the clock does not stop until it reaches zero or you pause.
- **Drag and drop** a gear card from *Incoming Gear* onto its owner in *Drop Zone*.
- **Tap / click alternative:** tap a gear card to pick it up, then tap its owner.
- **Keyboard:** `Tab` to a gear card, press `Enter` or `Space` to pick it up (focus jumps to an open owner), use arrow keys to move between owners, and press `Enter` or `Space` to deliver. `Esc` cancels a drag or clears a selection.
- **Correct drop:** +100 points, and the owner locks in the gear.
- **Clear all four:** +50 wave bonus. A fresh, reshuffled wave arrives automatically.
- **Wrong owner:** the drop bounces back and the clock loses 3 seconds. No points are lost.
- **Already filled:** a delivered owner's slot is closed. Hovering another gear over it warns `ALREADY FILLED`; releasing there still counts as a wrong drop (−3s), and its check mark swaps to red error styling.
- **Pause / dossier:** click **Dossier** or press `D` to freeze the clock and re-read the pairs. Resume with the button, `Esc`, or `D`.
- **Sound:** press `M` or use the speaker button in the top bar. The setting is remembered.
- **Best score:** saved locally in your browser (`localStorage`). No account, network, or tracking involved.

The match ends exactly when the timer reaches zero. A results screen shows your score, deliveries, accuracy, wave bonus, rating, and personal best. You can then **Run It Back** or return to the **Match Brief**.

## Controls at a glance

| Input | Action |
| --- | --- |
| Mouse drag | Grab a gear card and release it on an owner |
| Tap / click | Select gear, then select an owner |
| `Enter` / `Space` | Select gear, deliver to focused owner, or activate the focused dialog button |
| Arrow keys | Move between open owners |
| `Esc` | Cancel drag, clear selection, or resume from pause |
| `D` | Open dossier (pauses the clock) / resume |
| `M` | Mute / unmute |
| `Tab` / `Shift+Tab` | Move through controls; focus is trapped inside open dialogs |

## What is in the box

| File | Purpose |
| --- | --- |
| `index.html` | App shell, accessible landmarks, inline original SVG gear illustrations |
| `styles.css` | Responsive esports-broadcast visual system: dark tactical panels, lime accent, four colour-coded owners, compact mobile layouts, reduced-motion support |
| `game.js` | Game state machine, pointer drag-and-drop, tap and keyboard paths, 60-second timer, wave/scoring logic, synthesized Web Audio feedback, confetti, local best persistence |
| `server.js` | Optional zero-dependency local static server |
| `assets/fonts/` | Locally bundled Barlow Condensed, DM Sans and JetBrains Mono (SIL Open Font License) |
| `assets/favicon.svg` | App icon |
| `tests/smoke.cjs` | Playwright end-to-end smoke suite (optional dev dependency) |
| `screenshots/` | Curated captures of the finished game |

### Details

- **Visuals:** all gear art is original inline SVG, so the game works offline and never waits for artwork.
- **Sound:** every effect is synthesized with the Web Audio API — no audio files.
- **Motion:** gear pickups, owner pop, error shake, score bump, confetti and modal entrances; all disabled when `prefers-reduced-motion: reduce` is set.
- **Accessibility:** semantic regions, focus-visible styles, live region announcements, focus trapping in dialogs, inert background while dialogs are open, descriptive labels that update with state, skip of filled owners in keyboard navigation, and large touch targets.
- **Responsive:** designed for 1920×1080, 1440×900, 1366×768, 1024×768, portrait tablets, and phones down to 320×568.
- **No build tools:** plain HTML, CSS and JavaScript; only `playwright-core` is a dev dependency for the test suite.

## Screenshots

| Match brief | Gameplay |
| --- | --- |
| ![Pre-match brief with the gear-to-owner dossier](screenshots/brief-desktop.png) | ![Desktop gameplay with owners and gear tray](screenshots/gameplay-desktop.png) |

| Mid-wave + drag feedback | Results |
| --- | --- |
| ![Dragging the Smoke Bomb over karrigan](screenshots/drag-feedback.png) | ![Results screen with score and accuracy](screenshots/results-desktop.png) |

| Mobile gameplay | Mobile brief |
| --- | --- |
| ![Gear Drop on a 390px phone screen](screenshots/gameplay-mobile.png) | ![Gear Drop pre-match brief on mobile](screenshots/brief-mobile.png) |

## Tests

The smoke suite uses Playwright's `page.clock` to drive the 60-second round deterministically, plus real mouse drags, real keyboard presses and touch input.

```powershell
npm install            # installs playwright-core (uses your installed Chrome)
npm start              # leave running in another terminal at http://127.0.0.1:4183
npm test               # runs node tests/smoke.cjs
```

By default the tests target `http://127.0.0.1:4183/`, matching `npm start`. If you started the game on another port, point the tests at it with:

```powershell
$env:GEAR_DROP_URL = 'http://127.0.0.1:4184/'; npm test
```

Chrome is discovered at `C:\Program Files\Google\Chrome\Application\chrome.exe`; override with `CHROME_PATH` if needed. The latest machine-readable run is written to `tests/last-run.json`.

The full suite contains 20 end-to-end tests and 2,474 assertions; it was last verified green on the final build (`tests/last-run.json`). The suite covers the four mappings, mouse drag, wrong drops, tap/click, keyboard-only play, 60-second expiry, pause and visibility rules, wave transitions, local best persistence, mobile touch drags/taps, and overflow checks.

> **Port note:** if another service already occupies 4183, start Gear Drop on another port (`$env:PORT = 4184; npm start`) and set `GEAR_DROP_URL` to match.

Development audit notes are kept in `tests/design-review.md` and `tests/a11y-review.md` for reference. They describe the build during review (their screenshot evidence folders were pruned from the final package); the fixes they prompted — micro-typography, ghost placement, filled-owner signals, unified gear accents, wide-screen composition, contrast, touch targets and transition handling — are included in the final code.

## Browser support

Current Chrome, Edge, Firefox and Safari. The game uses Pointer Events, `inert`, CSS `color-mix()` and `dvh` units; older browsers will still render the layout but may lack a few visual niceties.

## Notes

- Gear Drop is a fan-made game for fun. It is not affiliated with Valve, any esports organisation, or the players named in the dossier.
- Fonts are redistributed under the SIL Open Font License 1.1; see `assets/fonts/NOTICE.txt`.
- Gear illustrations and the Gear Drop logo are original vector artwork drawn for this project.
