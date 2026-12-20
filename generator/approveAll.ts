/**
 * Promotes everything waiting in the queue straight into the feed.
 *
 * This is the unattended half of the pipeline: the scheduled run generates,
 * approves and publishes without anyone looking first. The admin console still
 * exists, but its job changes from gate to broom — you prune what you do not
 * want *after* it has gone out, and the generator's dedup against rejected ids
 * keeps a pruned card from coming back.
 *
 * Run by hand with: npm run approve:all
 */
import { approve, readQueue } from '../lib/store';

function log(message: string): void {
  process.stdout.write(`${message}\n`);
}

async function main(): Promise<void> {
  const queue = await readQueue();

  if (queue.length === 0) {
    log('Queue is empty — nothing to approve.');
    return;
  }

  const byType = new Map<string, number>();

  for (const card of queue) {
    byType.set(card.type, (byType.get(card.type) ?? 0) + 1);
  }

  const promoted = await approve(queue.map(card => card.id));

  log(`Approved ${promoted} card${promoted === 1 ? '' : 's'}:`);

  for (const [type, count] of [...byType].sort()) {
    log(`  ${String(count).padStart(3)}  ${type}`);
  }
}

main().catch((error: unknown) => {
  process.stderr.write(`${String(error)}\n`);
  process.exit(1);
});
