import { Buffer } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import { z } from 'zod/v4';
import {
  FILE_LINK_REFUSED,
  fileLinkIdsInForm,
  imagesOf,
  isFileType,
  safeContentType,
  safeFileName,
  type FileLinkRequest,
  type FileLinkResult,
  type FileLinks,
  type FileReference,
  type InlineImage,
} from './attachments.js';
import { fixedOutputs, withheldResult } from './fallbacks.js';
import { SecretRedactor, type Redactor } from './gateway-redactor.js';
import { admitsKey, KEY_REFUSED, leaksSecret, maskedText, sealedError } from './key-admission.js';
import { redactDeep, redactText } from './redaction.js';
import { removeLinks } from './corpay/gateway-answers.js';
import { writeGatewayAuditEvent } from './corpay/gateway-audit.js';
import { basicCredentials, CorpayGatewayClient, type CorpayEnvironment } from './corpay/gateway-client.js';
import { failureMetadata, vendorRequestId, type FailureMetadata } from './corpay/gateway-errors.js';
import {
  FALLBACK_ATTACHMENT_NAME,
  fileReferenceOf,
  GATEWAY_TOOLS,
  scrub,
  type GatewayClientView,
  type GatewayTool,
  type OpenedToolFile,
  type ToolFileLinks,
} from './corpay/gateway-tools.js';
import {
  canonicalToolName,
  currentInstancePolicy,
  GatewayConfigError,
  resolveInstancePolicy,
  runInCallScope,
  TOOL_PREFIX,
  type CallContext,
  type InstancePolicy,
  type ResolvedInstancePolicy,
} from './corpay/gateway-scope.js';

// Re-exported so an embedding host can validate inbound Corpay One
// webhooks and filter event types without reaching into package internals.
export { validateWebhookSignature } from './corpay/webhooks.js';
export { WEBHOOK_EVENTS } from './corpay/catalog.js';

/**
 * Embeddable entry point (package export `./gateway`): an embedding host,
 * such as an MCP gateway that does its own per-user authorization, lists
 * `tools` and invokes `callTool`. The tools and their inputs live in
 * src/corpay/gateway-tools.ts, and the typed answers (an allow-list of fields
 * per answer type) in src/corpay/gateway-answers.ts. The pattern scrub below
 * is an extra guard on top.
 *
 * One instance per company (Corpay One team). Several instances can run in
 * one process. Each instance uses only what the host passes: the app's
 * client id and secret, the company's refresh token and the team id. It
 * reads no CORPAYONE_* variable at all (not the credentials, not the team,
 * not the environment or the addresses, not the write or approval switches,
 * not the policy file, not the audit log). Redirects are never followed.
 *
 * The team is a hard boundary: every list is asked for that team, and a
 * resource addressed by id (an expense) is read first and refused unless it
 * belongs to the team.
 *
 * When Corpay One renews the access with a new refresh token, the instance
 * uses it at once and gives it to the host (`onRefreshToken`) before it sends
 * anything else.
 *
 * A file is never in an answer. get_expense_attachment answers with the
 * host's short-lived link (`fileLinks`, given the expense's and the file's ids
 * only) and, for a small JPEG or PNG, the image in `shown`; Corpay One's own
 * signed link never leaves. When the link is opened, the host streams the file
 * with `openFile`. add_expense_attachment takes a file as base64 (its catalog
 * entry has a `file` mark) and checks it with the shared decodeFileInput.
 *
 * Changes are sent directly when the host's policy enables writes: there is
 * no prepare and commit step here, since the host decides who may change what
 * and records a change before it is sent. Approving an expense is marked
 * `requiresConfirmation` in the catalog, because it releases the bill for
 * payment; whether a person confirms it, and how, is the host's decision.
 * Deleting a duplicate document (delete_duplicate_expense) is the one tool
 * with riskLevel `destructive`: it cannot be undone.
 *
 * Every call runs in a call scope of its own (AsyncLocalStorage), so a call
 * made from inside another instance's call never inherits that instance's
 * policy, sink, redactor or caller.
 */

export type { AuditSink, InstancePolicy } from './corpay/gateway-scope.js';
export { GatewayConfigError } from './corpay/gateway-scope.js';
export { KEY_REFUSED } from './key-admission.js';
export { CORPAY_ORIGINS, type CorpayEnvironment } from './corpay/gateway-client.js';
export {
  decodeFileInput,
  FILE_LINK_REFUSED,
  FILE_LINKS_UNAVAILABLE,
  FILE_TYPES,
  MAX_INLINE_IMAGE_BYTES,
  safeContentType,
  sniffFileType,
} from './attachments.js';
export type {
  DecodedFile as GatewayDecodedFile,
  FileInput as GatewayFileInput,
  FileLinkRequest,
  FileLinkResult,
  FileLinks,
  FileReference as GatewayFileReference,
  FileType as GatewayFileType,
} from './attachments.js';

