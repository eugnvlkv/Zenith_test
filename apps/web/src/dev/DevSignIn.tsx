import Alert from "@mui/material/Alert";
import Container from "@mui/material/Container";
import Typography from "@mui/material/Typography";
import { useEffect, useState } from "react";
import { session } from "../lib/session";

// MOCK, dev server only (README: Honest mocks). There is no identity provider: sign in as the seeded demo
// subscriber Alice through the API's dev endpoint. Production builds do not include this file.
const PERSONA = "alice";

export default function DevSignIn() {
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    fetch("/dev/session", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ persona: PERSONA }),
      signal: controller.signal,
    })
      .then(async (response) => {
        if (!response.ok) throw new Error(`POST /dev/session answered ${response.status}`);
        const body = (await response.json()) as { token?: unknown };
        if (typeof body.token !== "string") throw new Error("POST /dev/session returned no token");
        session.set(body.token);
      })
      .catch((cause: unknown) => {
        if (!controller.signal.aborted) setError(String(cause));
      });
    return () => controller.abort();
  }, []);

  return (
    <Container component="main" maxWidth="sm" sx={{ py: 4 }}>
      <Typography component="h1" variant="h4" sx={{ mb: 2 }}>
        Your subscription
      </Typography>
      {error === null ? (
        <Typography>Signing in as the demo subscriber Alice...</Typography>
      ) : (
        <Alert severity="error">
          Dev sign-in failed ({error}). Start the API with `yarn dev` (ENABLE_DEV_ROUTES=true in
          .env) and seed the database with `yarn db:reset`.
        </Alert>
      )}
    </Container>
  );
}
