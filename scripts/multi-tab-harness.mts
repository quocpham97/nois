// Two tabs of one login, sharing one OPFS SQLite store — in real browsers.
//
// Duplicating a tab used to break the duplicate outright: the SAHPool VFS takes
// EXCLUSIVE OPFS access handles, so the second worker's install threw
// NoModificationAllowedError ("Access Handles cannot be created if there is
// another open Access Handle") and every read after that degraded to empty, so
// the conversation showed no messages at all. The worker now LEASES the pool
// instead of owning it — a cross-tab Web Lock per burst of work, handing the
// handles back when idle (public/sqlite-wasm/db-worker.mjs).
//
// Two tabs of one login is ONE browser context, which is what makes this
// harness meaningful: separate Playwright contexts have separate origin storage
// and would never contend for the handles at all — the bug would be invisible.
//
// What it pins down:
//   - the duplicated tab reads the SAME history as the original, rather than
//     showing an empty conversation
//   - neither tab logs an OPFS access-handle error
//   - the original keeps working after the duplicate opens (the lease comes back)
//   - a message SENT from the duplicate is durable: it survives a reload of both
//     tabs, which is the write half of the lease
//
// Needs the dev server on :4000. Run:
//   npx tsx --env-file=.env.local scripts/multi-tab-harness.mts [--headed]

import { chromium, type BrowserContext, type Page } from "playwright";
import { io, type Socket } from "socket.io-client";
import { encode } from "next-auth/jwt";
import { getPool } from "../src/lib/db.ts";
import { dmIdFor } from "../src/lib/dm-id.ts";

const URL = "http://localhost:4000";
const A = "mtab-ana@test";
const B = "mtab-ben@test";
const HEADED = process.argv.includes("--headed");

const results: string[] = [];
const check = (cond: boolean, label: string) =>
  results.push(`${cond ? "PASS ✅" : "FAIL ❌"}  ${label}`);
const sleep = (ms: number) => new Promise((f) => setTimeout(f, ms));

const jwtFor = (uid: string) =>
  encode({
    token: { uid, name: uid },
    secret: process.env.AUTH_SECRET!,
    salt: "authjs.session-token",
  });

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

/** How many E2EE devices this user has published — see waitForDevice. */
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
 * Load-bearing in both directions here: nobody can seal a message TO this user
 * until it exists, so a send placed before it lands has no recipient device and
 * silently goes nowhere — which looks exactly like the persistence bug this
 * harness is meant to detect.
 */
async function waitForDevice(uid: string, before: number, ms = 45000): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if ((await deviceCount(uid)) > before) return;
    await sleep(750);
  }
}

async function dismissDialogs(page: Page): Promise<void> {
  for (let i = 0; i < 6; i++) {
    if (!(await page.locator('[data-slot="dialog-overlay"]').count())) return;
    await page.keyboard.press("Escape");
    await sleep(300);
  }
}

/** Errors that mean the OPFS store failed to open — the bug, in console form. */
const OPFS_TROUBLE = /NoModificationAllowedError|Access Handles|db worker error/i;

