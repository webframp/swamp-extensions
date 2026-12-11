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

/** Shape returned by {@link vault.createProvider}. */
interface VaultProviderInstance {
  get(key: string): Promise<string>;
  put(key: string, value: string): Promise<void>;
  list(): Promise<string[]>;
  getName(): string;
}

/** Where the kubelet mounts a pod's service-account token by default. */
const DEFAULT_SA_TOKEN_PATH =
  "/var/run/secrets/kubernetes.io/serviceaccount/token";

/**
 * Validates a mount path the way {@link assertSafeKey} validates a key. The
 * auth mount goes straight into `/v1/auth/<mount>/login`, so a `..` segment
 * would send the service-account JWT to an arbitrary Vault API path.
 */
const SafeMountSchema = z.string().min(1).superRefine((mount, ctx) => {
  if (mount.startsWith("/")) {
    ctx.addIssue({
      code: "custom",
      message: `auth.mount must be relative, got "${mount}"`,
    });
    return;
  }
  for (const segment of mount.split("/")) {
    if (segment === "" || segment === "." || segment === "..") {
      ctx.addIssue({
        code: "custom",
        message:
          `auth.mount must not contain empty, "." or ".." path segments, got "${mount}"`,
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
  tokenPath: z.string().min(1).default(DEFAULT_SA_TOKEN_PATH).describe(
    "File holding the service-account JWT. Re-read on every login, because " +
      "the kubelet rotates it. Point it at a projected token with audience " +
      '"vault" rather than the default token.',
  ),
  namespace: z.string().optional().describe(
    "Vault Enterprise namespace of the auth mount. Defaults to the top-level " +
      "namespace.",
  ),
};

const AuthSchema = z.discriminatedUnion("method", [
  z.object({ method: z.literal("token") }),
  z.object({ method: z.literal("kubernetes"), ...LoginAuthFields }),
  z.object({ method: z.literal("jwt"), ...LoginAuthFields }),
  z.object({ method: z.literal("auto"), ...LoginAuthFields }),
]);

const ConfigSchema = z.object({
  address: z.string().url().optional().describe(
    "Vault server address (e.g., https://vault.example.com:8200). Falls back " +
      "to the VAULT_ADDR environment variable when unset.",
  ),
  token: z.string().optional().describe(
    "Vault authentication token. Leave this unset and run `vault login`, which " +
      "stores the token in ~/.vault-token where the provider reads it. A " +
      "literal token here is saved in plaintext in the vault config file and " +
      "is not recommended. The VAULT_TOKEN environment variable is also read " +
      "as a fallback, but it is not recommended.",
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
}).superRefine((config, ctx) => {
  // A token next to a login method would either silently win or silently
  // lose. Neither is what the person who wrote both meant.
  if (
    config.token !== undefined && config.auth?.method !== undefined &&
    config.auth.method !== "token"
  ) {
    ctx.addIssue({
      code: "custom",
      path: ["token"],
      message:
        `token cannot be combined with auth.method "${config.auth.method}"; ` +
        "remove one of them",
    });
  }
});

type ParsedConfig = z.infer<typeof ConfigSchema>;
type LoginAuth = Exclude<
  NonNullable<ParsedConfig["auth"]>,
  { method: "token" }
>;

/**
 * Resolve the Vault token using the standard credential chain:
 * 1. Explicit config token (highest priority)
 * 2. VAULT_TOKEN environment variable
 * 3. ~/.vault-token file (written by `vault login`)
 *
 * Throws with an actionable error if no token is found.
 */
function resolveToken(configToken: string | undefined): string {
  if (configToken) return configToken;

  const envToken = Deno.env.get("VAULT_TOKEN");
  if (envToken) return envToken;

  try {
    const home = Deno.env.get("HOME") ?? Deno.env.get("USERPROFILE") ?? "";
    if (home) {
      const fileToken = Deno.readTextFileSync(`${home}/.vault-token`).trim();
      if (fileToken) return fileToken;
    }
  } catch {
    // File doesn't exist or isn't readable — fall through
  }

  throw new Error(
    "No Vault token found. Run 'vault login' to store a token in " +
      "~/.vault-token, where this provider reads it. The config 'token' " +
      "field and the VAULT_TOKEN environment variable are also read, but a " +
      "literal token in either is not recommended.",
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

/**
 * Wraps `fetch` so a network-level failure (DNS, connection refused, TLS,
 * timeout) is reported with which Vault operation and key were involved,
 * instead of a bare, context-free fetch error. HTTP-level errors (non-2xx
 * responses) are handled separately by `handleResponse`.
 */
async function vaultFetch(
  url: string,
  init: VaultRequestInit,
  operation: string,
  key?: string,
): Promise<Response> {
  try {
    return await fetch(url, init);
  } catch (cause) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    throw new Error(
      `Vault ${operation} request failed${
        key ? ` (key: ${key})` : ""
      }: could not reach ${url}: ${reason}`,
      { cause },
    );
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
    configAddress === undefined && !z.string().url().safeParse(address).success
  ) {
    throw new Error(`VAULT_ADDR is not a valid URL: "${address}"`);
  }
  return address.replace(/\/$/, "");
}

/** `fetch` options, plus Deno's per-request client for a private CA. */
type VaultRequestInit = RequestInit & { client?: Deno.HttpClient };

/** Builds the HTTP client that trusts `caCertPath`, read once per provider. */
function createCaClient(caCertPath: string): Deno.HttpClient {
  let pem: string;
  try {
    pem = Deno.readTextFileSync(caCertPath);
  } catch (cause) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    throw new Error(`Cannot read caCertPath "${caCertPath}": ${reason}`, {
      cause,
    });
  }
  return Deno.createHttpClient({ caCerts: [pem] });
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

interface CachedLogin {
  token?: string;
  /** Epoch ms after which the token is replaced before use. */
  refreshAt: number;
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

/**
 * When to replace a token Vault issued for `leaseSeconds`.
 *
 * The margin is the smaller of a minute and a fifth of the lease, so a short
 * lease is still used for most of its life instead of prompting a login on
 * every call. A lease of zero never expires.
 */
function refreshAt(issuedAt: number, leaseSeconds: number): number {
  if (leaseSeconds <= 0) return Number.POSITIVE_INFINITY;
  const leaseMs = leaseSeconds * 1000;
  return issuedAt + leaseMs - Math.min(MAX_REFRESH_MARGIN_MS, 0.2 * leaseMs);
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
  let jwt: string;
  try {
    jwt = (await Deno.readTextFile(opts.tokenPath)).trim();
  } catch (cause) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    throw new Error(
      `Vault ${opts.method} login: cannot read the service account token at ` +
        `${opts.tokenPath}: ${reason}. Check that the pod mounts it ` +
        "(automountServiceAccountToken, or the projected volume behind " +
        "auth.tokenPath).",
      { cause },
    );
  }
  if (!jwt) {
    throw new Error(
      `Vault ${opts.method} login: the service account token at ` +
        `${opts.tokenPath} is empty`,
    );
  }

  const context = `role: ${opts.role}, mount: ${opts.mount}`;
  const hint = opts.chosenByAuto
    ? " auth.method auto chose a Kubernetes login because this process runs " +
      "in a pod. If you meant to use a token from `vault login`, set " +
      "auth.method to token."
    : "";
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if (opts.namespace) headers["X-Vault-Namespace"] = opts.namespace;

  let response: Response;
  try {
    response = await vaultFetch(
      `${opts.baseUrl}/v1/auth/${opts.mount}/login`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({ role: opts.role, jwt }),
        client: opts.client,
      },
      "login",
    );
  } catch (err) {
    throw new Error(redactSecret((err as Error).message, [jwt]), {
      cause: err,
    });
  }

  const body = await response.text();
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
  if (typeof auth?.client_token !== "string" || auth.client_token === "") {
    throw new Error(
      `Vault ${opts.method} login returned no auth.client_token (${context})`,
    );
  }
  const lease = typeof auth.lease_duration === "number"
    ? auth.lease_duration
    : 0;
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
  const cacheKey = [
    opts.baseUrl,
    opts.namespace ?? "",
    opts.mount,
    opts.role,
    opts.tokenPath,
    opts.method,
  ].join("|");

  const getToken = (): Promise<string> => {
    const cached = loginCache.get(cacheKey);
    if (cached?.token !== undefined && Date.now() < cached.refreshAt) {
      return Promise.resolve(cached.token);
    }
    if (cached?.inflight) return cached.inflight;

    const inflight = withVaultSpan("Vault login", spanAttrs, () => login(opts))
      .then(
        ({ token, leaseSeconds }) => {
          loginCache.set(cacheKey, {
            token,
            refreshAt: refreshAt(Date.now(), leaseSeconds),
          });
          return token;
        },
        (err) => {
          if (loginCache.get(cacheKey)?.inflight === inflight) {
            loginCache.delete(cacheKey);
          }
          throw err;
        },
      );
    loginCache.set(cacheKey, { refreshAt: 0, inflight });
    return inflight;
  };

  return {
    getToken,
    invalidate: (token: string) => {
      // Another caller may already have logged in again; keep its token.
      if (loginCache.get(cacheKey)?.token === token) {
        loginCache.delete(cacheKey);
      }
    },
    refreshable: true,
  };
}

/** True when this process looks like it runs in a pod with a readable SA token. */
function inKubernetesPod(tokenPath: string): boolean {
  if (!Deno.env.get("KUBERNETES_SERVICE_HOST")) return false;
  try {
    Deno.openSync(tokenPath, { read: true }).close();
    return Deno.statSync(tokenPath).isFile;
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
  client: Deno.HttpClient | undefined,
): Authenticator {
  const auth = parsed.auth;
  if (auth === undefined || auth.method === "token") {
    return staticAuthenticator(resolveToken(parsed.token));
  }
  if (auth.method === "auto" && !inKubernetesPod(auth.tokenPath)) {
    return staticAuthenticator(resolveToken(parsed.token));
  }

  const loginAuth: LoginAuth = auth;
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
      client,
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
    const client = parsed.caCertPath
      ? createCaClient(parsed.caCertPath)
      : undefined;
    const auth = createAuthenticator(name, parsed, baseUrl, client);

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
      await response.body?.cancel();
      auth.invalidate(token);
      recordCount(Attr.VAULT_AUTH_RELOGIN, true);
      return await send(await auth.getToken());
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
