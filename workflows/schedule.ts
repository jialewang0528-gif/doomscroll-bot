/** Seconds to wait before each retry. The first is short, because most failures are over in a moment. */

/** Almost two hours, so Meta or Google can be down for an hour and the reel is still read. */
export const READING = [2, 10, 30, 60, 180, 300, 600, 900, 1200, 1800, 1800];

/** For extras. The reading is already saved, and he is waiting for the reply. */
export const EXTRAS = [2, 10, 30, 60];

/** Giving an item its ending needs only our own database, so it waits about a day for it to come back. */
export const DATABASE_ONLY = [...READING, ...Array<number>(24).fill(3600)];