export type GatewayRiskLevel = 'read' | 'write' | 'destructive';
export type GatewayJsonValue = string | number | boolean | null | GatewayJsonValue[] | { [key: string]: GatewayJsonValue };
export type GatewayJsonObject = { [key: string]: GatewayJsonValue };

export interface GatewayToolDefinition {
  name: string;
  title: string;
  description: string;
  riskLevel: GatewayRiskLevel;
  enabledByDefault: boolean;
  inputSchema: GatewayJsonObject;
  /**
   * The fixed form of the tool's answer (MCP outputSchema), as JSON Schema with an object root, on a tool whose answer
   * the server composes itself (bills_due). A successful call returns its data as `structuredContent` in this form.
   */
  outputSchema?: GatewayJsonObject;
  /** Present on a tool that puts a file into Corpay One only (see GatewayFileField). */
  file?: GatewayFileField;
}

/**
 * A tool that puts a file into Corpay One (src/attachments.ts). `field` is the input field that takes the file as
 * standard base64, `nameField` and `typeField` the fields for its name and MIME type, all strings in the input schema.
 * `maxBytes` is the largest file, decoded, and `types` the accepted types by short name (keys of FILE_TYPES). A host can
 * fill the fields itself, for example with a file it copies from another system; the server checks the file again.
 */
export interface GatewayFileField {
  readonly field: string;
  readonly nameField?: string;
  readonly typeField?: string;
  readonly maxBytes: number;
  readonly types: readonly string[];
}

/** An image in an answer (`shown`): base64 JPEG or PNG of at most MAX_INLINE_IMAGE_BYTES, passed on as it is. */
export type GatewayImageContent = InlineImage;

/**
 * An opened file, or the error result that stopped it. `body` streams the bytes from Corpay One's file store as they
 * arrive (nothing is buffered); it errors with a fixed text of ours when the store stops sending, the file is larger
 * than the limit, or the bytes hold a secret of the instance. A host that serves it to a browser sends it as a download
 * (`Content-Disposition: attachment`, `X-Content-Type-Options: nosniff`) and cancels `body` when it does not read it to
 * the end, so the request to the store is closed.
 */
export type GatewayOpenedFile =
  | { ok: true; body: ReadableStream<Uint8Array>; fileName: string; contentType: string; sizeBytes?: number }
  | { ok: false; result: GatewayToolResult };

/**
 * Metadata about a failed call, on an error result whose cause is known: the HTTP status Corpay One answered with,
 * and its request id when a response header gives one as a UUID or hex id. Never the response body, Corpay's error
 * code or message, or the input.
 */
export type GatewayFailure = FailureMetadata;

export interface GatewayToolResult {
  content: Array<{ type: 'text'; text: string }>;
  /**
   * A small image the answer shows (a JPEG or PNG attachment, or the first rendered page of one, of at most
   * MAX_INLINE_IMAGE_BYTES), in MCP content form, for the host to put after `content`. Absent on other answers and on
   * errors. Image data is never redacted or changed: an image whose bytes hold a whole secret is left out.
   */
  shown?: GatewayImageContent[];
  structuredContent?: GatewayJsonValue;
  isError?: boolean;
  /** On an error result from Corpay One only: its HTTP status and request id (see GatewayFailure). */
  failure?: GatewayFailure;
}

/** Who and which request a call belongs to; written to the audit records of the call. */
export type GatewayCallContext = CallContext;

/** Deeply read-only JSON, as found in the frozen tool catalog. */
export type GatewayReadonlyJsonValue =
  | string
  | number
  | boolean
  | null
  | readonly GatewayReadonlyJsonValue[]
  | { readonly [key: string]: GatewayReadonlyJsonValue };

/** One Corpay One API request a tool may make: the method and the path template under /external. */
export interface GatewayUpstreamOperation {
  readonly method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  readonly path: string;
}

/** A tool catalog entry: the gateway definition plus the upstream requests the tool may make. */
export interface GatewayToolCatalogEntry {
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly riskLevel: GatewayRiskLevel;
  readonly enabledByDefault: boolean;
  readonly inputSchema: { readonly [key: string]: GatewayReadonlyJsonValue };
  /** The fixed form of the tool's answer, when it has one (see GatewayToolDefinition.outputSchema). */
  readonly outputSchema?: { readonly [key: string]: GatewayReadonlyJsonValue };
  /** Present on a tool that puts a file into Corpay One only (see GatewayFileField). */
  readonly file?: GatewayFileField;
  /**
   * Every Corpay One API request the tool may make. Empty for a tool that does not call Corpay One. get_expense_attachment
   * also reads the file from Corpay One's file store, by the signed link the expense gives, without credentials.
   */
  readonly upstream: readonly GatewayUpstreamOperation[];
  /** True when the tool can read more than its name says. No Corpay One gateway tool is broad. */
  readonly broad: boolean;
  /**
   * True for a change a person should confirm outside the chat before it runs: approving an expense, which releases
   * the bill for payment. False for every other tool.
   */
  readonly requiresConfirmation: boolean;
}

