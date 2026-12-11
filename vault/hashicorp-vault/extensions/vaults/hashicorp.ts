/**
 * HashiCorp Vault secrets provider for swamp.
 *
 * Connects to a HashiCorp Vault server via the HTTP API and exposes
 * KV v1 and KV v2 secrets engines through the standard swamp vault
 * interface. Supports custom mount paths, Vault Enterprise namespaces, and
 * three ways to authenticate: a static token (the default), and a login with
 * a Kubernetes service-account JWT through the `kubernetes` or `jwt` auth
 * method.
 *
 * @module
 */
// SPDX-License-Identifier: Apache-2.0

import { z } from "npm:zod@4.6.7";
import {
  Attr,
  recordCount,
  redactSecret,
  type VaultSpanAttributes,
  withVaultSpan,
} from "./_lib/tracing.ts";
import { readBoundedTextFileSync } from "./_lib/files.ts";
import {
  clusterDns,
  DEFAULT_SA_TOKEN_PATH,
  isClusterLocalHost,
  isDefaultTokenPath,
} from "./_lib/cluster_dns.ts";

/** Shape returned by {@link vault.createProvider}. */
interface VaultProviderInstance {
  get(key: string): Promise<string>;
  put(key: string, value: string): Promise<void>;
  list(): Promise<string[]>;
  getName(): string;
}

/** Characters a mount path segment may contain. */
const MOUNT_SEGMENT = /^[A-Za-z0-9_.-]+$/;

/**
 * Validates an auth mount path. The mount goes into `/v1/auth/<mount>/login`
 * unencoded, so anything the URL parser treats as structure would send the
 * service-account JWT to another Vault API path: a `..` segment, but also
 * `%2e%2e` (decoded to `..`), `\` (read as `/` in an http URL), and `?` or `#`
 * (which end the path). Segments are therefore allow-listed rather than
 * screened.
 */
const SafeMountSchema = z.string().min(1).superRefine((mount, ctx) => {
  for (const segment of mount.split("/")) {
    if (
      !MOUNT_SEGMENT.test(segment) || segment === "." || segment === ".."
    ) {
      ctx.addIssue({
        code: "custom",
        message: "auth.mount must be relative, with segments of letters, " +
          `digits, "_", "-" and "." other than "." and "..", got "${mount}"`,
      });
      return;
    }
  }
});

const LoginAuthFields = {
  role: z.string().min(1).describe(
    "Vault role to log in as. Bind it to the pod's service account name and " +
      "namespace on the Vault side.",
  ),
  mount: SafeMountSchema.optional().describe(
    'Auth method mount path. Defaults to "kubernetes" for method kubernetes ' +
      'and auto, and to "jwt" for method jwt.',
  ),
  // A file path, not a secret: the JWT it names is read at login and never
  // stored in the config.
  // swamp-quality-ignore credentials-sensitive-field
  tokenPath: z.string().min(1).default(DEFAULT_SA_TOKEN_PATH).describe(
    "File holding the service-account JWT. Re-read on every login, because " +
      "the kubelet rotates it. Point it at a projected token with audience " +
      '"vault" rather than the default token.',
  ),
  namespace: z.string().optional().describe(
    "Vault Enterprise namespace of the auth mount. Defaults to the config's " +
      'top-level `namespace` field; set "" to log in at the root namespace.',
  ),
  loginTimeoutSeconds: z.number().positive().max(300).default(30).describe(
    "How long a login may take before it is abandoned and reported as failed.",
  ),
};

// Strict: a misspelled `tokenPath` would otherwise be dropped silently and the
// login would send the default token, whose audience is the Kubernetes API.
const AuthSchema = z.discriminatedUnion("method", [
  // The login fields are accepted and ignored under "token", so switching a
  // config between methods only means changing `method`.
  z.strictObject({
    method: z.literal("token"),
    role: LoginAuthFields.role.optional(),
    mount: LoginAuthFields.mount,
    // A file path, not a secret (see LoginAuthFields).
    // swamp-quality-ignore credentials-sensitive-field
    tokenPath: z.string().min(1).optional(),
    namespace: LoginAuthFields.namespace,
    loginTimeoutSeconds: z.number().positive().max(300).optional(),
  }),
  z.strictObject({ method: z.literal("kubernetes"), ...LoginAuthFields }),
  z.strictObject({ method: z.literal("jwt"), ...LoginAuthFields }),
  z.strictObject({ method: z.literal("auto"), ...LoginAuthFields }),
]);

