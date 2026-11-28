// Local developer tool: prints a short-lived token. Explicit tenant ids are fine here, never over HTTP.
import { parseArgs } from "node:util";
import * as z from "zod";
import { MerchantId, SubscriberId, type Principal } from "../src/auth/principal";
import { mintToken } from "../src/auth/tokens";
import { loadConfig } from "../src/config";
import { PERSONA_KEYS, PERSONAS } from "../src/dev/mock-personas";

const USAGE = `usage:
  yarn token --persona <${PERSONA_KEYS.join("|")}>
  yarn token --role merchant --merchant <uuid>
  yarn token --role subscriber --merchant <uuid> --subscriber <uuid>`;

function principalFrom(args: string[]): Principal {
  const { values } = parseArgs({
    args,
    options: {
      persona: { type: "string" },
      role: { type: "string" },
      merchant: { type: "string" },
      subscriber: { type: "string" },
    },
  });
  if (values.persona !== undefined) {
    const persona = z.enum(PERSONA_KEYS).safeParse(values.persona);
    if (!persona.success) throw new Error(USAGE);
    const p = PERSONAS[persona.data];
    return {
      role: "subscriber",
      merchantId: MerchantId.parse(p.merchantId),
      subscriberId: SubscriberId.parse(p.subscriberId),
    };
  }
  if (values.role === "merchant") {
    return { role: "merchant", merchantId: MerchantId.parse(values.merchant), actorId: "dev-cli" };
  }
  if (values.role === "subscriber") {
    return {
      role: "subscriber",
      merchantId: MerchantId.parse(values.merchant),
      subscriberId: SubscriberId.parse(values.subscriber),
    };
  }
  throw new Error(USAGE);
}

try {
  const config = loadConfig(process.env);
  if (config.nodeEnv === "production") throw new Error("refusing to mint tokens in production");
  const { token } = await mintToken(config.auth, principalFrom(process.argv.slice(2)));
  console.log(token);
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
}
