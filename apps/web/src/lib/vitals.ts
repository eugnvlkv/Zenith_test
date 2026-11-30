import type { INPMetricWithAttribution } from "web-vitals/attribution";

/** One INP reading: the value and what made it slow (the interaction's target and its three phases). */
export interface VitalReading {
  readonly name: "INP";
  readonly value: number;
  readonly rating: "good" | "needs-improvement" | "poor";
  readonly target: string | undefined;
  readonly inputDelay: number;
  readonly processingDuration: number;
  readonly presentationDelay: number;
}

declare global {
  interface Window {
    /** Set only with ?vitals-debug or on the dev server: the readings, for the e2e test and PERF.md. */
    __vitals?: VitalReading[];
  }
}

/**
 * Measures INP (Interaction to Next Paint), the Core Web Vital of a page that is used by clicking through
 * it. Lab only for now: with ?vitals-debug (or on the dev server) every reading goes to the console and
 * to window.__vitals. Sending it from real users to an analytics endpoint is the next step (README,
 * Honest mocks). web-vitals is its own chunk, loaded once the page is idle; its observers are buffered,
 * so interactions before that still count.
 */
export function startVitals(): void {
  const enabled = import.meta.env.DEV || new URLSearchParams(location.search).has("vitals-debug");
  if (!enabled) return;
  const load = () => {
    void import("web-vitals/attribution").then(({ onINP }) => {
      onINP(record, { reportAllChanges: true });
    });
  };
  if ("requestIdleCallback" in window) requestIdleCallback(load, { timeout: 2000 });
  else setTimeout(load, 1000);
}

function record(metric: INPMetricWithAttribution): void {
  const { attribution } = metric;
  const reading: VitalReading = {
    name: "INP",
    value: metric.value,
    rating: metric.rating,
    target: attribution.interactionTarget,
    inputDelay: attribution.inputDelay,
    processingDuration: attribution.processingDuration,
    presentationDelay: attribution.presentationDelay,
  };
  (window.__vitals ??= []).push(reading);
  console.info(
    `[web-vitals] INP ${Math.round(reading.value)} ms (${reading.rating}) on ${reading.target ?? "?"}`,
  );
}
