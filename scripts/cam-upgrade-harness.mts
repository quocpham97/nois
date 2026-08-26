// Turning a camera ON during a VOICE call, in two real browsers.
//
// This is the leg no unit test can reach, and the one the whole design rests on:
// a voice call has no camera track at all, so the video transceiver is
// negotiated up front with nothing behind it and the camera is swapped in later
// with `replaceTrack` (see call-transport.ts). Either real VP8 flows down that
// pre-negotiated m-line or the feature is a UI that lies — and only Chromium
// with fake capture devices can tell the two apart.
//
// Flow, in a DM: A places a VOICE call, B accepts, A turns their camera on, A
// turns it off, then B ASKS for it and A accepts the ask.
//
// What it pins down:
//   - a voice call draws avatars, not video, on both sides
//   - a camera turned on mid-call reaches the other side as inbound VIDEO bytes,
//     with no renegotiation (the m-line was there all along)
//   - the far side switches to video on the `media-state` announce, and back to
//     the avatar when the camera goes off — which is the only thing that can
//     tell it, since the video track never leaves the stream
//   - "ask to turn on camera" prompts the other side and NEVER turns it on
//     itself: the banner is what appears, and video only follows the tap
//
// Needs the dev server on :4000. Run:
//   npx tsx --env-file=.env.local scripts/cam-upgrade-harness.mts [--headed] [--shots]

import { chromium, type Browser, type Page } from "playwright";
import { io, type Socket } from "socket.io-client";
import { encode } from "next-auth/jwt";
import { getPool } from "../src/lib/db.ts";
import { dmIdFor } from "../src/lib/dm-id.ts";

const URL = "http://localhost:4000";
const A = "camup-ana@test";
const B = "camup-ben@test";
const HEADED = process.argv.includes("--headed");

const results: string[] = [];
const check = (cond: boolean, label: string) =>
  results.push(`${cond ? "PASS ✅" : "FAIL ❌"}  ${label}`);
const sleep = (ms: number) => new Promise((f) => setTimeout(f, ms));

async function jwtFor(uid: string): Promise<string> {
  return encode({
    token: { uid, name: uid },
    secret: process.env.AUTH_SECRET!,
    salt: "authjs.session-token",
  });
}

async function connect(uid: string): Promise<Socket> {
  const s = io(URL, {
    transports: ["websocket"],
    extraHeaders: { cookie: `authjs.session-token=${await jwtFor(uid)}` },
    forceNew: true,
  });
  await new Promise<void>((res, rej) => {
    s.on("connect", () => res());
    s.on("connect_error", rej);
    setTimeout(() => rej(new Error("connect timeout")), 6000);
  });
  return s;
}

async function dismissDialogs(page: Page): Promise<void> {
  for (let i = 0; i < 6; i++) {
    if (!(await page.locator('[data-slot="dialog-overlay"]').count())) return;
    await page.keyboard.press("Escape");
    await sleep(300);
  }
}

async function click(page: Page, selector: string): Promise<void> {
  await page.waitForSelector(selector, { timeout: 20000 });
  await dismissDialogs(page);
  await page.click(selector, { timeout: 20000 });
}

/** Remote participant tiles, and whether each one's media is up. */
const tiles = (page: Page) =>
  page.locator("[data-participant]").evaluateAll((els) =>
    els.map((el) => ({ connected: el.getAttribute("data-connected") === "1" })),
  );

/** Video elements rendered for a remote participant — the avatar/stream choice. */
const remoteVideos = (page: Page) =>
  page.locator("[data-participant] video").count();

/**
 * Inbound bytes per RTP stream of one kind. Peer connections are collected by an
 * init script at construction time, so the app exposes no test hooks; `kind` is
 * what makes this harness sharper than the group one — "media flows" would pass
 * on the audio that was always there.
 */
async function inboundBytes(page: Page, kind: "audio" | "video"): Promise<number[]> {
  return page.evaluate(async (want) => {
    const pcs = (window as unknown as { __pcs?: RTCPeerConnection[] }).__pcs ?? [];
    const out: number[] = [];
    for (const pc of pcs) {
      if (pc.connectionState !== "connected") continue;
      const stats = await pc.getStats();
      stats.forEach((r) => {
        if (r.type === "inbound-rtp" && r.kind === want) {
          out.push(typeof r.bytesReceived === "number" ? r.bytesReceived : 0);
        }
      });
    }
    return out;
  }, kind);
}

const flowing = (bytes: number[]) => bytes.filter((b) => b > 0).length;

/**
 * What each hidden audio sink actually holds. This is the regression inbound RTP
 * cannot see: if a peer's stream were replaced by a video-only one (an `ontrack`
 * whose `streams` array is empty, say) the tile would still show video and the
 * byte counts would still climb — the call would just be silent.
 */
const sinkTracks = (page: Page) =>
  page.evaluate(() =>
    [...document.querySelectorAll("audio")].map((el) => {
      const s = (el as HTMLAudioElement).srcObject as MediaStream | null;
      return s
        ? s
            .getTracks()
            .map((t) => t.kind)
            .sort()
            .join("+")
        : "none";
    }),
  );

