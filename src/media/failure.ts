/**
 * What to do after a failed call.
 * "wait": the other side is down, so keep trying for a long time.
 * "again": it may fail the same way every time and may cost money, so try only a few times.
 * "never": trying again cannot help.
 */
export type Retry = "wait" | "again" | "never";

/** The message is always a short code. It is logged and stored, so it must never hold a URL, text, or a key. */
export class Failure extends Error {
  readonly retry: Retry;
  /** How long the other side asked us to wait. */
  readonly afterSeconds: number;
  constructor(code: string, retry: Retry, afterSeconds = 0) {
    super(code);
    this.name = "Failure";
    this.retry = retry;
    this.afterSeconds = afterSeconds;
  }
}

export function httpFailure(service: string, status: number): Failure {
  const temporary = status === 408 || status === 425 || status === 429 || status >= 500;
  return new Failure(`${service}_http_${status}`, temporary ? "wait" : "never");
}

/** Replaces raw network errors, whose text can contain hosts and URLs, with a code. */
export async function guarded<T>(service: string, work: () => Promise<T>, onTimeout: Retry = "wait"): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof Failure) throw error;
    if (error instanceof Error && error.name === "TimeoutError") throw new Failure(`${service}_timeout`, onTimeout);
    throw new Failure(`${service}_unreachable`, "wait");
  }
}
