// Files in and out of the embedded gateway (src/gateway.ts, src/attachments.ts): get_expense_attachment answers with
// the host's link (fileLinks), never the bytes and never Corpay One's signed link; openFile streams the file; and
// add_expense_attachment checks a file before it puts it on an expense, and changes nothing else.
import { Buffer } from 'node:buffer';
import { describe, expect, it } from 'vitest';
import { ATTACHMENT_WITHHELD } from '../src/corpay/gateway-client.js';
import {
  corpayToolCatalog,
  createCorpayGateway,
  FILE_LINKS_UNAVAILABLE,
  type CorpayGatewayOptions,
  type FileLinkRequest,
  type GatewayJsonObject,
} from '../src/gateway.js';

/** A made-up value that looks like a token, built when the test runs so no secret-like text stands in the source. */
const fake = (seed: string, length = 32): string =>
  Array.from({ length }, (_, i) => 'ZqXvKmWbTnRyLcHdJfGsQeU2345678pa'[(seed.charCodeAt(i % seed.length) * (i + 7) + i) % 32]).join('');
const SECRET = fake('secret');
const REFRESH = fake('refresh');
const ACCESS = fake('access', 28);
const TEAM = 'team-own';

const CDN = 'https://attachments.corpayone.com/invoices/i/t/T1/abc';
const SIGNED = '?Expires=1792747206&Signature=sig&Key-Pair-Id=K';
const PDF = Buffer.from('%PDF-1.4\n% a made-up invoice\n%%EOF\n');
const SMALL_JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9]);
const HOST_LINK = { url: 'https://host.example/f/0123456789abcdef', expiresAt: '2030-01-01T10:15:00.000Z' };

const ATTACHMENTS = [
  { id: 'orig', url: `${CDN}/original.pdf${SIGNED}`, created: '2026-10-21T11:32:53Z', isOriginal: true },
  { id: 'p2', attachmentParentId: 'orig', url: `${CDN}/rendered.p2.jpg${SIGNED}`, isOriginal: false },
  { id: 'p1', attachmentParentId: 'orig', url: `${CDN}/rendered.p1.jpg${SIGNED}`, isOriginal: false },
];
const expense = (team = TEAM, extra: Record<string, unknown> = {}) => ({ data: { id: 'E1', owner: { team: { id: team } }, attachments: ATTACHMENTS, ...extra } });

