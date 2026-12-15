/**
 * Endpoint guard — refuses a regeneration that would move a published method
 * name to a different Cloudflare endpoint.
 *
 * Method names come from heuristics over the spec (see classifyServiceMethods),
 * so a spec change, such as an operation removed or reordered, can hand a name
 * that users already call to another endpoint. The generated source still
 * compiles and only the version moves, which is how the Registrar sandbox came
 * to own `create` (#594). Comparing the endpoint each name calls, before and
 * after, turns that silent move into an error.
 */

/**
 * Reads the API calls of every method of a generated model source, keyed by
 * method name, as `METHOD /path` joined with `, ` in call order. A path loses
 * its query-string suffix. A `cfApiPaginated` call, which names no verb, is a
 * GET.
 */
export function methodEndpoints(
  source: string,
  label = "model source",
): Map<string, string> {
  const endpoints = new Map<string, string>();
  const start = source.indexOf("\n  methods: {\n");
  if (start === -1) return endpoints;
  const body = source.slice(start);

  // Method keys sit at four spaces inside `methods: {`; deno fmt moves the
  // brace of a long key to the next line.
  const keys = [...body.matchAll(/^ {4}([a-z0-9_]+):\s*\{$/gm)];
  keys.forEach((match, i) => {
    const block = body.slice(match.index, keys[i + 1]?.index ?? body.length);
    const calls = [
      ...block.matchAll(
        /apiToken,\s*(?:"(GET|POST|PUT|PATCH|DELETE)",\s*)?`([^`]*)`/g,
      ),
    ].map((call) => `${call[1] ?? "GET"} ${call[2].replace(/\$\{qs\}$/, "")}`);
    if (calls.length === 0) {
      // A call this parser cannot read would leave the method unguarded.
      throw new Error(
        `endpoint guard: cannot read the API call of method "${
          match[1]
        }" in ${label}`,
      );
    }
    endpoints.set(match[1], calls.join(", "));
  });
  return endpoints;
}

/**
 * Names whose endpoint differs between the `existing` and `candidate` model
 * sources, as `name: OLD -> NEW`. A name the candidate drops is reported too.
 * Names listed in `allowed` are skipped.
 */
export function movedEndpoints(
  existing: string,
  candidate: string,
  allowed: ReadonlySet<string> = new Set(),
): string[] {
  const before = methodEndpoints(existing, "the model on disk");
  const after = methodEndpoints(candidate, "the regenerated model");
  const moved: string[] = [];
  for (const [name, endpoint] of before) {
    if (allowed.has(name)) continue;
    const now = after.get(name);
    if (now !== endpoint) {
      moved.push(`${name}: ${endpoint} -> ${now ?? "removed"}`);
    }
  }
  return moved;
}

/** What {@link checkServiceMoves} found for one service. */
export interface ServiceMoves {
  /** `<service>.<name>: OLD -> NEW` for every move not allowed. */
  moves: string[];
  /** `--allow-moved` entries for this service that matched no move. */
  unusedAllowances: string[];
}

/**
 * Compares one service's model on disk with its regenerated candidate.
 * `allowMoved` holds `<service>.<method>` entries from `--allow-moved`; only
 * this service's entries apply, and any that matched no move are returned so
 * a stale allowance cannot wave through a later, unintended move.
 */
export function checkServiceMoves(
  service: string,
  existing: string | undefined,
  candidate: string,
  allowMoved: ReadonlySet<string>,
): ServiceMoves {
  const prefix = `${service}.`;
  const allowed = new Set(
    [...allowMoved].filter((n) => n.startsWith(prefix)).map((n) =>
      n.slice(prefix.length)
    ),
  );
  if (existing === undefined) {
    return { moves: [], unusedAllowances: [...allowed].map((n) => prefix + n) };
  }
  const all = movedEndpoints(existing, candidate);
  const movedNames = new Set(all.map((m) => m.slice(0, m.indexOf(":"))));
  return {
    moves: all
      .filter((m) => !allowed.has(m.slice(0, m.indexOf(":"))))
      .map((m) => prefix + m),
    unusedAllowances: [...allowed]
      .filter((n) => !movedNames.has(n))
      .map((n) => prefix + n),
  };
}

/**
 * `--allow-moved` entries that name no service of this run, or are not of the
 * form `<service>.<method>`. A misspelled service would otherwise be ignored
 * without a word.
 */
export function unknownAllowances(
  allowMoved: ReadonlySet<string>,
  services: readonly string[],
): string[] {
  return [...allowMoved].filter((entry) => {
    const dot = entry.lastIndexOf(".");
    if (dot <= 0 || dot === entry.length - 1) return true;
    return !services.includes(entry.slice(0, dot));
  });
}
