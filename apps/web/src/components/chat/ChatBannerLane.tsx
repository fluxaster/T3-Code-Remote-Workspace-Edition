import type {
  EnvironmentId,
  OrchestrationV2ProviderFailureClass,
  ProviderInstanceId,
  ServerProvider,
  ThreadId,
} from "@t3tools/contracts";
import type { Dispatch, SetStateAction } from "react";
import {
  dismissProviderStatusBannerForSession,
  ProviderStatusBanner,
} from "./ProviderStatusBanner";
import { type ThreadRecoveryInput, useThreadRecovery } from "./useThreadRecovery";
import { dismissThreadErrorBannerForSession, ThreadErrorBanner } from "./ThreadErrorBanner";

/**
 * The banners above the timeline. The dismiss handlers are built here from plain
 * values, so a ChatView render that changes neither banner leaves both cached.
 */
export function ChatBannerLane(props: {
  environmentId: EnvironmentId;
  providerStatus: ServerProvider | null;
  providerStatusDismissalKey: string | null;
  onOpenProviderSetup: (instanceId: ProviderInstanceId) => void;
  threadId: ThreadId;
  threadError: string | null;
  threadErrorClass: OrchestrationV2ProviderFailureClass | null;
  threadErrorCode: string | null;
  threadErrorBannerKey: string | null;
  recovery: ThreadRecoveryInput | null;
  setThreadError: (threadId: ThreadId | null, error: string | null) => void;
  setThreadErrorBannerDismissTick: Dispatch<SetStateAction<number>>;
}) {
  const {
    providerStatus,
    providerStatusDismissalKey,
    onOpenProviderSetup,
    threadId,
    threadError,
    threadErrorClass,
    threadErrorCode,
    threadErrorBannerKey,
    setThreadError,
    setThreadErrorBannerDismissTick,
  } = props;
  if (!providerStatus && !threadError) return null;
  return (
    <div className="chat-banner-lane flex max-h-1/2 min-w-0 shrink-0 flex-col overflow-y-auto overscroll-contain pb-3 empty:hidden">
      {providerStatus ? (
        <ProviderStatusBanner
          environmentId={props.environmentId}
          status={providerStatus}
          onDismiss={() => dismissProviderStatusBannerForSession(providerStatusDismissalKey)}
          onOpenProviderSetup={onOpenProviderSetup}
        />
      ) : null}
      <ErrorBanner
        key={threadErrorBannerKey}
        recovery={props.recovery}
        environmentId={props.environmentId}
        onProviderSetup={props.onOpenProviderSetup}
        onRecovered={() => {
          dismissThreadErrorBannerForSession(threadErrorBannerKey);
          setThreadErrorBannerDismissTick((tick) => tick + 1);
        }}
        error={threadError}
        errorClass={threadErrorClass}
        errorCode={threadErrorCode}
        onDismiss={() => {
          setThreadError(threadId, null);
          dismissThreadErrorBannerForSession(threadErrorBannerKey);
          setThreadErrorBannerDismissTick((tick) => tick + 1);
        }}
      />
    </div>
  );
}

type ErrorProps = Omit<React.ComponentProps<typeof ThreadErrorBanner>, "recovery"> & {
  readonly recovery: ThreadRecoveryInput | null;
  readonly environmentId: EnvironmentId;
  readonly onRecovered: () => void;
  readonly onProviderSetup: (id: ProviderInstanceId) => void;
};

function ErrorBanner({
  recovery,
  environmentId,
  onRecovered,
  onProviderSetup,
  ...banner
}: ErrorProps) {
  return recovery && banner.error ? (
    <RecoverableError
      {...banner}
      error={banner.error}
      recovery={recovery}
      environmentId={environmentId}
      onProviderSetup={onProviderSetup}
      onRecovered={onRecovered}
    />
  ) : (
    <ThreadErrorBanner {...banner} />
  );
}

function RecoverableError({
  recovery,
  environmentId,
  onRecovered,
  onProviderSetup,
  ...banner
}: ErrorProps & { recovery: ThreadRecoveryInput; error: string }) {
  const controller = useThreadRecovery(recovery, environmentId, banner.error, onRecovered);
  return (
    <ThreadErrorBanner
      {...banner}
      recovery={controller}
      onOpenSetup={() => onProviderSetup(recovery.projection.thread.modelSelection.instanceId)}
    />
  );
}