const ConfigSchema = z.object({
  address: z.string().url().refine(isHttpUrl, {
    message: "address must be an http:// or https:// URL",
  }).optional().describe(
    "Vault server address (e.g., https://vault.example.com:8200). Falls back " +
      "to the VAULT_ADDR environment variable when unset.",
  ),
  // Not marked sensitive: swamp stores vault configs as plaintext by design
  // (they "never hold credentials"), so the marking would protect nothing
  // and only suggest that it does. The field is deprecated instead.
  // swamp-quality-ignore credentials-sensitive-field
  token: z.string().optional().describe(
    "Deprecated: do not use. A literal Vault token, saved in plaintext in the " +
      "vault config file, which swamp keeps as plain text by design. Leave it " +
      "unset and run `vault login`, which stores the token in ~/.vault-token " +
      "where the provider reads it, or set tokenFile.",
  ),
  // A file path, not a secret: the token it names is read per request and
  // never stored in the config.
  // swamp-quality-ignore credentials-sensitive-field
  tokenFile: z.string().min(1).optional().describe(
    "Path to a file holding a Vault token, such as a Vault Agent sink. Read " +
      "on every request, so a token the agent rotates is picked up.",
  ),
  mount: z.string().default("secret").describe("Secrets engine mount path"),
  kvVersion: z.enum(["1", "2"]).default("2").describe(
    "KV secrets engine version",
  ),
  namespace: z.string().optional().describe(
    "Vault namespace (Enterprise only)",
  ),
  auth: AuthSchema.optional().describe(
    'How to authenticate. Omit it, or use method "token", for the token ' +
      'chain. "kubernetes" and "jwt" log in with a service-account JWT. ' +
      '"auto" logs in through kubernetes when running in a pod and uses the ' +
      "token chain otherwise.",
  ),
  caCertPath: z.string().min(1).optional().describe(
    "PEM file of the CA that signed the Vault server certificate, for a Vault " +
      "behind a private CA. Used for every request, including login.",
  ),
}).loose().superRefine((parsed, ctx) => {
  // Runs even when another field failed (see `when` below), so a conflict is
  // reported alongside, say, a missing role. The input may then be malformed.
  if (typeof parsed !== "object" || parsed === null) return;
  const config = parsed as Record<string, unknown> & {
    auth?: { method?: unknown };
  };
  // A token next to a login method would either silently win or silently
  // lose. Neither is what the person who wrote both meant. Reported under the
  // field that was set.
  const auth = typeof config.auth === "object" && config.auth !== null
    ? config.auth
    : undefined;
  const method = auth?.method;
  const login = method === "kubernetes" || method === "jwt" ||
    method === "auto";
  for (const field of ["token", "tokenFile"] as const) {
    if (login && config[field] !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: [field],
        message: `${field} cannot be combined with auth.method "${method}"; ` +
          "remove one of them",
      });
    }
  }
  if (config.token !== undefined && config.tokenFile !== undefined) {
    ctx.addIssue({
      code: "custom",
      path: ["tokenFile"],
      message: "token and tokenFile cannot both be set; remove token",
    });
  }
  // Unknown keys are allowed, as before, except a near miss of a known one:
  // a dropped `token_file` would silently fall back to another token.
  for (const key of Object.keys(config)) {
    if (KNOWN_CONFIG_KEYS.has(key)) continue;
    const suggestion = suggestConfigKey(key);
    if (suggestion !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: [key],
        message: `unknown field "${key}"; did you mean ${suggestion}?`,
      });
    }
  }
}, { when: () => true });

/** Lowercase, without `_` and `-`: `token_file` and `TokenFile` both match. */
function normalizeKey(key: string): string {
  return key.toLowerCase().replace(/[_-]/g, "");
}

const KNOWN_CONFIG_KEYS = new Set([
  "address",
  "token",
  "tokenFile",
  "mount",
  "kvVersion",
  "namespace",
  "auth",
  "caCertPath",
]);

/** Fields that belong inside `auth`, often written at the top level by mistake. */
const AUTH_ONLY_KEYS = [
  "method",
  "role",
  "tokenPath",
  "loginTimeoutSeconds",
];

/** Edit distance, for spotting a transposed or dropped letter. */
function editDistance(a: string, b: string): number {
  const row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let diagonal = row[0];
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const above = row[j];
      row[j] = Math.min(
        row[j] + 1,
        row[j - 1] + 1,
        diagonal + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
      diagonal = above;
    }
  }
  return row[b.length];
}

/**
 * What an unknown config key probably meant, quoted for the message, or
 * undefined for a key that looks deliberate. Matches ignore case, `_` and
 * `-`, then allow two edits on names of five or more letters.
 */
function suggestConfigKey(key: string): string | undefined {
  const normalized = normalizeKey(key);
  for (const authKey of AUTH_ONLY_KEYS) {
    if (normalizeKey(authKey) === normalized) {
      const hint = authKey === "tokenPath" ? ' or "tokenFile"' : "";
      return `"auth.${authKey}"${hint}`;
    }
  }
  for (const known of KNOWN_CONFIG_KEYS) {
    const target = normalizeKey(known);
    if (
      target === normalized ||
      (target.length >= 5 && editDistance(target, normalized) <= 2)
    ) {
      return `"${known}"`;
    }
  }
  return undefined;
}

type ParsedConfig = z.infer<typeof ConfigSchema>;
type LoginAuth = Exclude<
  NonNullable<ParsedConfig["auth"]>,
  { method: "token" }
>;

/**
 * Resolve the Vault token using the standard credential chain:
 * 1. Explicit config token (deprecated; highest priority)
 * 2. VAULT_TOKEN environment variable
 * 3. ~/.vault-token file (written by `vault login`)
 *
 * A config `tokenFile` replaces this chain; see {@link fileAuthenticator}.
 * Throws with an actionable error if no token is found.
 */
function resolveToken(configToken: string | undefined): string {
  // Trimmed like every other source: fetch strips the ends of a header value,
  // so a YAML block scalar's trailing newline always worked.
  if (configToken?.trim()) {
    return headerSafeToken(configToken.trim(), "the config token");
  }

  const envToken = Deno.env.get("VAULT_TOKEN");
  if (envToken) return headerSafeToken(envToken.trim(), "VAULT_TOKEN");

  let fileToken = "";
  try {
    const home = Deno.env.get("HOME") ?? Deno.env.get("USERPROFILE") ?? "";
    if (home) {
      fileToken = readBoundedTextFileSync(
        `${home}/.vault-token`,
        MAX_TOKEN_FILE_BYTES,
      ).trim();
    }
  } catch {
    // File doesn't exist or isn't readable — fall through
  }
  if (fileToken) return headerSafeToken(fileToken, "~/.vault-token");

  throw new Error(
    "No Vault token found. Run 'vault login' to store a token in " +
      "~/.vault-token, where this provider reads it, or set tokenFile in " +
      "the vault config. The VAULT_TOKEN environment variable is also read, " +
      "but it is not recommended.",
  );
}

