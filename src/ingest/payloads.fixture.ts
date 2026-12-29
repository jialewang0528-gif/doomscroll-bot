import { createHmac } from "node:crypto";

// Shapes from Meta's documented examples. Replace with a scrubbed real delivery once one is recorded.
export const ACCOUNT = "17840000000000001";
export const OWNER = "900000000000000001";
export const STRANGER = "900000000000000002";
export const T0 = 1_767_000_000_000;

export const lookaside = (assetId: string, signature = "SIGNED") =>
  `https://lookaside.fbsbx.com/ig_messaging_cdn/?asset_id=${assetId}&signature=${signature}`;

export const reel = (videoId: string, title = "A caption", signature?: string) => ({
  type: "ig_reel", payload: { reel_video_id: videoId, title, url: lookaside(videoId, signature) },
});

export const dm = (mid: string, message: object, { from = OWNER, at = T0 } = {}) => ({
  sender: { id: from }, recipient: { id: ACCOUNT }, timestamp: at, message: { mid, ...message },
});

export const delivery = (...messaging: unknown[]) => ({
  object: "instagram", entry: [{ id: ACCOUNT, time: T0, messaging }],
});

export const sign = (body: string | Uint8Array, secret = "test-meta-app-secret-value") =>
  `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
