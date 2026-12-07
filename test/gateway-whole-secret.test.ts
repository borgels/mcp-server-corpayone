// What goes back to the caller is matched against whole secrets only (README, "Threat model"). The system's data is
// passed on as it came: a text that only shares some characters with a secret is ordinary data, so nothing in it is
// replaced and nothing is withheld, and the answer is the same whatever the secrets of the instance. Each whole
// secret, in each of its forms, is still removed, and audit records still have every piece of one redacted.
import { describe, expect, it } from 'vitest';
import { basicCredentials } from '../src/corpay/gateway-client.js';
import { createCorpayGateway, type CorpayGatewayOptions } from '../src/gateway.js';
import { FRAGMENT_LENGTH, SecretRedactor } from '../src/gateway-redactor.js';
import { redactDeep } from '../src/redaction.js';

/**
 * A made-up value that looks like a token, built when the test runs so no secret-like text stands in the source. Every
 * fifth character is a hyphen, so no run of it reads as a bank account number (those are removed from every answer).
 */
const fake = (seed: string, length = 32): string =>
  Array.from({ length }, (_, i) =>
    i % 5 === 4 ? '-' : 'ZqXvKmWbTnRyLcHdJfGsQeU2345678pa'[(seed.charCodeAt(i % seed.length) * (i + 7) + i) % 32],
  ).join('');
const CLIENT_ID = 'app-client-id';
const SECRET = fake('secret');
const REFRESH = fake('refresh');
const NEW_REFRESH = fake('renewed');
const ACCESS = fake('access', 28);
const OTHER = { clientSecret: fake('other-secret'), refreshToken: fake('other-refresh') };
const OTHER_TOKENS = { access: fake('other-access', 28), refresh: fake('other-renewed') };
const BASIC = basicCredentials(CLIENT_ID, SECRET);
const MARKER = '‹redacted›';
const TEAM = 'team-own';

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

interface Setup {
  secrets?: Partial<CorpayGatewayOptions>;
  tokens?: { access: string; refresh: string };
  records?: unknown[];
}

/** A gateway whose Corpay One answers every read with `data`, and whose token answer renews the refresh token. */
function gatewayFor(data: Record<string, unknown>, { secrets = {}, tokens = { access: ACCESS, refresh: NEW_REFRESH }, records }: Setup = {}) {
  const fetchImpl = (async (url: string | URL) => {
    if (new URL(String(url)).pathname === '/connect/token') {
      return json({ access_token: tokens.access, refresh_token: tokens.refresh, expires_in: 3600 });
    }
    return json({ data });
  }) as typeof fetch;
  return createCorpayGateway({
    clientId: CLIENT_ID,
    clientSecret: SECRET,
    refreshToken: REFRESH,
    teamId: TEAM,
    fetchImpl,
    onRefreshToken: () => undefined,
    policy: { enableWrites: true, ...(records ? { audit: record => void records.push(record) } : {}) },
    ...secrets,
  });
}

/** Every piece of FRAGMENT_LENGTH characters of a value. */
function pieces(value: string): string[] {
  const out: string[] = [];
  for (let i = 0; i + FRAGMENT_LENGTH <= value.length; i += 1) out.push(value.slice(i, i + FRAGMENT_LENGTH));
  return out;
}

/** Each secret of an instance: the app's secret, the refresh token, the renewed one, the access token and the Basic credentials. */
const SECRETS: Array<[string, string]> = [
  ['client secret', SECRET],
  ['refresh token', REFRESH],
  ['renewed refresh token', NEW_REFRESH],
  ['access token', ACCESS],
  ['Basic credentials', BASIC],
];

/** An expense of the instance's team, with a name and notes the gateway passes on. */
const expense = (description: string, notes: string[]) => ({
  id: 'E1',
  owner: { team: { id: TEAM } },
  reference: description,
  notes: notes.map((value, i) => ({ id: `N${i}`, value })),
});

describe('an answer that holds a piece of a secret', () => {
  for (const [name, secret] of SECRETS) {
    it(`is passed on unchanged, as data and as text (${name})`, async () => {
      const name6 = `${secret.slice(0, 6)} ${secret.slice(5, 17)} ${secret.slice(0, -1)}`;
      const result = await gatewayFor({ id: 'X', name: name6 }).callTool('get_company', {});
      expect(result.isError).toBeUndefined();
      expect(result.structuredContent).toEqual({ id: 'X', name: name6 });
      expect(result.content[0]?.text.endsWith(JSON.stringify({ id: 'X', name: name6 }))).toBe(true);
      expect(JSON.stringify(result)).not.toContain(MARKER);

      const lines = [secret.slice(1, -1), ...pieces(secret).slice(0, 10)];
      const listed = await gatewayFor(expense(secret.slice(2, 14), lines)).callTool('get_expense', { expenseId: 'E1' });
      expect(listed.isError).toBeUndefined();
      expect(JSON.stringify(listed)).not.toContain(MARKER);
      for (const line of lines) expect(JSON.stringify(listed.structuredContent)).toContain(line);
    });
  }

  it('is the same answer whatever the secrets of the instance', async () => {
    // Many short values that share five characters with a secret; one of them shares six.
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    for (const [, secret] of SECRETS) {
      const values = [...alphabet].map(next => `${secret.slice(0, 5)}${next}`);
      expect(values.filter(value => secret.includes(value)).length).toBeGreaterThanOrEqual(1);
      const data = { id: 'X', name: values.join(' ') };
      const mine = await gatewayFor(data).callTool('get_company', {});
      expect(mine.isError).toBeUndefined();
      expect(mine.structuredContent).toEqual(data);
      expect(mine).toEqual(await gatewayFor(data, { secrets: OTHER, tokens: OTHER_TOKENS }).callTool('get_company', {}));
    }
  });

  it('is not changed in an error text either: an unknown field is named as it came', async () => {
    for (const [, secret] of SECRETS) {
      const piece = secret.slice(4, 12);
      const call = async (setup: Setup) => {
        const gw = gatewayFor({ id: 'X', name: 'Firma' }, setup);
        // A first call renews the access, so the issued tokens are known to the instance too.
        expect((await gw.callTool('get_company', {})).isError).toBeUndefined();
        return gw.callTool('get_vendor', { vendorId: 'V1', [piece]: 1 });
      };
      const result = await call({});
      expect(result.isError).toBe(true);
      expect(result.content[0]?.text).toContain(piece);
      expect(JSON.stringify(result)).not.toContain(MARKER);
      expect(result).toEqual(await call({ secrets: OTHER, tokens: OTHER_TOKENS }));
    }
  });
});

