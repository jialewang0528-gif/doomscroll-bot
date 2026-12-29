/** Stops waiting after `ms`. The work itself may still finish, so it must be safe to repeat. */
export async function within<T>(ms: number, work: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("timed_out")), ms);
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}