/**
 * Returns `token` if it can be sent as a header value, and throws otherwise.
 *
 * Only printable ASCII without spaces is a Vault token. Anything else would be
 * rejected by fetch, and Deno's error for a header value with a newline quotes
 * the whole value, which would put the token in a thrown message. The message
 * here names where the token came from, never the token.
 */
function headerSafeToken(token: string, source: string): string {
  if (/^[\x21-\x7e]+$/.test(token)) return token;
  throw new Error(
    `${source} holds a token with whitespace or control characters ` +
      "inside it, so it is not sent. Check that the file or variable holds " +
      "exactly one token.",
  );
}

/**
 * Rejects keys that would escape the configured mount.
 *
 * The key is interpolated into the request path, so a `..` segment reaches a
 * different mount or a different Vault API entirely — `secret/data/../../sys`
 * is not the secret the caller thinks they asked for.
 */
function assertSafeKey(key: string): void {
  if (key.length === 0) {
    throw new Error("Vault key must not be empty");
  }
  if (key.startsWith("/")) {
    throw new Error(`Vault key must be relative, got "${key}"`);
  }
  if (key.includes("\0")) {
    throw new Error("Vault key must not contain a null byte");
  }
  for (const segment of key.split("/")) {
    if (segment === "." || segment === "..") {
      throw new Error(
        `Vault key must not contain "." or ".." path segments, got "${key}"`,
      );
    }
    if (segment === "") {
      throw new Error(
        `Vault key must not contain an empty path segment, got "${key}"`,
      );
    }
  }
}

/** Percent-encodes each path segment while leaving the separators intact. */
function encodeKeyPath(key: string): string {
  return key.split("/").map(encodeURIComponent).join("/");
}

/** Most redirects a request follows, e.g. a standby sending it to the active node. */
const MAX_REDIRECTS = 3;

/**
 * Redirects that are followed: 307 and 308, which keep the method and body by
 * definition and are what Vault sends. 301, 302 and 303 would turn a write
 * into a GET under fetch's rules; they are reported as errors instead.
 */
const REDIRECT_STATUSES = new Set([307, 308]);

/** Redirects reported with their target instead of followed. */
const UNFOLLOWED_REDIRECTS = new Set([301, 302, 303]);

/**
 * Wraps `fetch` so a network-level failure (DNS, connection refused, TLS,
 * timeout) is reported with which Vault operation and key were involved,
 * instead of a bare, context-free fetch error. HTTP-level errors (non-2xx
 * responses) are handled separately by `handleResponse`.
 *
 * Redirects are followed here rather than by `fetch`, which would resend the
 * body and the `X-Vault-Token` header anywhere, over plain HTTP included. A
 * Vault standby answers 307 with the active node's address, so 307 and 308
 * are followed, up to {@link MAX_REDIRECTS}, with the same method, headers and
 * body, to any host. A redirect from https to http is refused. `checkRedirect` lets a
 * caller refuse or warn about a hop before anything is sent to it.
 */
async function vaultFetch(
  url: string,
  init: VaultRequestInit,
  operation: string,
  key?: string,
  checkRedirect?: (from: URL, to: URL) => void,
): Promise<Response> {
  const context = key ? ` (key: ${key})` : "";
  let current = new URL(url);
  for (let hop = 0;; hop++) {
    let response: Response;
    try {
      response = await fetch(current, { ...init, redirect: "manual" });
    } catch (cause) {
      // A rejected header value is quoted in Deno's message, and a header
      // here can be a credential: say what happened, keep neither the text
      // nor the error. Tokens are checked earlier; this is the backstop.
      if (cause instanceof TypeError && /header/i.test(cause.message)) {
        throw new Error(
          `Vault ${operation} request failed${context}: a request header ` +
            "was rejected before sending",
        );
      }
      const reason = cause instanceof Error ? cause.message : String(cause);
      throw new Error(
        `Vault ${operation} request failed${context}: could not reach ` +
          `${current.origin}${current.pathname}: ${reason}`,
        { cause },
      );
    }
    const location = response.headers.get("location");
    if (location !== null && UNFOLLOWED_REDIRECTS.has(response.status)) {
      // Usually an ingress moving http to https. Name only the origin: a
      // Location's query string is the server's, not ours to print.
      await response.body?.cancel();
      let target = "another location";
      let hint = "";
      try {
        const next = new URL(location, current);
        if (next.origin !== "null") target = next.origin;
        // Only for the same host: a plain-http response is unauthenticated,
        // so a cross-host target could be injected and is not endorsed.
        if (
          current.protocol === "http:" && next.protocol === "https:" &&
          next.hostname === current.hostname
        ) {
          // The hostname matches, so naming it with the target's port is
          // safe, and the port is often what changes (8200 to 443).
          hint = " The server is moving you to https: change address (or " +
            `VAULT_ADDR) to https://${next.host}, keeping its path.`;
        }
      } catch {
        // Keep the generic wording.
      }
      throw new Error(
        `Vault ${operation} request failed${context}: ${response.status} ` +
          `redirect to ${target} not followed (only 307 and 308 are).${hint}`,
      );
    }
    if (!REDIRECT_STATUSES.has(response.status) || location === null) {
      return response;
    }
    await response.body?.cancel();
    if (hop >= MAX_REDIRECTS) {
      throw new Error(
        `Vault ${operation} request failed${context}: more than ` +
          `${MAX_REDIRECTS} redirects`,
      );
    }
    let next: URL;
    try {
      next = new URL(location, current);
    } catch {
      throw new Error(
        `Vault ${operation} request failed${context}: redirect to an ` +
          "invalid location",
      );
    }
    if (next.protocol !== "https:" && next.protocol !== "http:") {
      throw new Error(
        `Vault ${operation} request failed${context}: redirect to a ` +
          `${next.protocol} URL`,
      );
    }
    if (current.protocol === "https:" && next.protocol === "http:") {
      throw new Error(
        `Vault ${operation} request refused${context}: ${current.origin} ` +
          `redirected to plain http at ${next.origin}; the request carries ` +
          "credentials, so it is not sent there",
      );
    }
    checkRedirect?.(current, next);
    current = next;
  }
}

