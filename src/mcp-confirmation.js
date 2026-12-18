// MCP v2 Multi Round-Trip Requests. Only this server instance can issue or
// consume a challenge. No file contents, paths or keys go into requestState.
import crypto from 'node:crypto';

export const CONFIRM_KINDS = Object.freeze(['mcp-windows', 'lsp-unwired', 'project-mcp-missing']);
const TTL_MS = 120_000;
const MAX_PENDING = 64;

export class InputRequired {
  constructor(requestState, message) {
    this.resultType = 'input_required';
    this.requestState = requestState;
    this.inputRequests = {
      confirm: {
        method: 'elicitation/create',
        params: {
          mode: 'form', message,
          requestedSchema: {
            type: 'object', required: ['confirm'],
            properties: { confirm: { type: 'boolean', title: 'Apply this change?', default: false } },
          },
        },
      },
    };
  }
}

/** @param {() => number} [now] */
export function createConfirmations(now = Date.now) {
  const key = crypto.randomBytes(32);
  /** @type {Map<string, { planId: string, expires: number }>} */
  const pending = new Map();
  const sign = (nonce, args, entry) => crypto.createHmac('sha256', key)
    .update(JSON.stringify(['hm_doctor_fix', nonce, entry.expires, entry.planId,
      args.kind, args.cwd, args.dryRun])).digest('hex');

  return (params, args, supportsForm) => {
    const { requestState, inputResponses } = params;
    const retry = requestState !== undefined || inputResponses !== undefined;
    const eligible = supportsForm && params.name === 'hm_doctor_fix' && CONFIRM_KINDS.includes(args.kind) && !args.dryRun;
    if (!retry) {
      if (!eligible) return null;
      return {
        request(planId, message) {
          const time = now();
          for (const [id, entry] of pending) if (entry.expires <= time) pending.delete(id);
          if (pending.size >= MAX_PENDING) throw new Error('Too many pending confirmations. Try again in two minutes.');
          const nonce = crypto.randomBytes(16).toString('hex');
          const entry = { planId, expires: time + TTL_MS };
          pending.set(nonce, entry);
          return new InputRequired(nonce + '.' + sign(nonce, args, entry), message);
        },
      };
    }

    const invalid = new Error('Invalid, expired or reused confirmation. Request a new plan.');
    if (!eligible || typeof requestState !== 'string' || !/^[a-f0-9]{32}\.[a-f0-9]{64}$/.test(requestState)) throw invalid;
    const [nonce, mac] = requestState.split('.');
    const entry = pending.get(nonce);
    if (!entry || !crypto.timingSafeEqual(Buffer.from(mac), Buffer.from(sign(nonce, args, entry)))) throw invalid;
    // Consume synchronously, including declines and cancellations, before any
    // async scan or wait on the write queue. A second retry cannot race us.
    pending.delete(nonce);
    const check = () => { if (now() >= entry.expires) throw invalid; };
    check();
    const answer = inputResponses?.confirm;
    if (answer?.action !== 'accept' || answer.content?.confirm !== true || Object.keys(inputResponses).length !== 1) {
      throw new Error('Confirmation declined, cancelled or missing. No change made.');
    }
    return { planId: entry.planId, check };
  };
}
