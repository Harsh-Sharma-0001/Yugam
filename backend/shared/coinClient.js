import crypto from "crypto";

const COIN_CLIENT_TIMEOUT_MS = 10_000;

function getAuthBaseUrl() {
  return (process.env.AUTH_SERVICE_URL || "http://localhost:8001").replace(/\/+$/, "");
}

function buildInternalHeaders(requestId) {
  const headers = {
    "Content-Type": "application/json",
    "x-internal-service-key": process.env.INTERNAL_SERVICE_SECRET || "",
  };
  if (requestId) {
    headers["x-request-id"] = String(requestId);
  }
  return headers;
}

export const deductCoins = async ({
  userId,
  action,
  reservationId = crypto.randomUUID(),
  sessionId,
  requestId,
  fetchFn = globalThis.fetch,
}) => {
  const response = await fetchFn(`${getAuthBaseUrl()}/internal/coins/deduct`, {
    method: "POST",
    headers: buildInternalHeaders(requestId),
    body: JSON.stringify({
      userId,
      action,
      reservationId,
      sessionId,
    }),
    signal: AbortSignal.timeout(COIN_CLIENT_TIMEOUT_MS),
  });

  const data = await response.json().catch(() => ({}));

  if (!response.ok) {
    const error = new Error(data.message || "Failed to deduct coins");
    error.status = response.status;
    error.data = data;
    throw error;
  }

  return { ...data, reservationId };
};

export const refundCoins = async ({
  userId,
  action,
  reservationId,
  sessionId,
  requestId,
  fetchFn = globalThis.fetch,
}) => {
  try {
    const response = await fetchFn(`${getAuthBaseUrl()}/internal/coins/refund`, {
      method: "POST",
      headers: buildInternalHeaders(requestId),
      body: JSON.stringify({
        userId,
        action,
        reservationId,
        sessionId,
      }),
      signal: AbortSignal.timeout(COIN_CLIENT_TIMEOUT_MS),
    });

    const data = await response.json().catch(() => null);
    if (!response.ok || !data || data.success !== true) {
      console.warn("[CoinClient] Refund rejected by Auth Service", {
        status: response.status,
        action,
      });
      return null;
    }

    return { ...data, ok: true, success: true };
  } catch (err) {
    console.error("[CoinClient] Automatic coin refund request failed", {
      action,
      error: err?.name || err?.message || "UnknownError",
    });
    return null;
  }
};

export const getCoinBalance = async ({
  userId,
  requestId,
  fetchFn = globalThis.fetch,
}) => {
  if (!userId) {
    throw new Error("userId is required to fetch coin balance");
  }

  const response = await fetchFn(
    `${getAuthBaseUrl()}/internal/user/${encodeURIComponent(String(userId))}`,
    {
      method: "GET",
      headers: buildInternalHeaders(requestId),
      signal: AbortSignal.timeout(COIN_CLIENT_TIMEOUT_MS),
    }
  );

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(data.message || "Failed to fetch coin balance");
    error.status = response.status;
    error.data = data;
    throw error;
  }

  return Number(data?.user?.interviewCoin ?? 0);
};
