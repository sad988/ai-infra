// Tests cho memory-migrate/rollback.mjs — fake Hindsight in-memory.
// Kiểm chứng: chỉ document mem3-* + metadata.migration khớp mới bị xoá;
// mặc định 0 DELETE; bank nguồn và document khác không bị đụng.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createReader } from "../../memory-migrate/hindsight-reader.mjs";
import { createWriter } from "../../memory-migrate/hindsight-writer.mjs";
import {
  rollbackMigration,
  listMigrationDocs,
  isMigrationDoc,
  DEFAULT_TARGET_BANKS,
} from "../../memory-migrate/rollback.mjs";
import { makeFakeHindsight } from "./fake-hindsight.mjs";

const MIGRATION = "mem3-dot-nay";
const T0 = "2025-01-01T00:00:00+00:00";

function doc(id, { migration = null, meta = true } = {}) {
  return {
    id,
    original_text: `nội dung bịa ${id}`,
    created_at: T0,
    document_metadata: meta ? (migration ? { migration, source_bank: "memory" } : { source_bank: "memory" }) : null,
    tags: [],
    retain_params: {},
  };
}

function makeWorld() {
  return makeFakeHindsight({
    banks: {
      "tci-clm": {
        documents: {
          "mem3-doc-m1": doc("mem3-doc-m1", { migration: MIGRATION }),
          "mem3-doc-other": doc("mem3-doc-other", { migration: "mem3-dot-khac" }),
          "mem3-doc-nometa": doc("mem3-doc-nometa", { meta: false }),
          "human-1": doc("human-1", { migration: MIGRATION }), // id không mem3- -> giữ
        },
      },
      "tci-pe": {
        documents: {
          "mem3-doc-m2": doc("mem3-doc-m2", { migration: MIGRATION }),
        },
      },
      // 'ade' cố tình không khai báo -> 404 Bank not found -> coi như rỗng.
      memory: {
        documents: {
          "mem3-doc-src": doc("mem3-doc-src", { migration: MIGRATION }),
        },
      },
    },
  });
}

function setup(fake) {
  return {
    reader: createReader({ baseUrl: "http://fake.local", fetchImpl: fake.fetchImpl }),
    writer: createWriter({ baseUrl: "http://fake.local", fetchImpl: fake.fetchImpl, sourceBank: "memory" }),
  };
}

const deletes = (fake) => fake.requests.filter((r) => r.method === "DELETE");
const requestsTo = (fake, bank) => fake.requests.filter((r) => r.path.includes(`/banks/${bank}/`));

describe("isMigrationDoc / listMigrationDocs", () => {
  it("chỉ nhận id mem3-* VÀ metadata.migration khớp", () => {
    assert.equal(isMigrationDoc(doc("mem3-a", { migration: "m1" }), "m1"), true);
    assert.equal(isMigrationDoc(doc("mem3-a", { migration: "m2" }), "m1"), false);
    assert.equal(isMigrationDoc(doc("human", { migration: "m1" }), "m1"), false);
    assert.equal(isMigrationDoc(doc("mem3-a", { meta: false }), "m1"), false);
    assert.equal(isMigrationDoc(null, "m1"), false);

    const found = listMigrationDocs(
      {
        "tci-clm": [doc("mem3-a", { migration: "m1" }), doc("mem3-b", { migration: "m2" }), doc("h", { migration: "m1" })],
        "tci-pe": [doc("mem3-c", { migration: "m1" })],
      },
      "m1",
    );
    assert.deepEqual(found, [
      { bank: "tci-clm", documentId: "mem3-a" },
      { bank: "tci-pe", documentId: "mem3-c" },
    ]);
  });
});

describe("rollbackMigration", () => {
  it("mặc định chỉ liệt kê: 0 DELETE, vẫn quét 3 bank đích", async () => {
    const fake = makeWorld();
    const { reader, writer } = setup(fake);
    const result = await rollbackMigration({ migration: MIGRATION, reader, writer, log: () => {} });
    assert.equal(result.applied, false);
    assert.deepEqual(result.found, [
      { bank: "tci-clm", documentId: "mem3-doc-m1" },
      { bank: "tci-pe", documentId: "mem3-doc-m2" },
    ]);
    assert.equal(deletes(fake).length, 0);
    // Đã quét cả 3 bank đích (ade 404 -> rỗng, không ném)
    for (const b of DEFAULT_TARGET_BANKS) {
      assert.ok(requestsTo(fake, b).length > 0, `thiếu GET tới ${b}`);
    }
    // Bank nguồn không bị quét
    assert.equal(requestsTo(fake, "memory").length, 0);
  });

  it("--apply chỉ xoá document mang dấu đợt ở bank đích; giữ document khác và bank nguồn", async () => {
    const fake = makeWorld();
    const { reader, writer } = setup(fake);
    const result = await rollbackMigration({ migration: MIGRATION, reader, writer, apply: true, log: () => {} });
    assert.equal(result.applied, true);
    assert.equal(result.errors.length, 0);
    assert.deepEqual(result.deleted, [
      { bank: "tci-clm", documentId: "mem3-doc-m1" },
      { bank: "tci-pe", documentId: "mem3-doc-m2" },
    ]);

    const delPaths = deletes(fake).map((r) => r.path);
    assert.deepEqual(delPaths.sort(), [
      "/v1/default/banks/tci-clm/documents/mem3-doc-m1",
      "/v1/default/banks/tci-pe/documents/mem3-doc-m2",
    ]);

    // Document bị xoá thật; document khác còn nguyên
    assert.equal(fake.state.banks["tci-clm"].documents["mem3-doc-m1"], undefined);
    assert.equal(fake.state.banks["tci-pe"].documents["mem3-doc-m2"], undefined);
    assert.ok(fake.state.banks["tci-clm"].documents["mem3-doc-other"]); // migration khác
    assert.ok(fake.state.banks["tci-clm"].documents["mem3-doc-nometa"]); // không metadata
    assert.ok(fake.state.banks["tci-clm"].documents["human-1"]); // id không mem3-
    // Bank nguồn giữ nguyên tuyệt đối, không request nào tới memory
    assert.ok(fake.state.banks.memory.documents["mem3-doc-src"]);
    assert.equal(requestsTo(fake, "memory").length, 0);
  });

  it("banks truyền tay vẫn loại bank nguồn khỏi danh sách quét", async () => {
    const fake = makeWorld();
    const { reader, writer } = setup(fake);
    const result = await rollbackMigration({
      migration: MIGRATION,
      banks: ["memory", "tci-clm"],
      sourceBank: "memory",
      reader, writer, apply: true, log: () => {},
    });
    assert.deepEqual(result.deleted, [{ bank: "tci-clm", documentId: "mem3-doc-m1" }]);
    assert.equal(requestsTo(fake, "memory").length, 0);
    assert.ok(fake.state.banks.memory.documents["mem3-doc-src"]);
  });

  it("thiếu migration -> ném; --apply thiếu writer -> ném trước khi xoá", async () => {
    const fake = makeWorld();
    const { reader } = setup(fake);
    await assert.rejects(rollbackMigration({ migration: "", reader, apply: false }), /migration/);
    await assert.rejects(
      rollbackMigration({ migration: MIGRATION, reader, apply: true }),
      /writer/,
    );
    assert.equal(deletes(fake).length, 0);
  });
});
