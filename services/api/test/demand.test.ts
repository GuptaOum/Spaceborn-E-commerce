import { beforeAll, describe, expect, it } from 'vitest';

Object.assign(process.env, {
  NODE_ENV: 'test',
  DB_HOST: 'localhost',
  DB_NAME: 'unused',
  DB_USER: 'unused',
  DB_PASSWORD: 'unused',
  FIREBASE_PROJECT_ID: 'spaceborn-test',
  LOG_LEVEL: 'silent',
});

let typedByCustomer: typeof import('../src/ai/chat.js').typedByCustomer;
let isDemandTerm: typeof import('../src/streams/analytics.js').isDemandTerm;
let normaliseQuery: typeof import('../src/streams/analytics.js').normaliseQuery;

beforeAll(async () => {
  ({ typedByCustomer } = await import('../src/ai/chat.js'));
  ({ isDemandTerm, normaliseQuery } = await import('../src/streams/analytics.js'));
});

const term = (q: string) => isDemandTerm(normaliseQuery(q));

describe('demand signals shown to vendors', () => {
  it('keeps product searches, part numbers included', () => {
    expect(term('ESP32 cam')).toBe(true);
    expect(term('18650 battery holder')).toBe(true);
    expect(term('28byj-48 stepper')).toBe(true);
  });

  it('drops contact details, links, order numbers and long sentences', () => {
    expect(term('call me on 98765 43210')).toBe(false);
    expect(term('mail me at someone@example.com')).toBe(false);
    expect(term('https://evil.example/x')).toBe(false);
    expect(term('www shop example')).toBe(false);
    expect(term('order #1042')).toBe(false);
    expect(term('please can you tell me where my order went yesterday')).toBe(false);
  });

  it('only counts copilot searches whose words the customer typed', () => {
    const message = 'Do you have an ESP32 cam module?';
    expect(typedByCustomer(['esp32 cam', 'ESP32'], message)).toEqual(['esp32 cam', 'ESP32']);
    expect(typedByCustomer(['SB-10422 Flat 4B MG Road'], message)).toEqual([]);
    expect(typedByCustomer(['esp32 wroom'], message)).toEqual([]);
    expect(typedByCustomer('not a list', message)).toEqual([]);
  });
});
