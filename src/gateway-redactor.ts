/**
 * The secrets of one embedded gateway instance (src/gateway.ts), and the
 * redactor that masks them. The MCP server keeps its own registry in
 * src/errors.ts; a gateway instance never adds to it.
 *
 * What goes back to the caller (a result, its data, an error text) is matched
 * against whole secrets only: the system's data is passed on as it came, and
 * a text that only shares some characters with a secret is ordinary data.
 * Pieces of FRAGMENT_LENGTH characters are redacted only in what never goes
 * back to the caller: audit records and construction errors
 * (SecretRedactor.forRecords).
 */

/** Configured secrets shorter than this are not redacted by value (too likely to hit normal text). */
export const MIN_SECRET_LENGTH = 8;
/**
 * In audit records and construction errors (SecretRedactor.forRecords), any piece of a secret this long or longer is
 * redacted. Never in what goes back to the caller.
 */
export const FRAGMENT_LENGTH = 6;
/**
 * What a redacted value is replaced by. Its brackets are not ASCII, so it cannot be a piece of a key issued as
 * ASCII.
 */
export const REDACTION_MARKER = '‹redacted›';

/** What redaction and the sink check need of a redactor: a SecretRedactor, or its `forRecords` view. */
export interface Redactor {
  redact(value: string): string;
  matches(text: string): boolean;
}

/**
 * The secrets of one client, and so of one gateway instance: the exact
 * values (raw, URL-encoded and JSON-escaped). Each gateway instance owns its
 * redactor, so a host that runs several tenants in one process never mixes
 * their credentials, and a tenant's token is released with its instance.
 *
 * `redact` and `matches` look for whole secrets only, and are what every
 * result and error text passes through. `forRecords` also redacts every piece
 * of FRAGMENT_LENGTH characters of a secret; it is only for what never goes
 * back to the caller (audit records, construction errors, an issued token
 * checked against our own fixed texts).
 */
export class SecretRedactor implements Redactor {
  private readonly secrets = new Set<string>();
  /** The secrets, longest first, so that a secret that contains another is replaced whole. */
  private ordered: string[] = [];
  private readonly fragments = new Set<string>();

  /**
   * For audit records, construction errors and our own fixed texts only: whole secrets and every piece of
   * FRAGMENT_LENGTH characters of one. Never for anything that goes back to the caller.
   */
  readonly forRecords: Redactor = {
    redact: value => this.redactFragments(this.redact(value)),
    matches: text => this.matches(text) || this.matchesFragment(text),
  };

  /** Redact this value. Values shorter than MIN_SECRET_LENGTH are ignored. */
  addSecret(value: string | undefined): this {
    return this.add(value, true);
  }

  /**
   * Redact a value derived from a secret and something that is not secret (base64 of `id:secret`, say). Its
   * beginning is known to others, so it is only ever matched whole: no piece of it is redacted, in records either.
   */
  addDerived(value: string | undefined): this {
    return this.add(value, false);
  }

  private add(value: string | undefined, pieces: boolean): this {
    if (!value || value.length < MIN_SECRET_LENGTH) {
      return this;
    }
    let encoded = value;
    try {
      encoded = encodeURIComponent(value);
    } catch {
      // A lone surrogate has no URL-encoded form; the other forms are still added.
    }
    for (const form of new Set([value, encoded, JSON.stringify(value).slice(1, -1)])) {
      this.secrets.add(form);
      if (!pieces) continue;
      for (let i = 0; i + FRAGMENT_LENGTH <= form.length; i += 1) {
        this.fragments.add(form.slice(i, i + FRAGMENT_LENGTH));
      }
    }
    this.ordered = [...this.secrets].sort((a, b) => b.length - a.length);
    return this;
  }

  /** Whether the text contains one of the secrets whole, in any of its forms. */
  matches(text: string): boolean {
    for (const secret of this.ordered) {
      if (text.includes(secret)) return true;
    }
    return false;
  }

  /** Every whole secret, in any of its forms, replaced with ‹redacted›. */
  redact(value: string): string {
    let result = value;
    for (const secret of this.ordered) {
      result = result.split(secret).join(REDACTION_MARKER);
    }
    return result;
  }

  private matchesFragment(text: string): boolean {
    if (this.fragments.size === 0) return false;
    for (let i = 0; i + FRAGMENT_LENGTH <= text.length; i += 1) {
      if (this.fragments.has(text.slice(i, i + FRAGMENT_LENGTH))) return true;
    }
    return false;
  }

  /** Every run of text covered by a FRAGMENT_LENGTH-character piece of a secret becomes one ‹redacted›. */
  private redactFragments(text: string): string {
    if (this.fragments.size === 0 || text.length < FRAGMENT_LENGTH) {
      return text;
    }
    let covered: Uint8Array | undefined;
    for (let i = 0; i + FRAGMENT_LENGTH <= text.length; i += 1) {
      if (this.fragments.has(text.slice(i, i + FRAGMENT_LENGTH))) {
        covered ??= new Uint8Array(text.length);
        covered.fill(1, i, i + FRAGMENT_LENGTH);
      }
    }
    if (!covered) {
      return text;
    }
    let out = '';
    let i = 0;
    while (i < text.length) {
      if (covered[i]) {
        out += REDACTION_MARKER;
        while (i < text.length && covered[i]) i += 1;
      } else {
        out += text[i];
        i += 1;
      }
    }
    return out;
  }
}
