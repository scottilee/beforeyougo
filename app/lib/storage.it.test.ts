import { describe, it, expect } from "vitest";

import {
  generateStorageKey,
  presignUpload,
  readHeadBytes,
  objectSize,
  getObjectBytes,
  getObjectStream,
  deleteObject,
  storageConfigured,
} from "~/lib/storage.server";

// Live integration against a real S3 backend (the shared dev Garage). Gated
// behind GARAGE_TEST so it never runs in the default suite. Bring up the shared
// Garage from the infrastructure repo, then run:
//   docker compose -f dev/docker-compose.yml --profile storage up -d garage
//   bash dev/garage-init.sh beforeyougo
//   GARAGE_TEST=1 S3_ENDPOINT=http://127.0.0.1:3900 S3_REGION=garage \
//     S3_BUCKET=beforeyougo S3_ACCESS_KEY_ID=... S3_SECRET_ACCESS_KEY=... \
//     npx vitest run app/lib/storage.it.test.ts
const enabled = !!process.env.GARAGE_TEST && storageConfigured();

async function streamToBytes(stream: ReadableStream): Promise<Uint8Array> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) chunks.push(value);
  }
  return new Uint8Array(Buffer.concat(chunks.map((c) => Buffer.from(c))));
}

describe.skipIf(!enabled)("Garage storage (live)", () => {
  it("round-trips: presign PUT, head, size, full read, range read, delete", async () => {
    const key = generateStorageKey();
    const payload = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);

    const url = await presignUpload(key, "image/png");
    const put = await fetch(url, {
      method: "PUT",
      body: payload,
      headers: { "Content-Type": "image/png" },
    });
    expect(put.ok).toBe(true);

    const head = await readHeadBytes(key, 8);
    expect(Array.from(head)).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

    expect(await objectSize(key)).toBe(payload.byteLength);

    const full = await getObjectBytes(key);
    expect(Array.from(full)).toEqual(Array.from(payload));

    const ranged = await getObjectStream(key, "bytes=0-3");
    expect(ranged.status).toBe(206);
    expect(Array.from(await streamToBytes(ranged.body))).toEqual([0x89, 0x50, 0x4e, 0x47]);

    await deleteObject(key);
    expect(await objectSize(key)).toBeNull();
  });
});
