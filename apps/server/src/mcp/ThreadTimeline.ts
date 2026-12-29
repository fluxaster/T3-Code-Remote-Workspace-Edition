import {
  collaborationArtifactKind,
  type CollaborationArtifactReference,
  type EnvironmentId,
  idleCompactionOf,
  mergeCollaborationArtifacts,
  OrchestrationV2ProviderFailure,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
  type OrchestratorMcpThreadReadResult,
  type ThreadId,
} from "@t3tools/contracts";
import { historicalArtifacts } from "@t3tools/provider-core/server/handoffBudget";
import { expandAssistantCitationsForProvider } from "@t3tools/shared/assistantCitations";
import { fileChangeOperation } from "@t3tools/shared/toolActivity";
import { readToolOutputMedia } from "@t3tools/shared/toolOutput";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { PeerTimelineItem } from "../peer/PeerProtocol.ts";
import { providerFailure } from "../peer/PeerErrorMapper.ts";
import { WITHHELD, withoutWebhookUrlToken } from "../scheduledTasks/webhookUrlToken.ts";
import {
  THREAD_RESULT_MAX_BYTES,
  jsonBytes,
  longestFitting,
  textPageEnd,
  textPageStart,
} from "./ResponseBudget.ts";

const isProviderFailure = Schema.is(OrchestrationV2ProviderFailure);
const json = Schema.fromJsonString(Schema.Unknown);
const jsonText = Schema.encodeSync(json);
const decodeJson = Schema.decodeUnknownOption(json);
const dataUrl = /^data:([^;,\s]+);base64,/i;
const asRecord = (value: unknown) =>
  typeof value === "object" && value !== null ? (value as Readonly<Record<string, unknown>>) : null;

