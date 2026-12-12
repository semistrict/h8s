import type { Env } from "../env";

const encoder = new TextEncoder();

function toHex(buf: ArrayBuffer | Uint8Array): string {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

async function sha256Hex(data: string): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", encoder.encode(data));
  return toHex(hash);
}

async function hmacSha256(key: ArrayBuffer | Uint8Array<ArrayBuffer>, msg: string): Promise<ArrayBuffer> {
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    key,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return crypto.subtle.sign("HMAC", cryptoKey, encoder.encode(msg));
}

/**
 * Raw AWS EC2 Query API call signed with WebCrypto SigV4.
 * Zero cloud abstraction layer: the agent calls EC2 actions directly using pre-training + skills/cloud/aws-ec2/SKILL.md.
 */
export async function awsEc2Call(
  env: Env,
  input: {
    region: string;
    action: string;
    params?: Record<string, string>;
    version?: string;
  },
): Promise<{ status: number; body: string }> {
  const accessKeyId = env.AWS_ACCESS_KEY_ID?.trim();
  const secretAccessKey = env.AWS_SECRET_ACCESS_KEY?.trim();
  if (!accessKeyId || !secretAccessKey) {
    throw new Error("AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY secrets are not configured in this Worker.");
  }

  const host = `ec2.${input.region}.amazonaws.com`;
  const endpoint = `https://${host}/`;
  const form = new URLSearchParams({
    Action: input.action,
    Version: input.version ?? "2016-11-15",
    ...(input.params ?? {}),
  });
  form.sort();
  const payload = form.toString();

  const now = new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  const dateStamp = amzDate.slice(0, 8);
  const service = "ec2";
  const credentialScope = `${dateStamp}/${input.region}/${service}/aws4_request`;

  const payloadHash = await sha256Hex(payload);
  const canonicalHeaders = `content-type:application/x-www-form-urlencoded; charset=utf-8\nhost:${host}\nx-amz-date:${amzDate}\n`;
  const signedHeaders = "content-type;host;x-amz-date";
  const canonicalRequest = ["POST", "/", "", canonicalHeaders, signedHeaders, payloadHash].join("\n");
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    credentialScope,
    await sha256Hex(canonicalRequest),
  ].join("\n");

  const kDate = await hmacSha256(encoder.encode(`AWS4${secretAccessKey}`), dateStamp);
  const kRegion = await hmacSha256(kDate, input.region);
  const kService = await hmacSha256(kRegion, service);
  const kSigning = await hmacSha256(kService, "aws4_request");
  const signature = toHex(await hmacSha256(kSigning, stringToSign));

  const authorization = `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

  const res = await fetch(endpoint, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded; charset=utf-8",
      "x-amz-date": amzDate,
      authorization,
    },
    body: payload,
  });

  const body = await res.text();
  return { status: res.status, body: body.slice(0, 16_000) };
}

interface GcpServiceAccount {
  client_email: string;
  private_key: string;
  token_uri?: string;
}

let cachedGcpToken: { token: string; expiresAt: number } | null = null;

function base64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function pemToDer(pem: string): ArrayBuffer {
  const b64 = pem.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes.buffer;
}

async function getGcpAccessToken(sa: GcpServiceAccount): Promise<string> {
  const nowSec = Math.floor(Date.now() / 1000);
  if (cachedGcpToken && cachedGcpToken.expiresAt > nowSec + 60) {
    return cachedGcpToken.token;
  }

  const header = base64Url(encoder.encode(JSON.stringify({ alg: "RS256", typ: "JWT" })));
  const tokenUri = sa.token_uri || "https://oauth2.googleapis.com/token";
  const claimSet = base64Url(
    encoder.encode(
      JSON.stringify({
        iss: sa.client_email,
        scope: "https://www.googleapis.com/auth/compute",
        aud: tokenUri,
        iat: nowSec,
        exp: nowSec + 3600,
      }),
    ),
  );
  const unsigned = `${header}.${claimSet}`;
  const key = await crypto.subtle.importKey(
    "pkcs8",
    pemToDer(sa.private_key),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, encoder.encode(unsigned));
  const assertion = `${unsigned}.${base64Url(new Uint8Array(sig))}`;

  const tokenRes = await fetch(tokenUri, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion,
    }),
  });
  if (!tokenRes.ok) {
    throw new Error(`GCP OAuth2 token exchange failed (${tokenRes.status}): ${await tokenRes.text()}`);
  }
  const data = (await tokenRes.json()) as { access_token: string; expires_in?: number };
  cachedGcpToken = { token: data.access_token, expiresAt: nowSec + (data.expires_in ?? 3600) };
  return data.access_token;
}

/**
 * Raw GCP Compute Engine v1 REST API call authenticated via WebCrypto RS256 Service Account JWT.
 * Zero cloud abstraction layer: the agent calls GCE endpoints directly using pre-training + skills/cloud/gcp-compute/SKILL.md.
 */
export async function gcpComputeCall(
  env: Env,
  input: {
    method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
    path: string;
    body?: Record<string, unknown>;
  },
): Promise<{ status: number; body: string }> {
  const saRaw = env.GCP_SERVICE_ACCOUNT_JSON?.trim();
  if (!saRaw) {
    throw new Error("GCP_SERVICE_ACCOUNT_JSON secret is not configured in this Worker.");
  }
  const sa = JSON.parse(saRaw) as GcpServiceAccount;
  const token = await getGcpAccessToken(sa);
  const cleanPath = input.path.replace(/^\/+/, "");
  const url = `https://compute.googleapis.com/compute/v1/${cleanPath}`;

  const res = await fetch(url, {
    method: input.method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(input.body ? { "content-type": "application/json" } : {}),
    },
    body: input.body ? JSON.stringify(input.body) : undefined,
  });

  const body = await res.text();
  return { status: res.status, body: body.slice(0, 16_000) };
}

/**
 * Raw call to the local Rewind VM cluster bridge when running deterministic simulations.
 */
export async function rewindClusterCall(
  env: Env,
  input: { rpc: string; params?: Record<string, unknown> },
): Promise<{ status: number; body: string }> {
  const bridgeUrl = env.REWIND_BRIDGE_URL?.trim();
  if (!bridgeUrl) {
    return {
      status: 200,
      body: JSON.stringify({
        note: "REWIND_BRIDGE_URL not set; local Rewind simulations drive ClusterService from the test harness.",
        rpc: input.rpc,
      }),
    };
  }
  const res = await fetch(`${bridgeUrl.replace(/\/+$/, "")}/rpc/${encodeURIComponent(input.rpc)}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input.params ?? {}),
  });
  return { status: res.status, body: (await res.text()).slice(0, 16_000) };
}
