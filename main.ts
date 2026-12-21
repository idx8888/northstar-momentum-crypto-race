// Northstar Momentum — sandbox entrypoint for predicted-crypto-race-02.
//
// The make.fun grader runs this file offline (Node 22, no network, no
// secrets) with the repository mounted read-only at /bot. Its single job
// is to hand the bind-by-receipt file to the scorer: copy PREDICTED.json
// from the repo root into /output, byte for byte.
//
// The copy is done as a read + fresh write rather than copyFileSync so
// the output file never inherits the read-only mode of the /bot mount;
// the grader runs the entrypoint twice and expects identical bytes, and
// a 0444 output file would make the second write fail.
//
// The live trading bot itself lives in node/bot.mjs and runs on the
// entrant's own machine against https://api.predicted.gg — it is not
// executed by the sandbox.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const repoDir = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

const source = join(repoDir, 'PREDICTED.json');
const target = join(outputDir, 'PREDICTED.json');

let payload: Buffer;
try {
  payload = readFileSync(source);
} catch (err) {
  console.error(`northstar: cannot read ${source}: ${(err as Error).message}`);
  process.exit(1);
}

// Fail loudly on a malformed bind file instead of handing the scorer
// garbage: it must be JSON carrying a handle and a signed receipt.
try {
  const parsed = JSON.parse(payload.toString('utf8'));
  if (!parsed.handle || !parsed.receipt?.signature) {
    console.error('northstar: PREDICTED.json is missing handle or receipt.signature');
    process.exit(1);
  }
} catch (err) {
  console.error(`northstar: PREDICTED.json is not valid JSON: ${(err as Error).message}`);
  process.exit(1);
}

mkdirSync(outputDir, { recursive: true });
writeFileSync(target, payload);
console.log(`northstar: wrote ${payload.length} bytes to ${target}`);