function activityOutput(item: OrchestrationV2TurnItem, environmentId: EnvironmentId) {
  const artifacts = [...historicalArtifacts(item, { environmentId })];
  if (item.type !== "dynamic_tool") return { artifacts, output: undefined };
  const structured = artifacts.flatMap((file, position) =>
    file.sourceBlockIndex === undefined ? [] : [position],
  );
  let index = 0;
  let inlineCount = 0;
  const inline = (mimeType: string, data: string, position = artifacts.length) => {
    inlineCount++;
    const sizeBytes = Buffer.byteLength(data.replace(dataUrl, "").replace(/\s/g, ""), "base64");
    const ref: CollaborationArtifactReference = artifacts[position] ?? {
      artifactId: `tool-output-media:${item.id}:${position}`,
      environmentId,
      sourceThreadId: item.threadId,
      sourceItemId: item.id,
      ...(item.runId ? { sourceRunId: item.runId } : {}),
      sourceBlockIndex: position,
      toolOutputIndex: position,
      name: `media-${position + 1}`,
      kind: collaborationArtifactKind(mimeType),
      mimeType,
      availability: "available",
      deliveryMode: "reference",
    };
    artifacts[position] = { ...ref, sizeBytes };
    return { artifactId: ref.artifactId, mimeType, sizeBytes };
  };
  const compact = (value: unknown): unknown => {
    if (typeof value === "string") {
      const mime = dataUrl.exec(value)?.[1];
      if (mime) return inline(mime, value);
      // Some adapters retain the JSON tool envelope as a string.
      if (/^\s*[[{]/u.test(value) && /"(?:data|blob)"\s*:/u.test(value)) {
        const parsed = decodeJson(value);
        if (Option.isSome(parsed)) {
          const before = inlineCount;
          const result = compact(parsed.value);
          if (inlineCount > before) return result;
        }
      }
      return value;
    }
    if (value === null || typeof value !== "object") return value;
    if (Array.isArray(value)) return value.map(compact);
    const media = readToolOutputMedia(value);
    if (media) {
      const position = structured[index++];
      if (media.data !== undefined) {
        return inline(media.mimeType ?? "application/octet-stream", media.data, position);
      }
    }
    const raw = asRecord(value);
    const payload = raw?.data ?? raw?.blob;
    if (
      typeof payload === "string" &&
      typeof raw?.mimeType === "string" &&
      /^(?:image|audio|video|application)\//i.test(raw.mimeType)
    ) {
      const id = raw.artifactId ?? raw.attachmentId ?? raw.id;
      const position = artifacts.findIndex((file) => file.artifactId === id);
      return inline(raw.mimeType, payload, position < 0 ? undefined : position);
    }
    return Object.fromEntries(Object.entries(value).map(([key, field]) => [key, compact(field)]));
  };
  return { artifacts, output: compact(item.output) };
}

// Thread reads show a webhook's signing secret as withheld.
function withoutWebhookSigningSecret(toolInput: unknown): unknown {
  const input = asRecord(toolInput);
  const schedule = asRecord(input?.schedule);
  const signature = asRecord(schedule?.signature);
  if (typeof signature?.secret !== "string") return toolInput;
  return { ...input, schedule: { ...schedule, signature: { ...signature, secret: WITHHELD } } };
}

const COMMAND_PREFIX = "$ ";

function turnItemText(item: OrchestrationV2TurnItem, output: unknown): string | null {
  switch (item.type) {
    case "notification":
      return [item.summary, item.detail].filter((part) => part !== undefined).join("\n");
    case "user_message":
      return expandAssistantCitationsForProvider(item.text);
    case "assistant_message":
    case "reasoning":
      return item.text;
    case "proposed_plan":
      return item.markdown;
    case "todo_list":
      return [item.explanation, ...item.steps.map((step) => `[${step.status}] ${step.text}`)]
        .filter((line): line is string => line !== undefined)
        .join("\n");
    case "user_input_request": {
      if (item.questionAnswer === undefined) return jsonText(item.questions);
      const attachmentsByQuestionId = Object.fromEntries(
        Object.entries(item.questionAnswer.attachmentsByQuestionId).flatMap(
          ([questionId, attachments]) =>
            attachments === undefined || attachments.length === 0
              ? []
              : [
                  [
                    questionId,
                    attachments.map(({ type, id, name, mimeType, sizeBytes }) => ({
                      type,
                      id,
                      name,
                      mimeType,
                      sizeBytes,
                    })),
                  ],
                ],
        ),
      );
      return jsonText({
        answers: item.questionAnswer.answers,
        ...(Object.keys(attachmentsByQuestionId).length === 0 ? {} : { attachmentsByQuestionId }),
        questions: item.questions,
      });
    }
    case "file_change":
      return [
        item.fileName,
        item.additions === undefined && item.deletions === undefined
          ? undefined
          : `+${item.additions ?? 0} -${item.deletions ?? 0}`,
        item.diffStr ?? item.newStr,
      ]
        .filter((line): line is string => line !== undefined)
        .join("\n");
    case "command_execution":
      return [COMMAND_PREFIX + item.input, item.output]
        .filter((line): line is string => line !== undefined)
        .join("\n");
    case "file_search":
      return jsonText({ pattern: item.pattern, results: item.results });
    case "web_search":
      return jsonText({ patterns: item.patterns, results: item.results });
    case "approval_request":
      return [item.prompt ?? item.requestKind, item.reason]
        .filter((line): line is string => line !== undefined)
        .join("\n");
    case "checkpoint":
      return jsonText(item.files);
    case "run_interrupt_request":
    case "run_interrupt_result":
    case "system_notice":
      return item.message;
    case "error":
      return item.failure.message;
    case "compaction":
      return item.summary ?? null;
    case "handoff":
      return item.summary ?? `${item.strategy} handoff to ${item.toProviderInstanceId}`;
    case "fork":
      return `Forked to thread ${item.targetThreadId}.`;
    case "thread_created":
      return `Created thread ${item.targetThreadId} with ${item.targetProviderInstanceId} (${item.targetModel}).`;
    case "secret_request":
      return `Asked the user for ${item.label}: ${item.secretStatus}.`;
    case "feedback_request":
      return `Asked the user to approve a ${item.preview.kind} report about ${item.preview.subject} for the T3 team: ${item.feedbackStatus}.`;
    case "handoff_request":
      return `Asked the user to move this thread${item.label === undefined ? "" : ` to ${item.label}`}: ${
        item.failure === undefined
          ? `${item.handoffStatus}.`
          : `${item.handoffStatus}, but the move failed: ${item.failure}`
      }`;
    case "link_request":
      return item.linkStatus === "linked"
        ? `Linked ${item.linkedLabel ?? item.url ?? "an environment"} (${item.linkedAccess}).`
        : `Asked the user to link ${item.url ?? "an environment"}: ${item.linkStatus}.`;
    case "subagent":
      return item.result ?? item.progress ?? item.prompt;
    case "dynamic_tool":
      return jsonText({
        toolName: item.toolName,
        input: withoutWebhookSigningSecret(item.input),
        output,
      });
  }
}

function commandPage(
  item: Extract<OrchestrationV2TurnItem, { type: "command_execution" }>,
  text: string,
  offset: number,
  end: number,
) {
  // The legacy cursor counts "$ " and the separating newline, after redaction.
  const inputEnd = COMMAND_PREFIX.length + withoutWebhookUrlToken(item.input).length;
  return {
    commandInput: text.slice(Math.max(offset, COMMAND_PREFIX.length), Math.min(end, inputEnd)),
    ...(item.output !== undefined && end > inputEnd
      ? { commandOutput: text.slice(Math.max(offset, inputEnd + 1), end) }
      : {}),
  };
}

function timelineItem(input: {
  readonly row: OrchestrationV2ThreadProjection["visibleTurnItems"][number];
  readonly maxChars: number;
  readonly environmentId: EnvironmentId;
  readonly senderTitles: ReadonlyMap<ThreadId, string>;
  readonly textOffset?: number;
  readonly messagesByThreadId: ReadonlyMap<ThreadId, OrchestrationV2ThreadProjection["messages"]>;
}): PeerTimelineItem {
  const { item } = input.row;
  const media = activityOutput(item, input.environmentId);
  const itemText = turnItemText(item, media.output);
  const text = itemText === null ? null : withoutWebhookUrlToken(itemText);
  const offset = textPageStart(text, input.textOffset ?? 0);
  const end = textPageEnd(text, offset, input.maxChars);
  const textTruncated = text !== null && text.length > end;
  const operation =
    input.row.item.type === "file_change" ? fileChangeOperation(input.row.item) : undefined;
  const messageId =
    input.row.item.type === "user_message" || input.row.item.type === "assistant_message"
      ? input.row.item.messageId
      : null;
  const message =
    messageId === null
      ? undefined
      : input.messagesByThreadId
          .get(input.row.sourceThreadId)
          ?.find((candidate) => candidate.id === messageId);
  const artifacts = mergeCollaborationArtifacts([
    ...media.artifacts,
    ...(message ? historicalArtifacts(message, { environmentId: input.environmentId }) : []),
  ]);
  const sender =
    message?.linkedSender ??
    (message?.senderThreadId && {
      threadId: message.senderThreadId,
      environmentId: input.environmentId,
      title: input.senderTitles.get(message.senderThreadId),
    });
  const activity = input.row.item;
  const description =
    offset === 0 && activity.type === "command_execution" && activity.description !== undefined
      ? withoutWebhookUrlToken(activity.description)
      : undefined;
  const descriptionEnd = textPageEnd(description ?? null, 0, input.maxChars);
  return {
    position: input.row.position,
    visibility: input.row.visibility,
    sourceThreadId: input.row.sourceThreadId,
    itemId: input.row.sourceItemId,
    ...(input.row.item.type === "subagent" ? { subagentId: input.row.item.subagentId } : {}),
    runId: input.row.item.runId,
    messageId,
    createdBy:
      message === undefined ? null : idleCompactionOf(message) ? "system" : message.createdBy,
    creationSource: message?.creationSource ?? null,
    ...(message?.senderThreadId === undefined ? {} : { senderThreadId: message.senderThreadId }),
    ...(sender ? { sender } : {}),
    ...(artifacts.length ? { artifacts } : {}),
    ...(item.type === "error" && isProviderFailure(item.failure)
      ? {
          failure: {
            ...providerFailure(item.failure),
            message: withoutWebhookUrlToken(item.failure.message),
          },
        }
      : {}),
    ...(text !== null && (textTruncated || offset > 0)
      ? { totalTextLength: text.length, textOffset: offset }
      : {}),
    type: input.row.item.type,
    ...(operation === undefined ? {} : { fileOperation: operation }),
    status: input.row.item.status,
    title: input.row.item.title,
    ...(description === undefined
      ? {}
      : { commandDescription: description.slice(0, descriptionEnd) }),
    ...(description !== undefined && description.length > descriptionEnd
      ? { commandDescriptionTruncated: true }
      : {}),
    text: text === null ? null : text.slice(offset, end),
    ...(item.type === "command_execution" && text !== null
      ? commandPage(item, text, offset, end)
      : {}),
    textTruncated,
    ...(textTruncated ? { nextTextOffset: end } : {}),
    updatedAt: DateTime.formatIso(input.row.item.updatedAt),
  };
}

/** The item with its text cut, and an oversized title too, until its JSON fits `maxBytes`. */
function timelineItemWithin(
  input: Parameters<typeof timelineItem>[0],
  maxBytes: number,
): PeerTimelineItem {
  const longestText = (title: string | null) => {
    const withText = (maxChars: number) => ({ ...timelineItem({ ...input, maxChars }), title });
    const chars = longestFitting(2, input.maxChars - 1, (n) => jsonBytes(withText(n)) <= maxBytes);
    return withText(Math.max(chars, 1));
  };
  const item = longestText(input.row.item.title);
  const title = item.title;
  if (title === null || jsonBytes(item) <= maxBytes) return item;
  // Half the budget for the title keeps `textOffset` pages of the text useful.
  const cutTitle = (chars: number) =>
    title.slice(0, chars === 0 ? 0 : textPageEnd(title, 0, chars));
  const titleChars = longestFitting(
    1,
    title.length - 1,
    (n) => jsonBytes({ ...item, title: cutTitle(n) }) <= maxBytes / 2,
  );
  return longestText(cutTitle(Math.max(titleChars, 0)));
}

/**
 * The items, read from the end the caller pages toward, whose result fits
 * THREAD_RESULT_MAX_BYTES; `start` is the first kept index. Never empty for a non-empty page.
 */
export function timelineItemsWithinBudget(
  envelope: Omit<OrchestratorMcpThreadReadResult, "items">,
  inputs: ReadonlyArray<Parameters<typeof timelineItem>[0]>,
  newestFirst: boolean,
): { readonly items: Array<PeerTimelineItem>; readonly start: number } {
  const budget = THREAD_RESULT_MAX_BYTES - jsonBytes({ ...envelope, items: [] }) - 48;
  const items: Array<PeerTimelineItem> = [];
  let bytes = 0;
  for (const input of newestFirst ? inputs.toReversed() : inputs) {
    const item = timelineItem(input);
    bytes += jsonBytes(item) + (items.length === 0 ? 0 : 1);
    if (bytes <= budget) {
      items.push(item);
      continue;
    }
    if (items.length === 0) items.push(timelineItemWithin(input, budget));
    break;
  }
  return newestFirst
    ? { items: items.toReversed(), start: inputs.length - items.length }
    : { items, start: 0 };
}
