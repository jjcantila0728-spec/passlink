// Time one resolve end to end, phase by phase. Read-only; prints the gate's
// progress notes with absolute and per-step timings. Never prints secrets.
//   node scripts/profile-resolve.mjs <url> [--fresh]
import { bypass } from "../lib/bypass.js";

const url = process.argv[2];
if (!url) {
  console.error("usage: node scripts/profile-resolve.mjs <url> [--fresh]");
  process.exit(1);
}
const fresh = process.argv.includes("--fresh");
const t0 = Date.now();
let last = t0;
const fmt = (ms) => (ms / 1000).toFixed(2).padStart(6);
try {
  const r = await bypass(url, {
    skipCache: fresh,
    onNote: (n) => {
      const t = Date.now();
      console.log(`${fmt(t - t0)}s +${fmt(t - last)}s  ${n}`);
      last = t;
    },
  });
  console.log(`RESULT ok ${r.cached ? "cached" : "fresh"} ${Date.now() - t0}ms -> ${r.finalUrl}`);
} catch (e) {
  console.log(`RESULT error ${Date.now() - t0}ms: ${e.message}`);
}
process.exit(0);
