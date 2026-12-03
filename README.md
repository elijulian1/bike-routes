# Bike Route Planner (prototype)

A map app for planning a custom cycling route with many waypoints.
Stack: React + TypeScript + Vite, MapLibre GL JS (map), OpenFreeMap (tiles),
openrouteservice (cycling routing + search). All free, no credit card.

> Apple MapKit JS is NOT used: it needs a paid $99/yr Apple Developer membership.

## START HERE (Windows, one-time setup)

1. **Get a free routing key** (about 2 minutes)
   - Go to https://openrouteservice.org/dev/#/signup and create an account.
   - In the dashboard, click **Request a token**, choose type **Standard**, give it any name.
   - Copy the long key. Keep it handy.
2. **Unzip** this folder somewhere easy, e.g. `C:\Users\YOU\cycling-nav`.
3. Open the folder in File Explorer, click the address bar, type `powershell`, press Enter.
4. In the PowerShell window run these two commands (the first takes a minute or two, one time only):

       npm install
       npm run dev

5. Open the address it prints (usually http://localhost:5173) in Chrome or Edge.
6. In the app, a Settings box appears. Paste your key and press **Save**.

To stop the app: click the PowerShell window and press Ctrl+C.
Next time you only need steps 3 and 4 (just `npm run dev`).

### If PowerShell says "running scripts is disabled"
Run this once, answer `Y`, then retry:

    Set-ExecutionPolicy -Scope CurrentUser RemoteSigned

(Or use `npm.cmd install` and `npm.cmd run dev` instead.)

## How to use
- **Tap the map** to drop waypoints (the pin button turns tapping on/off).
- **Drag** a numbered pin to move it. The route redraws automatically.
- **Search** a place, then press **+ Add** to make it a waypoint.
- **Pull up the bottom panel** (tap the grey bar) to reorder (up/down), delete (x),
  undo/redo, set your average mph, and pick Regular / Road / Mountain bike routing.
- **Each leg** (between two waypoints) has a menu under it:
  - *Auto cycling route*: the routing engine picks roads (solid blue line).
  - *Straight line*: a direct line between the two waypoints (dashed).
  - *Draw by hand*: the panel closes, tap the map to add points along a trail the
    router doesn't know, then press **Done** (dashed line, white dots are your points).
  Dashed legs are NOT routed by the cycling engine. Use Undo to remove the last point.
- **Routes / GPX** button: save the route under a name on this device, load or delete
  saved routes, export a .gpx file, or import one.
- Your current route is also auto-saved, so refreshing or closing the page keeps it.
- Satellite, GPS-location and settings buttons are on the right edge.

## Navigation (Phase 4)
Build your route, open the bottom panel area and press **Start navigation**
(or **Practice ride**, see below). The screen switches to navigation mode:
- Top banner: next instruction and distance to it, plus distance to the next waypoint.
- Bottom panel: speed (mph), miles left, ETA (clock time), miles ridden. **End navigation** stops.
- The map follows you and rotates to your direction of travel. If you pan/zoom the map,
  following pauses and a **◎** button appears to recenter.
- 🔊/🔇 toggles spoken directions (off by default).
- Screen stays awake via the Wake Lock API where the device supports it.
- Your route is LOCKED: it is never recalculated. Pins can't be edited during navigation.

**Two kinds of turn cues.** Cues from the routing engine appear normally. For hand-drawn
or straight legs, and at waypoints joining two legs, the app can only GUESS turns from the
line's shape. Those say "Estimated from the route's shape, not a routing instruction".
Expect them to be rougher (e.g. a curve can look like a turn).

**Off route.** If you are more than ~35 m (more if GPS is poor) from the route for 2
readings in a row, the banner turns to "Off route" with your distance from it. Press
**Guide me back** to draw an orange dashed line to the nearest point on your route. It
asks the cycling router for a path; if that fails it says it is showing a straight-line
direction. Your original route stays unchanged either way. Returning to the route clears it.

**Practice ride.** Simulates a ride along your route at 5x your set speed (no GPS needed,
works at your desk). Use it to see the banner, spoken cues and arrival before the trip.
It cannot test off-route; that needs real movement.

### Windows -> iPhone with GPX
Export a GPX on the laptop, send it to yourself (email/AirDrop-alternative/cloud drive),
open the deployed app on the iPhone, then Routes / GPX -> Import GPX.
Our GPX keeps your waypoints and hand-drawn points exactly. A GPX from another app that
contains only a track is imported as one hand-drawn leg (exact line, no re-routing).
A GPX with waypoints but no hand-drawn data is re-routed with the cycling engine.

## Riding group (Phase 6, needs one-time free setup)
- 👥 button: Start a group (or paste an invite to join). Everyone in the group sees each other as
  coloured named dots; positions update about every 5 seconds while the app is open on screen.
- "Send my route to group" shares the exact route (waypoints, hand-drawn legs, turn cues). Others get a
  "shared a route" prompt and press Load it. Friends do not need their own routing key to load it.
- Uses a free Firebase Realtime Database over plain web requests (polling). Only the person who STARTS a group
  needs to paste the database address in Settings; invites carry it for everyone else.
- Leave group stops sharing. iPhone cannot share location while the app is closed or the screen is locked.
- Anyone with the invite can see the group's locations, so only send it to people you trust.

## Commands
- `npm install`  install dependencies (once)
- `npm run dev`  run locally
- `npm run build`  production build into `dist/`

## Known limitations (current state)
- Done: Phases 1-4 (map, planning, saving/GPX, navigation).
- Not yet built: offline app shell / service worker (Phase 5). Maps and routing need internet.
- iPhone browsers do not allow background GPS: navigation only tracks while the app is open
  and the screen is on. Locking the phone or switching apps pauses tracking.
- Spoken directions use the phone's built-in voice; whether they play with the silent switch
  on, or while music plays, has not been verified.
- Wake Lock support varies by iOS version and home-screen apps; if the screen dims, change
  Settings > Display & Brightness > Auto-Lock to "Never" for the ride.
- Navigation logic is tested with simulated GPS; it has NOT yet been tested on a real ride.
- Moving a waypoint keeps its hand-drawn leg attached; reordering or deleting waypoints
  resets any hand-drawn leg whose neighbour changed back to Auto.
- Hand-drawn points can't be dragged yet (use Undo and redraw).
- Importing a GPX with many waypoints sends many routing requests at once; the free plan
  has per-minute limits, so very large imports may need a minute and a retry.
- Route is always a CYCLING route from openrouteservice; if it fails you get an error,
  never a silent driving route.
- Free routing has daily and per-minute limits (check your dashboard at account.heigit.org).
  Each waypoint pair is one request (cached while the page stays open).
- The service now lives at api.heigit.org (the old api.openrouteservice.org address was retired).
- Satellite uses USGS imagery (US coverage) and has not been verified end to end yet.
- Dark mode changes the interface only, not the map colors.
- Phone GPS needs HTTPS, so GPS will not work on your phone via the local dev address.
  It works on localhost on the laptop and on the deployed (HTTPS) site.
- Map tiles and routing need internet.