export interface CorpayGatewayOptions {
  /** The app's client id at Corpay One (from app.corpayone.com/developers). Required; not a secret. */
  clientId: string;
  /** The app's client secret. Required; a secret. */
  clientSecret: string;
  /** The refresh token the company's consent gave (offline_access). Required; a secret. */
  refreshToken: string;
  /** The Corpay One team (company) this instance acts for: a hard boundary. Required. */
  teamId: string;
  /** Which Corpay One to talk to. Default production; addresses are fixed per environment. */
  environment?: CorpayEnvironment;
  /**
   * Called with a new refresh token when Corpay One hands one out while renewing the access. The instance uses it
   * from then on; a host that stores tokens saves it here. The call waits for it, and a rejection stops the call
   * before anything is sent.
   */
  onRefreshToken?: (refreshToken: string) => void | Promise<void>;
  /** The fetch to use (tests, or a host's own). Redirects are never followed either way. */
  fetchImpl?: typeof fetch;
  /** Time limit per request in milliseconds. Default 30 seconds; never read from the environment. */
  timeoutMs?: number;
  /**
   * Instance policy from the host. Without it the instance uses the default policy (no writes, no disabled tools,
   * no audit records); it never reads a policy or audit variable from the environment.
   */
  policy?: InstancePolicy;
  /**
   * Short-lived file links (src/attachments.ts). get_expense_attachment calls it with the tool's gateway name, the
   * file's ids (expenseId and attachmentId) and its name and type, and answers with the host's https link and its
   * expiry instead of the bytes. Corpay One's own signed link never leaves the instance. When the link is opened, the
   * host streams the file with `openFile` and the same tool and ids. Without a hook the tool is refused
   * (FILE_LINKS_UNAVAILABLE).
   */
  fileLinks?: FileLinks;
}

/** The ids of a file could not be passed to the host. Fixed texts: they never repeat the ids. */
const FILE_LINK_IDS_REFUSED = 'The file cannot be linked: its ids are not short, plain values.';
const FILE_LINK_KEY_REFUSED = "The file cannot be linked: its details match this instance's credentials.";

/**
 * JSON Schema for a gateway tool, derived from the same zod schema the call is validated with. `format` and
 * `pattern` are dropped: validators such as Ajv reject unknown formats in strict mode, and zod checks the values
 * when the call runs.
 */
function toJsonSchema(schema: z.ZodType): GatewayJsonObject {
  const { $schema: _ignored, ...json } = z.toJSONSchema(schema, {
    io: 'input',
    override: ctx => {
      delete (ctx.jsonSchema as Record<string, unknown>).format;
      delete (ctx.jsonSchema as Record<string, unknown>).pattern;
    },
  }) as Record<string, unknown>;
  return json as GatewayJsonObject;
}

function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    for (const entry of Object.values(value)) deepFreeze(entry);
    Object.freeze(value);
  }
  return value;
}

/** Strict input schemas: an unknown field is refused, not dropped. */
const SCHEMAS: ReadonlyMap<string, z.ZodType> = new Map(GATEWAY_TOOLS.map(tool => [`${TOOL_PREFIX}${tool.name}`, z.strictObject(tool.input)]));
const BY_NAME: ReadonlyMap<string, GatewayTool> = new Map(GATEWAY_TOOLS.map(tool => [`${TOOL_PREFIX}${tool.name}`, tool]));
const GATEWAY_TOOL_NAMES: readonly string[] = [...BY_NAME.keys()];

function definition(tool: GatewayTool): GatewayToolDefinition {
  return {
    name: tool.name,
    title: tool.title,
    description: tool.description,
    riskLevel: tool.riskLevel,
    enabledByDefault: tool.riskLevel === 'read',
    inputSchema: toJsonSchema(SCHEMAS.get(`${TOOL_PREFIX}${tool.name}`)!),
    ...(tool.outputSchema ? { outputSchema: structuredClone(tool.outputSchema) as GatewayJsonObject } : {}),
    ...(tool.file ? { file: gatewayFile(tool) } : {}),
  };
}

