import { test } from "node:test";
import assert from "node:assert/strict";
import type { ChatMessage, HistoryEntry } from "@amalgative/protocol";
import { CloudStore, FakePg, FakeRedis, FakeS3, hasChatStore } from "../src/index.ts";

test("CloudStore supports idempotent appendHistory, pagination (before/hasMore), and sheetId filtering", async () => {
  const store = new CloudStore({ pg: new FakePg(), redis: new FakeRedis(), s3: new FakeS3() });
  await store.migrate();

  const entries: HistoryEntry[] = [
    { id: "h1", sheetId: "sh1", rowId: "r1", columnId: "c1", kind: "cell", before: null, after: 1, author: "a", at: 100 },
    { id: "h2", sheetId: "sh1", rowId: "r1", columnId: "c1", kind: "cell", before: 1, after: 2, author: "a", at: 200 },
    { id: "h3", sheetId: "sh2", rowId: "r2", columnId: "c1", kind: "cell", before: null, after: 9, author: "b", at: 250 },
    { id: "h4", sheetId: "sh1", rowId: "r1", columnId: "c1", kind: "cell", before: 2, after: 3, author: "a", at: 300 },
  ];
  await store.appendHistory("project:p1", entries);
  // Idempotent duplicate replay inserts nothing new
  await store.appendHistory("project:p1", [entries[0]!, entries[1]!]);

  const p1 = await store.historyFor("project:p1", { sheetId: "sh1", limit: 2 });
  assert.equal(p1.total, 3);
  assert.equal(p1.hasMore, true);
  assert.deepEqual(
    p1.entries.map((e) => e.id),
    ["h4", "h2"],
  );

  const p2 = await store.historyFor("project:p1", { sheetId: "sh1", limit: 5, before: 200 });
  assert.equal(p2.total, 3);
  assert.equal(p2.hasMore, false);
  assert.deepEqual(
    p2.entries.map((e) => e.id),
    ["h1"],
  );
});

test("CloudStore implements ChatStore (appendChatMessage, listChatMessages, deleteRoomChat)", async () => {
  const store = new CloudStore({ pg: new FakePg(), redis: new FakeRedis(), s3: new FakeS3() });
  await store.migrate();
  assert.equal(hasChatStore(store), true);

  const msgs: ChatMessage[] = [
    { id: "m1", room: "project:c1", sender: "a", senderName: "Alice", body: "One", at: 10 },
    { id: "m2", room: "project:c1", sender: "b", senderName: "Bob", body: "Two", at: 20 },
    { id: "m3", room: "project:c1", sender: "a", senderName: "Alice", body: "Three", at: 30 },
  ];
  for (const m of msgs) await store.appendChatMessage(m);
  await store.appendChatMessage(msgs[0]!); // idempotent

  const page1 = await store.listChatMessages("project:c1", { limit: 2 });
  assert.equal(page1.hasMore, true);
  assert.deepEqual(
    page1.messages.map((m) => m.id),
    ["m2", "m3"],
  );

  const page2 = await store.listChatMessages("project:c1", { limit: 5, before: 20 });
  assert.equal(page2.hasMore, false);
  assert.deepEqual(
    page2.messages.map((m) => m.id),
    ["m1"],
  );

  await store.deleteRoomChat("project:c1");
  const cleared = await store.listChatMessages("project:c1");
  assert.equal(cleared.messages.length, 0);
  assert.equal(cleared.hasMore, false);
});
