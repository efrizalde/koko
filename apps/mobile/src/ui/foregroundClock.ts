// A clock timer that only runs while the app is in the foreground. Entering
// the background clears the timer; returning refreshes once at once, then
// resumes the normal cadence, so a relative time never waits a tick to be
// right again. Deadlines stay correct because callers derive them from an
// absolute time and the refreshed now, never from counting ticks.

export type ForegroundAppState = {
  currentState: string | null;
  addEventListener: (
    type: "change",
    listener: (state: string) => void,
  ) => { remove: () => void };
};

type Timers = {
  setInterval: (callback: () => void, periodMs: number) => unknown;
  clearInterval: (timer: unknown) => void;
};

const realTimers: Timers = {
  setInterval: (callback, periodMs) => setInterval(callback, periodMs),
  clearInterval: (timer) => clearInterval(timer as ReturnType<typeof setInterval>),
};

export function startForegroundInterval(
  periodMs: number,
  onTick: () => void,
  appState: ForegroundAppState,
  timers: Timers = realTimers,
): () => void {
  let timer: unknown = null;
  let foreground = appState.currentState === "active";
  let stopped = false;
  const start = () => {
    if (timer !== null || stopped) return;
    timer = timers.setInterval(onTick, periodMs);
  };
  const stopTimer = () => {
    if (timer === null) return;
    timers.clearInterval(timer);
    timer = null;
  };
  if (foreground) start();
  const subscription = appState.addEventListener("change", (state) => {
    if (state === "active") {
      if (foreground) return;
      foreground = true;
      onTick();
      start();
    } else {
      foreground = false;
      stopTimer();
    }
  });
  return () => {
    stopped = true;
    stopTimer();
    subscription.remove();
  };
}
