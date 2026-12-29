import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import type { ChatAttachment } from "@t3tools/contracts";
import { encodeWireMessage, WorkspacePathMapper } from "@t3tools/remote-workspace";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";

import { resolveAttachmentPath } from "../attachmentStore.ts";
import {
  makeCodexInputPlanner,
  planClaudeContent,
  planMediaDelivery,
  resolveMediaMimeType,
} from "./MediaDeliveryPlanner.ts";

const MiB = 1024 * 1024;
const generic = "application/octet-stream";
const png = Buffer.from("89504e470d0a1a0a", "hex");
const wav = Buffer.from("RIFF\x26\0\0\0WAVE".padEnd(46, "\0"), "latin1");
const pdf = Buffer.from(
  "%PDF-1.7\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Count 1 /Kids [3 0 R] >> endobj\n3 0 obj << /Type /Page /Parent 2 0 R >> endobj\n%%EOF",
);
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const fixture = Effect.fn("MediaDeliveryPlanner.test.fixture")(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const attachmentsDir = yield* fileSystem.makeTempDirectoryScoped();
  const storage = { attachmentsDir, fileSystem, remote: true };
  const save = Effect.fn("MediaDeliveryPlanner.test.save")(function* (
    name: string,
    bytes: Buffer,
    size = bytes.length,
  ) {
    // A queued attachment's saved length can differ from its upload metadata.
    const attachment: ChatAttachment = {
      id: name.split(".")[0]!,
      name,
      sizeBytes: bytes.length,
      ...(name.endsWith(".png")
        ? { type: "image" as const, mimeType: "image/png" }
        : { type: "file" as const, mimeType: generic }),
    };
    const path = resolveAttachmentPath({ attachmentsDir, attachment })!;
    yield* fileSystem.writeFile(path, bytes);
    if (size > bytes.length) yield* fileSystem.truncate(path, size);
    return attachment;
  });
  const budget = { remainingBytes: 28 * MiB, remainingPages: 100 };
  const pdfReservation = {
    budget,
    reserve(bytes: number, pages = 0) {
      budget.remainingBytes -= bytes;
      budget.remainingPages -= pages;
    },
  };
  return { storage, save, pdfReservation };
});

function assertClaudeFrame(content: unknown) {
  const frame = encodeWireMessage(
    {
      type: "claude.stdio.in",
      leaseId: "lease",
      leaseGeneration: 1,
      line: encodeJson({
        type: "user",
        message: { role: "user", content },
        parent_tool_use_id: null,
      }),
    },
    { compress: false },
  );
  assert.isAtMost(frame.byteLength, 15 * MiB);
}

