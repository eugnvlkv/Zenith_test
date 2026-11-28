import type { Principal } from "../auth/principal";

declare global {
  namespace Express {
    interface Request {
      /** Set by authenticate(), only ever from a verified token. */
      auth?: Principal;
    }
  }
}

export {};
