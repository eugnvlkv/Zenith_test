import Alert from "@mui/material/Alert";
import Box from "@mui/material/Box";
import Skeleton from "@mui/material/Skeleton";
import Step from "@mui/material/Step";
import StepLabel from "@mui/material/StepLabel";
import Stepper from "@mui/material/Stepper";
import Typography from "@mui/material/Typography";
import { useEffect, useRef } from "react";
import { visuallyHidden } from "../../lib/a11y";
import { canceledMessage, stepHeading } from "./copy";
import type { State } from "./machine";
import type { Screen } from "./selectors";
import { ConfirmStep } from "./steps/ConfirmStep";
import { OffersStep } from "./steps/OffersStep";
import type { FlowActions } from "./use-cancellation-flow";

export interface FlowProps {
  readonly state: State;
  readonly screen: Screen;
  readonly actions: FlowActions;
}

/**
 * The steps below the summary (a lazy chunk). It mounts only after the subscriber starts a cancellation,
 * so moving the focus to each new screen's heading never steals it on page load.
 */
export default function CancellationFlow({ state, screen, actions }: FlowProps) {
  const heading = useRef<HTMLHeadingElement>(null);

  // A new screen: focus its heading, so keyboard and screen-reader users land where the content changed.
  // Accepting an offer stays on the same screen: a rollback moves the focus itself (OffersStep).
  useEffect(() => {
    heading.current?.focus();
  }, [screen]);

  if (state.status === "starting") {
    return <Skeleton variant="rounded" height={320} aria-hidden />;
  }

  const steps =
    (state.status === "offers" ||
      state.status === "accepting" ||
      state.status === "review" ||
      state.status === "confirming") &&
    state.offers.length > 0;

  return (
    <Box component="section" aria-labelledby="step-heading">
      {steps && (
        <Stepper
          activeStep={screen === "offers" ? 0 : 1}
          aria-label="Cancellation steps"
          sx={{ mb: 3 }}
        >
          {/* The step icons are hidden from screen readers: say which step is current, and done. */}
          <Step aria-current={screen === "offers" ? "step" : undefined}>
            <StepLabel>
              Options
              {screen !== "offers" && <Box sx={visuallyHidden}> (done)</Box>}
            </StepLabel>
          </Step>
          <Step aria-current={screen === "review" ? "step" : undefined}>
            <StepLabel>Confirm</StepLabel>
          </Step>
        </Stepper>
      )}
      <Typography
        id="step-heading"
        ref={heading}
        tabIndex={-1}
        component="h2"
        variant="h5"
        sx={{ mb: 2 }}
      >
        {stepHeading(state)}
      </Typography>

      {(state.status === "offers" || state.status === "accepting") && (
        <OffersStep state={state} actions={actions} />
      )}
      {(state.status === "review" || state.status === "confirming") && (
        <ConfirmStep state={state} actions={actions} />
      )}
      {/* role="none": the live region already reads the result out; an alert would read it twice. */}
      {state.status === "saved" && (
        <Alert severity="success" role="none">
          {state.offer.title} is applied. There is nothing else to do.
        </Alert>
      )}
      {state.status === "canceled" && (
        <Alert severity="info" role="none">
          {canceledMessage(state.subscription)}
        </Alert>
      )}
    </Box>
  );
}