async function main() {
  const dmId = dmIdFor(A, B);
  const stamp = Date.now();
  const browser = await chromium.launch({ headless: !HEADED });

  const opfsErrors: string[] = [];
  const openTab = async (ctx: BrowserContext, tag: string): Promise<Page> => {
    const page = await ctx.newPage();
    page.on("console", (m) => {
      if (OPFS_TROUBLE.test(m.text())) opfsErrors.push(`[${tag}] ${m.text().slice(0, 140)}`);
    });
    page.on("pageerror", (e) => {
      if (OPFS_TROUBLE.test(e.message)) opfsErrors.push(`[${tag}] ${e.message.slice(0, 140)}`);
    });
    await page.goto(`${URL}/${dmId}`, { waitUntil: "domcontentloaded" });
    await page.waitForSelector("text=Connected", { timeout: 30000 });
    await dismissDialogs(page);
    return page;
  };
  const contextFor = async (uid: string): Promise<BrowserContext> => {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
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
    return ctx;
  };

  // A's two tabs share ONE context; B gets its own browser so it has a device to
  // be sealed to (and so it can seal to A).
  const [devA, devB] = [await deviceCount(A), await deviceCount(B)];
  const ctxA = await contextFor(A);
  const ctxB = await contextFor(B);
  const tab1 = await openTab(ctxA, "tab1");
  // B's tab exists only so B HAS a device: nobody can seal a message to a user
  // with none, and a send with no recipient device goes nowhere at all.
  await openTab(ctxB, "B");
  await Promise.all([waitForDevice(A, devA), waitForDevice(B, devB)]);

  // --- 1. history that both tabs must agree on ---------------------------------
  const seed = await connect(B);
  const bodies = [1, 2, 3].map((i) => `mtab-${stamp}-${i}`);
  for (const [i, text] of bodies.entries()) {
    seed.emit("dm:create", { recipientId: A, text, clientId: `mt${stamp}${i}` });
    await sleep(600);
  }
  await sleep(3000);
  seed.disconnect();

  // DISTINCT bodies, not occurrences: the newest message also shows in the
  // conversation list's preview, so counting hits would double it.
  const seen = (page: Page) =>
    page.evaluate(
      (s) =>
        new Set(document.body.innerText.match(new RegExp(`mtab-${s}-\\d`, "g")) ?? []).size,
      stamp,
    );
  const inTab1 = await seen(tab1);
  check(inTab1 === bodies.length, `the first tab has the history (${inTab1}/${bodies.length})`);

  // --- 2. duplicate the tab -----------------------------------------------------
  // The whole bug: a second tab in the SAME context contends for the OPFS handles.
  const tab2 = await openTab(ctxA, "tab2");
  await sleep(7000);
  const inTab2 = await seen(tab2);
  check(
    inTab2 === bodies.length,
    `the duplicated tab reads the same history (${inTab2}/${bodies.length})`,
  );
  check(
    opfsErrors.length === 0,
    `no OPFS access-handle error in either tab (${opfsErrors[0] ?? "none"})`,
  );
  const stillTab1 = await seen(tab1);
  check(
    stillTab1 === bodies.length,
    `the original tab still has it, so the lease came back (${stillTab1}/${bodies.length})`,
  );

  // --- 3. a write from the duplicate is durable ---------------------------------
  const sent = `mtab-send-${stamp}`;
  await dismissDialogs(tab2);
  await tab2.click(".lex-editor", { timeout: 15000 });
  await tab2.keyboard.type(sent);
  await tab2.keyboard.press("Enter");
  await sleep(5000);
  const has = (page: Page, text: string) =>
    page.evaluate((t) => document.body.innerText.includes(t), text);
  check(await has(tab2, sent), "the duplicated tab can send");

  for (const page of [tab2, tab1]) {
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.waitForSelector("text=Connected", { timeout: 30000 });
    await dismissDialogs(page);
  }
  await sleep(7000);
  check(await has(tab2, sent), "that send is still there after reloading the duplicate");
  check(
    await has(tab1, sent),
    "and the original tab reads it too — one store, two tabs",
  );
  check(
    opfsErrors.length === 0,
    `still no OPFS errors after the reloads (${opfsErrors[0] ?? "none"})`,
  );

  console.log("\n" + results.join("\n"));
  const failed = results.filter((r) => r.startsWith("FAIL")).length;
  await browser.close();

  try {
    const pool = getPool();
    await pool.query(`DELETE FROM message WHERE group_id = $1`, [dmId]);
    await pool.query(`DELETE FROM group_member WHERE user_id = ANY($1)`, [[A, B]]);
    await pool.query(`DELETE FROM read_cursor WHERE user_id = ANY($1)`, [[A, B]]);
    await pool.query(`DELETE FROM "group" WHERE id = $1`, [dmId]);
    await pool.end();
  } catch (e) {
    console.warn("cleanup skipped:", (e as Error).message);
  }
  console.log(failed ? `\n${failed} check(s) failed` : "\nall checks passed");
  process.exit(failed ? 1 : 0);
}

main().catch(async (err) => {
  if (results.length) console.log("\n" + results.join("\n"));
  console.error(err);
  await getPool().end().catch(() => {});
  process.exit(1);
});
