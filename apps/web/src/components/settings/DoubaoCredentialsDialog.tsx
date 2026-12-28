import {
  AuthOrchestrationOperateScope,
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
  DEFAULT_DOUBAO_ENDPOINTS,
  isSecretReference,
  type DoubaoRecognitionMode,
  type SettingsSecretValue,
} from "@t3tools/contracts";
import {
  configureDoubao,
  doubaoConfiguration,
  doubaoRecognitionModes,
  getCloudSpeechKeys,
  type DoubaoCredentialDraft,
} from "@t3tools/client-runtime/voice-input";
import { cloudSpeechDisclosure, readAloudEnvironmentLabel } from "@t3tools/shared/speechCopy";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import { T, useGT, useLocale, useMessages, Var } from "gt-react";
import { useState } from "react";
import { runEnvironmentSpeech } from "../../speech/runEnvironmentSpeech";
import {
  chooseAudioDestination,
  pendingCloudAudioChoice,
  useAudioChoice,
} from "../../speech/voiceConsent";
import type { EnvironmentPresentation } from "../../state/environments";
import { useEnvironmentScope, usePreparedConnection } from "../../state/session";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { useCloudRead } from "./CloudVoiceConfiguration";
import { SecretSourceInput, useSecretSources } from "./SecretSourceInput";

type Props = {
  environment: Pick<EnvironmentPresentation, "environmentId" | "label" | "serverConfig">;
  active: boolean;
  close: () => void;
  onReadAloud?: (bindingId: string, legacyOnly: boolean) => void;
};