/** The file mark of a tool, checked: a positive size, known types, and fields that are strings in the input schema. */
function gatewayFile(tool: GatewayTool): GatewayFileField {
  const file = tool.file!;
  if (!Number.isSafeInteger(file.maxBytes) || file.maxBytes < 1) throw new Error(`${tool.name}: file.maxBytes must be a positive whole number of bytes.`);
  if (file.types.length === 0 || !file.types.every(isFileType)) throw new Error(`${tool.name}: file.types must name at least one type of FILE_TYPES.`);
  const properties = (toJsonSchema(SCHEMAS.get(`${TOOL_PREFIX}${tool.name}`)!).properties ?? {}) as Record<string, { type?: unknown }>;
  for (const field of [file.field, file.nameField, file.typeField]) {
    if (field !== undefined && properties[field]?.type !== 'string') throw new Error(`${tool.name}: the file field ${field} must be a string in the input schema.`);
  }
  return {
    field: file.field,
    ...(file.nameField === undefined ? {} : { nameField: file.nameField }),
    ...(file.typeField === undefined ? {} : { typeField: file.typeField }),
    maxBytes: file.maxBytes,
    types: [...file.types],
  };
}

/** All gateway tools, as definitions (names without the prefix). */
export const corpayGatewayTools: GatewayToolDefinition[] = GATEWAY_TOOLS.map(definition);

/**
 * The tool catalog: every gateway tool with its definition, the upstream requests it may make, the broad mark and
 * whether a person should confirm it. Deeply frozen; a host can build its permission model from it without creating
 * an instance.
 */
export const corpayToolCatalog: readonly GatewayToolCatalogEntry[] = deepFreeze(
  GATEWAY_TOOLS.map(tool => ({
    ...definition(tool),
    upstream: tool.upstream.map(operation => ({ ...operation })),
    broad: tool.broad === true,
    requiresConfirmation: tool.requiresConfirmation === true,
  })),
);

/** KEY_REFUSED with every run that shares a piece with any of the secrets masked, so it holds no piece of one. */
function refusedText(field: string, secrets: readonly unknown[]): string {
  return secrets.reduce<string>((text, secret) => maskedText(text, secret), `${field}: ${KEY_REFUSED}`);
}

const ID_FORM = /^[A-Za-z0-9_-]{1,100}$/;
const CLIENT_ID_FORM = /^[!-9;-~]{1,200}$/;

function requiredSecret(options: Partial<CorpayGatewayOptions>, name: 'clientSecret' | 'refreshToken', given: readonly unknown[]): string {
  const value: unknown = options[name];
  if (typeof value !== 'string' || value.trim() === '') {
    throw new GatewayConfigError(`createCorpayGateway requires options.${name}. Embedded instances do not read credentials from the environment.`);
  }
  // Key admission (src/key-admission.ts): printable ASCII of 16 characters or more, sharing no piece with any text of
  // ours. Checked before anything is built from it; the refusal is a fixed text that holds no piece of it.
  if (!admitsKey(value.trim())) throw new GatewayConfigError(refusedText(`options.${name}`, given));
  return value.trim();
}

/**
 * A caller id from the host: redacted before it is cut short, so no part of a secret survives. It is only written to
 * an audit record (as a pseudonym) and never goes back to the caller, so it is redacted by piece (forRecords).
 */
function contextValue(value: unknown, redactor: Redactor): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? redactor.redact(value.trim()).slice(0, 200) : undefined;
}

/**
 * Create one gateway instance for one Corpay One team. `clientId`, `clientSecret`, `refreshToken` and `teamId` are
 * required and are the only credentials the instance uses; a missing or refused value fails here, before anything is
 * built or sent.
 */
export function createCorpayGateway(options: CorpayGatewayOptions) {
  const raw = (options ?? {}) as Partial<CorpayGatewayOptions>;
  const secrets = (['clientSecret', 'refreshToken'] as const).flatMap(name => {
    const value: unknown = raw[name];
    return typeof value === 'string' && value !== '' ? [value, value.trim()] : [];
  });
  const guard = new SecretRedactor();
  // Our own fixed texts, the tool list and a construction error are checked by piece (forRecords): none of them holds
  // text from a caller or from the system. The instance itself gets the redactor, which matches whole secrets only.
  const checks = guard.forRecords;
  try {
    for (const form of secrets) guard.addSecret(form);
    const clientSecret = requiredSecret(raw, 'clientSecret', secrets);
    const refreshToken = requiredSecret(raw, 'refreshToken', secrets);
    if (clientSecret === refreshToken) throw new GatewayConfigError(refusedText('options', secrets));
    const clientId = typeof raw.clientId === 'string' ? raw.clientId.trim() : '';
    if (!CLIENT_ID_FORM.test(clientId)) {
      throw new GatewayConfigError('createCorpayGateway requires options.clientId. Embedded instances do not read credentials from the environment.');
    }
    const teamId = typeof raw.teamId === 'string' ? raw.teamId.trim() : '';
    if (!ID_FORM.test(teamId)) {
      throw new GatewayConfigError('createCorpayGateway requires options.teamId (a Corpay One team id). Embedded instances do not read it from the environment.');
    }
    const environment = raw.environment ?? 'production';
    if (environment !== 'production' && environment !== 'staging') {
      throw new GatewayConfigError('options.environment must be "production" or "staging".');
    }
    // The Basic credentials begin with the public client id, so they are matched whole only (addDerived).
    guard.addDerived(basicCredentials(clientId, clientSecret));
    // The fixed outputs of the sink check (src/fallbacks.ts) must hold no piece of a secret.
    if (leaksSecret(fixedOutputs(), checks)) throw new GatewayConfigError(refusedText('options', secrets));
    const gateway = buildCorpayGateway(raw, { clientId, clientSecret, refreshToken, teamId, environment }, guard);
    // The tool list leaves the gateway as it is: a secret that shares a piece with it is refused.
    if (leaksSecret(gateway.tools, checks)) throw new GatewayConfigError(refusedText('options', secrets));
    return gateway;
  } catch (error) {
    let message = checks.redact(error instanceof Error ? error.message : String(error));
    if (leaksSecret(message, checks)) message = refusedText('options', secrets);
    // A fresh error in final form (src/key-admission.ts, sealedError), then the sink check on the finished object.
    const final = sealedError(new GatewayConfigError(message), ...secrets);
    if (leaksSecret(final, checks)) throw sealedError(new GatewayConfigError(refusedText('options', secrets)), ...secrets);
    throw final;
  }
}

