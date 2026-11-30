import Button from "@mui/material/Button";
import Card from "@mui/material/Card";
import CardActions from "@mui/material/CardActions";
import CardContent from "@mui/material/CardContent";
import Stack from "@mui/material/Stack";
import Typography from "@mui/material/Typography";
import { useEffect, useRef } from "react";
import { FailureAlert } from "../components/FailureAlert";
import { offerCta, offerTerms } from "../copy";
import type { State } from "../machine";
import { toSummaryView } from "../selectors";
import type { FlowActions } from "../use-cancellation-flow";

type OffersState = Extract<State, { status: "offers" | "accepting" }>;

export function OffersStep({ state, actions }: { state: OffersState; actions: FlowActions }) {
  const busy = state.status === "accepting";
  const pendingId = busy ? state.offer.id : null;
  const failure = state.status === "offers" ? state.failure : null;
  const view = toSummaryView(state.subscription);
  const buttons = useRef(new Map<string, HTMLButtonElement>());

  // After a failed accept (the rollback), put the focus back on the offer's button. The button was
  // disabled while loading, which made the browser drop the focus to the page.
  useEffect(() => {
    const retry = failure?.retry;
    if (retry?.kind === "accept") buttons.current.get(retry.offer.id)?.focus();
  }, [failure]);

  return (
    <>
      {failure !== null && (
        <FailureAlert failure={failure} onRetry={actions.retry} onDismiss={actions.dismissError} />
      )}
      <Typography sx={{ mb: 2 }}>Before you cancel, one of these might suit you better.</Typography>
      <Stack spacing={2} sx={{ mb: 3 }}>
        {state.offers.map((offer) => {
          const titleId = `offer-${offer.id}-title`;
          const termsId = `offer-${offer.id}-terms`;
          return (
            <Card
              key={offer.id}
              variant="outlined"
              component="section"
              aria-labelledby={titleId}
              data-testid={`offer-${offer.type}`}
            >
              <CardContent>
                <Typography id={titleId} component="h3" variant="h6">
                  {offer.title}
                </Typography>
                {offer.description !== null && (
                  <Typography color="text.secondary">{offer.description}</Typography>
                )}
                <Typography id={termsId} sx={{ mt: 1 }}>
                  {offerTerms(offer, view)}
                </Typography>
              </CardContent>
              <CardActions sx={{ px: 2, pb: 2 }}>
                <Button
                  variant="contained"
                  ref={(element: HTMLButtonElement | null) => {
                    if (element === null) buttons.current.delete(offer.id);
                    else buttons.current.set(offer.id, element);
                  }}
                  aria-describedby={termsId}
                  loading={pendingId === offer.id}
                  disabled={busy && pendingId !== offer.id}
                  onClick={() => actions.accept(offer.id)}
                >
                  {offerCta(offer)}
                </Button>
              </CardActions>
            </Card>
          );
        })}
      </Stack>
      <Stack direction="row" useFlexGap sx={{ gap: 2, flexWrap: "wrap" }}>
        <Button onClick={actions.decline} disabled={busy}>
          No thanks, continue to cancel
        </Button>
        <Button onClick={actions.keep} disabled={busy}>
          Keep my subscription
        </Button>
      </Stack>
    </>
  );
}
