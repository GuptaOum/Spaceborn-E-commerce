import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { CopilotEvent, CopilotRequest } from '../src/ai/copilot.js';

// The copilot called through Amazon Bedrock AgentCore, against a local stand-in for its endpoint.

const ARN = 'arn:aws:bedrock-agentcore:ap-south-1:123456789012:runtime/spaceborn_copilot-AbC123';
const BODY: CopilotRequest = {
  message: 'oled display',
  history: [],
  context: {
    lat: 26.45, lng: 80.33, areaLabel: null, signedIn: true, userName: 'Asha', cart: [], recentProducts: [], profile: null,
    authorization: 'Bearer customer-token',
  },
};

let server: Server;
let copilot: typeof import('../src/ai/copilot.js');
let calls: { url: string; headers: IncomingHttpHeaders; body: string }[] = [];
let reply: { status: number; type: string; chunks: string[] };

beforeAll(async () => {
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      calls.push({ url: req.url ?? '', headers: req.headers, body });
      res.writeHead(reply.status, { 'Content-Type': reply.type });
      for (const c of reply.chunks) res.write(c);
      res.end();
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  Object.assign(process.env, {
    FIREBASE_PROJECT_ID: 'test',
    DB_HOST: '127.0.0.1',
    DB_NAME: 'unused',
    DB_USER: 'unused',
    DB_PASSWORD: 'unused',
    COPILOT_RUNTIME_ARN: ARN,
    COPILOT_URL: '',
    AWS_ENDPOINT_URL_BEDROCK_AGENTCORE: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    AWS_ACCESS_KEY_ID: 'test',
    AWS_SECRET_ACCESS_KEY: 'test',
  });
  delete process.env.AWS_PROFILE;
  copilot = await import('../src/ai/copilot.js');
});

afterAll(() => void server.close());

beforeEach(() => {
  calls = [];
});

async function collect(sessionKey: string): Promise<CopilotEvent[]> {
  const events: CopilotEvent[] = [];
  for await (const e of copilot.streamCopilot(BODY, sessionKey, new AbortController().signal)) events.push(e);
  return events;
}

const SESSION = 'x-amzn-bedrock-agentcore-runtime-session-id';

describe('copilot on AgentCore', () => {
  it('invokes the runtime with a signed request and streams its events', async () => {
    reply = { status: 200, type: 'text/event-stream', chunks: ['data: {"type":"tok', 'en","text":"नमस्ते"}\n\n', 'data: {"type":"done","meta":{}}\n\n'] };
    expect(await collect('u:asha:c1')).toEqual([{ type: 'token', text: 'नमस्ते' }, { type: 'done', meta: {} }]);
    expect(calls).toHaveLength(1);
    expect(decodeURIComponent(calls[0]!.url)).toContain(`/runtimes/${ARN}/invocations`);
    expect(calls[0]!.headers.authorization).toMatch(/^AWS4-HMAC-SHA256 .*bedrock-agentcore/);
    expect(JSON.parse(calls[0]!.body)).toEqual(BODY);
  });

  it('gives each customer and conversation its own session, without naming them', async () => {
    reply = { status: 200, type: 'text/event-stream', chunks: ['data: {"type":"done","meta":{}}\n\n'] };
    for (const key of ['u:asha:c1', 'u:asha:c1', 'u:ravi:c1', 'u:asha:c2']) await collect(key);
    const ids = calls.map((c) => String(c.headers[SESSION]));
    expect(ids[0]).toBe(ids[1]);
    expect(new Set(ids).size).toBe(3);
    // AgentCore refuses session ids shorter than 33 characters.
    for (const id of ids) expect(id).toMatch(/^[0-9a-f]{64}$/);
  });

  it('reports the copilot as unavailable when the runtime fails, so search answers instead', async () => {
    reply = { status: 424, type: 'application/json', chunks: ['{"message":"container error"}'] };
    await expect(collect('u:asha:c1')).rejects.toBeInstanceOf(copilot.CopilotUnavailable);
    reply = { status: 200, type: 'application/json', chunks: ['{}'] };
    await expect(collect('u:asha:c1')).rejects.toBeInstanceOf(copilot.CopilotUnavailable);
  });

  it('tells a refused request apart from a copilot that is down', async () => {
    reply = { status: 422, type: 'application/json', chunks: ['{}'] };
    await expect(collect('u:asha:c1')).rejects.toBeInstanceOf(copilot.CopilotRejected);
    reply = { status: 429, type: 'application/json', chunks: ['{}'] };
    await expect(collect('u:asha:c1')).rejects.not.toBeInstanceOf(copilot.CopilotRejected);
  });
});
