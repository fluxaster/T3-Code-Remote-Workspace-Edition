import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  MAX_CUSTOM_REMOTE_ENDPOINTS,
  parseCustomRemoteEndpointsInput,
} from "@t3tools/shared/customRemoteEndpoints";
import { useState } from "react";
import { T, useGT, useMessages } from "gt-react";

import { refreshDesktopNetworkAccessState } from "~/state/desktopNetworkAccess";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Spinner } from "../ui/spinner";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { SettingsRow } from "./settingsLayout";

interface CustomRemoteEndpointsRowProps {
  readonly savedUrls: readonly string[];
  readonly managed?: string | undefined;
  readonly onSave: (urls: readonly string[]) => Promise<unknown>;
}

export function CustomRemoteEndpointsRow({
  savedUrls,
  managed,
  onSave,
}: CustomRemoteEndpointsRowProps) {
  const gt = useGT();
  const m = useMessages();
  const savedText = savedUrls.join(", ");
  const [prevSavedText, setPrevSavedText] = useState(savedText);
  const [draft, setDraft] = useState(savedText);
  const [error, setError] = useState<string | null>(null);
  const [isSaving, setIsSaving] = useState(false);

  if (savedText !== prevSavedText) {
    setPrevSavedText(savedText);
    setDraft(savedText);
    setError(null);
  }

  const isDirty = draft.trim() !== savedText;

  const commitUrls = async (urls: readonly string[]) => {
    setIsSaving(true);
    setError(null);
    try {
      await onSave(urls);
      refreshDesktopNetworkAccessState();
      toastManager.add(
        stackedThreadToast({
          type: "success",
          title: urls.length > 0 ? gt`Remote relay URL saved` : gt`Remote relay URL cleared`,
          description:
            urls.length > 0
              ? gt`Pairing links and QR codes now use this address directly.`
              : gt`Self-hosted remote relay endpoints were removed.`,
        }),
      );
    } catch (saveError) {
      setError(
        thrownErrorMessage(saveError, m) ??
          (saveError instanceof Error && saveError.message.trim().length > 0
            ? saveError.message
            : gt`Could not save remote relay URL.`),
      );
    } finally {
      setIsSaving(false);
    }
  };

  const handleSave = () => {
    const parsed = parseCustomRemoteEndpointsInput(draft, { requireHttps: true });
    if (parsed.invalidEntries.length > 0) {
      setError(
        gt`Invalid URL: ${{ entries: parsed.invalidEntries.join(", ") }}. Use a public https:// IP or domain.`,
      );
      return;
    }
    if (parsed.overflowEntries.length > 0) {
      setError(
        gt`At most ${{ count: String(MAX_CUSTOM_REMOTE_ENDPOINTS) }} remote relay URLs are supported.`,
      );
      return;
    }
    void commitUrls(parsed.urls);
  };

  const handleClear = () => {
    setDraft("");
    void commitUrls([]);
  };

  return (
    <SettingsRow
      title={gt`Self-hosted remote relay`}
      description={gt`Public HTTPS URL (IP or domain) of your reverse proxy or frp tunnel. Pairing links and QR codes open this address directly for mobile browsers and apps.`}
      managed={managed}
      status={error ? <span className="block text-destructive">{error}</span> : null}
      control={
        <div className="flex w-full flex-wrap items-center justify-end gap-2 sm:w-auto">
          <Input
            size="sm"
            value={draft}
            disabled={isSaving || managed !== undefined}
            onChange={(event) => {
              setDraft(event.target.value);
              if (error) setError(null);
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter" && isDirty && !isSaving) {
                event.preventDefault();
                handleSave();
              }
            }}
            placeholder="https://203.0.113.10:52010"
            aria-label={gt`Self-hosted remote relay URL`}
            className="w-full sm:w-64"
          />
          <Button
            size="sm"
            variant="outline"
            disabled={isSaving || managed !== undefined || !isDirty}
            onClick={handleSave}
          >
            {isSaving && <Spinner size="sm" />}
            <T>Save</T>
          </Button>
          {savedUrls.length > 0 ? (
            <Button
              size="sm"
              variant="ghost"
              disabled={isSaving || managed !== undefined}
              onClick={handleClear}
            >
              <T>Clear</T>
            </Button>
          ) : null}
        </div>
      }
    />
  );
}