interface Credentials {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
  teamId: string;
  environment: CorpayEnvironment;
}

function buildCorpayGateway(options: Partial<CorpayGatewayOptions>, credentials: Credentials, redactor: SecretRedactor) {
  // Only these options are read; anything else a host passes is dropped.
  const { policy: hostPolicy, fetchImpl, timeoutMs, onRefreshToken, fileLinks: hostLinks } = options;
  if (fetchImpl !== undefined && typeof fetchImpl !== 'function') throw new GatewayConfigError('options.fetchImpl must be a function.');
  if (hostLinks !== undefined && typeof hostLinks !== 'function') throw new GatewayConfigError('options.fileLinks must be a function.');
  if (onRefreshToken !== undefined && typeof onRefreshToken !== 'function') throw new GatewayConfigError('options.onRefreshToken must be a function.');
  // Always a policy: the host's, or the default one. A gateway call never reads policy or audit variables.
  const policy: ResolvedInstancePolicy = resolveInstancePolicy(hostPolicy ?? {}, GATEWAY_TOOL_NAMES);
  let client: CorpayGatewayClient;
  try {
    client = new CorpayGatewayClient({
      ...credentials,
      redactor,
      ...(fetchImpl ? { fetchImpl } : {}),
      ...(onRefreshToken ? { onRefreshToken } : {}),
      timeoutMs,
      exposed: corpayGatewayTools,
    });
  } catch (error) {
    throw new GatewayConfigError(error instanceof Error ? error.message : 'Invalid options.');
  }
  const offeredNames: ReadonlySet<string> = new Set(GATEWAY_TOOL_NAMES.filter(name => !policy.disabledTools.has(name)));
  const offered: readonly GatewayTool[] = GATEWAY_TOOLS.filter(tool => offeredNames.has(`${TOOL_PREFIX}${tool.name}`));

  /**
   * The host's fileLinks for one call of a tool that shows files (one with openFile, so every link made can be opened):
   * the request gets the tool's gateway name, the ids are checked (1 to 8 short, plain values) and the name and type
   * made safe, and a request that holds a whole secret is never sent. The host's answer is reduced to its url and
   * expiry; an error from the host becomes our fixed text.
   */
  const fileLinksFor = (tool: GatewayTool): ToolFileLinks | undefined => {
    if (!hostLinks || !tool.openFile) return undefined;
    return async file => {
      const ids = fileLinkIdsInForm(file?.ids);
      if (!ids) throw new Error(FILE_LINK_IDS_REFUSED);
      const size = file.sizeBytes;
      const request: FileLinkRequest = {
        tool: tool.name,
        ids,
        fileName: safeFileName(file.fileName, FALLBACK_ATTACHMENT_NAME),
        contentType: safeContentType(file.contentType),
        ...(typeof size === 'number' && Number.isSafeInteger(size) && size >= 0 ? { sizeBytes: size } : {}),
      };
      if (leaksSecret(request, redactor)) throw new Error(FILE_LINK_KEY_REFUSED);
      let link: FileLinkResult;
      try {
        link = await hostLinks({ ...request, ids: { ...ids } });
      } catch {
        throw new Error(FILE_LINK_REFUSED);
      }
      if (!link || typeof link.url !== 'string' || typeof link.expiresAt !== 'string') throw new Error(FILE_LINK_REFUSED);
      return { url: link.url, expiresAt: link.expiresAt };
    };
  };

  /** A call scope of its own for every call and every opened file (see the module comment). */
  const inScope = <T>(context: GatewayCallContext | undefined, work: () => T): T =>
    runInCallScope(
      {
        policy,
        redactor,
        caller: contextValue(context?.caller, redactor.forRecords),
        // Our own id for the call: the host's request id is its text, and is not written to the audit.
        requestId: randomUUID(),
        offeredTools: offeredNames,
      },
      work,
    );

  return {
    /** Tools enabled on this instance (tools the host's policy disables are left out). */
    tools: corpayGatewayTools.filter(tool => !policy.disabledTools.has(canonicalToolName(tool.name))),
    callTool(toolName: string, input: GatewayJsonObject = {}, context?: GatewayCallContext): Promise<GatewayToolResult> {
      return inScope(context, () =>
        runCall(toolName, input).then(({ result, file, images }) => {
          // Every result is scrubbed, also an error that quotes the input: no bank or card number and no link leaves. An
          // answer is scrubbed as data and its text built again from it, so both say the same and JSON escapes are never
          // read as text. The one link that may leave is the host's own link to a file (`file`), set aside by runCall
          // and put back here, in a fixed form.
          const final = withFile(finalResult(result, redactor), file);
          // Only a whole secret (as it is, URL-encoded or JSON-escaped) is matched here, never a piece of one: the
          // system's data is passed on as it came, and a text that only shares some characters with a secret is
          // ordinary data. Pieces are redacted in audit records only (SecretRedactor.forRecords).
          // The sink check, as the very last step: a result that still holds a whole secret anywhere is withheld whole.
          if (leaksSecret(final, redactor)) return withheldResult();
          // Images are set aside and put back unchanged: their bytes are checked for a secret on their own.
          const shown = final.isError ? [] : imagesWithoutSecret(images, redactor);
          return shown.length > 0 ? { ...final, shown } : final;
        }),
      );
    },
    /**
     * Open a file as a stream, for a link made through `fileLinks`: the tool and the ids the host got in its hook.
     * Checked and audited as a call of that tool with the ids as its input: the tool must be offered on the instance and
     * the ids must pass its input schema. The expense is read again (team checked) and Corpay One's current link to the
     * file is used. An error result is scrubbed, redacted and in the same form as callTool's.
     */
    openFile(toolName: string, ids: Record<string, string>, context?: GatewayCallContext): Promise<GatewayOpenedFile> {
      return inScope(context, () => openFileCall(toolName, ids));
    },
  };

  /** An error result of openFile in final form: scrubbed and redacted, and the sink check last. */
  function refusedFile(result: GatewayToolResult): { ok: false; result: GatewayToolResult } {
    const final = finalResult(result, redactor);
    return { ok: false, result: leaksSecret(final, redactor) ? withheldResult() : final };
  }

  async function openFileCall(toolName: string, ids: Record<string, string>): Promise<GatewayOpenedFile> {
    try {
      const name = typeof toolName === 'string' ? canonicalToolName(toolName) : '';
      const tool = BY_NAME.get(name);
      const schema = SCHEMAS.get(name);
      if (!tool || !schema || !tool.openFile) {
        await writeGatewayAuditEvent({ tool: tool ? name : UNKNOWN_TOOL, action: 'rejected', reason: 'openFile: not a tool that shows files' });
        return refusedFile(errorResult('openFile: the tool does not show files.'));
      }
      const checked = fileLinkIdsInForm(ids);
      const parsed = checked ? schema.safeParse(checked) : undefined;
      if (!parsed?.success) {
        await writeGatewayAuditEvent({ tool: name, action: 'rejected', reason: 'invalid input' });
        return refusedFile(errorResult('Invalid input for openFile: the ids the tool gave to fileLinks are required.'));
      }
      const values = parsed.data as Record<string, unknown>;
      const target = { expenseId: values.expenseId };
      const denied = policyDenial(name, tool);
      if (denied) {
        await writeGatewayAuditEvent({ tool: name, action: 'policy_denied', target, reason: denied });
        return refusedFile(errorResult(denied));
      }
      await writeGatewayAuditEvent({ tool: name, action: 'start', target, reason: 'openFile' });
      let opened: OpenedToolFile;
      try {
        opened = await tool.openFile(readOnly(client, tool.name), values, { teamId: credentials.teamId, offered });
      } catch (error) {
        await writeGatewayAuditEvent({ tool: name, action: 'error', target, status: 'error', error });
        throw error;
      }
      await writeGatewayAuditEvent({ tool: name, action: 'finish', target, status: 'ok', reason: 'openFile' });
      // The name and type go to the person's browser as headers: one that holds a whole secret is replaced by a fixed
      // value built from nothing. The bytes are checked as they stream (the client's openAttachment).
      const fileName = safeFileName(opened.fileName, FALLBACK_ATTACHMENT_NAME);
      const contentType = safeContentType(opened.contentType);
      const size = opened.sizeBytes;
      return {
        ok: true,
        body: opened.body,
        fileName: leaksSecret(fileName, redactor) ? FALLBACK_ATTACHMENT_NAME : fileName,
        contentType: leaksSecret(contentType, redactor) ? 'application/octet-stream' : contentType,
        ...(typeof size === 'number' && Number.isSafeInteger(size) && size >= 0 ? { sizeBytes: size } : {}),
      };
    } catch (error) {
      return refusedFile(errorResult(redactText(removeLinks(error instanceof Error ? error.message : String(error)), redactor), failureMetadata(error)));
    }
  }

  async function runCall(toolName: string, input: GatewayJsonObject): Promise<CallOutcome> {
    try {
      const name = typeof toolName === 'string' ? canonicalToolName(toolName) : '';
      const tool = BY_NAME.get(name);
      const schema = SCHEMAS.get(name);
      if (!tool || !schema) {
        await writeGatewayAuditEvent({ tool: UNKNOWN_TOOL, action: 'rejected', reason: 'unsupported tool' });
        return { result: errorResult('Unsupported Corpay One gateway tool.') };
      }
      const parsed = schema.safeParse(input ?? {});
      if (!parsed.success) {
        await writeGatewayAuditEvent({ tool: name, action: 'rejected', reason: 'invalid input' });
        // Links are removed whole before redaction, which could split one and leave its end behind.
        return { result: errorResult(redactText(removeLinks(`Invalid input for ${tool.name}: ${z.prettifyError(parsed.error)}`), redactor)) };
      }
      const values = parsed.data as Record<string, unknown>;
      const denied = policyDenial(name, tool);
      const target = { expenseId: values.expenseId, vendorId: values.vendorId };
      if (denied) {
        await writeGatewayAuditEvent({ tool: name, action: 'policy_denied', target, reason: denied });
        return { result: errorResult(denied) };
      }
      await writeGatewayAuditEvent({ tool: name, action: 'start', target });
      const links = fileLinksFor(tool);
      let data: unknown;
      try {
        data = await tool.run(tool.riskLevel === 'read' ? readOnly(client, tool.name) : client, values, { teamId: credentials.teamId, offered, ...(links ? { fileLinks: links } : {}) });
      } catch (error) {
        await writeGatewayAuditEvent({ tool: name, action: 'error', target, status: 'error', error });
        throw error;
      }
      await writeGatewayAuditEvent({ tool: name, action: 'finish', target, status: 'ok' });
      // Every answer is scrubbed here as well, on top of its type, whatever the tool did: no bank or card number and no signed link leaves.
      // A number or true/false that redaction turned into a marker is left out, so every field keeps its type.
      // The host's file reference and the images are read before that: the scrub would remove the link and the name.
      const file = fileReferenceOf(data);
      const images = imagesOf(data);
      return {
        result: jsonResult(tool.summary, sameKinds(data, redactDeep(redactDeep(scrub(data), redactor), redactor))),
        ...(file ? { file } : {}),
        ...(images ? { images } : {}),
      };
    } catch (error) {
      return { result: errorResult(redactText(removeLinks(error instanceof Error ? error.message : String(error)), redactor), failureMetadata(error)) };
    }
  }
}

