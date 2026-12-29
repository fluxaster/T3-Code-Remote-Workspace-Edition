import { describe, expect, it } from "vite-plus/test";

import {
  commandIndicatesFailure,
  compactDynamicToolOutput,
  compactT3McpToolOutput,
  homeWidgetIdFromToolItem,
  MAX_TOOL_OUTPUT_IMAGE_BASE64_LENGTH,
  mcpToolResultOutput,
  omitToolOutputImageData,
  readToolOutputMedia,
  SEND_TO_USER_MAX_LENGTH,
  sentMessageFromToolItem,
  toolOutputImageBlocks,
  toolOutputImages,
  toolOutputIndicatesFailure,
  toolOutputMedia,
} from "./toolOutput.ts";

describe("compactDynamicToolOutput", () => {
  it("extracts IDs through the MCP result envelopes used by T3 summaries", () => {
    const metadata = { threadId: "thread-1", messageId: "message-1" };
    const json = JSON.stringify({ ...metadata, response: "Private response body" });
    for (const value of [
      { ...metadata, response: "Private response body" },
      { structuredContent: JSON.parse(json), content: "Ignored alternative body" },
      [{ type: "text", text: json }],
      { content: [{ text: { text: json } }], isError: false },
      json,
      ` \t\n${json}`,
      JSON.stringify(json),
    ]) {
      expect(compactDynamicToolOutput(value)).toEqual(metadata);
    }
  });

  it("keeps a send_to_user message up to its limit, even in 3-byte characters", () => {
    const longest = "界".repeat(SEND_TO_USER_MAX_LENGTH);
    for (const sentMessage of ["Draft:\n\n> Hi Sam,", longest]) {
      const json = JSON.stringify({ sentMessage, message: "Shown to the user." });
      expect(compactDynamicToolOutput([{ type: "text", text: json }])).toEqual({ sentMessage });
    }
    expect(compactDynamicToolOutput({ sentMessage: `${longest}界` })).toBeUndefined();
    // OpenCode 2 Code Mode reports a script's nested send_to_user call as one `execute` item.
    const output = JSON.stringify({ sentMessage: "Draft", message: "Shown to the user." });
    expect(sentMessageFromToolItem({ toolName: "execute", output })).toBe("Draft");
    expect(compactT3McpToolOutput("t3-code.send_to_user", output)).toEqual({
      sentMessage: "Draft",
    });
    expect(
      compactT3McpToolOutput("t3-code.preview_recording_stop", {
        structuredContent: { id: "thread-rec-1", path: "/tmp/rec.webm" },
      }),
    ).toEqual({ id: "thread-rec-1" });
    expect(
      compactT3McpToolOutput("t3-code.preview_recording_stop", { isError: true, id: "ignored" }),
    ).toEqual({ isError: true });
    expect(compactT3McpToolOutput("other.send_to_user", output)).toBeUndefined();
  });

  it("keeps a saved widget's id through the server's compaction and the client's", () => {
    const content = JSON.stringify({ widget: { id: "home-widget:1", title: "Game night" } });
    const toolName = "mcp__t3-code__t3_widget_set";
    const wire = compactDynamicToolOutput({ content }, toolName);
    expect(homeWidgetIdFromToolItem({ toolName, output: wire })).toBe("home-widget:1");
  });

  it("keeps explicit envelope failure while dropping error text and arbitrary output", () => {
    for (const failure of [
      { isError: true },
      { is_error: true },
      { _tag: "OrchestratorMcpFailure" },
      { error: { message: "Private error" } },
    ]) {
      expect(
        compactDynamicToolOutput({
          ...failure,
          structuredContent: { threadId: "thread-1", error: "Private details" },
        }),
      ).toEqual({ isError: true, threadId: "thread-1" });
    }
    expect(compactDynamicToolOutput("Private plain text")).toBeUndefined();
    expect(compactDynamicToolOutput({ result: { body: "Private result" } })).toBeUndefined();
  });

  it("bounds parsing and envelope scanning while preserving an outer failure marker", () => {
    const oversizedJson = JSON.stringify({ threadId: "hidden", body: "x".repeat(1024 * 1024) });
    for (const content of [
      "x".repeat(1_000_000),
      oversizedJson,
      [{ text: "a".repeat(16_370) }, { text: JSON.stringify({ threadId: "hidden" }) }],
      Array.from({ length: 33 }, () => ({ text: JSON.stringify({ threadId: "hidden" }) })),
      { content: { content: { content: { content: { threadId: "too-deep" } } } } },
    ]) {
      expect(compactDynamicToolOutput({ isError: true, content })).toEqual({ isError: true });
    }
    expect(compactDynamicToolOutput({ threadId: "known", body: "x".repeat(1_000_000) })).toEqual({
      threadId: "known",
    });
  });

  it("keeps top-level identifiers before and after large text bodies across MCP envelopes", () => {
    const ids = {
      taskId: "task-1",
      subagentId: "child-1",
      status: "in_progress",
      opId: "op-1",
      threadId: "thread-1",
      scheduledTaskId: "schedule-1",
      messageId: "msg-1",
    };
    for (const body of ["x".repeat(64 * 1024), "界".repeat(6_000), "😄".repeat(5_000)]) {
      const { taskId, ...otherIds } = ids;
      const text = JSON.stringify({
        taskId,
        body: body + '{"taskId":"wrong","status":"failed"}',
        nested: { taskId: "wrong", subagentId: "wrong" },
        ...otherIds,
        sentMessage: "Not a user message",
      });
      for (const envelope of [
        text,
        { type: "text", text },
        [{ type: "text", text }],
        { content: [{ type: "text", text: { text } }] },
        { structuredContent: {}, content: [{ type: "text", text }] },
        { output: `exit: 0\nCommand output:\n${text}` },
      ]) {
        const compact = compactDynamicToolOutput(envelope);
        expect(compact).toEqual(ids);
        expect(compactDynamicToolOutput(compact)).toEqual(ids);
      }
      expect(
        compactT3McpToolOutput("mcp__workspace__workspace_exec", {
          isError: true,
          content: [{ type: "text", text }],
        }),
      ).toEqual({ ...ids, isError: true });
    }
  });

  it("rejects malformed or nested-only oversized identifiers and keeps batch counts atomic", () => {
    const body = "x".repeat(20_000);
    const nested = { body, nested: { taskId: "wrong", status: "failed", subagentId: "wrong" } };
    for (const text of [
      JSON.stringify(nested),
      JSON.stringify({ ...nested, taskId: " ", subagentId: "a".repeat(257), status: "free text" }),
      JSON.stringify({ ...nested, taskId: "unfinished" }).slice(0, -1),
      JSON.stringify({ body, threadId: "first", threads: [{ threadId: "1" }, {}] }),
    ]) {
      expect(compactDynamicToolOutput([{ type: "text", text }])).toBeUndefined();
    }
    expect(
      compactDynamicToolOutput(
        JSON.stringify({ body, isError: true, status: "failed", taskId: "abc" }),
      ),
    ).toEqual({ isError: true, status: "failed", taskId: "abc" });
    expect(
      compactDynamicToolOutput({
        status: "working",
        taskId: "outer",
        content: [{ type: "text", text: "{}" }],
      }),
    ).toEqual({ status: "working", taskId: "outer" });
    expect(compactDynamicToolOutput({ taskId: "outer", content: body })).toEqual({
      taskId: "outer",
    });
    expect(
      compactDynamicToolOutput({ taskId: "outer", content: [{ text: '{"taskId":"inner"}' }] }),
    ).toEqual({ taskId: "outer" });
  });
});

