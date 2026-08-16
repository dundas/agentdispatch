import { Command } from 'commander';
import { AdmpClient } from '../client.js';
import { requireConfig } from '../config.js';
import { success, error } from '../output.js';
import { validateMessageId } from '../validate.js';

export function register(program: Command): void {
  program
    .command('nack <messageId>')
    .description('Reject or defer a message (requeues for retry)')
    .requiredOption('--lease-token <token>', 'Lease token returned by admp pull')
    .option('--extend <seconds>', 'Extend the lease by N seconds before requeuing')
    .option('--requeue', 'Force immediate requeue without waiting for lease to expire')
    .addHelpText('after', '\nExample:\n  admp nack msg_abc123 --lease-token <token-from-pull>\n  admp nack msg_abc123 --lease-token <token-from-pull> --extend 60')
    .action(async (messageId: string, opts: { extend?: string; requeue?: boolean; leaseToken: string }) => {
      validateMessageId(messageId);
      const config = requireConfig(['agent_id', 'secret_key', 'base_url']);
      const client = new AdmpClient(config);

      const body: Record<string, unknown> = { lease_token: opts.leaseToken };
      if (opts.extend) {
        const n = parseInt(opts.extend, 10);
        if (isNaN(n) || n <= 0) {
          error(`--extend must be a positive integer, got: ${opts.extend}`, 'INVALID_ARGUMENT');
          process.exit(1);
        }
        body.extend_sec = n;
      }
      if (opts.requeue) body.requeue = true;

      await client.request(
        'POST',
        `/api/agents/${config.agent_id}/messages/${messageId}/nack`,
        body,
        'signature'
      );

      success(`Message ${messageId} nacked.`);
    });
}