/**
 * The redacted answer with every number or true/false that redaction (or the scrub) changed into something else left
 * out, so a typed field is never turned into text. Texts stay, redacted.
 */
export function sameKinds(before: unknown, after: unknown, depth = 0): unknown {
  if (depth > 64) return undefined;
  if (Array.isArray(before) && Array.isArray(after)) {
    return after.map((entry, i) => sameKinds(before[i], entry, depth + 1)).filter(entry => entry !== undefined);
  }
  if (before !== null && after !== null && typeof before === 'object' && typeof after === 'object' && !Array.isArray(before) && !Array.isArray(after)) {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(after as Record<string, unknown>)) {
      const kept = sameKinds((before as Record<string, unknown>)[key], entry, depth + 1);
      if (kept !== undefined) out[key] = kept;
    }
    return out;
  }
  if ((typeof before === 'number' || typeof before === 'boolean') && typeof after !== typeof before) return undefined;
  if (typeof after === 'number' || typeof after === 'boolean') return typeof before === typeof after ? after : undefined;
  return after;
}

/** Why the host's policy refuses a tool, or undefined when it may run. */
function policyDenial(name: string, tool: GatewayTool): string | undefined {
  const policy = currentInstancePolicy()!;
  if (policy.disabledTools.has(name)) return 'This tool is disabled on this instance by the embedding host.';
  if (tool.riskLevel !== 'read' && !policy.enableWrites) return 'Writes are disabled. The embedding host has not enabled writes for this instance.';
  return undefined;
}

