// Object storage on Garage (S3-compatible, self-hosted single Rust binary).
//
// DORMANT capability — like the OTEL instrumentation, this costs nothing until
// configured: `storageConfigured()` is false (and nothing connects) unless the
// S3_* env vars are set. Run `npm run storage:up` to boot + bootstrap a
// local Garage and write those vars into .env.
//
// Garage speaks the S3 API, so we use the AWS S3 SDK pointed at S3_ENDPOINT
// with path-style addressing (Garage does not do virtual-host buckets by
// default). Deps `@aws-sdk/client-s3` + `@aws-sdk/s3-request-presigner` are
// justified: a maintained S3 client is far safer than hand-rolling SigV4.
//
// Security posture:
//   - Object keys are RANDOM (generateStorageKey), never the user filename.
//   - Browsers upload directly to Garage via a short-TTL presigned PUT URL, so
//     large files don't stream through the app.
//   - getObjectStream proxies bytes THROUGH the app (with HTTP range) so Garage
//     can stay private and per-object access stays under app control.

import { randomBytes } from "node:crypto";
import { Readable } from "node:stream";
import {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  DeleteObjectCommand,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { instrumentDependency } from "~/lib/metrics.server";

// Every network round-trip to Garage goes through instrumentDependency("s3", op)
// so dependency_request_duration_seconds shows storage latency + error rate. `op`
// is a closed set — "get" | "head" | "delete" — never a key or bucket (cardinality
// rule). presignUpload is NOT wrapped: signing is local crypto, no S3 call.
const DEP = "s3";

const ENDPOINT = process.env.S3_ENDPOINT ?? "";
const REGION = process.env.S3_REGION ?? "garage";
const BUCKET = process.env.S3_BUCKET ?? "app";
const ACCESS_KEY_ID = process.env.S3_ACCESS_KEY_ID ?? "";
const SECRET_ACCESS_KEY = process.env.S3_SECRET_ACCESS_KEY ?? "";

/** Whether object storage is configured (endpoint + credentials present). */
export function storageConfigured(): boolean {
  return Boolean(ENDPOINT && ACCESS_KEY_ID && SECRET_ACCESS_KEY);
}

let _client: S3Client | null = null;
function client(): S3Client {
  if (!storageConfigured()) {
    throw new Error("Object storage is not configured (run `npm run storage:up` or set S3_*).");
  }
  if (!_client) {
    _client = new S3Client({
      endpoint: ENDPOINT,
      region: REGION,
      forcePathStyle: true, // Garage uses path-style bucket addressing
      // GOTCHA: the AWS SDK now injects a default CRC32 checksum that Garage
      // rejects on presigned PUTs ("InvalidDigest"). Only compute checksums when
      // an API genuinely requires one — restores S3 compatibility with Garage.
      requestChecksumCalculation: "WHEN_REQUIRED",
      responseChecksumValidation: "WHEN_REQUIRED",
      credentials: { accessKeyId: ACCESS_KEY_ID, secretAccessKey: SECRET_ACCESS_KEY },
    });
  }
  return _client;
}

/** Generate a random, unguessable object key (never derived from the filename). */
export function generateStorageKey(): string {
  return randomBytes(24).toString("hex");
}

/**
 * Whether an S3 error means the storage backend is UNREACHABLE (the shared dev
 * Garage is down, DNS/connection failure, timeout) — as opposed to a normal S3
 * response like 404/403. Lets routes return a friendly 503 instead of a raw 500
 * so the UI degrades gracefully when storage is offline.
 */
export function isStorageUnavailable(error: unknown): boolean {
  const codes = new Set([
    "ECONNREFUSED",
    "ENOTFOUND",
    "ETIMEDOUT",
    "ECONNRESET",
    "EAI_AGAIN",
    "EPIPE",
    "EHOSTUNREACH",
  ]);
  // Walk the cause chain — the AWS SDK wraps the underlying Node socket error.
  let e: unknown = error;
  for (let depth = 0; e && typeof e === "object" && depth < 5; depth++) {
    const o = e as { name?: string; code?: string; errno?: string; cause?: unknown };
    if ((o.code && codes.has(o.code)) || (o.errno && codes.has(o.errno))) return true;
    if (o.name === "TimeoutError" || o.name === "AbortError") return true;
    e = o.cause;
  }
  return false;
}

/** A short-TTL presigned PUT URL the browser uses to upload bytes directly. */
export async function presignUpload(
  key: string,
  contentType: string,
  expiresInSeconds = 600,
): Promise<string> {
  const cmd = new PutObjectCommand({ Bucket: BUCKET, Key: key, ContentType: contentType });
  return getSignedUrl(client(), cmd, { expiresIn: expiresInSeconds });
}

/** Read the first `n` bytes of an object (e.g. for server-side magic-byte checks). */
export async function readHeadBytes(key: string, n = 64): Promise<Uint8Array> {
  const res = await instrumentDependency(DEP, "get", () =>
    client().send(new GetObjectCommand({ Bucket: BUCKET, Key: key, Range: `bytes=0-${n - 1}` })),
  );
  const body = res.Body as Readable | undefined;
  if (!body) return new Uint8Array();
  const chunks: Buffer[] = [];
  for await (const chunk of body) chunks.push(Buffer.from(chunk));
  return new Uint8Array(Buffer.concat(chunks));
}

export interface ObjectStream {
  body: ReadableStream;
  contentLength?: number;
  contentRange?: string;
  /** 206 when a range was served, else 200. */
  status: number;
}

/**
 * Fetch an object for proxy-streaming through the app, honoring an optional HTTP
 * Range header (so <video> seeking and range requests work). Returns a web
 * ReadableStream ready to put in a Response.
 */
export async function getObjectStream(
  key: string,
  rangeHeader?: string | null,
): Promise<ObjectStream> {
  // Timed to first byte (the send resolves once headers arrive); the body streams
  // to the client afterwards and is not part of the measured duration.
  const res = await instrumentDependency(DEP, "get", () =>
    client().send(
      new GetObjectCommand({ Bucket: BUCKET, Key: key, Range: rangeHeader ?? undefined }),
    ),
  );
  const node = res.Body as Readable;
  return {
    body: Readable.toWeb(node) as ReadableStream,
    contentLength: res.ContentLength,
    contentRange: res.ContentRange,
    status: res.ContentRange ? 206 : 200,
  };
}

/** Read an entire object into memory (small files served once). */
export async function getObjectBytes(key: string): Promise<Uint8Array> {
  const res = await instrumentDependency(DEP, "get", () =>
    client().send(new GetObjectCommand({ Bucket: BUCKET, Key: key })),
  );
  const body = res.Body as Readable | undefined;
  if (!body) return new Uint8Array();
  const chunks: Buffer[] = [];
  for await (const chunk of body) chunks.push(Buffer.from(chunk));
  return new Uint8Array(Buffer.concat(chunks));
}

/** The stored size of an object in bytes, or null if it doesn't exist. */
export async function objectSize(key: string): Promise<number | null> {
  try {
    // Recorded as an error (then swallowed) when the key is missing — a 404 from
    // HEAD is still a failed round-trip from the dependency's point of view.
    const res = await instrumentDependency(DEP, "head", () =>
      client().send(new HeadObjectCommand({ Bucket: BUCKET, Key: key })),
    );
    return res.ContentLength ?? null;
  } catch {
    return null;
  }
}

/** Delete an object. Best-effort; resolves even if the key is already gone. */
export async function deleteObject(key: string): Promise<void> {
  await instrumentDependency(DEP, "delete", () =>
    client().send(new DeleteObjectCommand({ Bucket: BUCKET, Key: key })),
  ).catch(() => {});
}
