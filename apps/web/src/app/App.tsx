import Container from "@mui/material/Container";
import Typography from "@mui/material/Typography";
import { lazy, Suspense, useSyncExternalStore } from "react";
import { cancellationApi } from "../features/cancellation/api";
import { CancellationPage } from "../features/cancellation/CancellationPage";
import { createApiClient } from "../lib/api-client";
import { session } from "../lib/session";

const api = cancellationApi(
  createApiClient({ getToken: session.get, onUnauthorized: session.clear }),
);

// Dev server only: signs in as a seeded demo subscriber. import.meta.env.DEV is a build-time constant,
// so a production build does not contain this code at all.
const DevSignIn = import.meta.env.DEV ? lazy(() => import("../dev/DevSignIn")) : null;

export function App() {
  const token = useSyncExternalStore(session.subscribe, session.get);
  // A new token (another subscriber) starts the page from scratch.
  if (token !== null) return <CancellationPage key={token} api={api} />;
  if (DevSignIn !== null) {
    return (
      <Suspense fallback={null}>
        <DevSignIn />
      </Suspense>
    );
  }
  return (
    <Container component="main" maxWidth="sm" sx={{ py: 4 }}>
      <Typography component="h1" variant="h4" sx={{ mb: 2 }}>
        Your subscription
      </Typography>
      <Typography>You are signed out. Sign in to manage your subscription.</Typography>
    </Container>
  );
}