/**
 * A view of the client that can only read: a read tool that tries to change something is refused. It delegates to the
 * client itself, so the access and a renewed token are shared with every other call of the instance.
 */
function readOnly(client: CorpayGatewayClient, tool: string): GatewayClientView {
  return {
    get: (path, query) => client.get(path, query),
    send: async () => {
      throw new Error(`Read tool ${tool} attempted a change in Corpay One; refused.`);
    },
    openAttachment: (url, maxBytes) => client.openAttachment(url, maxBytes),
  };
}

/** What a call gives back before its final form: the result, and the host's file link and images set aside. */
interface CallOutcome {
  result: GatewayToolResult;
  file?: FileReference;
  images?: InlineImage[];
}

/**
 * The host's link to a file put back into a scrubbed answer, as `file` in a fixed form: the name (made safe), the type
 * (type/subtype only), the link and its expiry, all built again from the reference, never from Corpay One's text. The
 * text is built again from the data, so both say the same.
 */
function withFile(result: GatewayToolResult, file: FileReference | undefined): GatewayToolResult {
  if (!file || result.isError) return result;
  const data = result.structuredContent;
  if (data === null || typeof data !== 'object' || Array.isArray(data)) return result;
  const first = result.content[0]?.text ?? '';
  const summary = first.includes('\n\n') ? first.slice(0, first.indexOf('\n\n')) : first;
  const size = file.sizeBytes;
  const reference = {
    fileName: safeFileName(file.fileName, FALLBACK_ATTACHMENT_NAME),
    contentType: safeContentType(file.contentType),
    ...(typeof size === 'number' && Number.isSafeInteger(size) && size >= 0 ? { sizeBytes: size } : {}),
    url: String(file.url),
    expiresAt: String(file.expiresAt),
  };
  return jsonResult(summary, { ...data, file: reference });
}

