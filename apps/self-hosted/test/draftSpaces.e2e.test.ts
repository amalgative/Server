import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocket } from "ws";
import { DRAFT_SCHEMA_VERSION, PROTOCOL_VERSION, SCHEMA_VERSION, type ServerMsg } from "@amalgative/protocol";
import { startSelfHostedServer } from "../src/server.ts";
import type { SelfHostedConfig } from "../src/config.ts";

const ADMIN = "draft-spaces-admin-token";
const auth = { authorization: `Bearer ${ADMIN}` };
const openSockets = new Set<WebSocket>();

async function withServer(fn: (s: { http: string; ws: string }) => Promise<void>): Promise<void> {
  const dataDir = mkdtempSync(join(tmpdir(), "amed-draft-spaces-"));
  const server = await startSelfHostedServer({
    host: "127.0.0.1",
    port: 0,
    dataDir,
    licenseKey: undefined,
    licensePubKey: undefined,
    dev: true,
    joinCode: "SERVER-JOIN-CODE",
    adminToken: ADMIN,
    maxRooms: 0,
    maxMembersPerRoom: 50,
    tlsCertPath: undefined,
    tlsKeyPath: undefined,
    allowlistOnly: false,
    workspaceId: "wsp_draft",
    hostCode: "HOST-SECRET",
  } satisfies SelfHostedConfig);
  try {
    await fn({ http: server.url.replace(/^ws/, "http"), ws: server.url });
  } finally {
    for (const w of openSockets) w.terminate();
    openSockets.clear();
    await server.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
}

async function call(method: string, url: string, body?: unknown, headers: Record<string, string> = {}) {
  const r = await fetch(url, {
    method,
    headers: { "content-type": "application/json", ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await r.text();
  let parsed: unknown = text;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    /* non-json */
  }
  return { status: r.status, body: parsed as any };
}

function connectWs(url: string, hello: Record<string, unknown>) {
  const frames: ServerMsg[] = [];
  const ws = new WebSocket(url);
  openSockets.add(ws);
  ws.on("message", (d) => frames.push(JSON.parse(d.toString()) as ServerMsg));
  const opened = new Promise<void>((res, rej) => {
    ws.once("error", rej);
    ws.once("open", () => {
      ws.send(JSON.stringify(hello));
      res();
    });
  });
  const waitFor = async (pred: (m: ServerMsg) => boolean, from = 0): Promise<ServerMsg> => {
    for (let i = 0; i < 120; i++) {
      const hit = frames.slice(from).find(pred);
      if (hit) return hit;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error(`timed out waiting for frame; saw ${JSON.stringify(frames.slice(from))}`);
  };
  return { ws, frames, opened, waitFor, send: (m: unknown) => ws.send(JSON.stringify(m)) };
}

test("Draft Spaces lifecycle: drawings, WS deltas, VCOMPACT checkpoints, XREF/asset blobs with ETag, and admin ops", { timeout: 30_000 }, async () => {
  await withServer(async ({ http, ws }) => {
    // 1. Create Draft Space via hostCode
    const created = await call("POST", `${http}/draft-spaces`, {
      title: "Bridge Framing",
      identity: "ada@firm.example",
      hostCode: "HOST-SECRET",
      mode: "open",
      openRole: "edit",
    });
    assert.equal(created.status, 201);
    const { spaceId, code, hostKey } = created.body as { spaceId: string; code: string; hostKey: string };
    assert.match(spaceId, /^dr-[a-z2-7]{16}$/);

    // 2. Join as host & register drawing
    const jHost = await call("POST", `${http}/draft-spaces/join`, {
      code,
      identity: "ada@firm.example",
      hostKey,
    });
    assert.equal(jHost.status, 200);
    const hostTicket = jHost.body.ticket as string;

    const jEd = await call("POST", `${http}/draft-spaces/join`, {
      code,
      identity: "bo@firm.example",
    });
    assert.equal(jEd.status, 200);
    const edTicket = jEd.body.ticket as string;

    const dwg = await call(
      "POST",
      `${http}/draft-spaces/${spaceId}/drawings`,
      { name: "Pier Detail.amdr" },
      { authorization: `Bearer ${hostTicket}` },
    );
    assert.equal(dwg.status, 201);
    const drawingId = dwg.body.drawingId as string;
    const roomId = dwg.body.roomId as string;
    assert.equal(roomId, `doc:${spaceId}/${drawingId}`);

    // 3. Server join code must NOT open a Draft Space room; Draft Space ticket admits WS client
    const rejected = connectWs(ws, {
      t: "hello",
      protocol: PROTOCOL_VERSION,
      schemaVersion: SCHEMA_VERSION,
      product: "draft",
      productSchemaVersion: DRAFT_SCHEMA_VERSION,
      room: roomId,
      clientId: "bad1",
      token: "SERVER-JOIN-CODE",
      identity: "intruder@x",
      presence: { name: "Intruder", color: "#f00" },
    });
    await rejected.opened;
    const errFrame = await rejected.waitFor((m) => m.t === "error");
    assert.equal(errFrame.t, "error");

    const client1 = connectWs(ws, {
      t: "hello",
      protocol: PROTOCOL_VERSION,
      schemaVersion: SCHEMA_VERSION,
      product: "draft",
      productSchemaVersion: DRAFT_SCHEMA_VERSION,
      room: roomId,
      clientId: "bo1",
      token: edTicket,
      identity: "bo@firm.example",
      presence: { name: "Bo", color: "#0af" },
    });
    await client1.opened;
    await client1.waitFor((m) => m.t === "welcome");

    client1.send({ t: "draftIdReq" });
    const tagFrame = (await client1.waitFor((m) => m.t === "draftIds")) as { t: "draftIds"; tag: string };

    client1.send({
      t: "draftPush",
      branch: "main",
      deltas: [
        {
          label: "Draw beam",
          time: 1000,
          author: tagFrame.tag,
          before: [],
          after: [{ id: `${tagFrame.tag}-1`, kind: "line" }],
        },
        {
          label: "Draw column",
          time: 2000,
          author: tagFrame.tag,
          before: [],
          after: [{ id: `${tagFrame.tag}-2`, kind: "line" }],
        },
      ],
    });
    const log1 = (await client1.waitFor((m) => m.t === "draftLog" && m.head === 2)) as { t: "draftLog"; head: number };
    assert.equal(log1.head, 2);

    // 4. Store VCOMPACT checkpoint at seq 2, push 1 more delta, verify tailDeltas === 1
    const cpPut = await call(
      "PUT",
      `${http}/draft-spaces/${spaceId}/drawings/${drawingId}/checkpoint`,
      { branch: "main", seq: 2, snapshot: { entities: [{ id: `${tagFrame.tag}-1` }, { id: `${tagFrame.tag}-2` }] } },
      { authorization: `Bearer ${edTicket}` },
    );
    assert.equal(cpPut.status, 200);

    const from2 = client1.frames.length;
    client1.send({
      t: "draftPush",
      branch: "main",
      deltas: [
        {
          label: "Draw brace",
          time: 3000,
          author: tagFrame.tag,
          before: [],
          after: [{ id: `${tagFrame.tag}-3`, kind: "line" }],
        },
      ],
    });
    await client1.waitFor((m) => m.t === "draftLog" && m.head === 3, from2);

    const cpGet = await call(
      "GET",
      `${http}/draft-spaces/${spaceId}/drawings/${drawingId}/checkpoint?branch=main`,
      undefined,
      { authorization: `Bearer ${edTicket}` },
    );
    assert.equal(cpGet.status, 200);
    assert.equal(cpGet.body.checkpoint.seq, 2);
    assert.equal(cpGet.body.tailDeltas, 1);

    // 5. Upload & fetch XREF/asset blob with ETag + If-None-Match 304
    const payload = Buffer.from("0\nSECTION\n2\nHEADER\n0\nENDSEC\n0\nEOF\n", "utf8");
    const sum = createHash("sha256").update(payload).digest("hex");
    const up = await fetch(
      `${http}/draft-spaces/${spaceId}/assets?name=titleblock.dxf&sha256=${sum}&contentType=${encodeURIComponent("application/dxf")}`,
      {
        method: "PUT",
        headers: { authorization: `Bearer ${edTicket}` },
        body: payload,
      },
    );
    assert.equal(up.status, 201);
    const asset = (await up.json()) as { assetId: string };

    const get1 = await fetch(`${http}/draft-spaces/${spaceId}/assets/${asset.assetId}`, {
      headers: { authorization: `Bearer ${edTicket}` },
    });
    assert.equal(get1.status, 200);
    const etag = get1.headers.get("etag");
    assert.equal(etag, `"${sum}"`);
    assert.deepEqual(Buffer.from(await get1.arrayBuffer()), payload);

    const get304 = await fetch(`${http}/draft-spaces/${spaceId}/assets/${asset.assetId}`, {
      headers: { authorization: `Bearer ${edTicket}`, "if-none-match": etag! },
    });
    assert.equal(get304.status, 304);

    // 6. Admin list, rekey, delete
    const listed = await call("GET", `${http}/admin/draft-spaces`, undefined, auth);
    assert.equal(listed.status, 200);
    assert.equal(listed.body.draftSpaces.length, 1);
    assert.equal(listed.body.draftSpaces[0].drawings, 1);
    assert.equal(listed.body.draftSpaces[0].assets, 1);

    const rekeyed = await call("POST", `${http}/admin/draft-spaces/${spaceId}/rekey`, {}, auth);
    assert.equal(rekeyed.status, 200);
    const jOldHost = await call("POST", `${http}/draft-spaces/join`, { code, identity: "ada@firm.example", hostKey });
    assert.notEqual(jOldHost.body.role, "host");
    const jNewHost = await call("POST", `${http}/draft-spaces/join`, {
      code,
      identity: "ada@firm.example",
      hostKey: rekeyed.body.hostKey,
    });
    assert.equal(jNewHost.body.role, "host");

    const del = await call("POST", `${http}/admin/draft-spaces/${spaceId}/delete`, {}, auth);
    assert.equal(del.status, 200);
    assert.equal((await call("POST", `${http}/draft-spaces/join`, { code, identity: "ada@firm.example" })).status, 410);
  });
});

test("Draft Spaces invite mode enforces invitations and roles", { timeout: 30_000 }, async () => {
  await withServer(async ({ http }) => {
    const created = await call(
      "POST",
      `${http}/draft-spaces`,
      { title: "Invite CAD", identity: "ann@firm.example", mode: "invite" },
      auth,
    );
    assert.equal(created.status, 201);
    const { spaceId, code, hostKey } = created.body;

    assert.equal(
      (await call("POST", `${http}/draft-spaces/join`, { code, identity: "stranger@firm.example" })).status,
      401,
    );

    const hostTicket = (await call("POST", `${http}/draft-spaces/join`, { code, identity: "ann@firm.example", hostKey }))
      .body.ticket as string;

    const inv = await call(
      "POST",
      `${http}/draft-spaces/${spaceId}/invites`,
      { email: "viewer@firm.example", role: "view" },
      { authorization: `Bearer ${hostTicket}` },
    );
    assert.equal(inv.status, 200);

    const jViewer = await call("POST", `${http}/draft-spaces/join`, { code, identity: "viewer@firm.example" });
    assert.equal(jViewer.status, 200);
    assert.equal(jViewer.body.role, "view");

    // Viewer cannot upload assets or write checkpoints
    const sum = createHash("sha256").update("abc").digest("hex");
    const blockedAsset = await fetch(`${http}/draft-spaces/${spaceId}/assets?name=x.dxf&sha256=${sum}`, {
      method: "PUT",
      headers: { authorization: `Bearer ${jViewer.body.ticket}` },
      body: "abc",
    });
    assert.equal(blockedAsset.status, 403);

    const rem = await call(
      "POST",
      `${http}/draft-spaces/${spaceId}/invites/remove`,
      { email: "viewer@firm.example" },
      { authorization: `Bearer ${hostTicket}` },
    );
    assert.equal(rem.status, 200);
    assert.equal((await call("POST", `${http}/draft-spaces/join`, { code, identity: "viewer@firm.example" })).status, 401);
  });
});
