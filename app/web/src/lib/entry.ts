// Запросы входа с панели, открытой издалека, и вызов отпечатка. Идут мимо обёртки away.ts: они сами и есть ответ на отказ по входу.

/** fetch браузера до обёртки. */
export const plain: typeof fetch = typeof window === "undefined" ? fetch : window.fetch.bind(window);

/** Где стоит вход этого браузера (Entry в core/remote/login.ts). */
export type EntryState = "in" | "waits" | "locked" | "out";

/** Спросить адрес входа. Нет связи с домом — исключение. */
export async function enter<T extends object>(path: string, body: object = {}): Promise<{ status: number; body: Partial<T> & { error?: string; state?: EntryState } }> {
  const r = await plain(`/auth/${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { status: r.status, body: await r.json().catch(() => ({})) };
}

const bytes = (s: string) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
export const base64 = (b: ArrayBuffer | Uint8Array) => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

/** Вызов passkey, каким его прислало ядро. */
export interface Challenge {
  challenge: string;
  rpId: string;
  timeout?: number;
  allowCredentials?: { id: string; transports?: string[] }[];
}

/** Отпечаток, Face ID или код блокировки в ответ на этот вызов. null — человек отменил или браузер не дал. */
export async function finger(o: Challenge, signal?: AbortSignal): Promise<object | null> {
  let c: PublicKeyCredential | null;
  try {
    c = (await navigator.credentials.get({
      signal,
      publicKey: { challenge: bytes(o.challenge), rpId: o.rpId, timeout: o.timeout, userVerification: "required", allowCredentials: (o.allowCredentials ?? []).map((x) => ({ type: "public-key" as const, id: bytes(x.id), transports: x.transports as AuthenticatorTransport[] })) },
    })) as PublicKeyCredential | null;
  } catch {
    return null;
  }
  if (!c) return null;
  const r = c.response as AuthenticatorAssertionResponse;
  return {
    id: c.id, rawId: base64(c.rawId), type: c.type, clientExtensionResults: c.getClientExtensionResults(),
    response: { clientDataJSON: base64(r.clientDataJSON), authenticatorData: base64(r.authenticatorData), signature: base64(r.signature), ...(r.userHandle?.byteLength ? { userHandle: base64(r.userHandle) } : {}) },
  };
}
