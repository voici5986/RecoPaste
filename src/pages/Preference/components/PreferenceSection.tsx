import type { FC } from "react";
import { useTranslation } from "react-i18next";
import type {
  ChangeStorageLocationResult,
  CleanCacheResult,
  ExportHistoryBackupResult,
  StorageLocation,
} from "@/commands";
import type { Settings } from "@/types/settings";
import { cn } from "@/utils/cn";
import type {
  PreferenceSection as PreferenceSectionModel,
  PreferenceSetting,
  SettingValue,
} from "../types/preferences";
import { translatePreferenceSection } from "../utils/preferenceI18n";
import PreferenceSettingRow from "./PreferenceSettingRow";

interface PreferenceSectionProps {
  highlightedSettingId: string | null;
  highlightToken: number;
  revealedSettingId: string | null;
  section: PreferenceSectionModel;
  settings: Settings;
  shouldReduceMotion: boolean;
  storageLocation: StorageLocation | null;
  onActionComplete?: (
    setting: PreferenceSetting,
    result?:
      | ChangeStorageLocationResult
      | CleanCacheResult
      | ExportHistoryBackupResult,
  ) => void;
  onChange: (setting: PreferenceSetting, value: SettingValue) => Promise<void>;
}

/**
 * 偏好页主内容里的一个语义分组。
 */
const PreferenceSection: FC<PreferenceSectionProps> = (props) => {
  const { t } = useTranslation("preferences");
  const {
    highlightedSettingId,
    highlightToken,
    revealedSettingId,
    section,
    settings,
    shouldReduceMotion,
    storageLocation,
    onActionComplete,
    onChange,
  } = props;
  return (
    <section id={section.id}>
      <h2 className="m-0 mb-2 flex items-center gap-2 text-sm font-semibold">
        <i
          aria-hidden="true"
          className={cn("text-ant-primary text-base", section.icon)}
        />
        {translatePreferenceSection(t, section, "title")}
      </h2>
      <div className="rounded-3 border-ant-border-secondary bg-ant-container overflow-hidden border">
        {section.settings.map((setting) => {
          return (
            <PreferenceSettingRow
              highlighted={setting.id === highlightedSettingId}
              highlightToken={highlightToken}
              key={setting.id}
              onActionComplete={onActionComplete}
              onChange={onChange}
              revealed={setting.id === revealedSettingId}
              setting={setting}
              settings={settings}
              shouldReduceMotion={shouldReduceMotion}
              storageLocation={storageLocation}
            />
          );
        })}
      </div>

      {section.id === "about" ? (
        <div className="text-ant-secondary px-4 py-3 text-xs leading-5">
          {t("schema.fonts.misansAttribution")}
        </div>
      ) : null}
    </section>
  );
};

export default PreferenceSection;
