import { useState } from "react";
import { TextInput, View } from "react-native";
import { useGT, useMessages } from "gt-react-native";
import {
  DEFAULT_DOUBAO_NARRATION,
  DOUBAO_TTS_MODEL,
  type ReadAloudSettings,
  type DoubaoNarration,
} from "@t3tools/contracts";
import { doubaoSpeakingStyles, parseDoubaoDictionary } from "@t3tools/client-runtime/voice-input";
import { ListToggleRow } from "../../components/ui/ListToggleRow";
import { ListSection } from "../../components/ui/ListSection";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { AppText } from "../../components/ui/AppText";

export function DoubaoNarrationSection({
  settings,
  voices,
  change,
}: {
  settings: ReadAloudSettings;
  voices: readonly string[];
  change: (patch: Partial<ReadAloudSettings>) => void;
}) {
  const gt = useGT();
  const styles = doubaoSpeakingStyles(useMessages());
  const narration = settings.doubao ?? DEFAULT_DOUBAO_NARRATION;
  const modern = !settings.model || settings.model === DOUBAO_TTS_MODEL;
  const update = (patch: Partial<DoubaoNarration>) =>
    change({ doubao: { ...narration, ...patch } });
  const [dictionary, setDictionary] = useState(narration.pronunciationDictionary.tone.join("\n"));
  const valid = parseDoubaoDictionary(dictionary);
  const custom = gt`Custom cloned voice ID (optional)`;
  const instructions = gt`Speaking style instructions`;
  const pronunciation = gt`Pronunciation dictionary`;
  return (
    <>
      <ListSection title={gt`Doubao Speech`}>
        <View className="gap-2 px-4 py-3">
          <AppText className="text-sm text-foreground">{custom}</AppText>
          <TextInput
            accessibilityLabel={custom}
            autoCapitalize="none"
            autoCorrect={false}
            maxLength={160}
            className="rounded-lg bg-background px-3 py-2 text-foreground"
            value={voices.includes(settings.voice) ? "" : settings.voice}
            onChangeText={(voice) => change({ voice: voice || voices[0] || "" })}
          />
        </View>
        {modern && (
          <>
            {(["zh", "en"] as const).map((language) => (
              <ListChoiceRow
                key={language}
                label={language === "zh" ? gt`Chinese` : gt`English`}
                selected={settings.language === language}
                onPress={() => change({ language })}
              />
            ))}
            <ListToggleRow
              label={gt`High fidelity mode`}
              value={narration.fidelityBoost}
              onValueChange={(fidelityBoost) => update({ fidelityBoost })}
            />
            <ListToggleRow
              label={gt`Parse inline emotion tags`}
              value={narration.enableInlineTag}
              onValueChange={(enableInlineTag) => update({ enableInlineTag })}
            />
          </>
        )}
        <ListToggleRow
          label={gt`Cache synthesized audio locally`}
          value={narration.enableAudioCache}
          onValueChange={(enableAudioCache) => update({ enableAudioCache })}
        />
      </ListSection>
      {modern && (
        <>
          <ListSection title={instructions}>
            {styles.map((style) => (
              <ListChoiceRow
                key={style.label}
                label={style.label}
                selected={narration.instructions[0] === style.instructions}
                onPress={() => update({ instructions: [style.instructions] })}
              />
            ))}
            <View className="px-4 py-3">
              <TextInput
                accessibilityLabel={instructions}
                multiline
                maxLength={2000}
                className="min-h-20 rounded-lg bg-background px-3 py-2 text-foreground"
                value={narration.instructions.join("\n")}
                onChangeText={(text) => update({ instructions: text ? [text] : [] })}
              />
            </View>
          </ListSection>
          <ListSection
            title={pronunciation}
            footer={
              valid
                ? gt`One entry per line, e.g. word/replacement`
                : gt`Use a different word on each line and separate it from its pronunciation with a slash.`
            }
          >
            <View className="px-4 py-3">
              <TextInput
                accessibilityLabel={pronunciation}
                multiline
                autoCapitalize="none"
                autoCorrect={false}
                className="min-h-20 rounded-lg bg-background px-3 py-2 text-foreground"
                value={dictionary}
                onChangeText={(value) => {
                  setDictionary(value);
                  const parsed = parseDoubaoDictionary(value);
                  if (parsed) update({ pronunciationDictionary: parsed });
                }}
              />
            </View>
          </ListSection>
        </>
      )}
    </>
  );
}