interface Call {
  method: string;
  url: string;
  headers: Record<string, string>;
  body?: string;
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function stub(options: { expense?: unknown; files?: Record<string, () => Response>; post?: () => Response } = {}) {
  const calls: Call[] = [];
  const impl = (async (url: string | URL, init?: RequestInit) => {
    const call: Call = {
      method: init?.method ?? 'GET',
      url: String(url),
      headers: Object.fromEntries(Object.entries((init?.headers as Record<string, string>) ?? {})),
      body: typeof init?.body === 'string' ? init.body : undefined,
    };
    calls.push(call);
    const parsed = new URL(String(url));
    if (parsed.pathname === '/connect/token') return json({ access_token: ACCESS, expires_in: 3600 });
    if (parsed.hostname === 'attachments.corpayone.com') {
      const name = parsed.pathname.split('/').pop()!;
      const file = options.files?.[name];
      return file ? file() : new Response('gone', { status: 403 });
    }
    if (call.method === 'GET' && parsed.pathname === '/external/v3/expenses/E1') return json(options.expense ?? expense());
    if (call.method === 'POST' && parsed.pathname === '/external/v2/expenses/E1/attachments') return options.post ? options.post() : json({});
    return json({ title: 'not here' }, 404);
  }) as typeof fetch;
  return { impl, calls };
}

const fileResponse = (bytes: Uint8Array, type: string) => () =>
  new Response(new Uint8Array(bytes), { status: 200, headers: { 'content-type': type, 'content-length': String(bytes.byteLength) } });

function gateway(fetchImpl: typeof fetch, extra: Partial<CorpayGatewayOptions> = {}) {
  return createCorpayGateway({
    clientId: 'app-client-id',
    clientSecret: SECRET,
    refreshToken: REFRESH,
    teamId: TEAM,
    fetchImpl,
    policy: { enableWrites: true },
    ...extra,
  });
}

function hostLinks() {
  const asked: FileLinkRequest[] = [];
  const fileLinks = async (file: FileLinkRequest) => {
    asked.push(file);
    return HOST_LINK;
  };
  return { asked, fileLinks };
}

const apiCalls = (calls: Call[]) => calls.filter(c => c.url.includes('/external/')).map(c => `${c.method} ${new URL(c.url).pathname}`);

describe('catalog', () => {
  it('offers the attachment as a read and adding a file as a write with a file mark', () => {
    const get = corpayToolCatalog.find(entry => entry.name === 'get_expense_attachment')!;
    expect(get.riskLevel).toBe('read');
    expect(get.enabledByDefault).toBe(true);
    expect(get.file).toBeUndefined();
    const add = corpayToolCatalog.find(entry => entry.name === 'add_expense_attachment')!;
    expect(add.riskLevel).toBe('write');
    expect(add.enabledByDefault).toBe(false);
    expect(add.requiresConfirmation).toBe(false);
    expect(add.file).toEqual({ field: 'contentBase64', nameField: 'fileName', typeField: 'contentType', maxBytes: 10 * 1024 * 1024, types: ['pdf', 'jpeg', 'png', 'tiff', 'xml'] });
    expect(add.upstream).toEqual([
      { method: 'GET', path: '/v3/expenses/{expenseId}' },
      { method: 'POST', path: '/v2/expenses/{expenseId}/attachments' },
    ]);
    expect(corpayToolCatalog.filter(entry => entry.file).map(entry => entry.name)).toEqual(['add_expense_attachment']);
  });
});

describe('get_expense_attachment', () => {
  it('is refused before anything is sent when the host gives no links', async () => {
    const { impl, calls } = stub();
    const result = await gateway(impl).callTool('get_expense_attachment', { expenseId: 'E1' });
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain(FILE_LINKS_UNAVAILABLE);
    expect(apiCalls(calls)).toEqual([]);
  });

  it("answers with the host's link and the ids, never the bytes or Corpay One's signed link, and shows a small first page", async () => {
    const { impl, calls } = stub({ files: { 'rendered.p1.jpg': fileResponse(SMALL_JPEG, 'image/jpeg') } });
    const { asked, fileLinks } = hostLinks();
    const result = await gateway(impl, { fileLinks }).callTool('get_expense_attachment', { expenseId: 'E1' });
    expect(result.isError).toBeUndefined();
    expect(asked).toEqual([
      { tool: 'get_expense_attachment', ids: { expenseId: 'E1', attachmentId: 'orig' }, fileName: 'original.pdf', contentType: 'application/pdf' },
    ]);
    const data = result.structuredContent as Record<string, unknown>;
    expect(data.file).toEqual({ fileName: 'original.pdf', contentType: 'application/pdf', ...HOST_LINK });
    expect(data.attachmentId).toBe('orig');
    expect(data.attachments).toEqual([
      { id: 'orig', isOriginal: true, created: '2026-10-21T11:32:53Z' },
      { id: 'p2', isOriginal: false, pageOf: 'orig' },
      { id: 'p1', isOriginal: false, pageOf: 'orig' },
    ]);
    // The text holds the same data, the link included.
    expect(result.content[0]!.text).toContain(HOST_LINK.url);
    const everything = JSON.stringify({ ...result, shown: undefined });
    expect(everything).not.toContain('attachments.corpayone.com');
    expect(everything).not.toContain('Signature');
    expect(everything).not.toContain(PDF.toString('base64'));
    expect(result.shown).toEqual([{ type: 'image', data: SMALL_JPEG.toString('base64'), mimeType: 'image/jpeg' }]);
    // The file store gets no credentials, and the original itself is not read for the answer.
    const store = calls.filter(c => c.url.startsWith(CDN));
    expect(store.map(c => new URL(c.url).pathname.split('/').pop())).toEqual(['rendered.p1.jpg']);
    expect(store.every(c => !('Authorization' in c.headers))).toBe(true);
  });

  it('shows no image when the page is larger than the limit, and still gives the link', async () => {
    const big = Buffer.concat([SMALL_JPEG, Buffer.alloc(200 * 1024)]);
    const { impl } = stub({ files: { 'rendered.p1.jpg': fileResponse(big, 'image/jpeg') } });
    const result = await gateway(impl, hostLinks()).callTool('get_expense_attachment', { expenseId: 'E1' });
    expect(result.isError).toBeUndefined();
    expect(result.shown).toBeUndefined();
    expect((result.structuredContent as { file: { url: string } }).file.url).toBe(HOST_LINK.url);
  });

  it("refuses another team's expense and an attachment that is not on the expense, and asks the host for nothing", async () => {
    const foreign = stub({ expense: expense('team-other') });
    const links = hostLinks();
    expect((await gateway(foreign.impl, links).callTool('get_expense_attachment', { expenseId: 'E1' })).isError).toBe(true);
    const own = stub();
    const missing = await gateway(own.impl, links).callTool('get_expense_attachment', { expenseId: 'E1', attachmentId: 'nope' });
    expect(missing.isError).toBe(true);
    expect(links.asked).toEqual([]);
  });

  it('turns an error from the host into a fixed text', async () => {
    const { impl } = stub();
    const result = await gateway(impl, {
      fileLinks: async () => {
        throw new Error(`host broke at ${CDN}`);
      },
    }).callTool('get_expense_attachment', { expenseId: 'E1' });
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toBe('The host did not give a usable link for the file.');
  });
});

describe('openFile', () => {
  it('streams the file the link was made for from the file store, without credentials', async () => {
    const { impl, calls } = stub({ files: { 'original.pdf': fileResponse(PDF, 'application/pdf') } });
    const opened = await gateway(impl, hostLinks()).openFile('get_expense_attachment', { expenseId: 'E1', attachmentId: 'orig' });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    expect(opened.fileName).toBe('original.pdf');
    expect(opened.contentType).toBe('application/pdf');
    expect(opened.sizeBytes).toBe(PDF.byteLength);
    expect(Buffer.from(await new Response(opened.body).arrayBuffer())).toEqual(PDF);
    expect(apiCalls(calls)).toEqual(['GET /external/v3/expenses/E1']);
    expect(calls.filter(c => c.url.startsWith(CDN)).every(c => !('Authorization' in c.headers))).toBe(true);
  });

  it('refuses a tool that shows no files, ids that are missing or malformed, and another team', async () => {
    const { impl } = stub({ files: { 'original.pdf': fileResponse(PDF, 'application/pdf') } });
    const gw = gateway(impl);
    expect((await gw.openFile('get_expense', { expenseId: 'E1' })).ok).toBe(false);
    expect((await gw.openFile('get_expense_attachment', { expenseId: 'E1' })).ok).toBe(false);
    expect((await gw.openFile('get_expense_attachment', { expenseId: 'E1', attachmentId: 'a/b' })).ok).toBe(false);
    const foreign = stub({ expense: expense('team-other'), files: { 'original.pdf': fileResponse(PDF, 'application/pdf') } });
    expect((await gateway(foreign.impl).openFile('get_expense_attachment', { expenseId: 'E1', attachmentId: 'orig' })).ok).toBe(false);
  });

  it('is refused when the host turned the tool off', async () => {
    const { impl, calls } = stub();
    const opened = await gateway(impl, { policy: { disabledTools: ['get_expense_attachment'] } }).openFile('get_expense_attachment', { expenseId: 'E1', attachmentId: 'orig' });
    expect(opened.ok).toBe(false);
    expect(apiCalls(calls)).toEqual([]);
  });

  it('follows no redirect from the file store, and passes on no signed link in the refusal', async () => {
    const { impl } = stub({ files: { 'original.pdf': () => new Response(null, { status: 302, headers: { location: 'https://elsewhere.example/x' } }) } });
    const opened = await gateway(impl).openFile('get_expense_attachment', { expenseId: 'E1', attachmentId: 'orig' });
    expect(opened.ok).toBe(false);
    if (opened.ok) return;
    expect(opened.result.content[0]!.text).toContain('redirects are not followed');
    expect(JSON.stringify(opened.result)).not.toContain('Signature');
  });

  it('refuses a link to anywhere but the attachment store', async () => {
    const moved = { data: { id: 'E1', owner: { team: { id: TEAM } }, attachments: [{ id: 'orig', url: 'https://elsewhere.example/original.pdf', isOriginal: true }] } };
    const { impl, calls } = stub({ expense: moved });
    expect((await gateway(impl).openFile('get_expense_attachment', { expenseId: 'E1', attachmentId: 'orig' })).ok).toBe(false);
    expect(calls.some(c => c.url.includes('elsewhere.example'))).toBe(false);
  });

  it("stops the stream when the file holds one of the instance's secrets", async () => {
    const leaking = Buffer.concat([PDF, Buffer.from(` ${REFRESH} `)]);
    const { impl } = stub({ files: { 'original.pdf': fileResponse(leaking, 'application/pdf') } });
    const opened = await gateway(impl).openFile('get_expense_attachment', { expenseId: 'E1', attachmentId: 'orig' });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    const reader = opened.body.getReader();
    let stopped: unknown;
    try {
      for (;;) if ((await reader.read()).done) break;
    } catch (error) {
      stopped = error;
    }
    expect(stopped).toBeInstanceOf(Error);
    expect((stopped as Error).message).toBe(ATTACHMENT_WITHHELD);
  });
});

describe('add_expense_attachment', () => {
  const base64 = PDF.toString('base64');

  it('puts one more file on the expense, keeps the main file, and answers with what was done', async () => {
    const { impl, calls } = stub();
    const records: Array<Record<string, unknown>> = [];
    const result = await gateway(impl, { policy: { enableWrites: true, audit: record => void records.push(record) } }).callTool('add_expense_attachment', {
      expenseId: 'E1',
      fileName: 'folgeseddel.pdf',
      contentBase64: base64,
      contentType: 'application/pdf',
    });
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toEqual({ attached: true, expenseId: 'E1', sizeBytes: PDF.byteLength });
    expect(apiCalls(calls)).toEqual(['GET /external/v3/expenses/E1', 'POST /external/v2/expenses/E1/attachments']);
    const post = calls.find(c => c.method === 'POST' && c.url.includes('/attachments'))!;
    expect(JSON.parse(post.body!)).toEqual({
      attachments: [{ bytes: base64, name: 'folgeseddel.pdf' }],
      receive: 'API',
      replaceMainAttachment: false,
      generateUnifiedAttachment: false,
      generateUnifiedAttachmentWithoutMain: false,
    });
    // Neither the file nor its name is in an audit record or in the answer.
    const audit = JSON.stringify(records);
    expect(audit).not.toContain(base64.slice(0, 16));
    expect(audit).not.toContain('folgeseddel');
    expect(JSON.stringify(result)).not.toContain(base64.slice(0, 16));
  });

  it('refuses a file that is not of an accepted type, a type that does not match, or bad base64, before anything is sent', async () => {
    const cases: GatewayJsonObject[] = [
      { fileName: 'x.txt', contentBase64: Buffer.from('plain text').toString('base64') },
      { fileName: 'x.gif', contentBase64: Buffer.from('GIF89a....').toString('base64') },
      { fileName: 'x.pdf', contentBase64: base64, contentType: 'image/png' },
      { fileName: 'x.pdf', contentBase64: `data:application/pdf;base64,${base64}` },
    ];
    for (const input of cases) {
      const { impl, calls } = stub();
      const result = await gateway(impl).callTool('add_expense_attachment', { expenseId: 'E1', ...input });
      expect(result.isError, String(input.fileName)).toBe(true);
      expect(apiCalls(calls)).toEqual([]);
    }
  });

  it("refuses another team's expense, and is refused when writes are off", async () => {
    const foreign = stub({ expense: expense('team-other') });
    expect((await gateway(foreign.impl).callTool('add_expense_attachment', { expenseId: 'E1', fileName: 'a.pdf', contentBase64: base64 })).isError).toBe(true);
    expect(apiCalls(foreign.calls)).toEqual(['GET /external/v3/expenses/E1']);
    const off = stub();
    expect((await gateway(off.impl, { policy: {} }).callTool('add_expense_attachment', { expenseId: 'E1', fileName: 'a.pdf', contentBase64: base64 })).isError).toBe(true);
    expect(apiCalls(off.calls)).toEqual([]);
  });

  it('takes no field that could change the vendor, the amounts, the payee or the approval', async () => {
    const { impl, calls } = stub();
    const extras: GatewayJsonObject[] = [{ vendorId: 'V9' }, { amount: 100 }, { replaceMainAttachment: true }, { approve: true }];
    for (const extra of extras) {
      const result = await gateway(impl).callTool('add_expense_attachment', { expenseId: 'E1', fileName: 'a.pdf', contentBase64: base64, ...extra });
      expect(result.isError).toBe(true);
    }
    expect(apiCalls(calls)).toEqual([]);
  });
});