describe("toolOutputIndicatesFailure", () => {
  it("preserves the command failure phrases across shells without copying the output", () => {
    for (const text of [
      "FILE NOT FOUND",
      "No files found",
      "ENOENT",
      "No such file or directory",
      "CommandNotFoundException",
      "command not found",
      "Cannot find path 'a' because it does not exist",
      "The term 'example' is not recognized",
      "is not recognized as the name of a cmdlet",
      "A parameter cannot be found that matches parameter name",
      "<exited with exit code 2>",
      "Exited with exit code 1",
      "Command exited with code 1.",
      "exit with code 2",
      "exit code: 127",
      "clean exit first, then ExIt CoDe: 3",
    ])
      expect(toolOutputIndicatesFailure(text)).toBe(true);
  });

  it("does not mark successful exit codes or incomplete failure phrases", () => {
    for (const text of [
      "Done",
      "exit code: 0",
      "Exited with exit code 0",
      "Command exited with code 0.",
      "exit with code\n2\n",
      "243:  // A backend started while another server holds this home's lock can only exit with code 78.",
      "cannot find path",
      "is not recognized",
      "exit",
      "not found",
      "the path cannot be found",
    ]) {
      expect(toolOutputIndicatesFailure(text)).toBe(false);
    }
  });
});

describe("commandIndicatesFailure", () => {
  it("reads a failure at the end of long output without an exit code", () => {
    const log = "compiling module\n".repeat(4_000);
    expect(commandIndicatesFailure({ output: `${log}<exited with exit code 1>` })).toBe(true);
    expect(commandIndicatesFailure({ output: `${log}<exited with exit code 0>` })).toBe(false);
  });
});

