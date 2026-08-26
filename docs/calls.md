# Voice & video calls

Calls in DMs and groups. Media is a peer-to-peer WebRTC **mesh** (DTLS-SRTP) and
never touches the server; the server relays signaling blobs it can't read and
owns nothing but the participant roster. A finished call leaves a record in the
conversation.

A DM call is a mesh of one peer — there is a single engine, not a 1:1 path plus a
group path. The sizing rules below and the reasoning behind them are in
[group-calls-plan.md](./group-calls-plan.md).

For a one-page summary of both the 1:1 and the group feature — layers, the
rules that differ, and the current gaps — see [calls-overview.md](./calls-overview.md).

| | |
| --- | --- |
| Client engine | `src/components/chat/call-context.tsx` (phases, roster, records) |
| Media transport | `src/components/chat/call-transport.ts` (`CallTransport`, `createMeshTransport`); `call-transport-sfu.ts` is an off-by-default SFU alternative — see [calls-production.md](./calls-production.md#phase-c-as-built) |
| UI | `src/components/chat/call-view.tsx` (`CallUI`, mounted by both shells) |
| Thread record | `src/components/chat/message.tsx` (`CallEventRow`), `src/lib/chat-data.ts` (`CallEvent`) |
| Server relay | `server.ts`, the `call:*` handlers |
| Wire types | `src/lib/socket-events.ts` (`Call*Payload` / `Call*Relay`) |
| Tests | `scripts/call-harness.mts` (server rules), `scripts/call-event-harness.mts` (1:1 in two browsers), `scripts/group-call-harness.mts` (3-way mesh in three browsers), `scripts/cam-upgrade-harness.mts` (a camera turned on during a voice call) |

## Limits

| | |
| --- | --- |
| Participants | 6 voice, 4 video — capped by what the call **carries**, enforced when someone joins |
| Rings | the members who are **online**, when they'd all fit in the call (≤5 others). Privacy and roster size don't enter into it |
| Huddle — no ring, joinable from the conversation | more online members than would fit, or nobody online at all |
| Video offered | when the **online** members would fit under the video cap (≤3 others). Because latecomers can come online and join, the cap is enforced at join time rather than guaranteed by the group's size |
| Devices per user per call | 1 — a second device displaces the first |

## The call state machine

One call at a time per client. `CallInfo.phase` is the whole lifecycle:

```
        startCall()                  someone joins             media connects
outgoing ──────────► (ringing) ─────────────────────► connecting ──────────► active
                                                           ▲                    │
incoming ─────────────────────────►  acceptCall()  ─────────┘                    ▼
   ▲                                 joinOngoing()                          teardown()
   └── call:invite relay                    declineCall / timeout / hang-up ─────┘
```

`CallInfo.outgoing` is derived from `starterId === us` rather than from who
clicked, so a starter who migrates devices keeps ownership of the thread record.

Ringing lasts `RING_TIMEOUT_MS` (45s). **No renegotiation ever happens** — every
peer's *transceivers* are fixed at setup, muting flips `track.enabled`, and a
camera switched on mid-call swaps a track under a sender that was negotiated
before there was a camera to put in it (see [Cameras mid-call](#cameras-mid-call)).
Handlers read live state through `callRef`/`handlersRef` so the socket listeners
(registered once per socket) never close over stale state.

### The mesh

Media sits behind `CallTransport` (`call-transport.ts`), so the engine above it
— phases, roster, ring timeouts, device migration, the thread record — doesn't
know how media travels. The interface is six calls: `start`, `addPeer`,
`removePeer`, `handleSignal`, `setVideoTrack`, `close`.

The one implementation is `createMeshTransport`: one `RTCPeerConnection` per
remote **device**, keyed by deviceId. Exactly one side of each pair offers:
**whoever is already in the call offers to a joiner, and the joiner only ever
answers** — carried by the `offering` argument to `addPeer`. That single rule
keeps the mesh glare-free with no tie-breaking. A leg that fails is dropped on
its own (`onFailed`); the call ends only when the last peer goes.

The seam exists so an SFU can replace the mesh without disturbing the engine —
it would publish once in `start` and subscribe per device in `addPeer`. Why
that's deferred, and what it would cost, is in
[calls-production.md](./calls-production.md#the-concrete-path-if-you-want-to-build-it).

### Signaling

A call *is* a socket room, `call:<groupId>:<callId>`. The room is the roster, so
there is almost **no per-call server state** to keep consistent: `fetchSockets()`
on it is adapter-aware (correct across nodes behind the Redis adapter), the
groupId is recoverable from the room name, and a crashed participant leaves
automatically.

**Except for dropped sockets.** Media is peer-to-peer and survives a websocket
blip untouched, so evicting on disconnect ended calls that were still perfectly
able to carry audio — and cascaded, because one eviction emptied everyone else's
roster in turn. A dropped device now keeps its seat for `CALL_DROP_GRACE_MS`
(10s), and `call:rejoin` reclaims it. Held seats are the one piece of per-call
server state, and they exist because the room can't express "expected back": a
blip usually hits *everyone* at once, and a socket leaves its rooms the instant
it disconnects, so without them the room would be empty and the first client
back would be told the call was over. They're node-local, which fits this
deliberately single-node deployment (see `render.yaml`); behind a Redis adapter
a reconnect landing on another node would be told `gone` — pessimistic, not
wrong, and the thing to revisit if this scales out.

| Event | Direction | Server does |
| --- | --- | --- |
| `call:start` | starter → server | **validates membership**, opens the room, rings if eligible, acks `{callId, video, ringing}` or `offline`/`unauthorized` |
| `call:invite` | server → **online** members' devices | rings when they'd all fit in the call |
| `call:join` | joiner → server | validates membership, refuses `full` at the call's own cap (4 video / 6 voice) or `gone`, displaces the joiner's own other device, acks the current roster |
| `call:rejoin` | reconnecting device → server | reclaims a held seat after a websocket blip; never displaces another device, announces `call:joined` so peers heal the leg |
| `call:joined` / `call:left` | server → the room | roster changes, per device |
| `call:decline` | invitee → server | relays `call:declined` into the room (`declined` or `busy`) |
| `call:handled` | server → the actor's other devices | this ring was handled here, stop |
| `call:kicked` | server → displaced device | the same user joined elsewhere |
| `call:ongoing` / `call:over` | server → conversation | drives the "Ongoing call · Join" bar |
| `call:signal` | device → device | relays blobs ≤256 KiB to `device:<toDeviceId>` |

`call:start` and `call:join` are the server-validated steps — they create UI out
of nothing — and both check **membership**, never `canAccess`: read access to a
public group must not be enough to place a call in it. Presence is resolved with
`fetchSockets()` (adapter-aware, so correct across nodes) and decides both who
rings and whether a **DM** fast-fails `offline`; a group with nobody online is a
huddle you can legitimately sit in and wait. Everything after routes by `callId`
and is dropped client-side for ids a client doesn't recognize.

Signaling is addressed **per device**. Routing by user would deliver a peer's
offer to every device that person has online, which is unsound in a mesh: a
sibling device is also ringing, knows the `callId`, and would act on an offer
meant for its peer. Clients announce their device id on connect
(`device:announce` → a `device:<id>` room).

### Cameras mid-call

A voice call can become a video call, one person at a time — and one person can
be asked to join in. Both ride `call:signal`, so **the server gained nothing**
for either: no new events, no per-call state, still a dumb relay.

**Turning your own camera on.** A voice call holds no camera track at all, so
this acquires one mid-call (`getCamera()` — video only, because re-requesting
audio would hand us a second microphone track and an echo) and hands it to the
transport. What it does *not* do is renegotiate. Both transports negotiate a
video transceiver **up front, whether or not there is a camera behind it** — the
mesh in `ensure`, the SFU by publishing a `cam` track name — so switching a
camera on is `sender.replaceTrack()`, which needs no SDP exchange.

That is worth the spare m-line per leg. The mesh's glare rule (*incumbents offer,
joiners answer*) only ever covers setup; mid-call offers can come from either
end, and nothing in that rule arbitrates them. Pre-negotiating deletes the
problem instead of solving it. `sendrecv` on both sides is load-bearing for the
same reason: an answerer cannot add m-lines, so a `sendonly` pair would leave one
side's transceiver unassociated and wanting an offer of its own.

Off means off — the track is stopped and detached, not merely disabled, so the
camera light actually goes out. Turning it back on re-acquires.

**Per-person media state.** Because a call can now be mixed — one person on
camera, the rest not — `CallInfo.video` no longer decides what gets drawn. Each
`CallParticipant` carries `camOn`/`micOn`, announced as a `media-state` signal
whenever it changes and again to every joiner as they arrive. That fan-out *is*
the mechanism: nothing replays it, so everyone tells everyone. This is not
inferable from the media — a video transceiver exists in a voice call, so a peer's
stream carries a video track long before and after there is a camera behind it —
and it is what fixed the older bug where a peer who turned their camera off in a
video call kept showing a frozen frame. A muted peer now shows it too.

One consequence: **every remote video element is muted and audio always rides a
per-peer `<audio>` sink.** Hanging sound off the video element only worked while
video was all-or-nothing per call; the moment a camera can go off under you, the
element unmounts and takes the audio with it.

**Asking someone else.** `cam-request` puts a prompt on their screen and does
nothing else — a camera is never turned on remotely, and the answer is a tap.
It's rate-limited at the source (`CAM_REQUEST_COOLDOWN_MS`, 20s) because the
difference between asking and nagging is how often you can do it, and the prompt
expires on its own (`CAM_REQUEST_TTL_MS`, 30s) since an unanswered ask is an
answer. It renders as a banner *inside the call panel*, not a toast: toasts
render into the app window, and a popped-out call lives in another one, so a
prompt that needs an answer has to appear where the person is looking.

**The cap is advisory here, deliberately.** Video is capped at
`CALL_MAX_VIDEO` (4) and the server enforces capacity at *join*, off the callId —
which cannot change mid-call. So `camAllowed()` stops the people already in a
call from taking it past the cap (and the control is hidden above it, the way the
conversation header hides the video-call button), but a later joiner can still
push a camera-on voice call over. Making it authoritative would mean moving
video-ness out of the callId into per-call server state, which is the one thing
this design has none of. A DM has no cap question at all.

A camera turned on mid-call does **not** change what the call was: the thread
record still reads *Voice call*, since `recordCall` reads `CallInfo.video`.

### The call surface

The comp draws **two** surfaces rather than one that grows, and `call-view.tsx`
follows that split:

| Phase | Surface |
| --- | --- |
| `incoming` / `outgoing` | **Docked card**, bottom-right (`CallDock`, the comp's `renderCallCard`) |
| `connecting` / `active` | **Full-screen panel** (`CallPanel`, the comp's `renderCallOverlay`) |

The card is the point: a call that is only *ringing* — in either direction —
shouldn't seize the window, so you can keep reading the conversation it's about
while it rings. 352px, radius 26, dark glass over a blur, a pair of expanding
rings on the avatar (green while a call is coming in, white while you're placing
one), and two half-width actions: Decline/Accept when receiving, Mute/End when
placing.

**Toasts sit bottom-centre because of this**, per the comp's `renderToast`.
That's load-bearing, not cosmetic: sonner's default bottom-right position stacks
toasts directly on top of Accept/Decline.

#### Popping the call out

`call-window.tsx` opens the panel in its own OS window, the way Messenger does.
It is a **React portal into a `window.open()`ed document**, not a second route:
the same React tree renders into the popup, so the MediaStreams,
PeerConnections and all call state stay exactly where they are. A second window
navigated to a call URL would mean a second socket, a second device identity and
a renegotiated call.

The cost is that the popup starts empty, so its `<style>`/`<link>` tags are
cloned from the opener and re-cloned on change (dev HMR rewrites them, and the
theme toggle rewrites the root attributes). The popup is closed when the call
ends, when the opener goes away, and when the user brings it back; the app window
keeps a card saying where the call went, since otherwise a popup hidden behind
the main window looks exactly like a dropped call.

#### The panel

`CallPanel` follows the comp's `renderCallOverlay`: a full-screen overlay
(fade-in, radial backdrop that lifts once video is up), the conversation title,
self picture-in-picture at 150×200, and 58px translucent controls floating at the
bottom (hang-up bigger and red). A call still connecting pulses three expanding
rings behind the avatar; a connected voice call shows a small equalizer so silence
still looks live. Those animations are CSS keyframes in `globals.css`
(`callIn`, `callRing`, `barsPulse`, `fadeUp`).

The comp only draws a 1:1 call, so the mesh **extends** that language rather than
replacing it: one peer keeps the comp's centred layout (their video full-bleed
when it's a video call), and two or more become a grid of 4:3 tiles with the same
rounded corners, name labels and backdrop. Every layout that shows a remote
participant marks itself `data-participant`/`data-connected`, so "who is on
screen" is answerable without knowing which layout is in play.

Two deliberate departures from the comp:

- **No speaker toggle.** The comp has one, but it's a mobile idiom — the web has
  no earpiece/speaker concept, only `setSinkId` device selection. A control that
  did nothing would be worse than its absence.
- **No "ended" card.** The comp keeps the card on screen after a declined or
  unanswered call, offering Call back / Dismiss. Here the call simply ends and
  the thread row records the outcome, which is the same information somewhere
  more durable. Worth revisiting if redialling from the card is wanted.

The panel stays modal while connected, matching the comp's `z-index: 300` — but
popping it into its own window is now the answer to multitasking during a call,
rather than shrinking it in place.

### Multi-device

An invite rings **every** device of the invitee; whichever one answers or declines
wins, and the rest get `call:handled`. A device already in a call auto-declines a
second invite as `busy`.

Joining from a second device **displaces** the first (`call:kicked`), because two
live devices for one user would feed back acoustically. The displacement is
ordered ahead of the new device's announcement — the old socket leaves the room
and its `call:left` is broadcast first — so incumbents never hold legs to both
devices and no audio is ever negotiated for the second one.
`scripts/call-harness.mts` asserts that ordering, not just the end state.

## The thread record

A finished call leaves one row in the conversation — the Messenger-style call
card, not a bubble.

**The starter writes it.** `recordCall` (call-context) hands the outcome to
`logCallEvent` (chat-context), which seals it into an ordinary E2EE message
carrying `MessageContent.call`. Starter-only is deliberate: everyone observes the
same hang-up, so letting each participant log its own row would multiply it. Going
through the message path — rather than generating a card locally the way the
comp's single-user mock does — means the row is persisted, reaches every device of
everyone in the conversation, and reaches someone who was offline when the call
came in.

In a group the row therefore describes the call **as the starter experienced it**:
they were present from `t0`, so duration and the peak participant count are exact,
but if they leave while others carry on, the row stops there. The alternative —
having the last participant out write it — needs the call's start time and peak
count to be shared state, which the room model deliberately doesn't have (a
node-local map would be wrong the moment participants land on different nodes
behind the Redis adapter).

Group rows carry `joined` (peak simultaneous participants → "4 on the call") and
render a "<Name> started a call" label above the card. A DM's "2 on the call" says
nothing, so it's omitted.

The server never learns what a DM call's row says: `call` rides inside the
envelope like `text`, so all it stores is ciphertext. For group calls it does know
the roster and duration, because it manages join/leave — see
[the privacy note](./group-calls-plan.md#the-thread-record), disclosed in
Settings → Privacy.

### Statuses

`CallEvent.status` is stored **from the caller's point of view**;
`callEventTitle(call, mine)` maps it to the viewer's wording.

| status | caller sees | callee sees | written when |
| --- | --- | --- | --- |
| `answered` | "Voice call" / "Video call" + talk time | same | media connected, then either side hung up |
| `declined` | "Call declined" / "Video call declined" | same | callee tapped Decline, their mic/camera failed, or they were **busy** |
| `unanswered` | "No answer" | "Missed voice call" / "Missed video call" | rang out (45s), or the caller cancelled first |

Two judgment calls worth knowing:

- **`busy` is a decline, not a no-answer.** The callee's client refused the
  invite and it never rang, so "No answer" would describe a 45-second ring that
  didn't happen — and would contradict the "X is on another call" the caller was
  just shown live.
- **An accepted call whose media never connected records as `unanswered`,** not
  as a 0:00 conversation. `answered` requires `startedAt`.

A call that never reached the peer at all (invite acked `offline`, or a transport
error) records **nothing** — nothing rang.

### Consequences elsewhere

- The row's `text` carries a readable rendering ("Missed voice call", "Voice call
  · 11:42"). That's what full-text search indexes, and what a client too old to
  know about `call` would render as a plain bubble.
- The conversation list previews it with no "You:" prefix (`previewOf`), so a
  caller's own row reads "No answer", not "You: No answer".
- `messageExcerpt` renders it as "📞 <title>" for quote/forward previews.
- Persistence is free: `message-db` stores the whole `Message` as JSON, so `call`
  survives reload and rides the encrypted history mirror.
- The card has no bubble affordances — no reactions, edit, or ⋯ menu. Tapping it
  redials the same kind of call (suppressed while another call is up).

## Configuration

Required in production: without a TURN relay, symmetric NATs never connect
(public STUN alone isn't enough). Two ways to supply one, and the client prefers
the first — full detail in [calls-production.md](./calls-production.md).

```bash
# Preferred: a Cloudflare Realtime TURN key. Read by the SERVER process only,
# which mints a short-lived credential per session and hands it to authenticated
# clients over the socket (`ice:servers`). Nothing reaches the client bundle.
TURN_KEY_ID=…
TURN_KEY_API_TOKEN=…
TURN_TTL_S=3600          # optional, default 3600

# Fallback, consulted only when the above are unset: a static-credential
# provider (ExpressTURN, self-hosted coturn). NEXT_PUBLIC_* is inlined at BUILD
# time and the credential is world-readable in the bundle.
NEXT_PUBLIC_TURN_URL=turns:turn.example.com:5349
NEXT_PUBLIC_TURN_USERNAME=…
NEXT_PUBLIC_TURN_CREDENTIAL=…
```

With neither set the ICE config is `stun:stun.l.google.com:19302` only. A
failed mint is never a failed call — it logs, negative-caches, and falls back.

Media capture needs platform permission plumbing, not just browser permission:

| Shell | Status |
| --- | --- |
| Browser | works (getUserMedia prompt) |
| Desktop (Electron) | works — `media` in `ALLOWED_PERMISSIONS` (`desktop/src/main.ts`), mic + camera entitlements in `desktop/build/entitlements.mac.plist`, usage strings in `desktop/electron-builder.yml` |
| iOS (Capacitor) | permission strings are in place (`NSMicrophoneUsageDescription`/`NSCameraUsageDescription` in `mobile/ios/App/App/Info.plist`); not yet exercised on a device |

## Testing

```bash
# server rules: membership, ring vs huddle, video gate, capacity, per-device
# signal routing, ordered device migration, crash-leave, reconnect grace,
# SFU proxy authorization (43 checks)
npx tsx --env-file=.env.local scripts/call-harness.mts

# 1:1 in two browsers, then reads the thread on each side:
# answered / cancelled / declined / busy (15 checks)
npx tsx --env-file=.env.local scripts/call-event-harness.mts [--headed] [--shots]

# a real 3-way mesh in three browsers: decline → join from the banner → late
# joiner fully meshed, media flowing on every leg, one camera on reaching every
# other leg, one thread row (23 checks)
npx tsx --env-file=.env.local scripts/group-call-harness.mts [--headed] [--shots]

# a camera turned ON during a VOICE call, in two browsers: the video m-line is
# there before the camera is, real VP8 flows down it with no renegotiation, the
# far side switches to video and back, and "ask for camera" only asks (17 checks)
npx tsx --env-file=.env.local scripts/cam-upgrade-harness.mts [--headed] [--shots]
```

The browser harnesses launch Chromium with
`--use-fake-device-for-media-stream`, so they exercise the actual WebRTC path —
ICE, DTLS, media — not a mock. Both need the dev server on :4000. `--shots` writes
screenshots to `/tmp` for a visual check against the design comp.

`group-call-harness.mts` measures **inbound RTP bytes per peer connection**, which
is the check that matters for a mesh: connections can reach `connected` while no
media flows. It collects the connections by wrapping `RTCPeerConnection` in a
page init script, so nothing in the app has to expose them for testing.

## Not built

- ~~TURN~~ — **done 2026-08-14.** Credentials are minted server-side from a
  Cloudflare Realtime key, verified end-to-end including relay-to-relay (a call
  where *both* sides need a relay, which ExpressTURN's free tier refused). Still
  set on the deployment, not just locally, before calling this closed in
  production.
- **Signaling isn't E2EE-sealed.** SDP (including DTLS fingerprints) transits
  the server in plaintext, so a malicious *server* could MITM media. The fix is
  to seal `call:signal` blobs in the existing envelope crypto — see the E2EE
  notes for the machinery this would reuse.
- **No push/wake for incoming calls.** `call:invite` fast-fails `offline` when
  the callee has no connected socket, and unlike `message:send` it sends no web
  push — so a closed or backgrounded app can't be rung at all.
- **More than 6 participants.** Would need an SFU (see
  [the plan](./group-calls-plan.md#why-not-an-sfu-first)); capacity refusals are
  counted server-side as the trigger to reconsider.
- **Huddle discovery is start-time only.** `call:ongoing` reaches members' user
  rooms for groups small enough to fan out to (≤6 members), but for a bigger one
  it only reaches the group room
  — whoever has the conversation open. Someone who opens a big group *after* a
  huddle started sees no Join bar until the next call event. Fixing it needs
  shared state (or a room scan) rather than a derived rule.
- **The mobile Calls tab isn't a call log.** `calls-screen.tsx` is a "start a
  call" contact list. Call history now exists as thread rows, so backing that tab
  with real history is a straightforward follow-up.
- **The join bar has no design.** The comp has no state for an ongoing call, so
  `OngoingCallBar` is modelled on the pinned bar and should get a design pass.
- **Answering before your device id is announced makes a silently dead call**
  (found 2026-08-26). `call:joined` carries the joiner's `deviceId` off
  `socket.data`, which `device:announce` sets on connect. Answer a ring before
  that lands and the server relays an **empty** deviceId, which `onJoined` drops
  on the floor — so no incumbent offers, no `RTCPeerConnection` is ever
  constructed, and both sides sit in a call that looks like it is connecting and
  never will. No toast, no failure, nothing in the roster. Reproduced repeatedly
  in the browser harnesses on a loaded machine, which is why
  `cam-upgrade-harness.mts` and `call-event-harness.mts` now wait for the
  *published* device instead of sleeping at it; `group-call-harness.mts` still
  uses a fixed wait and is the one that flakes. Two candidate fixes: refuse a
  `call:join` from a socket with no announced device (server-side, and it makes
  the failure loud), or don't offer Accept until the device identity is ready
  (client-side, and it makes the failure impossible).
