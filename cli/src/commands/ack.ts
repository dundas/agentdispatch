import { Command } from 'commander';
import { AdmpClient } from '../client.js';
import { requireConfig } from '../config.js';
import { success, error } from '../output.js';
import { validateMessageId } from '../validate.js';

export function register(program: Command): void {
  program
    .command('ack <messageId>')
    .description('Acknowledge successful processing of a message (removes from inbox)')
    .requiredOption('--lease-token <token>', 'Lease token returned by admp pull')
    .option('--result <json>', 'Optional result payload as JSON string')
    .addHelpText('after', '\nExample:\n  admp ack msg_abc123 --lease-token <token-from-pull>\n  admp ack msg_abc123 --lease-token <token-from-pull> --result \'{"status":"done"}\'')
    .action(async (messageId: string, opts: { result?: string; leaseToken: string }) => {
      validateMessageId(messageId);
      const config = requireConfig(['agent_id', 'secret_key', 'base_url']);
      const client = new AdmpClient(config);

      const body: Record<string, unknown> = { lease_token: opts.leaseToken };
      if (opts.result) {
        try {
          body.result = JSON.parse(opts.result);
        } catch {
          error('--result must be valid JSON', 'INVALID_ARGUMENT');
          process.exit(1);
        }
      }

      await client.request(
        'POST',
        `/api/agents/${config.agent_id}/messages/${messageId}/ack`,
        body,
        'signature'
      );

      success(`Message ${messageId} acknowledged.`);
    });
}