/** True for an http:// or https:// URL. `vault.internal:8200` parses as a URL too. */
function isHttpUrl(value: string): boolean {
  try {
    const { protocol } = new URL(value);
    return protocol === "http:" || protocol === "https:";
  } catch {
    return false;
  }
}

/** Resolves the server address from config, falling back to VAULT_ADDR. */
function resolveAddress(configAddress: string | undefined): string {
  const address = configAddress ?? Deno.env.get("VAULT_ADDR");
  if (!address) {
    throw new Error(
      "No Vault address found. Set 'address' in the vault config, or set " +
        "the VAULT_ADDR environment variable.",
    );
  }
  if (
    configAddress === undefined &&
    (!z.string().url().safeParse(address).success || !isHttpUrl(address))
  ) {
    throw new Error(
      `VAULT_ADDR is not a valid http:// or https:// URL: "${address}"`,
    );
  }
  return address.replace(/\/$/, "");
}

/** `fetch` options, plus Deno's per-request client for a private CA. */
type VaultRequestInit = RequestInit & { client?: Deno.HttpClient };

/**
 * HTTP clients by CA bundle contents. swamp creates providers repeatedly, and
 * each client holds a connection pool, so one is built per distinct bundle.
 */
const caClients = new Map<string, Deno.HttpClient>();

/** Largest CA bundle the provider will read. */
const MAX_CA_BYTES = 1024 * 1024;

/**
 * Returns the HTTP client that trusts `caCertPath`.
 *
 * `Deno.createHttpClient` was confirmed to work from a swamp-bundled extension
 * (swamp 20261210.144127.0): a login and reads over HTTPS to a server whose
 * certificate came from a private CA succeeded with this client.
 */
function createCaClient(
  caCertPath: string,
): { client: Deno.HttpClient; pem: string } {
  let pem: string;
  try {
    pem = readBoundedTextFileSync(caCertPath, MAX_CA_BYTES);
  } catch (cause) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    throw new Error(`Cannot read caCertPath "${caCertPath}": ${reason}`, {
      cause,
    });
  }
  if (!pem.includes("-----BEGIN CERTIFICATE-----")) {
    throw new Error(
      `caCertPath "${caCertPath}" holds no PEM certificate ` +
        "(no -----BEGIN CERTIFICATE----- line)",
    );
  }
  let client = caClients.get(pem);
  if (!client) {
    client = Deno.createHttpClient({ caCerts: [pem] });
    caClients.set(pem, client);
  }
  return { client, pem };
}

/**
 * Supplies the token each request sends.
 *
 * A static token never changes. A login token is fetched lazily, because the
 * vault contract makes `createProvider` synchronous and a login is an HTTP
 * call, and it is replaced when it nears expiry or Vault rejects it.
 */
interface Authenticator {
  getToken(): Promise<string>;
  /** Drop the cached token so the next getToken() logs in again. No-op for static tokens. */
  invalidate(token: string): void;
  readonly refreshable: boolean;
}

function staticAuthenticator(token: string): Authenticator {
  return {
    getToken: () => Promise.resolve(token),
    invalidate: () => {},
    refreshable: false,
  };
}

/** Largest token file the provider will read. */
const MAX_TOKEN_FILE_BYTES = 64 * 1024;

/** Reads a token file: a regular file, at most 64 KiB, not empty. */
function readTokenFile(path: string): string {
  const fail = (reason: string, cause?: unknown) =>
    new Error(`Cannot read tokenFile "${path}": ${reason}`, { cause });
  let token: string;
  try {
    token = readBoundedTextFileSync(path, MAX_TOKEN_FILE_BYTES).trim();
  } catch (cause) {
    throw fail(cause instanceof Error ? cause.message : String(cause), cause);
  }
  if (!token) throw fail("the file is empty");
  return headerSafeToken(token, `tokenFile "${path}"`);
}

/**
 * A token read from `tokenFile` on every request, so a Vault Agent sink that
 * rotates its token is followed. The file is checked when the provider is
 * created, so a missing one fails as early as a missing token would. A 403
 * reads the file again and retries once, which covers a rotation between the
 * read and the request.
 */
function fileAuthenticator(path: string): Authenticator {
  readTokenFile(path);
  return {
    getToken: () => Promise.resolve(readTokenFile(path)),
    invalidate: () => {},
    refreshable: true,
  };
}

/** Vault names already warned about a config token, so each warns once. */
const deprecatedTokenWarned = new Set<string>();

/** Warns, once per vault, that the config `token` field is deprecated. */
function warnOnDeprecatedToken(name: string): void {
  if (deprecatedTokenWarned.has(name)) return;
  deprecatedTokenWarned.add(name);
  console.warn(
    `@webframp/hashicorp-vault: vault "${name}" sets the config token ` +
      "field, which is deprecated and will be removed. swamp stores vault " +
      "configs in plain text, so the token sits there in cleartext. Remove " +
      "it and run `vault login`, set tokenFile, or use Kubernetes auth.",
  );
}

/** The token-chain authenticator: tokenFile if set, otherwise resolveToken. */
function tokenChainAuthenticator(
  name: string,
  parsed: ParsedConfig,
): Authenticator {
  if (parsed.tokenFile !== undefined) {
    return fileAuthenticator(parsed.tokenFile);
  }
  if (parsed.token !== undefined) warnOnDeprecatedToken(name);
  return staticAuthenticator(resolveToken(parsed.token));
}

interface CachedLogin {
  token?: string;
  /** Epoch ms after which the token is replaced before use. */
  refreshAt: number;
  /** Epoch ms at which Vault stops accepting the token. */
  expiresAt: number;
  inflight?: Promise<string>;
}

