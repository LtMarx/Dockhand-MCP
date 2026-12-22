import type { Config } from "./config.js";

export class DockhandError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message);
  }
}

export interface Environment {
  id: number;
  name: string;
  connectionType?: string;
  host?: string | null;
}

export interface Container {
  id: string;
  name: string;
  image: string;
  state: string;
  status: string;
  health?: string;
  restartCount?: number;
  exitCode?: number;
  ports?: { IP?: string; PrivatePort: number; PublicPort?: number; Type: string }[];
  labels?: Record<string, string>;
  ownContainer?: boolean;
}

export interface Stack {
  name: string;
  status: string;
  sourceType?: string;
  ownStack?: boolean;
  containerDetails?: { name: string; service: string; state: string; status: string; health?: string; image: string }[];
}

export interface Job {
  id: string;
  status: "running" | "done" | "error";
  lines: { event?: string; data: unknown }[];
  result: unknown;
}

interface RequestOptions {
  method?: "GET" | "POST" | "PUT" | "DELETE";
  query?: Record<string, string | number | boolean | undefined>;
  body?: unknown;
  signal: AbortSignal;
  timeoutMs?: number;
  /** Return the body as text, for endpoints that do not answer with JSON. */
  asText?: boolean;
}

const READ_TIMEOUT_MS = 30_000;
// Creating a container pulls the image inside the request, so writes get much longer.
const WRITE_TIMEOUT_MS = 280_000;
const JOB_POLL_MS = 1_000;

export class DockhandClient {
  constructor(
    private readonly config: Config,
    private readonly jobWaitMs = 180_000
  ) {}