describe("MediaDeliveryPlanner", () => {
  it.each([
    ["png", png, "image/png"],
    ["jpg", Buffer.from("ffd8ff", "hex"), "image/jpeg"],
    ["webp", Buffer.from("RIFF....WEBP"), "image/webp"],
    ["wav", wav, "audio/wav"],
    ["mp3", Buffer.from("ID3"), "audio/mpeg"],
    ["mp3", Buffer.from("fffb9000", "hex"), "audio/mpeg"],
    ["mp4", Buffer.from("....ftypisom"), "video/mp4"],
    ["webm", Buffer.from("1a45dfa3", "hex"), "video/webm"],
    ["pdf", pdf, "application/pdf"],
  ] as const)("identifies generic %s uploads by header or extension", (ext, bytes, expected) => {
    const mimeType = "Application/Octet-Stream; charset=binary";
    assert.equal(resolveMediaMimeType({ name: "unknown.bin", mimeType }, bytes), expected);
    assert.equal(
      resolveMediaMimeType({ name: `data.${ext.toUpperCase()}`, mimeType }, Buffer.alloc(0)),
      expected,
    );
  });

  it.effect("keeps Codex text and images when a remote WAV needs a read-only reference", () =>
    Effect.gen(function* () {
      const { storage, save } = yield* fixture();
      const clip = yield* save("voice.wav", wav);
      const image = yield* save("sample.png", png);
      const message = { text: "Compare these.", attachments: [clip, image] };
      const plan = yield* planMediaDelivery({
        ...storage,
        ...message,
        provider: "codex",
        supportsAudio: Effect.succeed(true),
      });
      assert.deepEqual(plan.items[0], {
        strategy: "workspace_reference",
        path: "@attachments/voice.wav",
        mimeType: "audio/wav",
      });
      const workspace = yield* storage.fileSystem.makeTempDirectoryScoped();
      const mapper = new WorkspacePathMapper(workspace, [
        { id: "@attachments", dir: storage.attachmentsDir, readOnly: true },
      ]);
      const mapped = mapper.resolve("@attachments/voice.wav");
      assert.isTrue(mapped.root.readOnly);
      assert.deepEqual(Buffer.from(yield* storage.fileSystem.readFile(mapped.ioPath)), wav);
      const input = yield* makeCodexInputPlanner(storage, Effect.die("unexpected model lookup"))(
        message,
        "test",
      );
      assert.deepEqual(
        input.map((item) => item.type),
        ["text", "image"],
      );
      assert.include(encodeJson(input), "Compare these.");
      assert.include(encodeJson(input), "@attachments/voice.wav");
      assert.notInclude(encodeJson(input), storage.attachmentsDir);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect.each([7.5, 8, 10])(
    "references a %s MiB Codex PNG and keeps the following image",
    (size) =>
      Effect.gen(function* () {
        const { storage, save } = yield* fixture();
        const large = yield* save("large.png", png, size * MiB);
        const small = yield* save("small.png", png);
        const message = { text: "Compare.", attachments: [large, small] };
        const input = yield* makeCodexInputPlanner(storage, undefined)(message, "test");
        assert.deepEqual(
          input.map((item) => item.type),
          ["text", "image"],
        );
        assert.include(encodeJson(input[0]), "@attachments/large.png");
        assert.deepEqual(input[1], {
          type: "image",
          url: `data:image/png;base64,${png.toString("base64")}`,
        });
        const local = yield* makeCodexInputPlanner({ ...storage, remote: false }, undefined)(
          message,
          "test",
        );
        assert.deepEqual(
          local.map((item) => item.type),
          ["text", "image", "image"],
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "accounts for every Codex URL prefix and Base64 quartet at the transport boundary",
    () =>
      Effect.gen(function* () {
        const { storage, save } = yield* fixture();
        const maxSize = 3 * Math.floor((10 * MiB - "data:image/png;base64,".length) / 4);
        const full = yield* save("full.png", png, maxSize);
        const extra = yield* save("extra.png", png);
        const input = yield* makeCodexInputPlanner(storage, undefined)(
          { text: "", attachments: [full, extra] },
          "test",
        );
        const images = input.flatMap((item) =>
          item.type === "image" && "url" in item ? [item.url] : [],
        );
        assert.lengthOf(images, 1);
        assert.equal(images[0]!.length, 10 * MiB - 2);
        assert.include(encodeJson(input[0]), "@attachments/extra.png");
        const frame = encodeWireMessage(
          {
            type: "codex.rpc.request",
            rpcId: "rpc",
            leaseId: "lease",
            leaseGeneration: 1,
            method: "turn/steer",
            params: { threadId: "thread", input },
          },
          { compress: false },
        );
        assert.isBelow(frame.byteLength, 15 * MiB);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "fits one of two 6 MiB images, leaving the other as a reference and room for a PDF",
    () =>
      Effect.gen(function* () {
        const { storage, save, pdfReservation } = yield* fixture();
        const first = yield* save("first.png", png, 6 * MiB);
        const second = yield* save("second.png", png, 6 * MiB);
        const document = yield* save("document.bin", pdf);
        const content = yield* planClaudeContent({
          ...storage,
          pdfReservation,
          text: "Compare.",
          attachments: [document, first, second],
        });
        assert.deepEqual(
          content.map((block) => block.type),
          ["document", "image", "text"],
        );
        assert.include(encodeJson(content.at(-1)), "@attachments/second.png");
        assert.deepEqual(content[0], {
          type: "document",
          source: { type: "base64", media_type: "application/pdf", data: pdf.toString("base64") },
        });
        assert.equal(pdfReservation.budget.remainingPages, 99);
        assert.isAbove(pdfReservation.budget.remainingBytes, 19 * MiB);
        assertClaudeFrame(content);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect.each([12, 16, 20])("references a %s MiB PDF before reading its body", (size) =>
    Effect.gen(function* () {
      const { storage, save, pdfReservation } = yield* fixture();
      const document = yield* save("large.pdf", pdf, size * MiB - 5);
      const path = resolveAttachmentPath({ ...storage, attachment: document })!;
      const file = yield* storage.fileSystem.open(path, { flag: "a" });
      yield* file.writeAll(Buffer.from("%%EOF"));
      const input = { ...storage, text: "Read it.", attachments: [document], pdfReservation };
      const content = yield* planClaudeContent(input);
      assert.deepEqual(
        content.map((block) => block.type),
        ["text"],
      );
      assert.include(encodeJson(content), "@attachments/large.pdf");
      assert.equal(pdfReservation.budget.remainingPages, 100);
      assertClaudeFrame(content);
      const local = yield* planClaudeContent({ ...input, remote: false });
      assert.deepEqual(
        local.map((block) => block.type),
        ["document", "text"],
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("charges nested JSON escaping, then resets the frame budget on the next steer", () =>
    Effect.gen(function* () {
      const { storage, save, pdfReservation } = yield* fixture();
      const first = yield* save("first.png", png, 6 * MiB);
      const second = yield* save("second.png", png, 5 * MiB);
      const request = { ...storage, pdfReservation, attachments: [first, second] };
      const verbose = yield* planClaudeContent({ ...request, text: '"'.repeat(120_000) });
      assert.deepEqual(
        verbose.map((block) => block.type),
        ["image", "text"],
      );
      assertClaudeFrame(verbose);
      const short = yield* planClaudeContent({ ...request, text: "Next." });
      assert.deepEqual(
        short.map((block) => block.type),
        ["image", "image", "text"],
      );
      assertClaudeFrame(short);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "diagnoses a missing artifact without advertising an inaccessible path or losing siblings",
    () =>
      Effect.gen(function* () {
        const { storage, save } = yield* fixture();
        const image = yield* save("ok.png", png);
        const missing = { ...image, id: "gone" };
        const plan = yield* planMediaDelivery({
          ...storage,
          provider: "codex",
          text: "Still send.",
          attachments: [missing, image],
        });
        assert.deepEqual(plan.items[0], {
          strategy: "unavailable",
          diagnostic: { code: "ARTIFACT_NOT_FOUND", attachmentId: "gone" },
        });
        assert.equal(plan.items[1]?.strategy, "native_inline");
        assert.include(plan.trailing, "Still send.");
        assert.include(plan.trailing, "unavailable");
        assert.notInclude(plan.trailing, "@attachments/gone.png");
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
