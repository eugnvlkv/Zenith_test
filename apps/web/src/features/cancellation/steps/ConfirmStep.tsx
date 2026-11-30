import { CANCELLATION_REASON_CODES } from "@zenith/shared";
import Button from "@mui/material/Button";
import FormControl from "@mui/material/FormControl";
import FormControlLabel from "@mui/material/FormControlLabel";
import FormLabel from "@mui/material/FormLabel";
import InputLabel from "@mui/material/InputLabel";
import OutlinedInput from "@mui/material/OutlinedInput";
import Radio from "@mui/material/Radio";
import RadioGroup from "@mui/material/RadioGroup";
import Stack from "@mui/material/Stack";
import Typography from "@mui/material/Typography";
import { useState } from "react";
import { FailureAlert } from "../components/FailureAlert";
import { REASON_LABELS } from "../copy";
import type { ReasonDraft, State } from "../machine";
import type { FlowActions } from "../use-cancellation-flow";

type ConfirmState = Extract<State, { status: "review" | "confirming" }>;

const MAX_REASON_LENGTH = 500; // the API's limit

export function ConfirmStep({ state, actions }: { state: ConfirmState; actions: FlowActions }) {
  // The draft lives here, not in the machine: typing re-renders this form only, not the whole page.
  const [reason, setReason] = useState<ReasonDraft>(() =>
    state.status === "confirming" ? state.reason : { code: null, text: "" },
  );
  const busy = state.status === "confirming";
  const failure = state.status === "review" ? state.failure : null;

  return (
    <form
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        actions.confirm(reason);
      }}
    >
      {failure !== null && (
        <FailureAlert
          failure={failure}
          // "Try again" sends what the form shows now. CONFIRM keeps the key when the reason is the
          // same and takes a new one when it was edited; a resync ("Refresh") stays a plain retry.
          onRetry={
            failure.retry?.kind === "confirm" ? () => actions.confirm(reason) : actions.retry
          }
          onDismiss={actions.dismissError}
        />
      )}
      <Typography sx={{ mb: 2 }}>
        Canceling ends your {state.subscription.plan.name} plan now, and you won&apos;t be charged
        again.
      </Typography>

      <FormControl component="fieldset" disabled={busy} sx={{ mb: 2 }}>
        <FormLabel component="legend">Why are you leaving? (optional)</FormLabel>
        <RadioGroup
          name="reason"
          value={reason.code ?? ""}
          onChange={(_event, value) => {
            const code = CANCELLATION_REASON_CODES.find((candidate) => candidate === value) ?? null;
            setReason((draft) => ({ ...draft, code }));
          }}
        >
          {CANCELLATION_REASON_CODES.map((code) => (
            <FormControlLabel
              key={code}
              value={code}
              control={<Radio />}
              label={REASON_LABELS[code]}
            />
          ))}
        </RadioGroup>
      </FormControl>

      <FormControl fullWidth disabled={busy} sx={{ mb: 3 }}>
        <InputLabel htmlFor="reason-text">Anything else we should know? (optional)</InputLabel>
        <OutlinedInput
          id="reason-text"
          label="Anything else we should know? (optional)"
          multiline
          minRows={3}
          value={reason.text}
          onChange={(event) => setReason((draft) => ({ ...draft, text: event.target.value }))}
          slotProps={{ input: { maxLength: MAX_REASON_LENGTH } }}
        />
      </FormControl>

      <Stack direction="row" useFlexGap sx={{ gap: 2, flexWrap: "wrap" }}>
        <Button type="submit" variant="contained" color="error" loading={busy}>
          Confirm cancellation
        </Button>
        {state.offers.length > 0 && (
          <Button onClick={actions.back} disabled={busy}>
            Back to options
          </Button>
        )}
        <Button onClick={actions.keep} disabled={busy}>
          Keep my subscription
        </Button>
      </Stack>
    </form>
  );
}