  /** `segments` are encoded one by one, so a value can never change the path that is called. */
  async request<T>(segments: string[], options: RequestOptions): Promise<T> {
    const method = options.method ?? "GET";
    const url = new URL(`${this.config.url}/api/${segments.map(encodeURIComponent).join("/")}`);
    for (const [key, value] of Object.entries(options.query ?? {})) {
      if (value !== undefined) url.searchParams.set(key, String(value));
    }
    const timeoutMs = options.timeoutMs ?? (method === "GET" ? READ_TIMEOUT_MS : WRITE_TIMEOUT_MS);

    let response: Response;
    let text: string;
    try {
      response = await fetch(url, {
        method,
        redirect: "manual", // never carry the token or a change to another address
        headers: {
          // With text/event-stream, long operations answer with a job id instead of blocking.
          Accept: "application/json, text/event-stream",
          ...(this.config.token ? { Authorization: `Bearer ${this.config.token}` } : {}),
          ...(options.body !== undefined ? { "Content-Type": "application/json" } : {})
        },
        body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
        signal: AbortSignal.any([options.signal, AbortSignal.timeout(timeoutMs)])
      });
      text = await response.text();
    } catch (error) {
      const unknownOutcome =
        method === "GET" ? "" : " The change may or may not have been applied: check the current state before trying again.";
      if (error instanceof DOMException && error.name === "TimeoutError") {
        throw new DockhandError(`Dockhand did not respond within ${timeoutMs / 1000} seconds.${unknownOutcome}`);
      }
      if (options.signal.aborted) throw error;
      const cause = error instanceof Error && error.cause instanceof Error ? error.cause.message : String(error);
      throw new DockhandError(`Could not reach Dockhand at ${this.config.url}: ${cause}.${unknownOutcome}`);
    }

    if (response.status >= 300 && response.status < 400) {
      throw new DockhandError(
        `Dockhand redirected to ${response.headers.get("location")}. Set DOCKHAND_URL to the final address (check http/https).`,
        response.status
      );
    }

    if (options.asText && response.ok) return text as T;

    let body: unknown;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      throw new DockhandError(`Dockhand sent HTTP ${response.status} without JSON. Is DOCKHAND_URL correct?`, response.status);
    }
    if (!response.ok) throw new DockhandError(describeHttpError(response.status, body), response.status);
    // Dockhand reports an unreachable Docker host as an empty list plus this header.
    if (response.headers.get("x-dockhand-env-error")) {
      throw new DockhandError("Dockhand cannot reach the Docker daemon of this environment right now.");
    }
    return body as T;
  }

  /** Sends a change and, when Dockhand runs it as a background job, waits for the result. */
  async change(segments: string[], options: RequestOptions): Promise<{ finished: boolean; jobId?: string; output: unknown }> {
    const body = await this.request<Record<string, unknown> | null>(segments, options);
    if (typeof body?.jobId !== "string") {
      assertSuccess(body);
      return { finished: true, output: body };
    }
    const jobId = body.jobId;
    const deadline = Date.now() + this.jobWaitMs;
    for (;;) {
      let job: Job;
      try {
        job = await this.job(jobId, options.signal);
      } catch (error) {
        if (options.signal.aborted) throw error;
        const reason = error instanceof Error ? error.message : String(error);
        throw new DockhandError(`The change was started as job ${jobId}, but its progress could not be read: ${reason} Check the current state before trying again.`);
      }
      if (job.status !== "running") {
        assertSuccess(job.result, jobLog(job));
        return { finished: true, jobId, output: { result: job.result, log: jobLog(job) } };
      }
      if (Date.now() >= deadline) return { finished: false, jobId, output: { log: jobLog(job) } };
      await new Promise(resolve => setTimeout(resolve, JOB_POLL_MS));
    }
  }

  job(id: string, signal: AbortSignal): Promise<Job> {
    return this.request<Job>(["jobs", id], { signal });
  }

  environments(signal: AbortSignal): Promise<Environment[]> {
    return this.request<Environment[]>(["environments"], { signal });
  }

  async environment(wanted: string | undefined, signal: AbortSignal): Promise<Environment> {
    const all = await this.environments(signal);
    const key = wanted ?? this.config.defaultEnvironment;
    const names = all.map(e => `${e.name} (id ${e.id})`).join(", ") || "none";
    if (key === undefined) {
      if (all.length === 1) return all[0];
      throw new DockhandError(`Say which environment to use. Available: ${names}.`);
    }
    // An exact name wins over an id, so an environment called "2" stays reachable.
    const match =
      all.find(e => e.name === key) ??
      all.find(e => String(e.id) === key) ??
      all.find(e => e.name.toLowerCase() === key.toLowerCase());
    if (!match) throw new DockhandError(`Environment "${key}" does not exist. Available: ${names}.`);
    return match;
  }

  containers(env: Environment, signal: AbortSignal): Promise<Container[]> {
    return this.request<Container[]>(["containers"], { query: { env: env.id }, signal });
  }

  async container(env: Environment, wanted: string, signal: AbortSignal): Promise<Container> {
    const all = await this.containers(env, signal);
    const exact = all.find(c => c.name === wanted || c.id === wanted);
    if (exact) return exact;
    const byPrefix = /^[0-9a-f]{6,}$/.test(wanted) ? all.filter(c => c.id.startsWith(wanted)) : [];
    if (byPrefix.length === 1) return byPrefix[0];
    throw new DockhandError(
      byPrefix.length > 1
        ? `Container id "${wanted}" is ambiguous; use more characters.`
        : `No container "${wanted}" in ${env.name}. Use dockhand_list_containers to see what exists.`
    );
  }

  stacks(env: Environment, signal: AbortSignal): Promise<Stack[]> {
    return this.request<Stack[]>(["stacks"], { query: { env: env.id }, signal });
  }

  async stack(env: Environment, name: string, signal: AbortSignal): Promise<Stack> {
    const match = (await this.stacks(env, signal)).find(s => s.name === name);
    if (!match) throw new DockhandError(`No stack "${name}" in ${env.name}. Use dockhand_list_stacks to see what exists.`);
    return match;
  }
}

/** Dockhand can answer 200 with { success: false }. */
function assertSuccess(result: unknown, log = ""): void {
  if (typeof result !== "object" || result === null) return;
  const { success, error } = result as { success?: unknown; error?: unknown };
  if (success === false || (error && success !== true)) {
    throw new DockhandError(`Dockhand reported a failure: ${String(error ?? "no reason given")}${log ? `\n\nLog:\n${log}` : ""}`);
  }
}

export function jobLog(job: Job): string {
  return job.lines
    .map(l => (l.data as { line?: unknown } | null)?.line)
    .filter((l): l is string => typeof l === "string")
    .slice(-60)
    .join("\n");
}

function describeHttpError(status: number, body: unknown): string {
  const { error, details } = (typeof body === "object" && body ? body : {}) as { error?: unknown; details?: unknown };
  const reason = [error, details].filter(v => typeof v === "string").join(" - ") || "no reason given";
  if (status === 401) return "Dockhand rejected the login. Check that DOCKHAND_TOKEN is a valid, unexpired API token.";
  if (status === 403) return `Dockhand denied permission: ${reason}. The token's user lacks this right.`;
  if (status === 429) return "Dockhand is blocking logins after too many failed attempts. Fix DOCKHAND_TOKEN and wait five minutes.";
  return `Dockhand answered HTTP ${status}: ${reason}`;
}
