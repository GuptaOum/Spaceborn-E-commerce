import { createHash } from 'node:crypto';
import { BedrockAgentCoreClient, InvokeAgentRuntimeCommand } from '@aws-sdk/client-bedrock-agentcore';
import { config } from '../config.js';
import type { ShownProduct, Turn } from './memory.js';
import type { CustomerProfile } from './profile.js';

export interface CopilotCartLine {
  productId: string;
  name: string;
  category: string | null;
  quantity: number;
  price: number | null;
}

export interface CopilotRequest {
  message: string;
  history: Turn[];
  context: {
    lat: number;
    lng: number;
    areaLabel: string | null;
    signedIn: boolean;
    userName: string | null;
    cart: CopilotCartLine[];
    recentProducts: ShownProduct[];
    /** null for guests. */
    profile: CustomerProfile | null;
    authorization: string | null;
  };
}

export type CopilotEvent = { type: string } & Record<string, unknown>;

const MAX_BUFFER = 1_000_000;

export class CopilotUnavailable extends Error {}
/** The copilot is up but refused this one request, so other customers' chats should carry on. */
export class CopilotRejected extends CopilotUnavailable {}

/** Only these say the request itself was at fault; 401, 404 or 429 would hit everyone. */
const REJECTED = new Set([400, 413, 422]);
const failureFor = (status: number | undefined) => (status !== undefined && REJECTED.has(status) ? CopilotRejected : CopilotUnavailable);

interface CopilotAnswer {
  status: number;
  contentType: string;
  body: ReadableStream<Uint8Array> | null;
}

/** The copilot as a private service inside the VPC. */
async function callService(body: CopilotRequest, signal: AbortSignal): Promise<CopilotAnswer> {
  const res = await fetch(new URL('/v1/chat', config.COPILOT_URL), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream', 'X-Internal-Token': config.COPILOT_TOKEN! },
    body: JSON.stringify(body),
    signal,
  });
  return { status: res.status, contentType: res.headers.get('content-type') ?? '', body: res.body };
}

let agentCore: BedrockAgentCoreClient | undefined;

/**
 * AgentCore gives every session id its own microVM, so one customer's conversation never shares a
 * process with another's. The id is a hash: it shows up in AWS logs and must not name the customer.
 */
export function runtimeSessionId(sessionKey: string): string {
  return createHash('sha256').update(`copilot:${sessionKey}`).digest('hex');
}

/** The copilot on Amazon Bedrock AgentCore Runtime. */
async function callAgentCore(arn: string, body: CopilotRequest, sessionKey: string, signal: AbortSignal): Promise<CopilotAnswer> {
  agentCore ??= new BedrockAgentCoreClient({ region: arn.split(':')[3], maxAttempts: 2 });
  const res = await agentCore.send(
    new InvokeAgentRuntimeCommand({
      agentRuntimeArn: arn,
      runtimeSessionId: runtimeSessionId(sessionKey),
      contentType: 'application/json',
      accept: 'text/event-stream',
      payload: new TextEncoder().encode(JSON.stringify(body)),
    }),
    { abortSignal: signal },
  );
  return {
    status: res.statusCode ?? 200,
    contentType: res.contentType ?? '',
    body: (res.response?.transformToWebStream() as ReadableStream<Uint8Array> | undefined) ?? null,
  };
}

/**
 * Streams the copilot's server-sent events. `sessionKey` identifies the customer's conversation.
 * Throws CopilotUnavailable when the copilot cannot be reached.
 */
export async function* streamCopilot(body: CopilotRequest, sessionKey: string, signal: AbortSignal): AsyncGenerator<CopilotEvent> {
  const arn = config.COPILOT_RUNTIME_ARN;
  if (!arn && !(config.COPILOT_URL && config.COPILOT_TOKEN)) throw new CopilotUnavailable('copilot is not configured');
  // fetch keeps its signal for the whole body, so the header timeout must be cleared once headers arrive
  // or every answer longer than the timeout would be cut off.
  const upstream = new AbortController();
  const headerTimer = setTimeout(() => upstream.abort(new Error('no response headers in time')), config.COPILOT_HEADERS_TIMEOUT_MS);
  let res: CopilotAnswer;
  try {
    const either = AbortSignal.any([signal, upstream.signal]);
    res = arn ? await callAgentCore(arn, body, sessionKey, either) : await callService(body, either);
  } catch (err) {
    if (signal.aborted) throw err;
    // The AWS SDK throws on an error status instead of returning it.
    const status = (err as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
    throw new (failureFor(status))(`copilot request failed: ${(err as Error).message}`);
  } finally {
    clearTimeout(headerTimer);
  }
  if (res.status !== 200 || !res.body || !res.contentType.includes('text/event-stream')) {
    await res.body?.cancel().catch(() => undefined);
    throw new (failureFor(res.status))(`copilot answered ${res.status}`);
  }

  const reader = res.body.pipeThrough(new TextDecoderStream() as TransformStream<Uint8Array, string>).getReader();
  const onAbort = () => void reader.cancel().catch(() => undefined);
  signal.addEventListener('abort', onAbort, { once: true });
  let buffer = '';
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += value;
      if (buffer.length > MAX_BUFFER) throw new CopilotUnavailable('copilot event too large');
      let sep: number;
      while ((sep = buffer.indexOf('\n\n')) >= 0) {
        const frame = buffer.slice(0, sep);
        buffer = buffer.slice(sep + 2);
        const data = frame
          .split('\n')
          .filter((line) => line.startsWith('data:'))
          .map((line) => line.slice(5).trimStart())
          .join('\n');
        if (!data) continue;
        let event: unknown;
        try {
          event = JSON.parse(data);
        } catch {
          continue;
        }
        if (event && typeof event === 'object' && typeof (event as CopilotEvent).type === 'string') yield event as CopilotEvent;
      }
    }
  } finally {
    signal.removeEventListener('abort', onAbort);
    // Also runs when the caller stops early: closes the upstream connection instead of leaving it open.
    await reader.cancel().catch(() => undefined);
  }
}
