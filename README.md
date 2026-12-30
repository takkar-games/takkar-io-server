# Takkar.io — Multiplayer Server

Server-authoritative multiplayer for Takkar.io. Zero dependencies, just Node.js 18+.

## Run locally
```bash
cd multiplayer
node server.js
```
Then open http://localhost:8080 in your browser.
- **Create Party** gives you a 6-character party code. Share it with friends.
- Friends open the same address, enter the code, and tap **Join**.
- **Quick Play** drops everyone into one global room.
- Bots fill the arena so it is never empty. A human joining replaces a bot.

On the same Wi-Fi, friends can use your computer's local IP instead of localhost,
for example `http://192.168.1.10:8080` (allow Node through your firewall).

## Test
```bash
node test_multiplayer.js
```
Starts the server, connects two real WebSocket clients, creates and joins a
party, plays, and verifies that cheat payloads (fake position/mass/coins)
are ignored by the server.

## How it works
- Server simulates the whole game at 60 ticks/second: movement, dash,
  weapons, special abilities, collisions, orbs, kills, modes.
- Clients send only inputs (direction + dash/fire/special buttons) 30x/second.
- Server sends state snapshots 20x/second; the client interpolates between
  them and renders at display refresh rate with an FPS counter.
- All 8 modes, 8 maps, 12 characters, 6 weapons, 6 abilities and 100 skins
  from the single-player game are supported.

## Security built in
- Server-authoritative: modified clients cannot teleport, speed-hack, or
  edit mass/coins/kills. Extra fields in messages are ignored.
- Name sanitization, allowlists for mode/map/character/weapon/ability/skin.
- Party codes are crypto-random (6 chars), rooms are capped at 24 humans.
- Message rate limiting (90/sec) with disconnect for flooding, 16KB payload cap.
- WebSocket frames must be masked per RFC6455; CSP and nosniff headers served.

## Going global (public launch)
The code is ready; it needs a public host with a domain + HTTPS so players
worldwide can open one link. Any small Node host works (a $5-10/month VPS,
Render, Railway, Fly.io, etc.):
1. Upload this `multiplayer` folder.
2. Start command: `node server.js` (the host sets `PORT` automatically).
3. Put it behind HTTPS (the host usually provides this); the client then
   automatically uses secure `wss://` connections.
4. For many regions, run one server per region and let players pick the
   closest one, exactly like Agar.io/Slither.io do.

Next steps after hosting: accounts + saved skins/coins in a database,
matchmaking by region, and ads/rewarded revive for monetization.