/**
 * Negotiated video transceivers — the pre-negotiation property itself, read off
 * the connection rather than inferred from stats. `inbound-rtp` is no use here:
 * Chromium reports one only once packets have actually arrived, so before the
 * camera goes on there is a negotiated m-line with no stats entry at all.
 */
const videoTransceivers = (page: Page) =>
  page.evaluate(() => {
    const pcs = (window as unknown as { __pcs?: RTCPeerConnection[] }).__pcs ?? [];
    let n = 0;
    for (const pc of pcs) {
      if (pc.connectionState !== "connected") continue;
      for (const t of pc.getTransceivers()) {
        if (t.mid && t.receiver.track?.kind === "video") n += 1;
      }
    }
    return n;
  });

const panelText = async (page: Page) =>
  ((await page.textContent("body")) ?? "").replace(/\s+/g, " ");

/** How many E2EE devices this user has PUBLISHED. */
async function deviceCount(uid: string): Promise<number> {
  const r = await getPool().query<{ n: number }>(
    `SELECT count(*)::int AS n FROM device_key WHERE user_id = $1`,
    [uid],
  );
  return r.rows[0]?.n ?? 0;
}

/**
 * Wait until a freshly opened browser has published its E2EE device.
 *
 * A fixed sleep was the old approach here and it is a silent trap, not merely a
 * slow one: accept a call before this device's id has been announced and the
 * server relays `call:joined` carrying an EMPTY deviceId, which the incumbent's
 * `onJoined` drops on the floor. Nobody offers, no RTCPeerConnection is ever
 * built, and the result is a dead call that looks exactly like a connecting one —
 * which then gets reported as "the camera feature is broken".
 *
 * Falls through after `ms` rather than failing: a device that was already
 * published (a reused profile) never moves the count, and proceeding is right.
 */
async function waitForDevice(uid: string, before: number, ms = 45000): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if ((await deviceCount(uid)) > before) return;
    await sleep(750);
  }
}

async function waitForTiles(page: Page, n: number, ms = 25000): Promise<void> {
  await page
    .waitForFunction(
      (want) =>
        document.querySelectorAll('[data-participant][data-connected="1"]').length >= want,
      n,
      { timeout: ms },
    )
    .catch(() => {});
}

/** Wait for a remote <video> to appear (or go) — the far side's own decision,
 *  reached over `media-state`, so it is worth waiting on rather than sleeping. */
async function waitForRemoteVideo(page: Page, want: boolean, ms = 15000) {
  await page
    .waitForFunction(
      (w) => (document.querySelectorAll("[data-participant] video").length > 0) === w,
      want,
      { timeout: ms },
    )
    .catch(() => {});
}

