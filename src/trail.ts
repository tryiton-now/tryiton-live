// How far a stream got while connecting: the steps its connector reported and when, e.g. "joined@0.8 camera_sent@3.9".
// Sent with a session that never streamed (end, failover), to tell a device that never joined from a render that never
// came. Same format as the TryItOn web app's connect trail.

// What the server keeps.
const MAX_LENGTH = 300;

export interface ConnectTrail {
  /** The first time a step is reached counts. */
  add(step: string): void;
  /** "step@seconds" per step since the trail started; "" while nothing was reported. */
  text(): string;
}

export const createConnectTrail = (now: () => number = Date.now): ConnectTrail => {
  const startedAt = now();
  const steps = new Map<string, string>();

  return {
    add: (step) => {
      if (step && !steps.has(step))
        steps.set(step, ((now() - startedAt) / 1000).toFixed(1));
    },
    text: () =>
      [...steps]
        .map(([step, seconds]) => `${step}@${seconds}`)
        .join(" ")
        .slice(0, MAX_LENGTH),
  };
};
