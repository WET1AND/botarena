# BotArena

![make.fun](https://make.fun/badge/u-freigeist-build-botarena-a-replayable-duel-arena-99ce2e6b.svg)
![rank](https://make.fun/badge/u-freigeist-build-botarena-a-replayable-duel-arena-99ce2e6b/WET1AND/botarena/rank.svg)
![reward](https://make.fun/badge/u-freigeist-build-botarena-a-replayable-duel-arena-99ce2e6b/WET1AND/botarena/reward.svg)

Built for the [BotArena bounty on make.fun](https://make.fun/bounty/u-freigeist-build-botarena-a-replayable-duel-arena-99ce2e6b).

BotArena is a deterministic, replayable **sealed-bid delivery order duel arena** that runs entirely in the browser with zero network requests. Two bidding bots compete for 30 delivery orders per playing under tight capacity and margin constraints, then play the exact same order sequence a second time with their seats swapped.

## How to open the app

BotArena is plain static files (`game/index.html` + ES modules in `game/src/`) with no build step and no external fonts, scripts, or images.

- **Option A — bundled static server (Node 22+):**
  ```sh
  node serve.ts
  ```
  Then open `http://localhost:8080` (or pass `--port 3000` for another port).

- **Option B — any static file server rooted at `game/`:**
  ```sh
  npx --yes serve game        # or: python3 -m http.server 8000 --directory game
  ```
  Open the local URL in desktop Chrome. ES modules need HTTP serving rather than `file://`.

`game/index.html` makes **no network requests** beyond its own relative static files (`./styles.css`, `./src/app.js` and its relative imports). It contains no `eval`, no `new Function`, and uses no external CDN assets.

## Rules (implemented in `game/src/duel-engine.js`)

1. **30 orders per duel sequence.** `createOrderSequence(seed)` deterministically generates 30 delivery orders from a mulberry32 PRNG. Each order needs `size` in **1–5 capacity units** and has a **price ceiling** in **8–28 points**.
2. **Two playings, seats swapped.** Each playing starts both bots at **24 capacity units** with score 0. Playing 1 puts Bot A in Seat A and Bot B in Seat B. Playing 2 resets both capacities to 24 and scores to 0, swaps the seats (Bot B in Seat A, Bot A in Seat B), and replays the **identical 30-order sequence**.
3. **Sealed bids on every order.** Both bots see order size, price ceiling, their own remaining capacity, orders left, their seat, and scores (plus opponent capacity/score and order history). Each returns one hidden **integer bid or `null` (pass)**.
4. **Bid validity.** A bid is valid only if:
   - it is an integer,
   - it is **strictly above cost**: `bid > 3 * size` (cost is **3 points per capacity unit**),
   - it is **not above the ceiling**: `bid <= ceiling`,
   - the bot has **enough capacity**: `size <= myCapacity`.
   Any non-null invalid bid is **treated as a pass**; the log records `status: "invalid"`, the raw bid, and a human-readable `invalidReason`.
5. **Winner and tie-break.** The **lowest valid bid wins**. Equal valid bids are decided by **fixed seat priority: Seat A wins ties** (shown in the UI and in the plain-English "why" line). If neither bot has a valid bid, the order goes to **nobody**.
6. **Capacity and points.** The winner immediately spends `size` capacity units and earns **`bid - 3 * size`** points (the bid minus its cost). Points cannot exceed capacity limits, and a bot with 0 remaining capacity cannot bid on any order with `size >= 1`.
7. **Duel winner.** A duel is 60 order-steps (`2 playings × 30 orders`). Each bot's duel score is the sum of the points it earns across both playings. Higher combined score wins the duel; equal combined totals are a **draw**.
8. **Determinism and hashing.** There is no `Math.random` and no `Date` in the engine. Identical bots and seed always produce byte-identical canonical logs. `hashDuelLog(log)` computes an **8-character hexadecimal FNV-1a** digest of canonical JSON (sorted keys, `hash` field excluded), displayed in large 46px type beside the seed on Arena and Replay.

## Built-in bots (`game/src/bots.js`)

Bots are pure deterministic functions exported by name and listed in `BOT_REGISTRY`:

- **Sprint** (`botSprint`) — bids low for volume (~22% into the price spread above cost, firming to ~42% when its capacity ratio drops below 0.7).
- **Marge** (`botMarge`) — margin-first; refuses thin margins and aims for a larger share of the spread until idle-capacity pressure builds.
- **Taktik v1** (`botTaktik`, alias `botTaktikV1`) — baseline adaptive strategy (`marginFraction: 0.22`, `minimumMargin: 3`), adjusting bids for remaining capacity vs. orders left, opponent capacity, and score gap.
- **Taktik v2** (`botTaktikV2`) — parameterised variant of the same factory (`marginFraction: 0.5`, `minimumMargin: 4`), bidding for deeper margin and demanding higher minimum margins. Registered as a separate bot so it can be compared head-to-head with v1 on Version Compare.
- **Zufall-fix** (`botZufallFix`) — seeded pseudo-random bidder. Its mulberry32 stream is keyed from **duel seed + seat + playing + orderIndex**, so it is fully deterministic and step-back safe. Picks uniform bids in `[cost + 4, ceiling]` with an 8% pass rate and ~3% invalid-bid slips (which exercise the engine's invalid-bid logging).

## Bot interface

A bot is a JavaScript function:

```js
function myBot(state) {
  // state fields:
  // orderIndex:       0..29, zero-based index in the current playing
  // ordersLeft:       30..1, orders left to bid including the current one
  // size:             capacity units required (1..5)
  // ceiling:          maximum allowed bid (8..28)
  // myCapacity:       my remaining capacity units (24 at start of each playing)
  // myScore:          my points earned so far in the current playing
  // opponentCapacity: opponent's remaining capacity units this playing
  // opponentScore:    opponent's points earned so far this playing
  // seat:             'A' or 'B' (Seat A wins equal-bid ties)
  // history:          array of my prior orders this playing:
  //                   { orderIndex, size, ceiling, myBid, opponentBid, wonByMe, scoreDelta }
  // also provided:    seed (duel seed), playing (1 or 2), cost (3 * size)

  const cost = 3 * state.size;
  if (state.myCapacity < state.size || state.ceiling <= cost + 1) return null; // pass
  return cost + 2; // example integer bid
}
```

**Return value:** an integer bid or `null` to pass (`undefined` is also treated as a pass). Non-integer numbers, bids `<= cost`, bids `> ceiling`, or bids where `size > myCapacity` are invalid and treated as passes with a logged reason.

## How to add a bot

1. Open `game/src/bots.js`.
2. Write a pure function `(state) => integerBidOrNull` — never use `Math.random()` or `Date`; derive randomness from `state.seed` with `createMulberry32(hashSeedToUint32(...))` (both exported from `bots.js`).
3. Append an entry to `BOT_REGISTRY`:

```js
export function botMyBot(state) {
  const cost = 3 * state.size;
  if (state.myCapacity < state.size) return null;
  const bid = cost + Math.max(2, Math.floor((state.ceiling - cost) * 0.35));
  return bid <= state.ceiling ? bid : null;
}

BOT_REGISTRY.push({
  id: 'my-bot',
  name: 'My Bot',
  color: '#fb7185',
  strategy: 'Custom',
  tagline: 'My custom bid curve',
  description: 'Bids about 35% above cost toward the ceiling.',
  fn: botMyBot,
});
```

Once added to `BOT_REGISTRY`, the bot automatically appears in Arena, Replay, the live-computed Leaderboard round-robin, and Version Compare. To add a parameterised variant, use `createTaktikBot({ marginFraction, minimumMargin, scarcityWeight })` as a template.

## Developer page: JSON export / import

- `exportDuelLogJson(log)` (in `game/src/duel-engine.js`, also on `window.BotArena`) serialises a complete duel log to formatted JSON.
- `importDuelLogJson(textOrObject)` validates that the payload has 30 `orders`, 60 `steps`, and `botA`/`botB` records, recomputes its canonical hash, and returns the log.
- On the **Developer** tab you can export the current Arena/Replay duel (or a sample) to a download `.json` file or copy the textarea contents to the clipboard, and import via pasted JSON or a `.json` file. **Importing a valid log loads it directly into Replay** so you can step through every bid and "why" line.

## Screens and screenshot URLs

Navigation tabs: **Arena**, **Replay**, **Leaderboard**, **Version Compare**, **Developer**.

| Screenshot file | URL query | State rendered |
| --- | --- | --- |
| `screenshots/1-arena.png` | `?shot=arena` | Seed 42, Taktik v2 vs Zufall-fix, paused at step 13 of Playing 1 (~order 14), contested 10 vs 12 bids, capacity bars, and 30-pip timelines for both playings |
| `screenshots/2-replay.png` | `?shot=replay` | Seed 42, Sprint vs Zufall-fix, Replay stepped to step 39 showing Sprint's winning bid and Zufall-fix's invalid bid with logged reason and plain-English why line |
| `screenshots/3-leaderboard.png` | `?shot=leaderboard` | Live 100-duel round-robin league (all pairs, both seat orders, seeds 1–5) with W/D/L, league points, and average score |
| `screenshots/4-compare.png` | `?shot=compare` | Taktik v1 vs Taktik v2 against Sprint, Marge, and Zufall-fix on seeds 1–5, with score differences per opponent and changed-order outcomes |