describe("toolOutputImages", () => {
  const mcpImage = { type: "image", data: "AAAA", mimeType: "image/png" };
  const claudeImage = {
    type: "image",
    source: { type: "base64", media_type: "image/JPEG", data: "BBBB" },
  };
  const text = { type: "text", text: "{}" };

  it("finds images in each place providers store them, in order", () => {
    expect(toolOutputImages({ content: [text, claudeImage, mcpImage] })).toEqual([
      { mimeType: "image/jpeg", data: "BBBB" },
      { mimeType: "image/png", data: "AAAA" },
    ]);
    expect(toolOutputImages([mcpImage])).toEqual([{ mimeType: "image/png", data: "AAAA" }]);
    expect(toolOutputImages(mcpImage)).toEqual([{ mimeType: "image/png", data: "AAAA" }]);
    const structuredContent = { screenshot: { mimeType: "image/png", width: 728, height: 354 } };
    const content = [text, mcpImage];
    const output = mcpToolResultOutput({ content, structuredContent });
    expect(toolOutputImages(output)).toEqual([{ mimeType: "image/png", data: "AAAA" }]);
    expect(output).toEqual({ content, structuredContent });
    expect(mcpToolResultOutput({ content: [text], structuredContent })).toBe(structuredContent);
    expect(mcpToolResultOutput({ content })).toBe(content);
    expect(mcpToolResultOutput({ content: [text], structuredContent: {} })).toEqual([text]);
    expect(mcpToolResultOutput({ content: [text], structuredContent: [] })).toEqual([text]);
  });

  it("skips types the server must not serve inline", () => {
    expect(
      toolOutputImages([
        { ...mcpImage, mimeType: "image/svg+xml" },
        { ...mcpImage, mimeType: "text/html" },
        { type: "image", source: { type: "url", url: "https://example.com/a.png" } },
      ]),
    ).toEqual([]);
  });
});

