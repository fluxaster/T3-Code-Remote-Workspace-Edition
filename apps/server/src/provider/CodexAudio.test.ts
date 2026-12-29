import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { isCodexAudio, makeCodexAudioBatch } from "./CodexAudio.ts";

describe("CodexAudio", () => {
  const box = (type: string, data = "") =>
    "\0\0\0" + String.fromCharCode(8 + data.length) + type + data;
  const track = (type: string) => box("trak", box("mdia", box("hdlr", "\0".repeat(8) + type)));

  it.effect("checks 64-bit ISO box sizes in M4A audio files", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped();
      const box64 = (type: string, data: string | Buffer = "", largeSize?: bigint) => {
        const payload = Buffer.isBuffer(data) ? data : Buffer.from(data, "latin1");
        const header = Buffer.alloc(16);
        header.writeUInt32BE(1, 0);
        header.write(type, 4, 4, "latin1");
        header.writeBigUInt64BE(largeSize ?? BigInt(16 + payload.length), 8);
        return Buffer.concat([header, payload]);
      };
      const check = (bytes: Buffer) =>
        fs.writeFile(`${dir}/sample.m4a`, bytes).pipe(
          Effect.andThen(fs.open(`${dir}/sample.m4a`)),
          Effect.flatMap((file) => isCodexAudio(file, ".m4a", bytes.length)),
          Effect.scoped,
        );
      const ftyp = Buffer.from(box("ftyp", "isom\0\0\0\0"), "latin1");
      const audioMoov = Buffer.from(box("moov", track("soun")), "latin1");
      const videoMoov = Buffer.from(box("moov", track("soun") + track("vide")), "latin1");
      const hdlr64 = box64("hdlr", "\0".repeat(8) + "soun");
      const moov64 = box64("moov", box64("trak", box64("mdia", hdlr64)));
      assert.isTrue(yield* check(Buffer.concat([ftyp, box64("mdat", "abc"), audioMoov])));
      assert.isTrue(yield* check(Buffer.concat([ftyp, box64("mdat"), moov64])));
      assert.isFalse(yield* check(Buffer.concat([ftyp, box64("mdat", "abc"), videoMoov])));
      assert.isFalse(
        yield* check(Buffer.concat([ftyp, box64("mdat", "", 0x100000010n), audioMoov])),
      );
      assert.isFalse(yield* check(Buffer.concat([ftyp, box64("mdat").subarray(0, 12)])));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("accepts a trailing size-0 moov box in M4A audio files", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped();
      // ISO BMFF size 0: the box runs to the end of the file.
      const box0 = (type: string, data = "") => "\0\0\0\0" + type + data;
      const check = (data: string) =>
        fs.writeFile(`${dir}/sample.m4a`, Buffer.from(data, "latin1")).pipe(
          Effect.andThen(fs.open(`${dir}/sample.m4a`)),
          Effect.flatMap((file) => isCodexAudio(file, ".m4a", data.length)),
          Effect.scoped,
        );
      const head = box("ftyp", "isom\0\0\0\0") + box("mdat", "abc");
      assert.isTrue(yield* check(head + box0("moov", track("soun"))));
      assert.isFalse(yield* check(head + box0("moov", track("soun") + track("vide"))));
      assert.isFalse(yield* check(head + box0("moov", box0("trak", track("soun")))));
      assert.isFalse(
        yield* check(
          box("ftyp", "isom\0\0\0\0") + box0("mdat", "abc") + box("moov", track("soun")),
        ),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("validates a real MP3 frame after ID3 before charging a clip to the batch", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped();
      const path = `${dir}/recording.mp3`;
      const bytes = Buffer.alloc(10 + 4096 + 417);
      bytes.write("ID3");
      bytes[8] = 32;
      const check = () =>
        fs.writeFile(path, bytes).pipe(
          Effect.andThen(fs.open(path)),
          Effect.flatMap((file) => batch.add(file, ".mp3")),
          Effect.scoped,
        );
      const batch = makeCodexAudioBatch();
      assert.isFalse(yield* check());
      bytes.writeUInt32BE(0xfffb9000, 4106);
      assert.isTrue(yield* check());
      assert.isFalse(batch.overBudget);
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
