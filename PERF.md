# Performance — the cancellation page

Part 5: the Core Web Vitals reading, the bundle and one caching decision. INP is the one Core Web Vital
measured: the page loads once and is then used by clicking. Measured numbers are lab numbers, each from
the command or CI log named next to it ([README, Honest mocks](README.md#honest-mocks)).

## Core Web Vitals

**How INP is measured.** INP (Interaction to Next Paint) is the time from a click to the next frame,
for the slowest interaction of the visit. With `?vitals-debug` in the URL,
[vitals.ts](apps/web/src/lib/vitals.ts) records it with `web-vitals` 6.2.3. The e2e test
([cancellation.spec.ts](e2e/cancellation.spec.ts)) opens the production build with that flag, clicks
"Cancel subscription" and an offer's Accept, and prints the reading.

**Reading.** Playwright's Desktop Chrome profile, Chrome Headless Shell 159, no CPU or network
throttling:

| Run                                                                  | INP   |
| -------------------------------------------------------------------- | ----- |
| CI on `d55740f`, step `Playwright e2e`, GitHub `ubuntu-24.04` runner | 24 ms |
| CI on `4ca4ae3`, the same step                                       | 32 ms |

web-vitals rates INP good up to 200 ms. Event Timing rounds durations to 8 ms, so 24 and 32 are
neighbouring steps. web-vitals always counts the first interaction, and later ones only from 40 ms (its
default `durationThreshold`). So each reading is the first click, "Cancel subscription", and every click
of the test, Accept included, stayed under 40 ms.

**The optimistic accept.** INP ends at the next frame, so a spinner would score as well while the
subscriber waited a round trip. Here that frame already shows the result, built from the offer's server
preview ([selectors.ts](apps/web/src/features/cancellation/selectors.ts)) and marked "Applying..."; the
e2e test sees the new price while it holds the accept request. So Accept's interaction time is also how
long a subscriber waits to see the effect of their choice.

**LCP and CLS are not measured.** The heading, the page's largest text, is in the first render, so LCP
waits for `index.html` and the entry script (the bundle below), not for the API call. While the summary loads, only the heading and a skeleton are on screen,
so nothing moves when it arrives, and system fonts swap nothing in
([CancellationPage.tsx](apps/web/src/features/cancellation/CancellationPage.tsx)).

**Next:** the same test on a slowed CPU (`Emulation.setCPUThrottlingRate` over CDP), since these desktop
runs say nothing about a mid-range phone; `onLCP` and `onCLS` beside `onINP`; real users' 75th
percentile.

## Bundle

`yarn workspace @zenith/web build` (Vite 8.3.8) on `4ca4ae3`; the CI `static` job prints the same lines,
hashes included.

| File                                 | Raw       | gzip      | Loaded                                              |
| ------------------------------------ | --------- | --------- | --------------------------------------------------- |
| `index.html`                         | 0.43 kB   | 0.27 kB   | first                                               |
| `assets/index-*.js` (entry)          | 421.35 kB | 134.03 kB | first: React, MUI, zod/mini, the page               |
| `assets/CancellationFlow-*.js`       | 53.17 kB  | 15.95 kB  | lazy: the steps of the flow                         |
| `assets/web-vitals.attribution-*.js` | 8.32 kB   | 3.39 kB   | only with `?vitals-debug`, when the browser is idle |

- **The flow is its own chunk**, prefetched 1 s after the summary loads or when "Cancel subscription"
  gets the pointer or the focus, so the click does not wait for it; if it fails to load, an alert
  offers Reload.
- **MUI per component** (`@mui/material/Button`, never the package root), no icon package, only
  **zod/mini**, and **system fonts** ([theme.ts](apps/web/src/app/theme.ts)): no font request.
- **No dev code:** the dev sign-in is imported only under `import.meta.env.DEV`
  ([App.tsx](apps/web/src/app/App.tsx)), so after a build this prints nothing:

```bash
grep -rlE "DevSignIn|/dev/session|/dev/fixtures" apps/web/dist
```

**Not done:** no size budget fails CI when a chunk grows, and the MUI, zod/mini and font rules are
conventions, not lint rules.

## Caching decision: tenant data is never cached

**What.** Every response under `/v1` and `/dev`, errors included, carries `Cache-Control: no-store`
([no-store.ts](apps/api/src/middleware/no-store.ts), [error.ts](apps/api/src/middleware/error.ts)), and
the client fetches with `cache: "no-store"` ([api-client.ts](apps/web/src/lib/api-client.ts)). The e2e,
API and web unit tests check both.

**Why.** `/v1/subscriptions/current` is one URL for every subscriber, and only the token says whose plan
it returns: a cache keyed on the URL would serve one subscriber's plan to the next. The data also
changes during the visit: after an accepted offer, a kept copy would show the old price on reload. Not
taken: `private, no-cache` with an ETag (still a round trip per call) and a service worker (a stale
price on a page about money).

**What it costs.** Little: one request per step and none between the offers and the review; one origin
(Vite forwards `/v1/` to the API, [vite.config.ts](apps/web/vite.config.ts); in production a reverse
proxy would), so no CORS preflight; and the accept request is off the screen's path.

**Static files (not implemented: there is no deployment).** Hashed chunk names allow `immutable` caching
of `assets/*`, with `no-cache` on `index.html`; a vendor chunk would then keep React and MUI cached
across deploys.
