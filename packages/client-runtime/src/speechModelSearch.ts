import type { EnvironmentSpeechModel, EnvironmentSpeechStatus } from "@t3tools/contracts";
import { foldSearchText } from "@t3tools/shared/path";
import { chooseSetupSpeechModel } from "@t3tools/shared/speech";

export function resolveSpeechSettingsModel(
  status: EnvironmentSpeechStatus | null,
  models: readonly EnvironmentSpeechModel[],
  intent: string,
  preferred: readonly string[],
) {
  if (!status?.supported) return null;
  const active = models.find((model) => model.active);
  if (active) return active;
  const offered =
    status.state === "missing-model"
      ? chooseSetupSpeechModel(models, {
          selectedModelId: status.modelId,
          intent,
          preferred,
          benchmarkTier: status.benchmarkTier,
        })?.model
      : undefined;
  return (
    offered ??
    models.find((model) => model.id === status.modelId) ?? {
      id: status.modelId,
      name: status.model,
      size: status.size,
      downloaded: 0,
      active: true,
      state: status.state === "missing-model" ? ("downloadable" as const) : ("installed" as const),
      languages: status.languages ?? [],
      supportsLanguageDetection: status.supportsLanguageDetection ?? false,
      supportsTranslation: status.supportsTranslation,
    }
  );
}

const languageNames = new Map<string, Intl.DisplayNames>();

export function speechLanguageLabel(code: string, locale: string): string {
  // Hermes builds without Intl.DisplayNames fall back to the code.
  if (typeof Intl.DisplayNames !== "function") return code.toUpperCase();
  let names = languageNames.get(locale);
  if (!names) {
    names = new Intl.DisplayNames([locale], { type: "language" });
    languageNames.set(locale, names);
  }
  return names.of(code) ?? code.toUpperCase();
}

export function speechModelMatchesSearch(
  model: Pick<EnvironmentSpeechModel, "name" | "description" | "languages">,
  search: string,
  locale: string,
): boolean {
  const query = foldSearchText(search.trim());
  if (!query) return true;
  return foldSearchText(
    [
      model.name,
      model.description,
      ...model.languages.flatMap((code) => [code, speechLanguageLabel(code, locale)]),
    ].join(" "),
  ).includes(query);
}