export function DoubaoCredentialsDialog({ environment, active, close, onReadAloud }: Props) {
  const gt = useGT();
  const locale = useLocale();
  const messages = useMessages();
  const name = gt`Doubao Speech`;
  const id = environment.environmentId;
  const prepared = Option.getOrNull(usePreparedConnection(id));
  const canUse = useEnvironmentScope(id, AuthOrchestrationOperateScope);
  const canManage = useEnvironmentScope(id, AuthSettingsWriteScope);
  const canManageProviders = useEnvironmentScope(id, AuthProvidersManageScope);
  const sources = useSecretSources(id);
  const [presence, refresh] = useCloudRead(canUse ? prepared : null, getCloudSpeechKeys);
  const keys = AsyncResult.isSuccess(presence) ? presence.value : undefined;
  const settings = environment.serverConfig?.settings;
  const original = settings?.doubaoSpeech ?? DEFAULT_DOUBAO_ENDPOINTS;
  const [endpoints, setEndpoints] = useState(original);
  const [draft, setDraft] = useState<DoubaoCredentialDraft>({});
  const [invalid, setInvalid] = useState<Partial<Record<keyof DoubaoCredentialDraft, boolean>>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const [remove, setRemove] = useState(false);
  const choice = useAudioChoice();
  const destination = choice && choice !== "off" ? choice.destination : null;
  const currentMode =
    active && destination?.kind === "cloud" && destination.provider === "doubao"
      ? (destination.mode ?? "flash")
      : "realtime";
  const [mode, setMode] = useState<DoubaoRecognitionMode>(currentMode);
  const modes = doubaoRecognitionModes(messages);
  const change = doubaoConfiguration(
    original,
    remove ? original : endpoints,
    remove ? { apiKey: null, appId: null, accessToken: null } : draft,
  );
  const hasKey = Boolean(draft.apiKey || (!change?.moved && keys?.doubao));
  const hasLegacy = Boolean(
    (draft.appId && draft.accessToken) ||
    (!change?.moved && keys?.doubaoLegacy && draft.appId !== null && draft.accessToken !== null),
  );
  const canSubmit =
    !busy &&
    change &&
    keys?.doubaoBindingId === change.payload.bindingId &&
    (remove ||
      (!Object.values(invalid).some(Boolean) &&
        (hasKey || (onReadAloud && hasLegacy)) &&
        (hasLegacy || (!draft.appId && !draft.accessToken))));
  const submit = async () => {
    if (!canSubmit || !change || !prepared) return;
    setBusy(true);
    setError(false);
    const target = {
      kind: "cloud",
      provider: "doubao",
      environmentId: id,
      mode,
      bindingId: change.bindingId,
    } as const;
    const consent = !onReadAloud && !remove;
    const commit = consent && change.changed ? pendingCloudAudioChoice(target) : undefined;
    try {
      if (change.changed) await runEnvironmentSpeech(configureDoubao(prepared, change.payload));
      if (remove) {
        if (active && !onReadAloud) chooseAudioDestination(null);
      } else if (onReadAloud) onReadAloud(change.bindingId, !hasKey);
      else if (commit) commit();
      else chooseAudioDestination(target);
      close();
    } catch {
      setError(true);
      setBusy(false);
    }
  };
  const credential = (
    field: keyof DoubaoCredentialDraft,
    label: string,
    existing: SettingsSecretValue | undefined,
    configured: boolean,
  ) => {
    const stored =
      canManageProviders && isSecretReference(existing) && !change?.moved ? existing : "";
    const value = draft[field] === undefined ? stored : (draft[field] ?? "");
    const edit = (next: SettingsSecretValue | undefined) => {
      setDraft((previous) => {
        const updated = { ...previous };
        if (next) updated[field] = next;
        else if (stored) updated[field] = "";
        else delete updated[field];
        return updated;
      });
    };
    return (
      <div className="grid gap-1.5">
        <Label htmlFor={`doubao-${field}`}>{label}</Label>
        <SecretSourceInput
          id={`doubao-${field}`}
          aria-label={label}
          value={value}
          configured={!change?.moved && configured && draft[field] === undefined}
          disabled={busy}
          environmentId={id}
          maxLength={4096}
          sources={canManageProviders ? sources : []}
          onChange={(event) => edit(event.target.value)}
          onSecretChange={edit}
          onValidityChange={(valid) => setInvalid((current) => ({ ...current, [field]: !valid }))}
        />
      </div>
    );
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) close();
      }}
    >
      <DialogPopup className="max-w-md" showCloseButton={!busy}>
        <DialogHeader>
          <DialogTitle>
            {remove
              ? gt`Remove the ${{ company: name }} key?`
              : onReadAloud
                ? gt`Read replies aloud with ${{ name }}?`
                : gt`Use ${{ name }} for dictation?`}
          </DialogTitle>
          <DialogDescription>
            {remove ? (
              <T>
                Everyone using <Var>{name}</Var> for dictation or read aloud on{" "}
                <strong className="font-medium text-foreground">
                  <Var>{environment.label}</Var>
                </strong>{" "}
                will lose access.
              </T>
            ) : onReadAloud ? (
              <T>
                Replies you play are sent to <Var>{name}</Var> through{" "}
                <strong className="font-medium text-foreground">
                  <Var>{readAloudEnvironmentLabel(environment.label, locale)}</Var>
                </strong>
                , which bills its API key. The key is shared with dictation.
              </T>
            ) : (
              cloudSpeechDisclosure("doubao", environment.label, messages, mode === "realtime")
            )}
          </DialogDescription>
        </DialogHeader>
        {!remove && (
          <DialogPanel>
            {!canUse || !prepared ? (
              <T>
                Connect to <Var>{environment.label}</Var> to continue.
              </T>
            ) : AsyncResult.isFailure(presence) ? (
              <Button size="sm" variant="outline" onClick={refresh}>
                <T>Retry loading API key</T>
              </Button>
            ) : !keys ? (
              <p role="status">
                <T>Checking for an API key…</T>
              </p>
            ) : !keys.doubaoBindingId ? (
              <T>Update the server to use this action.</T>
            ) : (
              <div className="grid gap-4">
                {!onReadAloud && (
                  <div className="grid gap-1.5">
                    <Label htmlFor="doubao-mode">{gt`Recognition mode`}</Label>
                    <Select
                      value={mode}
                      disabled={busy}
                      onValueChange={(value) => {
                        if (value === "realtime" || value === "flash") setMode(value);
                      }}
                    >
                      <SelectTrigger id="doubao-mode" size="sm" aria-label={gt`Recognition mode`}>
                        <SelectValue>{modes.find((item) => item.id === mode)?.label}</SelectValue>
                      </SelectTrigger>
                      <SelectPopup>
                        {modes.map(({ id, label }) => (
                          <SelectItem key={id} value={id}>
                            {label}
                          </SelectItem>
                        ))}
                      </SelectPopup>
                    </Select>
                  </div>
                )}
                {canManage ? (
                  <>
                    {credential(
                      "apiKey",
                      gt`Doubao API Key`,
                      settings?.cloudSpeechCredentials.doubao,
                      Boolean(keys.doubao),
                    )}
                    <details className="text-sm">
                      <summary className="cursor-pointer font-medium">{gt`Advanced`}</summary>
                      <div className="mt-3 grid gap-3">
                        {(["ttsBaseUrl", "asrBaseUrl"] as const).map((field) => {
                          const label =
                            field === "ttsBaseUrl"
                              ? gt`Speech synthesis base URL`
                              : gt`Speech recognition base URL`;
                          return (
                            <div key={field} className="grid gap-1.5">
                              <Label htmlFor={field}>{label}</Label>
                              <Input
                                id={field}
                                aria-label={label}
                                autoComplete="off"
                                spellCheck={false}
                                disabled={!canManageProviders || busy}
                                value={endpoints[field]}
                                onChange={(event) =>
                                  setEndpoints({ ...endpoints, [field]: event.target.value })
                                }
                              />
                            </div>
                          );
                        })}
                        <p className="text-xs text-muted-foreground">{gt`Changing either address clears saved Doubao credentials. Only use trusted servers.`}</p>
                        {credential(
                          "appId",
                          gt`Legacy app ID`,
                          settings?.cloudSpeechCredentials.doubaoAppId,
                          Boolean(keys.doubaoLegacy),
                        )}
                        {credential(
                          "accessToken",
                          gt`Legacy access token`,
                          settings?.cloudSpeechCredentials.doubaoAccessToken,
                          Boolean(keys.doubaoLegacy),
                        )}
                        {keys.doubaoLegacy && (
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            disabled={busy}
                            onClick={() => setDraft({ ...draft, appId: null, accessToken: null })}
                          >
                            {gt`Remove ${{ name: "ICL 2.0" }}`}
                          </Button>
                        )}
                      </div>
                    </details>
                  </>
                ) : !hasKey && !hasLegacy ? (
                  <T>
                    Ask an administrator on <Var>{environment.label}</Var> to add an API key.
                  </T>
                ) : null}
                {(original.ttsBaseUrl !== DEFAULT_DOUBAO_ENDPOINTS.ttsBaseUrl ||
                  original.asrBaseUrl !== DEFAULT_DOUBAO_ENDPOINTS.asrBaseUrl) && (
                  <p className="break-all text-xs text-muted-foreground">
                    {onReadAloud ? endpoints.ttsBaseUrl : endpoints.asrBaseUrl}
                  </p>
                )}
                {!change && (
                  <p
                    role="alert"
                    className="text-sm text-destructive"
                  >{gt`Check your settings and try again.`}</p>
                )}
              </div>
            )}
          </DialogPanel>
        )}
        {error && (
          <p
            role="alert"
            className="px-6 text-sm text-destructive"
          >{gt`Couldn’t save this change. Check your connection and try again.`}</p>
        )}
        <DialogFooter>
          {!remove && canManage && (keys?.doubao || keys?.doubaoLegacy) && (
            <div className="sm:mr-auto">
              <Button size="sm" variant="ghost" disabled={busy} onClick={() => setRemove(true)}>
                <T>Remove key…</T>
              </Button>
            </div>
          )}
          <Button size="sm" variant="outline" disabled={busy} onClick={close}>
            <T>Cancel</T>
          </Button>
          <Button
            size="sm"
            variant={remove ? "destructive" : "default"}
            disabled={!canSubmit}
            onClick={() => void submit()}
          >
            {remove ? gt`Remove key` : active ? gt({ context: "verb" })`Save` : gt`Save and enable`}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