async function main() {
  // Seed the DM so both sides have the conversation (call:start validates
  // membership, and a DM that doesn't exist yet has no roster).
  const seed = await connect(A);
  await sleep(300);
  seed.emit("dm:create", {
    recipientId: B,
    text: `camup-${Date.now()}`,
    clientId: "seed1",
  });
  await sleep(1200);
  seed.disconnect();
  const dmId = dmIdFor(A, B);

  const browser: Browser = await chromium.launch({
    headless: !HEADED,
    args: [
      "--use-fake-device-for-media-stream",
      "--use-fake-ui-for-media-stream",
      "--autoplay-policy=no-user-gesture-required",
    ],
  });

  const openAs = async (uid: string): Promise<Page> => {
    const ctx = await browser.newContext({
      viewport: { width: 1280, height: 900 },
      permissions: ["microphone", "camera"],
    });
    await ctx.addCookies([
      {
        name: "authjs.session-token",
        value: await jwtFor(uid),
        domain: "localhost",
        path: "/",
        httpOnly: true,
        sameSite: "Lax",
      },
    ]);
    const page = await ctx.newPage();
    await page.addInitScript(() => {
      const Native = window.RTCPeerConnection;
      const seen: RTCPeerConnection[] = [];
      (window as unknown as { __pcs: RTCPeerConnection[] }).__pcs = seen;
      // @ts-expect-error - test-time wrapper
      window.RTCPeerConnection = function (...args: unknown[]) {
        // @ts-expect-error - forwarding to the native constructor
        const pc = new Native(...args);
        seen.push(pc);
        return pc;
      };
      window.RTCPeerConnection.prototype = Native.prototype;
    });
    await page.goto(`${URL}/${dmId}`, { waitUntil: "domcontentloaded" });
    await page.waitForSelector("text=Connected", { timeout: 30000 });
    await dismissDialogs(page);
    return page;
  };

  const [devA, devB] = [await deviceCount(A), await deviceCount(B)];
  const pageA = await openAs(A);
  const pageB = await openAs(B);
  await Promise.all([waitForDevice(A, devA), waitForDevice(B, devB)]);

  // --- 1. a VOICE call, connected, with nobody on camera ------------------------
  await click(pageA, '[title="Start a voice call"]');
  await click(pageB, "text=Accept");
  await waitForTiles(pageA, 1);
  await waitForTiles(pageB, 1);
  await sleep(3000); // let RTP accumulate

  // Asserted before anything about cameras, so that a call which never
  // negotiated is reported as that rather than as four camera failures.
  const upA = (await tiles(pageA)).filter((t) => t.connected).length;
  const upB = (await tiles(pageB)).filter((t) => t.connected).length;
  check(
    upA === 1 && upB === 1,
    `the voice call connected on both sides (A ${upA}, B ${upB})`,
  );

  check((await remoteVideos(pageB)) === 0, "a voice call draws an avatar, not video");
  check(
    /Voice call/.test(await panelText(pageB)),
    "the panel calls it a voice call",
  );
  check(
    flowing(await inboundBytes(pageB, "audio")) === 1,
    "audio flows on the voice leg",
  );
  const voiceSinks = await sinkTracks(pageB);
  check(
    voiceSinks.length === 1 && voiceSinks[0].includes("audio"),
    `their audio is on a sink, not a video element (${voiceSinks.join(", ") || "none"})`,
  );
  // The video m-line must already be negotiated, and carrying nothing. That is
  // what makes the swap possible without an offer, and it is the piece that
  // would silently stop existing if `ensure` regressed to `addTrack`.
  const preTx = await videoTransceivers(pageB);
  check(
    preTx === 1 && flowing(await inboundBytes(pageB, "video")) === 0,
    `a video m-line is negotiated up front and carries nothing (${preTx} transceiver)`,
  );
  // Offered in a voice call at all — the whole point.
  check(
    (await pageA.locator('[title="Turn camera on"]').count()) === 1,
    "a voice call offers to turn the camera on",
  );

  // --- 2. A turns their camera on, mid-call -------------------------------------
  await click(pageA, '[title="Turn camera on"]');
  await waitForRemoteVideo(pageB, true);
  await sleep(4000); // let video RTP accumulate

  check(
    (await remoteVideos(pageB)) === 1,
    "the other side switches from the avatar to video",
  );
  check(
    flowing(await inboundBytes(pageB, "video")) === 1,
    `real video reaches them with no renegotiation (${(await inboundBytes(pageB, "video")).join(", ")} bytes)`,
  );
  check(
    /Video call/.test(await panelText(pageB)),
    "and it now reads as a video call",
  );
  check(
    (await pageA.locator('[title="Turn camera off"]').count()) === 1,
    "the sender's control flips to turning it off",
  );
  // Their audio must survive the layout change: sound rides a sink, not the
  // video element that just appeared.
  check(
    flowing(await inboundBytes(pageB, "audio")) === 1,
    "audio keeps flowing once video appears",
  );
  const mixedSinks = await sinkTracks(pageB);
  check(
    mixedSinks.length === 1 && mixedSinks[0].includes("audio"),
    `and their sink still holds it (${mixedSinks.join(", ") || "none"})`,
  );
  if (process.argv.includes("--shots")) {
    await pageB.screenshot({ path: "/tmp/cam-upgrade-b.png" });
    await pageA.screenshot({ path: "/tmp/cam-upgrade-a.png" });
  }

  // --- 3. and off again ---------------------------------------------------------
  await click(pageA, '[title="Turn camera off"]');
  await waitForRemoteVideo(pageB, false);
  check(
    (await remoteVideos(pageB)) === 0,
    "camera off puts the avatar back (the video track never left the stream)",
  );

  // --- 4. B ASKS for the camera; A answers it ----------------------------------
  await click(pageB, '[title="Ask them to turn their camera on"]');
  await pageA.waitForSelector("[data-cam-request]", { timeout: 15000 }).catch(() => {});
  check(
    (await pageA.locator("[data-cam-request]").count()) === 1,
    "asking prompts the other side",
  );
  check(
    (await remoteVideos(pageB)) === 0,
    "and asking alone never turns their camera on",
  );
  await click(pageA, "text=Turn on");
  await waitForRemoteVideo(pageB, true);
  await sleep(2500);
  check(
    (await remoteVideos(pageB)) === 1 &&
      flowing(await inboundBytes(pageB, "video")) === 1,
    "accepting the ask sends video",
  );
  check(
    (await pageA.locator("[data-cam-request]").count()) === 0,
    "and clears the prompt",
  );

  await click(pageA, '[title="End call"]');
  await sleep(1500);

  console.log("\n" + results.join("\n"));
  const failed = results.filter((r) => r.startsWith("FAIL")).length;
  await browser.close();
  await getPool().end();
  console.log(failed ? `\n${failed} check(s) failed` : "\nall checks passed");
  process.exit(failed ? 1 : 0);
}

main().catch(async (err) => {
  // Whatever already ran is the useful half of a crash: a timeout on step 2 says
  // nothing without the step-1 checks that led to it.
  if (results.length) console.log("\n" + results.join("\n"));
  console.error(err);
  await getPool().end().catch(() => {});
  process.exit(1);
});