describe("toolOutputMedia", () => {
  const text = { type: "text", text: "Tool description" };
  const image = { type: "image", mimeType: "image/png", data: "AAAA" };
  const claude = {
    type: "image",
    source: { type: "base64", media_type: "image/JPEG", data: "BBBB" },
  };
  const audio = { type: "audio", mimeType: "Audio/WAV", data: "CCCC" };
  const video = { type: "video", mimeType: "video/mp4", data: "DDDD" };

  it("normalizes MCP and Claude data in content order without numbering text blocks as media", () => {
    const content = [text, image, claude, text, audio, video];
    const output = toolOutputMedia({ content });
    expect(output.previews).toEqual([
      { ...image, kind: "image" },
      { type: "image", kind: "image", mimeType: "image/jpeg", data: "BBBB" },
      { ...audio, kind: "audio", mimeType: "audio/wav" },
      { ...video, kind: "video" },
    ]);
    expect(output.mediaIndex.map((item) => item.blockIndex)).toEqual([1, 2, 4, 5]);
    expect(output).toMatchObject({ totalMediaCount: 4, truncatedMediaCount: 0 });
    expect(output.mediaIndex.every((item) => !("data" in item) && !("text" in item))).toBe(true);
    expect(toolOutputImages({ content })).toEqual([
      { mimeType: "image/png", data: "AAAA" },
      { mimeType: "image/jpeg", data: "BBBB" },
    ]);
  });

  it.each([
    ["image/png", "image"],
    ["audio/mpeg", "audio"],
    ["video/webm", "video"],
    ["application/pdf", "document"],
  ])(
    "preserves embedded %s bytes and linked metadata with structured content",
    (mimeType, kind) => {
      const uri = "sediment://file/123";
      const resource = { type: "resource", resource: { uri, mimeType, blob: "AQID" } };
      const link = {
        type: "resource_link",
        name: "asset",
        title: "Sample",
        description: "Result",
        uri,
        mimeType,
        size: 3,
      };
      const structuredContent = { taskId: "abc" };
      const content = [text, resource, link];
      const result = mcpToolResultOutput({ content, structuredContent });
      if (kind === "image") {
        const owner = { ...resource.resource, type: "image" };
        expect(result).toEqual({
          content: [text, { type: "resource", resource: owner }, link],
          structuredContent,
        });
        expect(resource.resource).not.toHaveProperty("type");
        expect(toolOutputImageBlocks(result)).toEqual([owner]);
      } else {
        expect(result).toEqual({ content, structuredContent });
      }
      expect(toolOutputMedia(result)).toEqual({
        totalMediaCount: 2,
        truncatedMediaCount: 0,
        previews: [
          { type: "resource", uri, mimeType, kind, data: "AQID" },
          {
            type: "resource_link",
            uri,
            mimeType,
            kind,
            name: "asset",
            title: "Sample",
            description: "Result",
            sizeBytes: 3,
          },
        ],
        mediaIndex: [
          { blockIndex: 1, type: "resource", uri, mimeType, kind },
          {
            blockIndex: 2,
            type: "resource_link",
            uri,
            mimeType,
            kind,
            name: "asset",
            title: "Sample",
            description: "Result",
            sizeBytes: 3,
          },
        ],
      });
      expect(toolOutputImages(result)).toEqual(
        kind === "image" ? [{ mimeType, data: "AQID" }] : [],
      );
      const projected = compactDynamicToolOutput(result);
      expect(projected).toEqual({
        taskId: "abc",
        totalMediaCount: 2,
        truncatedMediaCount: 0,
        mediaIndex: toolOutputMedia(result).mediaIndex,
      });
      expect(compactDynamicToolOutput(projected)).toEqual(projected);
      expect(toolOutputMedia(projected).mediaIndex).toEqual(toolOutputMedia(result).mediaIndex);
      expect(JSON.stringify(projected)).not.toContain("AQID");
    },
  );

  it("preserves non-image content on its own, including text resources and links without a MIME", () => {
    const structuredContent = { ok: true };
    const resource = {
      type: "resource",
      resource: { uri: "file:///readme", mimeType: "text/plain; charset=UTF-8", text: "notes" },
    };
    const link = { type: "resource_link", uri: "file:///video.mp4?download=1", name: "Video" };
    for (const block of [audio, video, resource, link]) {
      const content = [text, block];
      const output = mcpToolResultOutput({ content, structuredContent });
      expect(output).toEqual({ content, structuredContent });
      expect(toolOutputMedia(output).totalMediaCount).toBe(1);
      expect(toolOutputMedia(output).previews).toEqual([readToolOutputMedia(block)]);
      expect(toolOutputImages(output)).toEqual([]);
    }
    expect(readToolOutputMedia(resource)).toEqual({
      type: "resource",
      uri: "file:///readme",
      kind: "text",
      mimeType: "text/plain",
      text: "notes",
    });
    expect(readToolOutputMedia(link)).toEqual({ ...link, kind: "video", mimeType: "video/mp4" });
    expect(readToolOutputMedia({ type: "resource_link", uri: "doc://opaque" })).toEqual({
      type: "resource_link",
      kind: "document",
      uri: "doc://opaque",
    });
    expect(toolOutputMedia(resource).mediaIndex[0]).not.toHaveProperty("text");
    const plain = { type: "resource", resource: { uri: "doc://plain", text: "Long body" } };
    const projected = compactDynamicToolOutput({ content: plain, structuredContent });
    expect(compactDynamicToolOutput(projected)).toEqual(projected);
    expect(toolOutputMedia(projected).mediaIndex).toEqual([
      { blockIndex: 0, type: "resource", kind: "text", mimeType: "text/plain", uri: "doc://plain" },
    ]);
    const jsonResource = {
      type: "resource",
      resource: { uri: "doc://note", mimeType: "application/json", text: '{"status":"private"}' },
    };
    const jsonIndex = compactDynamicToolOutput([jsonResource]);
    expect(jsonIndex?.mediaIndex?.[0]?.kind).toBe("text");
    expect(JSON.stringify(jsonIndex)).not.toContain("private");
    expect(compactDynamicToolOutput(jsonIndex)).toEqual(jsonIndex);
    expect(
      readToolOutputMedia({ type: "resource_link", uri: "file:///manual.PDF#page=1" }),
    ).toMatchObject({ mimeType: "application/pdf", kind: "document" });
    expect(
      toolOutputMedia(mcpToolResultOutput({ content: audio, structuredContent })).previews,
    ).toEqual([readToolOutputMedia(audio)]);
  });

  it("keeps the full index for ten images and pages beyond the eight-preview window", () => {
    const images = Array.from({ length: 10 }, (_, index) => ({ ...image, data: `bytes-${index}` }));
    const content = [text, ...images.slice(0, 5), text, ...images.slice(5)];
    const result = mcpToolResultOutput({ content, structuredContent: { gallery: true } });
    const first = toolOutputMedia(result);
    expect(first.totalMediaCount).toBe(10);
    expect(first.truncatedMediaCount).toBe(2);
    expect(first.previews.map((entry) => entry.data)).toEqual(
      images.slice(0, 8).map((entry) => entry.data),
    );
    expect(first.mediaIndex).toHaveLength(10);
    expect(first.mediaIndex.map(({ blockIndex }) => content[blockIndex])).toEqual(images);
    expect(JSON.stringify(first.mediaIndex)).not.toContain("bytes-");
    const rest = toolOutputMedia(result, 8);
    expect(rest.mediaIndex).toEqual(first.mediaIndex);
    expect(rest.previews.map((entry) => entry.data)).toEqual(["bytes-8", "bytes-9"]);
    expect(rest.truncatedMediaCount).toBe(0);
    expect(toolOutputImageBlocks(result)).toEqual(images);
    expect(toolOutputImages(result)).toHaveLength(8);
    const stripped = omitToolOutputImageData(result);
    expect(toolOutputImageBlocks(stripped)).toHaveLength(8);
    expect(toolOutputMedia(stripped).mediaIndex).toEqual(first.mediaIndex);
    expect(JSON.stringify(stripped)).not.toContain("bytes-");
    const projected = compactDynamicToolOutput(result);
    expect(projected).toEqual({
      mediaIndex: first.mediaIndex,
      totalMediaCount: 10,
      truncatedMediaCount: 2,
    });
    expect(compactDynamicToolOutput(projected)).toEqual(projected);
    expect(compactDynamicToolOutput(content)).toEqual(projected);
  });

  it("preserves the aggregate image byte budget independently of preview count", () => {
    const data = "A".repeat(MAX_TOOL_OUTPUT_IMAGE_BASE64_LENGTH);
    const content = Array.from({ length: 10 }, () => ({ ...image, data }));
    expect(toolOutputImageBlocks(content)).toEqual(content.slice(0, 8));
    expect(toolOutputImages(content)).toHaveLength(8);
    expect(toolOutputMedia(content).mediaIndex).toHaveLength(10);
    expect(toolOutputMedia(content).truncatedMediaCount).toBe(2);
  });

  it("keeps exact counts when a snapshot must defer its entire index to the original output", () => {
    const content = Array.from({ length: 200 }, (_, i) => ({
      type: "resource_link",
      uri: `file:///example/${i}.wav`,
      mimeType: "audio/wav",
    }));
    const output = mcpToolResultOutput({ content, structuredContent: { taskId: "job-1" } });
    expect(toolOutputMedia(output).mediaIndex).toHaveLength(200);
    expect(toolOutputMedia(output, 192).previews.at(-1)?.uri).toBe("file:///example/199.wav");
    const wire = compactDynamicToolOutput(output);
    expect(wire).toEqual({
      taskId: "job-1",
      totalMediaCount: 200,
      truncatedMediaCount: 192,
      mediaIndexOmitted: true,
    });
    expect(compactDynamicToolOutput(wire)).toEqual(wire);
    expect(toolOutputMedia(wire)).toMatchObject({
      mediaIndexOmitted: true,
      totalMediaCount: 200,
      truncatedMediaCount: 192,
    });
    expect(
      compactDynamicToolOutput({
        content: [
          audio,
          { type: "resource", resource: { uri: "res://a", text: "x".repeat(100_000) } },
        ],
      }),
    ).toMatchObject({
      totalMediaCount: 2,
      mediaIndex: [
        { type: "audio", blockIndex: 0 },
        { type: "resource", blockIndex: 1, kind: "text" },
      ],
    });
  });

  it("does not copy bodies from retained metadata or accept a partial index as complete", () => {
    const item = { ...image, kind: "image", blockIndex: 4, text: "private" };
    const projected = compactDynamicToolOutput({ totalMediaCount: 1, mediaIndex: [item] });
    expect(projected).toEqual({
      totalMediaCount: 1,
      truncatedMediaCount: 0,
      mediaIndex: [{ type: "image", kind: "image", blockIndex: 4, mimeType: "image/png" }],
    });
    for (const mediaIndex of [[item], [item, item]]) {
      expect(compactDynamicToolOutput({ totalMediaCount: 2, mediaIndex })).toEqual({
        totalMediaCount: 2,
        truncatedMediaCount: 0,
        mediaIndexOmitted: true,
      });
    }
    expect(() => toolOutputMedia([], -1)).toThrow(RangeError);
  });

  it("retains stable media IDs and filenames through compaction and image byte omission", () => {
    const content = [
      { ...image, attachmentId: "attachment-1", name: "screen.png", sizeBytes: 3 },
      { ...audio, id: "clip", name: "clip.wav" },
      {
        type: "resource",
        artifactId: "file-2",
        resource: {
          uri: "res://stored",
          name: "report.pdf",
          mimeType: "application/pdf",
          blob: "AAAA",
        },
      },
    ];
    const index = toolOutputMedia(content).mediaIndex;
    expect(index).toMatchObject([
      { attachmentId: "attachment-1", name: "screen.png", sizeBytes: 3 },
      { id: "clip", name: "clip.wav" },
      { artifactId: "file-2", name: "report.pdf" },
    ]);
    expect(toolOutputMedia(omitToolOutputImageData(content)).mediaIndex).toEqual(index);
    const projected = compactDynamicToolOutput(content);
    expect(projected?.mediaIndex).toEqual(index);
    expect(compactDynamicToolOutput(projected)).toEqual(projected);
  });

  it("only strips inline raster bytes and keeps embedded and linked asset identities separate", () => {
    const resource = {
      type: "resource",
      resource: { uri: "res://preview", mimeType: "image/png", blob: "AAAA" },
    };
    const link = { type: "resource_link", uri: "res://other", mimeType: "image/png" };
    const value = [audio, resource, link, claude];
    const stripped = omitToolOutputImageData(value);
    expect(stripped).toEqual([
      audio,
      { type: "resource", resource: { uri: "res://preview", mimeType: "image/png" } },
      link,
      { type: "image", mimeType: "image/jpeg" },
    ]);
    expect(resource.resource.blob).toBe("AAAA");
    expect(toolOutputImages(stripped)).toEqual([
      { mimeType: "image/png" },
      { mimeType: "image/jpeg" },
    ]);
    expect(toolOutputImageBlocks(value)[0]).toBe(resource);
    const normalized = mcpToolResultOutput({ content: value });
    expect(Array.isArray(normalized)).toBe(true);
    if (!Array.isArray(normalized)) throw new Error("Expected MCP blocks");
    expect(toolOutputImageBlocks(normalized)[0]).toBe(normalized[1].resource);
    expect(toolOutputImages(normalized)[0]?.data).toBe("AAAA");
    expect(mcpToolResultOutput({ content: normalized })).toBe(normalized);
    expect(toolOutputImages(omitToolOutputImageData(normalized))).toEqual(
      toolOutputImages(stripped),
    );
    expect(
      toolOutputImages([
        { type: "resource", resource: { mimeType: "image/svg+xml", blob: "AAAA" } },
        link,
      ]),
    ).toEqual([]);
  });

  it("ignores malformed blocks and ordinary text without replacing the structured value", () => {
    const content = [
      null,
      text,
      { type: "resource" },
      { type: "resource_link", uri: "" },
      { type: "audio", mimeType: "text/plain", data: "AAAA" },
      { type: "image", source: { type: "url", url: "https://example.test/a.png" } },
    ];
    const structuredContent = { answer: 42 };
    expect(mcpToolResultOutput({ content, structuredContent })).toBe(structuredContent);
    expect(toolOutputMedia(content)).toEqual({
      previews: [],
      mediaIndex: [],
      totalMediaCount: 0,
      truncatedMediaCount: 0,
    });
  });
});