/**
 * Login tokens, keyed by the identity that obtained them.
 *
 * Module scope rather than provider scope: swamp constructs a provider more
 * than once per process. Measured on swamp 20261210.144127.0, a single
 * `swamp model method run` resolving two `vault.get` expressions on each of
 * two vaults called `createProvider` twice per vault, so a cache on the
 * provider would log in twice. Two vault entries that log in as the same
 * identity can share a token safely, so the vault name is not part of
 * the key. Nothing here outlives the process.
 */
const loginCache = new Map<string, CachedLogin>();

/** Longest a token is replaced ahead of its expiry. */
const MAX_REFRESH_MARGIN_MS = 60_000;

/** How long a still-valid token is reused after a refresh fails, before retrying. */
const REFRESH_RETRY_MS = 5_000;

/** Largest service-account token file the provider will read. */
const MAX_JWT_BYTES = 64 * 1024;

/**
 * When to replace a token Vault issued for `leaseSeconds`.
 *
 * The margin is the smaller of a minute and a fifth of the lease, so a short
 * lease is still used for most of its life instead of prompting a login on
 * every call. A lease of zero never expires.
 */
function refreshAt(issuedAt: number, leaseSeconds: number): number {
  if (leaseSeconds === 0) return Number.POSITIVE_INFINITY;
  const leaseMs = leaseSeconds * 1000;
  return issuedAt + leaseMs - Math.min(MAX_REFRESH_MARGIN_MS, 0.2 * leaseMs);
}

/** When a token Vault issued for `leaseSeconds` stops working. */
function expiresAt(issuedAt: number, leaseSeconds: number): number {
  if (leaseSeconds === 0) return Number.POSITIVE_INFINITY;
  return issuedAt + leaseSeconds * 1000;
}

interface LoginOptions {
  /** The method the login runs as, after `auto` has been decided. */
  method: "kubernetes" | "jwt";
  /** True when `auto` chose this login, for the error hint. */
  chosenByAuto: boolean;
  role: string;
  mount: string;
  tokenPath: string;
  namespace?: string;
  baseUrl: string;
  client?: Deno.HttpClient;
  /** CA bundle behind `client`, part of the cache key. */
  caPem?: string;
  timeoutMs: number;
}

/**
 * Reads the service-account JWT. Only a regular file is read, and only up to
 * {@link MAX_JWT_BYTES}: a FIFO would block and a device such as /dev/zero
 * would never end.
 */
function readJwt(opts: LoginOptions): string {
  const unreadable = (reason: string, cause?: unknown) =>
    new Error(
      `Vault ${opts.method} login: cannot read the service account token at ` +
        `${opts.tokenPath}: ${reason}. Check that the pod mounts it ` +
        "(automountServiceAccountToken, or the projected volume behind " +
        "auth.tokenPath).",
      { cause },
    );
  let jwt: string;
  try {
    jwt = readBoundedTextFileSync(opts.tokenPath, MAX_JWT_BYTES).trim();
  } catch (cause) {
    throw unreadable(
      cause instanceof Error ? cause.message : String(cause),
      cause,
    );
  }
  if (!jwt) {
    throw new Error(
      `Vault ${opts.method} login: the service account token at ` +
        `${opts.tokenPath} is empty`,
    );
  }
  return jwt;
}

/**
 * Exchanges the service-account JWT for a Vault token.
 *
 * The JWT is read from disk on every call: since Kubernetes 1.21 it is a bound
 * token the kubelet rotates, and a cached copy eventually expires.
 */
async function login(
  opts: LoginOptions,
): Promise<{ token: string; leaseSeconds: number }> {
  const jwt = readJwt(opts);

  const context = `role: ${opts.role}, mount: ${opts.mount}`;
  const hint = opts.chosenByAuto
    ? " auth.method auto chose a Kubernetes login because this process runs " +
      "in a pod. If you meant to use a token from `vault login`, set " +
      "auth.method to token."
    : "";
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  // Auth mounts are namespaced like secrets engines. HashiCorp's namespace
  // tutorial logs in with this header (POST /v1/auth/userpass/login/<user>
  // with X-Vault-Namespace), and the API docs define the header as prefixing
  // the request path for every endpoint.
  if (opts.namespace) headers["X-Vault-Namespace"] = opts.namespace;

  // A login that never answers would hold the single-flight slot forever and
  // block every later request for this identity. The deadline turns it into
  // an ordinary failure, which is never cached. It covers the body too.
  let response: Response;
  let body: string;
  try {
    response = await vaultFetch(
      `${opts.baseUrl}/v1/auth/${opts.mount}/login`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({ role: opts.role, jwt }),
        client: opts.client,
        signal: AbortSignal.timeout(opts.timeoutMs),
      },
      "login",
      undefined,
      (from, to) => {
        // The JWT is a cluster credential: never send it in cleartext to a
        // host the configured address did not name. What is left, an https
        // hop or one to the same origin, was already covered by the
        // plain-http warning for the configured address.
        if (to.protocol === "http:" && to.origin !== from.origin) {
          throw new Error(
            `Vault login request refused: ${from.origin} redirected to ` +
              `${to.origin} over plain http`,
          );
        }
      },
    );
    body = await response.text();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(
      redactSecret(
        `Vault ${opts.method} login (${context}) did not complete: ${message}`,
        [jwt],
      ),
      { cause: err },
    );
  }

  if (!response.ok) {
    let detail = `${response.status} ${response.statusText}`;
    try {
      const parsed = JSON.parse(body);
      if (parsed.errors?.length) detail = parsed.errors.join(", ");
    } catch {
      // Use the status line
    }
    // The JWT is a Kubernetes credential. A server that quotes it back in an
    // error would otherwise put it in a message the host publishes.
    throw new Error(
      redactSecret(
        `Vault ${opts.method} login failed (${context}): ${detail}.${hint}`,
        [jwt],
      ),
    );
  }

  let auth: { client_token?: unknown; lease_duration?: unknown } | undefined;
  try {
    auth = JSON.parse(body)?.auth;
  } catch {
    auth = undefined;
  }
  // Printable ASCII only. A token with a control character would be rejected
  // as a header value, and Deno's error for that quotes the value.
  if (
    typeof auth?.client_token !== "string" ||
    !/^[\x21-\x7e]+$/.test(auth.client_token)
  ) {
    throw new Error(
      `Vault ${opts.method} login returned no auth.client_token (${context})`,
    );
  }
  // Only a numeric 0 means "never expires". Anything else that is not a
  // non-negative number would otherwise be read as 0 too.
  const lease = auth.lease_duration;
  if (typeof lease !== "number" || !Number.isFinite(lease) || lease < 0) {
    throw new Error(
      `Vault ${opts.method} login returned an invalid auth.lease_duration ` +
        `(${context})`,
    );
  }
  return { token: auth.client_token, leaseSeconds: lease };
}

