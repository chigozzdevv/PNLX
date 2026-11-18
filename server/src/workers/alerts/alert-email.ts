const RESEND_EMAILS_URL = "https://api.resend.com/emails";
const REQUEST_TIMEOUT_MS = 15_000;

export interface AlertEmailConfig {
  apiKey: string;
  from: string;
  to: string[];
}

export interface AlertMessage {
  idempotencyKey: string;
  subject: string;
  text: string;
}

export async function sendAlertEmail(config: AlertEmailConfig, message: AlertMessage): Promise<void> {
  if (!config.apiKey.trim() || /[\r\n]/.test(config.apiKey)) throw new Error("A valid Resend API key is required.");
  if (!config.from.trim() || /[\r\n]/.test(config.from) || config.to.length === 0 ||
      config.to.some((recipient) => !recipient || /[\r\n]/.test(recipient))) {
    throw new Error("An alert sender and recipients are required.");
  }
  if (!/^[\x21-\x7e]{1,256}$/.test(message.idempotencyKey)) throw new Error("Alert idempotency key is invalid.");
  let response: Response;
  try {
    response = await fetch(RESEND_EMAILS_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.apiKey}`,
        "Content-Type": "application/json",
        "Idempotency-Key": message.idempotencyKey,
      },
      body: JSON.stringify({ from: config.from, to: config.to, subject: message.subject, text: message.text }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch {
    throw new Error("Resend alert request failed before a response was received.");
  }
  await response.body?.cancel();
  // Provider error bodies can echo the recipient or the key, so only the status is reported.
  if (!response.ok) throw new Error(`Resend alert request failed (HTTP ${response.status}).`);
}
