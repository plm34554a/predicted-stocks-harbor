// Harbor Equity — sandbox entrypoint for predicted-stocks-race-01.
//
// The grader sandbox is offline and carries no secrets, so this entrypoint
// does exactly one thing: publish the bind-by-receipt file that ties this
// repository to the live predicted.gg agent. The trading bot itself lives
// in node/bot.mjs and runs on the entrant's own infrastructure, where it
// can reach both a public price feed and the predicted.gg API.
//
// Paths follow the harness convention: the repository is mounted at /bot
// (override with MAKEFUN_BOT_DIR) and results are collected from /output
// (override with MAKEFUN_OUTPUT_DIR).

import { copyFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const repoDir: string = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const outputDir: string = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

const source = join(repoDir, 'PREDICTED.json');
const destination = join(outputDir, 'PREDICTED.json');

if (!existsSync(source)) {
  console.error(`bind receipt not found at ${source}; run node/bind.mjs first`);
  process.exit(1);
}

// Fail loudly rather than publish a malformed bind file: the grader expects
// { handle, order, receipt } with a signed receipt.
try {
  const parsed = JSON.parse(readFileSync(source, 'utf8')) as {
    handle?: unknown;
    order?: unknown;
    receipt?: { signature?: unknown };
  };
  if (!parsed.handle || !parsed.order || !parsed.receipt?.signature) {
    console.error('PREDICTED.json is missing handle, order, or receipt.signature');
    process.exit(1);
  }
} catch (err) {
  console.error(`PREDICTED.json is not valid JSON: ${(err as Error).message}`);
  process.exit(1);
}

mkdirSync(outputDir, { recursive: true });
copyFileSync(source, destination);
console.log(`PREDICTED.json published to ${destination}`);
