import * as z from "zod";

// Branded ids: a plain string cannot be passed where a MerchantId is expected, so tenant scope can only
// come from values that went through these schemas (i.e. from a verified token).
export const MerchantId = z.uuid().brand<"MerchantId">();
export type MerchantId = z.infer<typeof MerchantId>;
export const SubscriberId = z.uuid().brand<"SubscriberId">();
export type SubscriberId = z.infer<typeof SubscriberId>;

/** The claims we accept once jose has verified the signature, issuer, audience and expiry. */
export const Claims = z.discriminatedUnion("role", [
  z.object({
    role: z.literal("merchant"),
    sub: z.string().min(1).max(128),
    merchant_id: MerchantId,
  }),
  z.object({ role: z.literal("subscriber"), sub: SubscriberId, merchant_id: MerchantId }),
]);

/** A merchant's staff member: sees the merchant's own data (e.g. orders). */
export interface MerchantPrincipal {
  readonly role: "merchant";
  readonly merchantId: MerchantId;
  readonly actorId: string;
}

/** An end customer of a merchant: sees only their own subscription. */
export interface SubscriberPrincipal {
  readonly role: "subscriber";
  readonly merchantId: MerchantId;
  readonly subscriberId: SubscriberId;
}

export type Principal = MerchantPrincipal | SubscriberPrincipal;