/**
 * The images of an answer that may leave: JPEG or PNG blocks in form, copied, and none whose bytes (or base64) hold a
 * whole secret. The secrets are printable ASCII, so they are looked for in the bytes as Latin-1 text.
 */
function imagesWithoutSecret(images: readonly InlineImage[] | undefined, redactor: Redactor): GatewayImageContent[] {
  if (!Array.isArray(images)) return [];
  const out: GatewayImageContent[] = [];
  for (const block of images) {
    if (!block || block.type !== 'image' || typeof block.data !== 'string') continue;
    if (block.mimeType !== 'image/jpeg' && block.mimeType !== 'image/png') continue;
    if (redactor.matches(block.data) || redactor.matches(Buffer.from(block.data, 'base64').toString('latin1'))) continue;
    out.push({ type: 'image', data: block.data, mimeType: block.mimeType });
  }
  return out;
}

const UNKNOWN_TOOL = 'unknown_tool';

/** One gateway instance, as returned by createCorpayGateway. */
export type CorpayGateway = ReturnType<typeof createCorpayGateway>;

/** The summary, then the same (already redacted) data as compact JSON in the text block. */
function jsonResult(text: string, structuredContent: unknown): GatewayToolResult {
  const data = JSON.parse(JSON.stringify(structuredContent ?? null)) as GatewayJsonValue;
  return { content: [{ type: 'text', text: `${text}\n\n${JSON.stringify(data)}` }], structuredContent: data };
}

/** A result as it leaves: an answer's data scrubbed and redacted, its text built from that; an error's text scrubbed. */
function finalResult(result: GatewayToolResult, redactor: Redactor | undefined): GatewayToolResult {
  if (!result.isError && result.structuredContent !== undefined) {
    const first = result.content[0]?.text ?? '';
    const summary = first.includes('\n\n') ? first.slice(0, first.indexOf('\n\n')) : first;
    const data = result.structuredContent;
    return jsonResult(summary, sameKinds(data, redactDeep(scrub(data), redactor)));
  }
  return withFailureInForm(redactDeep(scrub(result), redactor) as GatewayToolResult);
}

function errorResult(text: string, failure?: GatewayFailure): GatewayToolResult {
  return { isError: true, content: [{ type: 'text', text }], ...(failure ? { failure } : {}) };
}

/** The failure metadata as it must be after redaction: on an error result only, in form. Anything else is dropped. */
function withFailureInForm(result: GatewayToolResult): GatewayToolResult {
  const { failure, ...rest } = result;
  if (!result.isError || failure === undefined || failure === null || typeof failure !== 'object') return rest;
  const status = failure.httpStatus;
  if (typeof status !== 'number' || !Number.isInteger(status) || status < 100 || status > 599) return rest;
  const requestId = vendorRequestId(failure.requestId);
  return { ...rest, failure: requestId === undefined ? { httpStatus: status } : { httpStatus: status, requestId } };
}
