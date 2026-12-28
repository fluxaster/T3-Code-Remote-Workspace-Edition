import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { selectAttachedAttention } from "@t3tools/client-runtime/state/attached-threads";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { T, useGT } from "gt-react";
import { ArrowRightIcon, MessageCircleIcon, ShieldQuestionIcon } from "lucide-react";
import { memo } from "react";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { requestWorkspaceFocus } from "~/lib/workspaceFocus";
import { attachedShellIndexAtom } from "./attachedShellIndex";
import { AttachedParentBanner, type AttachedParentBannerProps } from "./AttachedParentBanner";

const attentionFor = Atom.family((key: string) => {
  const [environmentId, threadId] = JSON.parse(key) as [EnvironmentId, ThreadId];
  const parent = scopeThreadRef(environmentId, threadId);
  return Atom.make((get) => selectAttachedAttention(get(attachedShellIndexAtom), parent)).pipe(
    Atom.withEquality(
      (a: ReturnType<typeof selectAttachedAttention>, b) =>
        a.length === b.length &&
        a.every(
          (item, i) =>
            item.requestId === b[i]?.requestId &&
            item.threadId === b[i]?.threadId &&
            item.title === b[i]?.title &&
            item.approval === b[i]?.approval,
        ),
    ),
    Atom.withLabel(`web-attached-attention:${key}`),
  );
});

const AttachedAttentionBanner = memo(function AttachedAttentionBanner({
  environmentId,
  threadId,
  onOpenParent: openThread,
}: AttachedParentBannerProps) {
  const gt = useGT();
  const atom = attentionFor(JSON.stringify([environmentId, threadId]));
  const items = useAtomValue(atom);
  const first = items[0];
  if (!first) return null;
  const { title, approval, requestId } = first;
  const Icon = approval ? ShieldQuestionIcon : MessageCircleIcon;
  return (
    <button
      type="button"
      data-attached-attention=""
      className="flex w-full shrink-0 cursor-pointer items-center gap-2 border-b border-warning/25 bg-warning/10 px-4 py-2 text-xs hover:bg-warning/15 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring sm:px-5"
      onClick={async (event) => {
        const doc = event.currentTarget.ownerDocument;
        if (
          !appAtomRegistry
            .get(atom)
            .some((item) => item.threadId === first.threadId && item.requestId === requestId)
        )
          return;
        await openThread(first.threadId);
        requestWorkspaceFocus(
          {
            area: approval ? "conversation" : "composer",
            selector: `[data-attached-request="${CSS.escape(requestId)}"]`,
          },
          doc,
        );
      }}
    >
      <Icon aria-hidden className="size-4 shrink-0 text-warning" />
      <span className="truncate">
        {approval ? gt`Approval needed in ${{ title }}` : gt`Question in ${{ title }}`}
      </span>
      {items.length > 1 ? <span className="shrink-0 tabular-nums">+{items.length - 1}</span> : null}
      <span className="ms-auto shrink-0 font-medium">
        {approval ? <T>Open approval</T> : <T>Open question</T>}
      </span>
      <ArrowRightIcon aria-hidden className="size-3.5 shrink-0" />
    </button>
  );
});

export const AttachedRelationshipBanners = memo(function AttachedRelationshipBanners(
  props: AttachedParentBannerProps,
) {
  return (
    <>
      {props.attachedParentThreadId ? (
        <AttachedParentBanner key={props.attachedParentThreadId} {...props} />
      ) : null}
      {props.isServerThread ? <AttachedAttentionBanner {...props} /> : null}
    </>
  );
});
