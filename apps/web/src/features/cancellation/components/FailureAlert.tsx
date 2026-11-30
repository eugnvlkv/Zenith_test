import Alert from "@mui/material/Alert";
import Button from "@mui/material/Button";
import { failureMessage } from "../copy";
import type { Failure } from "../machine";

/** An error alert (role="alert": read out at once) with what the subscriber can do about it. */
export function FailureAlert({
  failure,
  onRetry,
  onDismiss,
}: {
  failure: Failure;
  onRetry: () => void;
  onDismiss?: () => void;
}) {
  const { retry } = failure;
  return (
    <Alert
      severity="error"
      sx={{ mb: 2 }}
      action={
        <>
          {retry !== null && (
            <Button color="inherit" size="small" onClick={onRetry}>
              {retry.kind === "load" ? "Refresh" : "Try again"}
            </Button>
          )}
          {onDismiss !== undefined && (
            <Button color="inherit" size="small" onClick={onDismiss}>
              Dismiss
            </Button>
          )}
        </>
      }
    >
      {failureMessage(failure)}
    </Alert>
  );
}