/**
 * An authenticator that logs in on first use and shares the result.
 *
 * Concurrent callers await one in-flight login. A failed login is never
 * cached, so a transient error does not poison a long-lived provider.
 */
function loginAuthenticator(
  opts: LoginOptions,
  spanAttrs: VaultSpanAttributes,
): Authenticator {
  // JSON, not a delimiter join: a "|" in a namespace or role must not let two
  // identities share a key. Everything that shapes the login request is in
  // it, so an entry with a different CA or timeout never joins another
  // entry's login and inherits its failure.
  const cacheKey = JSON.stringify([
    opts.baseUrl,
    opts.namespace ?? "",
    opts.mount,
    opts.role,
    opts.tokenPath,
    opts.method,
    // The bundle, not its path: the same path may hold a different CA by the
    // time another provider is created, and the HTTP client is keyed the same way.
    opts.caPem ?? "",
    opts.timeoutMs,
    opts.chosenByAuto,
  ]);

  const getToken = (): Promise<string> => {
    const cached = loginCache.get(cacheKey);
    if (cached?.token !== undefined && Date.now() < cached.refreshAt) {
      return Promise.resolve(cached.token);
    }

    // Past the refresh point but before expiry the old token still works.
    // Callers keep using it while the refresh runs, rather than waiting up to
    // the login timeout for a replacement they do not yet need.
    const previous = cached?.token !== undefined &&
        Date.now() < cached.expiresAt
      ? { token: cached.token, expiresAt: cached.expiresAt }
      : undefined;

    if (cached?.inflight) {
      return previous ? Promise.resolve(previous.token) : cached.inflight;
    }

    const inflight: Promise<string> = withVaultSpan(
      "Vault login",
      spanAttrs,
      () => login(opts),
    ).then(
      ({ token, leaseSeconds }) => {
        const now = Date.now();
        loginCache.set(cacheKey, {
          token,
          refreshAt: refreshAt(now, leaseSeconds),
          expiresAt: expiresAt(now, leaseSeconds),
        });
        return token;
      },
      (err) => {
        const current = loginCache.get(cacheKey);
        if (current?.inflight !== inflight) throw err;
        // `invalidate` clears `token` when Vault rejected it, so a token
        // still here was never refused and has not yet expired.
        if (
          previous && current.token === previous.token &&
          Date.now() < previous.expiresAt
        ) {
          loginCache.set(cacheKey, {
            token: previous.token,
            refreshAt: Math.min(
              Date.now() + REFRESH_RETRY_MS,
              previous.expiresAt,
            ),
            expiresAt: previous.expiresAt,
          });
          return previous.token;
        }
        loginCache.delete(cacheKey);
        throw err;
      },
    );
    loginCache.set(cacheKey, {
      token: previous?.token,
      refreshAt: 0,
      expiresAt: previous?.expiresAt ?? 0,
      inflight,
    });
    if (previous) {
      // Nobody awaits a background refresh. Its failure is already handled
      // above; this only stops it surfacing as an unhandled rejection.
      inflight.catch(() => {});
      return Promise.resolve(previous.token);
    }
    return inflight;
  };

  return {
    getToken,
    invalidate: (token: string) => {
      // Another caller may already have logged in again; keep its token. A
      // login in flight is kept too, so the next caller joins it.
      const cached = loginCache.get(cacheKey);
      if (cached?.token !== token) return;
      if (cached.inflight) {
        loginCache.set(cacheKey, {
          refreshAt: 0,
          expiresAt: 0,
          inflight: cached.inflight,
        });
      } else {
        loginCache.delete(cacheKey);
      }
    },
    refreshable: true,
  };
}

/** Addresses already warned about, so repeated provider construction warns once. */
const plainHttpWarned = new Set<string>();

/**
 * Warns when the default service-account token is about to be sent over
 * plain HTTP to a host outside the cluster. That token's audience is the
 * Kubernetes API server, so anything that can read the traffic can replay it
 * against the cluster. A warning rather than an error: the config may be
 * deliberate, and the README explains the safer setup.
 */
function warnOnPlainHttpDefaultToken(baseUrl: string, tokenPath: string): void {
  const url = new URL(baseUrl);
  if (url.protocol !== "http:") return;
  if (!isDefaultTokenPath(tokenPath)) return;
  // fetch sends plain-http requests through these, loopback included, so a
  // local-looking host says nothing about where the token goes. NO_PROXY is
  // deliberately not interpreted: a matching mistake would hide the warning.
  const proxy = PROXY_VARIABLES.find((v) => (Deno.env.get(v) ?? "") !== "");
  if (!proxy && isClusterLocalHost(url.hostname, clusterDns())) return;
  if (plainHttpWarned.has(baseUrl)) return;
  plainHttpWarned.add(baseUrl);
  const via = proxy ? ` through the proxy in ${proxy}` : "";
  console.warn(
    `@webframp/hashicorp-vault: sending the pod's default service-account ` +
      `token to ${url.host} over plain http${via}. Its audience is the ` +
      "Kubernetes API server, so anyone who can read this traffic can replay " +
      "it against the cluster. Use an https address, and point " +
      'auth.tokenPath at a projected token with audience "vault".',
  );
}

