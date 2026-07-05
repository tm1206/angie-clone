/**
 * True end-to-end test: real Next.js app, real supabase-js client, two real
 * Chromium browser contexts with fake webcams, talking to the local mock
 * Supabase (REST RPCs + Phoenix realtime protocol).
 *
 * Run with: npm run test:e2e
 * Chromium path can be overridden with CHROMIUM (defaults to Playwright's
 * standard install location, falling back to /opt/pw-browsers/chromium).
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { chromium } from "playwright-core";
import { startMockSupabase } from "./mock-supabase.mjs";

const APP_PORT = 3200;
const SUPA_PORT = 54321;
const BASE = `http://localhost:${APP_PORT}`;
const ARTIFACTS = process.env.E2E_ARTIFACTS ?? "test-artifacts";
const CHROMIUM =
  process.env.CHROMIUM ??
  (existsSync("/opt/pw-browsers/chromium") ? "/opt/pw-browsers/chromium" : undefined);

let failures = 0;
const ok = (cond, label) => {
  console.log(`${cond ? "  ✓" : "  ✗ FAIL:"} ${label}`);
  if (!cond) failures++;
};

const waitFor = async (fn, label, timeoutMs = 20_000, intervalMs = 250) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn().catch(() => false)) return true;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return false;
};

// ---- boot infrastructure ----
mkdirSync(ARTIFACTS, { recursive: true });
const supa = await startMockSupabase(SUPA_PORT, {
  verbose: !!process.env.E2E_VERBOSE,
});

// detached → own process group, so killing -pid takes the whole next dev
// tree down with it (a plain kill leaves the child server holding the port)
const dev = spawn("node_modules/.bin/next", ["dev", "-p", String(APP_PORT)], {
  env: {
    ...process.env,
    NEXT_PUBLIC_SUPABASE_URL: `http://localhost:${SUPA_PORT}`,
    NEXT_PUBLIC_SUPABASE_ANON_KEY: "mock-anon-key",
  },
  stdio: ["ignore", "pipe", "pipe"],
  detached: true,
});
const killDev = () => {
  try {
    process.kill(-dev.pid, "SIGTERM");
  } catch {
    dev.kill("SIGTERM");
  }
};
process.on("exit", killDev);
let devLog = "";
await new Promise((resolve, reject) => {
  const t = setTimeout(
    () => reject(new Error("next dev never became ready:\n" + devLog.slice(-2000))),
    60_000
  );
  dev.stdout.on("data", (d) => {
    devLog += String(d);
    if (String(d).includes("Ready")) {
      clearTimeout(t);
      resolve();
    }
  });
  dev.stderr.on("data", (d) => {
    devLog += String(d);
    if (process.env.E2E_VERBOSE) console.error(String(d));
  });
});
console.log("app + mock supabase up");

const browser = await chromium.launch({
  executablePath: CHROMIUM,
  args: [
    "--use-fake-ui-for-media-stream",
    "--use-fake-device-for-media-stream",
    "--no-sandbox",
  ],
});

// Separate contexts = separate sessionStorage = two distinct clients.
const ctxA = await browser.newContext({ permissions: ["camera"] });
const ctxB = await browser.newContext({ permissions: ["camera"] });
const A = await ctxA.newPage();
const B = await ctxB.newPage();
for (const [name, page] of [["A", A], ["B", B]]) {
  page.on("pageerror", (e) => console.error(`[${name}] pageerror:`, e.message));
  if (process.env.E2E_VERBOSE) {
    page.on("console", (m) => console.log(`[${name}]`, m.type(), m.text()));
  }
}

try {
  // ---- 1. create room, share link, pair up ----
  console.log("scenario: create → join → pair");
  await A.goto(BASE + "/");
  await A.getByRole("button", { name: /create a room/i }).click();
  await A.waitForURL(/\/room\//, { timeout: 15_000 });
  const roomUrl = A.url();
  ok(/\/room\/[0-9a-f-]{36}$/.test(roomUrl), `room created (${roomUrl})`);

  ok(
    await waitFor(
      () => A.getByText(/send this link/i).isVisible(),
      "A waiting alone"
    ),
    "A sees share panel while alone"
  );

  await B.goto(roomUrl);
  ok(
    await waitFor(() => A.getByText(/partner here/i).isVisible(), "A paired"),
    "A sees partner arrive"
  );
  ok(
    await waitFor(() => B.getByText(/partner here/i).isVisible(), "B paired"),
    "B sees partner too"
  );

  // ---- 2. full flow: ready → synced countdown → capture → strip ----
  console.log("scenario: ready → countdown → strip");
  const readyA = A.getByRole("button", { name: /i'm ready/i });
  const readyB = B.getByRole("button", { name: /i'm ready/i });
  ok(
    await waitFor(() => readyA.isEnabled(), "A camera ready"),
    "A ready button enabled (camera live)"
  );
  await readyA.click();
  ok(
    await waitFor(() => B.getByText(/partner ready/i).isVisible(), "B sees ready"),
    "B sees A's readiness via presence"
  );
  // A alone being ready must NOT start a countdown
  await new Promise((r) => setTimeout(r, 1200));
  ok(
    !(await A.getByText(/^(3|2|1)$/).isVisible().catch(() => false)),
    "no countdown with only one ready"
  );

  await readyB.click();
  const sawCountdownA = await waitFor(
    () => A.getByText(/get ready|^[321]$/).isVisible(),
    "A countdown",
    8000,
    100
  );
  const sawCountdownB = await waitFor(
    () => B.getByText(/get ready|^[321]$/).isVisible(),
    "B countdown",
    8000,
    100
  );
  ok(sawCountdownA && sawCountdownB, "synced countdown visible on both");

  const stripSel = 'img[alt="Your photo strip"]';
  ok(
    await waitFor(() => A.locator(stripSel).isVisible(), "A strip", 30_000),
    "A gets the photo strip"
  );
  ok(
    await waitFor(() => B.locator(stripSel).isVisible(), "B strip", 30_000),
    "B gets the photo strip"
  );
  const [srcA, srcB] = await Promise.all([
    A.locator(stripSel).getAttribute("src"),
    B.locator(stripSel).getAttribute("src"),
  ]);
  ok(!!srcA && srcA.startsWith("data:image/jpeg"), "strip is a JPEG dataURL");
  ok(srcA === srcB, "both sides composed the IDENTICAL strip");
  ok(
    (await A.getByRole("link", { name: /download strip/i }).getAttribute(
      "download"
    )) !== null,
    "download link present"
  );
  await A.screenshot({ path: `${ARTIFACTS}/strip-A.png`, fullPage: true });
  await B.screenshot({ path: `${ARTIFACTS}/strip-B.png`, fullPage: true });

  // ---- 3. third client is rejected ----
  console.log("scenario: third client");
  const ctxC = await browser.newContext({ permissions: ["camera"] });
  const C = await ctxC.newPage();
  await C.goto(roomUrl);
  ok(
    await waitFor(() => C.getByText(/booth is full/i).isVisible(), "C full"),
    "third client sees 'booth is full'"
  );
  ok(
    await A.getByRole("button", { name: /go again/i }).isVisible(),
    "participants unaffected by third client"
  );
  await ctxC.close();

  // ---- 4. refresh mid-countdown aborts cleanly and the pair recovers ----
  console.log("scenario: refresh mid-countdown");
  await A.getByRole("button", { name: /go again/i }).click();
  await waitFor(() => B.getByRole("button", { name: /go again/i }).isVisible(), "B done btn", 5000);
  await B.getByRole("button", { name: /go again/i }).click();
  ok(
    await waitFor(
      () => A.getByText(/get ready|^[321]$/).isVisible(),
      "round-2 countdown",
      8000,
      100
    ),
    "second countdown starts (go again works)"
  );
  await B.reload();
  ok(
    await waitFor(
      () => A.getByText(/disconnected during the countdown/i).isVisible(),
      "A abort notice",
      8000
    ),
    "A aborts countdown when partner refreshes"
  );
  // After the reload B may either land back in the booth ("I'm ready") or
  // recover its previous strip from sessionStorage ("Go again") — both are
  // correct; what matters is the pair is shootable again.
  const shootable = (page) =>
    page
      .getByRole("button", { name: /i'm ready|go again/i })
      .first()
      .isVisible();
  ok(
    await waitFor(
      async () => (await shootable(A)) && (await shootable(B)),
      "re-paired",
      15_000
    ),
    "pair recovers to a shootable state after the refresh"
  );

  // strip should still work after all that churn
  await A.getByRole("button", { name: /i'm ready|go again/i }).first().click();
  await B.getByRole("button", { name: /i'm ready|go again/i }).first().click();
  ok(
    await waitFor(() => A.locator(stripSel).isVisible(), "post-churn strip", 30_000),
    "another full capture succeeds after recovery"
  );
} catch (err) {
  failures++;
  console.error("E2E crashed:", err);
  await A.screenshot({ path: `${ARTIFACTS}/crash-A.png`, fullPage: true }).catch(() => {});
  await B.screenshot({ path: `${ARTIFACTS}/crash-B.png`, fullPage: true }).catch(() => {});
} finally {
  await browser.close().catch(() => {});
  killDev();
  supa.close();
}

console.log(failures ? `\nE2E FAILED (${failures} problem[s])` : "\nE2E PASSED");
process.exit(failures ? 1 : 0);
