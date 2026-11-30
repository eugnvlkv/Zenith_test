import Alert from "@mui/material/Alert";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import Container from "@mui/material/Container";
import Skeleton from "@mui/material/Skeleton";
import Typography from "@mui/material/Typography";
import { lazy, Suspense, useEffect, useRef } from "react";
import { visuallyHidden } from "../../lib/a11y";
import type { CancellationApi } from "./api";
import type { FlowProps } from "./CancellationFlow";
import { FailureAlert } from "./components/FailureAlert";
import { SUMMARY_MIN_HEIGHT, SubscriptionSummaryCard } from "./components/SubscriptionSummaryCard";
import { announcement } from "./copy";
import { selectScreen, selectSummary } from "./selectors";
import { useCancellationFlow } from "./use-cancellation-flow";

// The steps of the flow are a separate chunk: the first paint needs only the heading and the summary.
const loadFlow = () => import("./CancellationFlow");
// If the chunk cannot be loaded (offline, or replaced by a deploy), say so instead of a blank page.
const CancellationFlow = lazy(() => loadFlow().catch(() => ({ default: FlowLoadFailed })));
const prefetchFlow = () => void loadFlow().catch(() => undefined);

function FlowLoadFailed(_props: FlowProps) {
  return (
    <Alert
      severity="error"
      action={
        <Button color="inherit" size="small" onClick={() => window.location.reload()}>
          Reload
        </Button>
      }
    >
      This part of the page could not be loaded. Reload the page to continue.
    </Alert>
  );
}

/** The focused control is gone (removed, or disabled while its request runs). */
function focusIsLost(): boolean {
  const active = document.activeElement;
  return (
    active === null ||
    active === document.body ||
    !active.isConnected ||
    (active instanceof HTMLButtonElement && active.disabled)
  );
}

export function CancellationPage({ api }: { api: CancellationApi }) {
  const { state, actions, touched } = useCancellationFlow(api);
  const summary = selectSummary(state);
  const screen = selectScreen(state);
  const pageHeading = useRef<HTMLHeadingElement>(null);

  // Fetch the flow's chunk once the page has settled, so "Cancel subscription" never waits for it.
  useEffect(() => {
    if (state.status !== "idle") return;
    const timer = setTimeout(prefetchFlow, 1000);
    return () => clearTimeout(timer);
  }, [state.status]);

  // Keyboard and screen-reader users must never be dropped at the top of the page: when the control
  // they used goes away (Keep, Dismiss, a request that disables its button), the focus moves to the
  // heading of what is on screen now. The flow's own moves (a new screen, a rollback) run first, as child
  // effects, and leave nothing to do here. Never on the first load: nothing was focused yet.
  useEffect(() => {
    if (!touched || !focusIsLost()) return;
    (document.getElementById("step-heading") ?? pageHeading.current)?.focus();
  }, [state, touched]);

  return (
    <Container component="main" maxWidth="sm" sx={{ py: 4 }}>
      <Typography ref={pageHeading} tabIndex={-1} component="h1" variant="h4" sx={{ mb: 3 }}>
        Your subscription
      </Typography>

      {summary !== null ? (
        <SubscriptionSummaryCard view={summary.view} optimistic={summary.optimistic} />
      ) : state.status === "loading" ? (
        <Skeleton variant="rounded" height={SUMMARY_MIN_HEIGHT} sx={{ mb: 3 }} aria-hidden />
      ) : null}

      {state.status === "load_failed" && (
        <FailureAlert failure={state.failure} onRetry={actions.retry} />
      )}

      {state.status === "idle" && (
        <>
          {state.failure !== null && (
            <FailureAlert
              failure={state.failure}
              onRetry={actions.retry}
              onDismiss={actions.dismissError}
            />
          )}
          <Button
            variant="outlined"
            color="error"
            onClick={actions.start}
            onFocus={prefetchFlow}
            onPointerEnter={prefetchFlow}
          >
            Cancel subscription
          </Button>
        </>
      )}

      {screen !== null && (
        <Suspense fallback={<Skeleton variant="rounded" height={320} aria-hidden />}>
          <CancellationFlow state={state} screen={screen} actions={actions} />
        </Suspense>
      )}

      {/* One live region for the whole flow: it reads out progress ("Applying...", "applied."). */}
      <Box role="status" sx={visuallyHidden}>
        {announcement(state)}
      </Box>
    </Container>
  );
}
