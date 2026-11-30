// MOCK — dev and test only. There is no identity provider in this project, so the local web app and the
// e2e test "log in" as one of these seeded demo subscribers (POST /dev/session). In production an IdP
// (e.g. Supabase Auth / OIDC) issues the tokens and these routes are never mounted.
//
// The ids mirror db/seed/001_core.sql: change both together.

export const PERSONA_KEYS = ["alice", "bob", "frank", "xavier"] as const;
export type PersonaKey = (typeof PERSONA_KEYS)[number];

export interface Persona {
  label: string;
  merchantId: string;
  subscriberId: string;
}

/** Acme Coffee Club: the merchant of most personas, and of the subscribers the e2e fixture creates. */
export const ACME_MERCHANT_ID = "a0000000-0000-4000-8000-000000000001";
const GLOBEX = "b0000000-0000-4000-8000-000000000001";

export const PERSONAS: Record<PersonaKey, Persona> = {
  alice: {
    label: "Alice · Acme Coffee Club · Pro, customer for 400 days",
    merchantId: ACME_MERCHANT_ID,
    subscriberId: "a2000000-0000-4000-8000-000000000001",
  },
  bob: {
    label: "Bob · Acme Coffee Club · Basic",
    merchantId: ACME_MERCHANT_ID,
    subscriberId: "a2000000-0000-4000-8000-000000000002",
  },
  frank: {
    label: "Frank · Acme Coffee Club · Pro, customer for 10 days",
    merchantId: ACME_MERCHANT_ID,
    subscriberId: "a2000000-0000-4000-8000-000000000006",
  },
  xavier: {
    label: "Xavier · Globex Fitness · Unlimited",
    merchantId: GLOBEX,
    subscriberId: "b2000000-0000-4000-8000-000000000001",
  },
};
