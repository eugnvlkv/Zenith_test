import Card from "@mui/material/Card";
import CardContent from "@mui/material/CardContent";
import Chip from "@mui/material/Chip";
import Stack from "@mui/material/Stack";
import Typography from "@mui/material/Typography";
import { discountLabel, nextChargeLine, planPrice, statusLabel } from "../copy";
import type { SummaryView } from "../selectors";

/** The card and its loading skeleton share this height, so nothing below moves when data arrives. */
export const SUMMARY_MIN_HEIGHT = 156;

export function SubscriptionSummaryCard({
  view,
  optimistic,
}: {
  view: SummaryView;
  /** true while an accepted offer is shown before the server has confirmed it. */
  optimistic: boolean;
}) {
  return (
    <Card
      variant="outlined"
      component="section"
      aria-labelledby="summary-title"
      aria-busy={optimistic}
      data-testid="summary"
      sx={{ mb: 3, minHeight: SUMMARY_MIN_HEIGHT }}
    >
      <CardContent>
        <Typography id="summary-title" component="h2" variant="h6">
          {view.planName} plan
        </Typography>
        <Typography color="text.secondary">{planPrice(view)}</Typography>
        <Stack direction="row" useFlexGap sx={{ gap: 1, flexWrap: "wrap", my: 1.5 }}>
          <Chip size="small" label={statusLabel(view.status)} />
          {view.discount !== null && (
            <Chip
              size="small"
              color="success"
              label={discountLabel(view.discount)}
              data-testid="discount-chip"
            />
          )}
          {optimistic && (
            <Chip
              size="small"
              variant="outlined"
              label="Applying..."
              data-testid="optimistic-chip"
            />
          )}
        </Stack>
        <Typography data-testid="next-charge">{nextChargeLine(view)}</Typography>
      </CardContent>
    </Card>
  );
}
