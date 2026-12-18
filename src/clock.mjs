/** The first `hour:minute` (local time) strictly after `from`: the night's deadline. */
export function nextMorning(from, { hour, minute }) {
  const deadline = new Date(from.getTime());
  deadline.setHours(hour, minute, 0, 0);
  if (deadline.getTime() <= from.getTime()) deadline.setDate(deadline.getDate() + 1);
  return deadline;
}

/** Resolves after `ms`, or early when `signal` aborts. */
export function sleep(ms, signal) {
  return new Promise((resolveSleep) => {
    if (signal?.aborted || ms <= 0) {
      resolveSleep();
      return;
    }
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolveSleep();
    }
    signal?.addEventListener("abort", done, { once: true });
  });
}

export const systemClock = {
  now: () => new Date(),
  sleep
};