/** Environment variables Deno's fetch takes a proxy for http:// URLs from. */
const PROXY_VARIABLES = ["HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"];

/** True when this process looks like it runs in a pod with a readable SA token. */
function inKubernetesPod(tokenPath: string): boolean {
  if (!Deno.env.get("KUBERNETES_SERVICE_HOST")) return false;
  try {
    // stat first: opening a FIFO would block createProvider.
    if (!Deno.statSync(tokenPath).isFile) return false;
    Deno.openSync(tokenPath, { read: true }).close();
    return true;
  } catch {
    return false;
  }
}

/**
 * Picks the authenticator for a config. `auto` is decided here, once: in a pod
 * with a readable token it logs in, otherwise it uses the token chain. A
 * failed login under `auto` is reported, never retried with the token chain,
 * because a silent fallback hides a misconfigured role.
 */
function createAuthenticator(
  name: string,
  parsed: ParsedConfig,
  baseUrl: string,
  ca: { client: Deno.HttpClient; pem: string } | undefined,
): Authenticator {
  const auth = parsed.auth;
  if (auth === undefined || auth.method === "token") {
    return tokenChainAuthenticator(name, parsed);
  }
  if (auth.method === "auto" && !inKubernetesPod(auth.tokenPath)) {
    return tokenChainAuthenticator(name, parsed);
  }

  const loginAuth: LoginAuth = auth;
  warnOnPlainHttpDefaultToken(baseUrl, loginAuth.tokenPath);
  const method = loginAuth.method === "jwt" ? "jwt" : "kubernetes";
  const mount = loginAuth.mount ?? method;
  return loginAuthenticator(
    {
      method,
      chosenByAuto: loginAuth.method === "auto",
      role: loginAuth.role,
      mount,
      tokenPath: loginAuth.tokenPath,
      namespace: loginAuth.namespace ?? parsed.namespace,
      baseUrl,
      client: ca?.client,
      caPem: ca?.pem,
      timeoutMs: loginAuth.loginTimeoutSeconds * 1000,
    },
    {
      [Attr.VAULT_NAME]: name,
      [Attr.RPC_SYSTEM]: "vault",
      [Attr.RPC_SERVICE]: "@webframp/hashicorp-vault",
      [Attr.RPC_METHOD]: "login",
      [Attr.VAULT_AUTH_METHOD]: method,
      [Attr.VAULT_AUTH_MOUNT]: mount,
      [Attr.VAULT_AUTH_ROLE]: loginAuth.role,
    },
  );
}

/**
 * Vault provider definition for HashiCorp Vault.
 *
 * Implements the swamp `VaultProvider` contract with `get`, `put`, `list`,
 * and `getName` operations backed by the Vault KV secrets engine.
 */
