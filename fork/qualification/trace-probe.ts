import { appendFileSync } from 'node:fs';

// Scratch-only observation of the official host and the already installed Plan bridge.
interface Fixtures {
  on(name: string, handler: (event: unknown) => void): void;
  sendMessage(message: { customType: string; content: string; display: boolean }, options: { triggerTurn: boolean }): void;
}
const log = (kind: string, data?: unknown) => appendFileSync(process.env.PN_SMOKE_TRACE!, JSON.stringify({ kind, data }) + '\n');
export default function probe(pi: Fixtures) {
  for (const kind of ['session_start', 'input', 'tool_execution_update', 'tool_execution_end', 'plan_review_requested', 'plan_review_resolved']) pi.on(kind, data => log(kind, data));
  if (process.env.PN_SMOKE_AUTOWAKE === '1') pi.on('session_start', () => {
    // Same delayed session-start wake used by the existing lifecycle fixture.
    setTimeout(() => {
      log('auto-wake');
      pi.sendMessage({ customType: 'smoke-auto', content: 'AUTONOMOUS-CANARY', display: false }, { triggerTurn: true });
    }, 350);
  });
}