describe('a whole secret', () => {
  for (const [name, secret] of SECRETS) {
    it(`is still removed in each of its forms, from values and texts (${name})`, async () => {
      const encoded = encodeURIComponent(secret);
      const escaped = JSON.stringify(secret).slice(1, -1);
      const result = await gatewayFor(expense(`before ${secret} after`, [`k=${encoded}`, JSON.stringify({ k: secret })])).callTool(
        'get_expense',
        { expenseId: 'E1' },
      );
      expect(result.isError).toBeUndefined();
      expect(result.structuredContent).toMatchObject({
        reference: `before ${MARKER} after`,
        notes: [{ value: `k=${MARKER}` }, { value: `{"k":"${MARKER}"}` }],
      });
      const serialised = JSON.stringify(result);
      for (const form of [secret, encoded, escaped]) expect(serialised).not.toContain(form);
    });
  }

  it('is still removed from an error text', async () => {
    for (const [, secret] of SECRETS) {
      const gw = gatewayFor({ id: 'X', name: 'Firma' });
      // A first call renews the access, so the issued tokens are known to the instance too.
      expect((await gw.callTool('get_company', {})).isError).toBeUndefined();
      const result = await gw.callTool('get_vendor', { vendorId: 'V1', [`x${secret}`]: 1 });
      expect(result.isError).toBe(true);
      expect(result.content[0]?.text).toContain(MARKER);
      expect(JSON.stringify(result)).not.toContain(secret);
    }
  });
});

describe('audit records', () => {
  it('still have every piece of a secret redacted: they never go back to the caller', async () => {
    const records: unknown[] = [];
    const gw = gatewayFor({ id: 'X', name: 'Firma' }, { records });
    await gw.callTool('get_company', {}, { caller: `person ${SECRET.slice(4, 12)}` });
    await gw.callTool('get_vendor', { vendorId: 'V1', [REFRESH.slice(4, 12)]: 1 });
    expect(records.length).toBeGreaterThan(2);
    const written = JSON.stringify(records);
    for (const secret of [SECRET, REFRESH, NEW_REFRESH, ACCESS]) {
      expect(pieces(secret).filter(part => written.includes(part))).toEqual([]);
    }
  });
});

describe('SecretRedactor', () => {
  it('matches and redacts whole secrets only; forRecords also takes every piece', () => {
    const redactor = new SecretRedactor().addSecret(SECRET);
    const piece = SECRET.slice(0, 12);
    expect(redactor.matches(piece)).toBe(false);
    expect(redactor.redact(`a ${piece} b`)).toBe(`a ${piece} b`);
    expect(redactDeep({ [piece]: [piece] }, redactor)).toEqual({ [piece]: [piece] });
    expect(redactor.matches(`a ${SECRET} b`)).toBe(true);
    expect(redactor.redact(`a ${SECRET} b`)).toBe(`a ${MARKER} b`);
    expect(redactDeep({ [SECRET]: [SECRET] }, redactor)).toEqual({ [MARKER]: [MARKER] });

    expect(redactor.forRecords.matches(piece)).toBe(true);
    expect(redactor.forRecords.redact(`a ${piece} b`)).toBe(`a ${MARKER} b`);
    expect(redactor.forRecords.redact(`a ${SECRET} b`)).toBe(`a ${MARKER} b`);
    expect(redactDeep({ [piece]: [piece] }, redactor.forRecords)).toEqual({ [MARKER]: [MARKER] });
  });

  it('replaces the longer of two secrets first, so one that contains another is removed whole', () => {
    const redactor = new SecretRedactor().addSecret(SECRET.slice(0, 16)).addSecret(SECRET);
    expect(redactor.redact(`a ${SECRET} b`)).toBe(`a ${MARKER} b`);
    expect(redactor.redact(`a ${SECRET.slice(0, 16)} b`)).toBe(`a ${MARKER} b`);
  });

  it('matches the Basic credentials whole and never by piece, in records either', () => {
    // Base64 of the public client id and the secret: its beginning is known to anyone who knows the id.
    const redactor = new SecretRedactor().addSecret(SECRET).addDerived(BASIC);
    expect(redactor.matches(BASIC)).toBe(true);
    expect(redactor.redact(`x ${BASIC} y`)).toBe(`x ${MARKER} y`);
    for (const view of [redactor, redactor.forRecords]) {
      for (const part of [BASIC.slice(0, 12), BASIC.slice(8, 30), BASIC.slice(-12)]) {
        expect(view.matches(part), part).toBe(false);
        expect(view.redact(`a ${part} b`), part).toBe(`a ${part} b`);
      }
    }
    // The secret itself is still taken by piece in records.
    expect(redactor.forRecords.matches(SECRET.slice(0, 8))).toBe(true);
  });
});