export const vault = {
  type: "@webframp/hashicorp-vault",
  name: "HashiCorp Vault",
  description: "HashiCorp Vault secrets management via REST API",
  configSchema: ConfigSchema,

  createProvider: (
    name: string,
    config: Record<string, unknown>,
  ): VaultProviderInstance => {
    const parsed = ConfigSchema.parse(config);
    const baseUrl = resolveAddress(parsed.address);
    const ca = parsed.caCertPath
      ? createCaClient(parsed.caCertPath)
      : undefined;
    const client = ca?.client;
    const auth = createAuthenticator(name, parsed, baseUrl, ca);

    const headers = (token: string): Record<string, string> => {
      const h: Record<string, string> = {
        "X-Vault-Token": token,
        "Content-Type": "application/json",
      };
      if (parsed.namespace) {
        h["X-Vault-Namespace"] = parsed.namespace;
      }
      return h;
    };

    /**
     * Sends a data request with the current token. A 403 on a login token logs
     * in again and retries exactly once: the token may have expired or been
     * revoked. A 403 is also a policy denial, so a second one is returned for
     * `handleResponse` to report. Vault rejects a 403 before writing anything,
     * so replaying a `put` is safe.
     */
    const authedFetch = async (
      url: string,
      init: RequestInit,
      operation: string,
      key?: string,
    ): Promise<Response> => {
      const send = async (token: string) =>
        await vaultFetch(
          url,
          { ...init, headers: headers(token), client },
          operation,
          key,
        );
      const token = await auth.getToken();
      const response = await send(token);
      if (response.status !== 403 || !auth.refreshable) return response;
      auth.invalidate(token);
      let fresh: string;
      try {
        fresh = await auth.getToken();
      } catch (err) {
        await response.body?.cancel();
        throw err;
      }
      // An unchanged token (a token file nobody rotated) would only be
      // refused again: report this 403 instead of sending the request twice.
      if (fresh === token) return response;
      await response.body?.cancel();
      recordCount(Attr.VAULT_AUTH_RELOGIN, true);
      return await send(fresh);
    };

    const buildPath = (key: string, operation: "data" | "metadata"): string => {
      assertSafeKey(key);
      const encoded = encodeKeyPath(key);
      if (parsed.kvVersion === "2") {
        return `${baseUrl}/v1/${parsed.mount}/${operation}/${encoded}`;
      }
      // KV v1 doesn't have data/metadata distinction
      return `${baseUrl}/v1/${parsed.mount}/${encoded}`;
    };

    const handleResponse = async (
      response: Response,
      operation: string,
      key?: string,
      submittedSecrets?: readonly string[],
    ): Promise<unknown> => {
      if (!response.ok) {
        const body = await response.text();
        let message =
          `Vault ${operation} failed: ${response.status} ${response.statusText}`;
        try {
          const parsed = JSON.parse(body);
          if (parsed.errors?.length) {
            message = `Vault ${operation} failed: ${parsed.errors.join(", ")}`;
          }
        } catch {
          // Use default message
        }
        if (key) {
          message += ` (key: ${key})`;
        }
        // Vault echoing a rejected value back in its error list would put the
        // secret in this message, and the host publishes thrown messages to the
        // trace backend. Strip everything we know we sent — for a JSON secret
        // that means each field value, not just the string the caller passed.
        if (submittedSecrets?.length) {
          message = redactSecret(message, submittedSecrets);
        }
        throw new Error(message);
      }
      return response.json();
    };

    const spanAttributes = (
      method: string,
      key?: string,
    ): VaultSpanAttributes => {
      const attrs: VaultSpanAttributes = {
        [Attr.VAULT_NAME]: name,
        [Attr.RPC_SYSTEM]: "vault",
        [Attr.RPC_SERVICE]: "@webframp/hashicorp-vault",
        [Attr.RPC_METHOD]: method,
        [Attr.VAULT_KV_VERSION]: parsed.kvVersion,
      };
      if (key !== undefined) attrs[Attr.VAULT_SECRET_KEY] = key;
      return attrs;
    };

    return {
      get: (key: string): Promise<string> => {
        return withVaultSpan(
          "Vault get",
          spanAttributes("get", key),
          async () => {
            const url = buildPath(key, "data");
            const response = await authedFetch(url, {}, "get", key);
            const data = (await handleResponse(response, "get", key)) as {
              data: { data?: Record<string, unknown>; value?: string };
            };

            // KV v2 nests data under data.data, KV v1 under data
            const secretData = parsed.kvVersion === "2"
              ? data.data.data
              : data.data;

            if (!secretData) {
              throw new Error(`Secret '${key}' not found or has no data`);
            }

            // If there's a single 'value' key, return it directly
            if ("value" in secretData && typeof secretData.value === "string") {
              return secretData.value;
            }

            // Otherwise return JSON of all key-value pairs
            return JSON.stringify(secretData);
          },
        );
      },

      put: (key: string, value: string): Promise<void> => {
        return withVaultSpan(
          "Vault put",
          spanAttributes("put", key),
          async () => {
            const url = buildPath(key, "data");

            // Try to parse value as JSON, otherwise store as { value: ... }
            let secretData: Record<string, unknown>;
            try {
              secretData = JSON.parse(value);
              if (typeof secretData !== "object" || secretData === null) {
                secretData = { value };
              }
            } catch {
              secretData = { value };
            }

            const body = parsed.kvVersion === "2"
              ? { data: secretData }
              : secretData;

            // Everything leaving here as secret material: the value as given,
            // plus each string field if it parsed as an object. A JSON secret's
            // fields are what Vault would quote back, not the wrapper.
            const submitted = [
              value,
              ...Object.values(secretData).filter((v): v is string =>
                typeof v === "string"
              ),
            ];

            const response = await authedFetch(
              url,
              { method: "POST", body: JSON.stringify(body) },
              "put",
              key,
            );

            await handleResponse(response, "put", key, submitted);
          },
        );
      },

      list: (): Promise<string[]> => {
        return withVaultSpan("Vault list", spanAttributes("list"), async () => {
          const MAX_DEPTH = 10;
          const MAX_KEYS = 10000;
          const listPath = parsed.kvVersion === "2"
            ? `${baseUrl}/v1/${parsed.mount}/metadata`
            : `${baseUrl}/v1/${parsed.mount}`;

          const allKeys: string[] = [];
          // Set when a cap stopped the walk, so a listing that looks complete
          // can be told apart from one that was cut short.
          let truncated = false;

          const collectKeys = async (
            path: string,
            prefix: string = "",
            depth: number = 0,
          ): Promise<void> => {
            if (depth >= MAX_DEPTH || allKeys.length >= MAX_KEYS) {
              truncated = true;
              return;
            }

            // One span per request: `list` is the only operation that fans out,
            // and a slow or failing branch is otherwise invisible inside the
            // parent's total duration.
            const data = await withVaultSpan(
              "Vault LIST",
              { ...spanAttributes("list"), [Attr.VAULT_LIST_DEPTH]: depth },
              async () => {
                const response = await authedFetch(
                  `${path}?list=true`,
                  { method: "LIST" },
                  "list",
                );

                if (response.status === 404) {
                  // A missing path means an empty listing, not a failure. The
                  // body still has to be read or the connection leaks.
                  await response.body?.cancel();
                  return undefined;
                }

                return (await handleResponse(response, "list")) as {
                  data: { keys?: string[] };
                };
              },
            );

            if (!data?.data?.keys) {
              return;
            }

            for (const key of data.data.keys) {
              if (allKeys.length >= MAX_KEYS) {
                truncated = true;
                break;
              }
              const fullKey = prefix ? `${prefix}${key}` : key;
              if (key.endsWith("/")) {
                // The directory name comes back from Vault and goes straight
                // into the next request path, so it needs the same encoding a
                // caller-supplied key gets. A directory containing `?` would
                // otherwise start a query string.
                const dir = encodeURIComponent(key.slice(0, -1));
                await collectKeys(
                  `${path}/${dir}`,
                  fullKey,
                  depth + 1,
                );
              } else {
                allKeys.push(fullKey);
              }
            }
          };

          await collectKeys(listPath);
          recordCount(Attr.VAULT_KEYS_RETURNED, allKeys.length);
          recordCount(Attr.VAULT_TRUNCATED, truncated);
          return allKeys.sort();
        });
      },

      getName: (): string => name,
    };
  },
};
