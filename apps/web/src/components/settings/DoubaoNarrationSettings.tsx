import {
  DEFAULT_DOUBAO_NARRATION,
  DOUBAO_TTS_MODEL,
  doubaoLanguageCode,
  type DoubaoNarration,
  type ReadAloudSettings,
} from "@t3tools/contracts";
import { doubaoSpeakingStyles, parseDoubaoDictionary } from "@t3tools/client-runtime/voice-input";
import { speechLanguageLabel } from "@t3tools/client-runtime/speech-model-search";
import { T, useGT, useLocale, useMessages } from "gt-react";
import { PlayIcon, SquareIcon } from "lucide-react";
import { useState } from "react";
import { readAloudController } from "../../speech/readAloud";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import { CatalogCombobox } from "./CatalogCombobox";
import { SettingsRow } from "./settingsLayout";

type Props = {
  settings: ReadAloudSettings;
  voices: readonly { id: string; name: string }[];
  previewing: boolean;
  previewError: string | undefined;
  change: (patch: Partial<ReadAloudSettings>) => void;
};

export function DoubaoNarrationSettings({
  settings,
  voices,
  previewing,
  previewError,
  change,
}: Props) {
  const gt = useGT();
  const locale = useLocale();
  const styles = doubaoSpeakingStyles(useMessages());
  const voice = settings.voice || voices[0]?.id || "";
  const custom = voices.some((entry) => entry.id === voice) ? "" : voice;
  const narration = settings.doubao ?? DEFAULT_DOUBAO_NARRATION;
  const update = (patch: Partial<DoubaoNarration>) =>
    change({ doubao: { ...narration, ...patch } });
  const [draft, setDraft] = useState<string | null>(null);
  const dictionary = draft ?? narration.pronunciationDictionary.tone.join("\n");
  const parsed = parseDoubaoDictionary(dictionary);
  const language = doubaoLanguageCode(settings.language);
  const modern = !settings.model || settings.model === DOUBAO_TTS_MODEL;
  const preview = () => {
    if (previewing) return readAloudController.stop();
    void readAloudController.start(
      "read-aloud-preview",
      gt`This is a short preview of your selected voice.`,
      settings,
    );
  };
  const toggles = [
    { field: "fidelityBoost", label: gt`High fidelity mode` },
    { field: "enableInlineTag", label: gt`Parse inline emotion tags` },
    { field: "enableAudioCache", label: gt`Cache synthesized audio locally` },
  ] as const;
  return (
    <>
      <SettingsRow
        title={gt({ context: "the speaker voice used to read text aloud" })`Voice`}
        devicePreference
        description={
          previewError && (
            <span role="alert" className="text-destructive">
              {previewError}
            </span>
          )
        }
        control={
          <div className="flex max-w-full min-w-0 flex-wrap items-center gap-2">
            {voices.length > 0 && (
              <div className="w-48 max-w-full min-w-0 flex-1">
                <CatalogCombobox
                  items={custom ? [{ id: custom, name: custom }, ...voices] : voices}
                  value={voice}
                  onChange={(id) => {
                    if (id && id !== voice) change({ voice: id });
                  }}
                  label={gt`Read-aloud voice`}
                  placeholder={gt`Search voices`}
                  empty={<T>No voice matches.</T>}
                  showIds={false}
                />
              </div>
            )}
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={!voice || !parsed}
              onClick={preview}
            >
              {previewing ? <SquareIcon /> : <PlayIcon />}
              {previewing ? gt`Stop preview` : gt`Preview voice`}
            </Button>
          </div>
        }
      />
      <SettingsRow
        title={gt`Custom cloned voice ID (optional)`}
        devicePreference
        control={
          <div className="w-64 max-w-full">
            <Input
              aria-label={gt`Custom cloned voice ID (optional)`}
              autoComplete="off"
              spellCheck={false}
              maxLength={160}
              value={custom}
              onChange={(event) => change({ voice: event.target.value || voices[0]?.id || "" })}
            />
          </div>
        }
      />
      {modern && (
        <SettingsRow
          title={gt`Language`}
          devicePreference
          control={
            <Select
              value={language}
              onValueChange={(value) => {
                if (value) change({ language: value });
              }}
            >
              <SelectTrigger size="sm" aria-label={gt`Language`}>
                <SelectValue>{speechLanguageLabel(language, locale)}</SelectValue>
              </SelectTrigger>
              <SelectPopup>
                {["zh", "en"].map((code) => (
                  <SelectItem key={code} value={code}>
                    {speechLanguageLabel(code, locale)}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          }
        />
      )}
      {toggles.map(
        ({ field, label }) =>
          (modern || field === "enableAudioCache") && (
            <SettingsRow
              key={field}
              title={label}
              devicePreference
              control={
                <Switch
                  aria-label={label}
                  checked={narration[field]}
                  onCheckedChange={(value) => update({ [field]: value })}
                />
              }
            />
          ),
      )}
      {modern && (
        <>
          <SettingsRow
            title={gt`Speaking style instructions`}
            devicePreference
            control={
              <div className="flex flex-wrap gap-1.5">
                {styles.map((style) => (
                  <Button
                    key={style.label}
                    type="button"
                    size="sm"
                    variant="outline"
                    aria-pressed={narration.instructions[0] === style.instructions}
                    onClick={() => update({ instructions: [style.instructions] })}
                  >
                    {style.label}
                  </Button>
                ))}
              </div>
            }
          >
            <Textarea
              rows={3}
              size="sm"
              aria-label={gt`Speaking style instructions`}
              value={narration.instructions.join("\n")}
              maxLength={2000}
              onChange={(event) =>
                update({ instructions: event.target.value ? [event.target.value] : [] })
              }
            />
          </SettingsRow>
          <SettingsRow
            title={gt`Pronunciation dictionary`}
            devicePreference
            description={gt`One entry per line, e.g. word/replacement`}
          >
            <Textarea
              rows={3}
              size="sm"
              aria-label={gt`Pronunciation dictionary`}
              aria-invalid={!parsed}
              spellCheck={false}
              value={dictionary}
              onChange={(event) => {
                const value = event.target.value;
                setDraft(value);
                const next = parseDoubaoDictionary(value);
                if (next) update({ pronunciationDictionary: next });
              }}
              onBlur={() => {
                if (parsed) setDraft(null);
              }}
            />
            {!parsed && (
              <p
                role="alert"
                className="mt-1 text-xs text-destructive"
              >{gt`Use a different word on each line and separate it from its pronunciation with a slash.`}</p>
            )}
          </SettingsRow>
        </>
      )}
    </>
  );
}
