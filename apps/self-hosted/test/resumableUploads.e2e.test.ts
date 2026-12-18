import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config.ts";
import { startSelfHostedServer } from "../src/server.ts";

const sha = (buf: Buffer) => createHash("sha256").update(buf).digest("hex");

test("resumable /uploads supports multi-chunk Plan Room upload, 409 resume, SHA-256 422, Draft Space asset, and AMED_MAX_STORAGE_MB 413", async () => {
  const dir = mkdtempSync(join(tmpdir(), "amed-resumable-"));
  const srv = await startSelfHostedServer({
    ...loadConfig({}),
    host: "127.0.0.1",
    port: 0,
    dataDir: dir,
    adminToken: "upl-admin",
    hostCode: "upl-host",
    dev: true,
  });
  const http = srv.url.replace(/^ws/, "http");
  try {
    const info = (await (await fetch(`${http}/info`)).json()) as {
      connectUri: string;
      resumableUploads: { enabled: boolean; endpoint: string; maxChunkBytes: number };
    };
    assert.match(info.connectUri, /^amalgative:\/\/connect\?url=/);
    assert.equal(info.resumableUploads.enabled, true);
    assert.equal(info.resumableUploads.endpoint, "/uploads");

    // Create Plan Room & join
    const pr = (await (
      await fetch(`${http}/planrooms`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title: "Big Bid Set", identity: "host@firm.example", hostCode: "upl-host" }),
      })
    ).json()) as { planroomId: string; code: string; hostKey: string };
    const prj = (await (
      await fetch(`${http}/planrooms/join`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code: pr.code, identity: "host@firm.example", hostKey: pr.hostKey }),
      })
    ).json()) as { ticket: string };
    const prHdr = { authorization: `Bearer ${prj.ticket}` };

    const fullPdf = Buffer.from(`%PDF-1.4\n% ${"A".repeat(12000)}\n% ${"B".repeat(12000)}\n%%EOF\n`);
    const part1 = fullPdf.subarray(0, 8192);
    const part2 = fullPdf.subarray(8192);

    // 1. Start session
    const init = await fetch(`${http}/uploads`, {
      method: "POST",
      headers: { ...prHdr, "content-type": "application/json" },
      body: JSON.stringify({
        target: "planroom",
        targetId: pr.planroomId,
        name: "A-100-BigSet.pdf",
        totalBytes: fullPdf.byteLength,
        sha256: sha(fullPdf),
      }),
    });
    assert.equal(init.status, 201);
    const { uploadId } = (await init.json()) as { uploadId: string };

    // 2. Upload chunk 1
    const p1 = await fetch(`${http}/uploads/${uploadId}`, {
      method: "PATCH",
      headers: { ...prHdr, "x-upload-offset": "0" },
      body: part1,
    });
    assert.equal(p1.status, 200);
    assert.equal(((await p1.json()) as { offset: number }).offset, part1.byteLength);

    // 3. Out-of-order chunk returns 409 with expectedOffset
    const wrong = await fetch(`${http}/uploads/${uploadId}`, {
      method: "PATCH",
      headers: { ...prHdr, "x-upload-offset": "0" },
      body: part1,
    });
    assert.equal(wrong.status, 409);
    assert.equal(((await wrong.json()) as { expectedOffset: number }).expectedOffset, part1.byteLength);

    // 4. GET offset + resume with Content-Range
    const stat = (await (await fetch(`${http}/uploads/${uploadId}`, { headers: prHdr })).json()) as { offset: number; complete: boolean };
    assert.equal(stat.offset, part1.byteLength);
    assert.equal(stat.complete, false);

    const p2 = await fetch(`${http}/uploads/${uploadId}`, {
      method: "PATCH",
      headers: { ...prHdr, "content-range": `bytes ${part1.byteLength}-${fullPdf.byteLength - 1}/${fullPdf.byteLength}` },
      body: part2,
    });
    assert.equal(p2.status, 200);

    // 5. Commit stores PDF inside Plan Room
    const commit = await fetch(`${http}/uploads/${uploadId}/commit`, { method: "POST", headers: prHdr });
    assert.equal(commit.status, 201);
    const added = (await commit.json()) as { fileId: string };
    const gotPdf = Buffer.from(await (await fetch(`${http}/planrooms/${pr.planroomId}/files/${added.fileId}/pdf`, { headers: prHdr })).arrayBuffer());
    assert.deepEqual(gotPdf, fullPdf);

    // 6. SHA-256 mismatch refused with 422 on commit
    const badInit = (await (
      await fetch(`${http}/uploads`, {
        method: "POST",
        headers: { ...prHdr, "content-type": "application/json" },
        body: JSON.stringify({
          target: "planroom",
          targetId: pr.planroomId,
          name: "BadHash.pdf",
          totalBytes: 10,
          sha256: "0".repeat(64),
        }),
      })
    ).json()) as { uploadId: string };
    await fetch(`${http}/uploads/${badInit.uploadId}`, {
      method: "PATCH",
      headers: { ...prHdr, "x-upload-offset": "0" },
      body: Buffer.from("0123456789"),
    });
    assert.equal((await fetch(`${http}/uploads/${badInit.uploadId}/commit`, { method: "POST", headers: prHdr })).status, 422);

    // 7. Draft Space XREF asset resumable upload
    const ds = (await (
      await fetch(`${http}/draft-spaces`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title: "Resumable CAD", identity: "host@firm.example", hostCode: "upl-host" }),
      })
    ).json()) as { spaceId: string; code: string; hostKey: string };
    const dsj = (await (
      await fetch(`${http}/draft-spaces/join`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code: ds.code, identity: "host@firm.example", hostKey: ds.hostKey }),
      })
    ).json()) as { ticket: string };
    const dsHdr = { authorization: `Bearer ${dsj.ticket}` };
    const asset = Buffer.from("cad-xref-bytes-" + "Z".repeat(5000));
    const dsInit = (await (
      await fetch(`${http}/uploads`, {
        method: "POST",
        headers: { ...dsHdr, "content-type": "application/json" },
        body: JSON.stringify({
          target: "draft-asset",
          targetId: ds.spaceId,
          name: "Site.png",
          contentType: "image/png",
          totalBytes: asset.byteLength,
          sha256: sha(asset),
        }),
      })
    ).json()) as { uploadId: string };
    await fetch(`${http}/uploads/${dsInit.uploadId}`, { method: "PATCH", headers: { ...dsHdr, "x-upload-offset": "0" }, body: asset });
    const dsCommit = await fetch(`${http}/uploads/${dsInit.uploadId}/commit`, { method: "POST", headers: dsHdr });
    assert.equal(dsCommit.status, 201);
  } finally {
    await srv.close();
  }

  // 8. AMED_MAX_STORAGE_MB quota rejects new uploads with 413
  const capped = await startSelfHostedServer({
    ...loadConfig({}),
    host: "127.0.0.1",
    port: 0,
    dataDir: dir,
    adminToken: "upl-admin",
    hostCode: "upl-host",
    maxStorageMb: 1,
    dev: true,
  });
  const capHttp = capped.url.replace(/^ws/, "http");
  try {
    const pr = (await (
      await fetch(`${capHttp}/planrooms`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title: "Quota Room", identity: "host@firm.example", hostCode: "upl-host" }),
      })
    ).json()) as { planroomId: string; code: string; hostKey: string };
    const prj = (await (
      await fetch(`${capHttp}/planrooms/join`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code: pr.code, identity: "host@firm.example", hostKey: pr.hostKey }),
      })
    ).json()) as { ticket: string };
    const over = await fetch(`${capHttp}/uploads`, {
      method: "POST",
      headers: { authorization: `Bearer ${prj.ticket}`, "content-type": "application/json" },
      body: JSON.stringify({
        target: "planroom",
        targetId: pr.planroomId,
        name: "TooBig.pdf",
        totalBytes: 2 * 1024 * 1024,
        sha256: "a".repeat(64),
      }),
    });
    assert.equal(over.status, 413);
    assert.match(((await over.json()) as { reason: string }).reason, /storage quota exceeded/i);
  } finally {
    await capped.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
