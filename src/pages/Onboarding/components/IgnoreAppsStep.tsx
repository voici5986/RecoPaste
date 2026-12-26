import { useMount } from "ahooks";
import type { FC } from "react";
import { useTranslation } from "react-i18next";
import { useSnapshot } from "valtio";
import { saveExcludedApps } from "@/commands";
import SourceAppsTransfer from "@/pages/Preference/components/SourceAppsTransfer";
import { settingsState } from "@/stores/settings";
import { preloadSourceApps, refreshSourceApps } from "@/stores/sourceApps";
import type { Settings } from "@/types/settings";
import OnboardingStepLayout from "./OnboardingStepLayout";

const IgnoreAppsStep: FC = () => {
  const { t } = useTranslation("onboarding");
  const settings = useSnapshot(settingsState) as Settings;

  useMount(() => {
    void preloadSourceApps();
  });

  const excludedAppIds = settings.clipboard.filters.excludedAppIds;
  const handleExcludedAppsChange = async (ids: string[], path?: string) => {
    try {
      const saved = await saveExcludedApps(
        excludedAppIds,
        ids,
        path ? [path] : [],
      );
      if (path) await refreshSourceApps(saved);
    } catch {
      // 命令层已提示错误，保持原名单。
    }
  };

  return (
    <OnboardingStepLayout
      contentClassName="flex-1"
      description={t("ignoreApps.description")}
      icon={<i aria-hidden="true" className="i-lucide:ban" />}
      title={t("ignoreApps.title")}
    >
      <SourceAppsTransfer
        excludedAppIds={excludedAppIds}
        onChange={handleExcludedAppsChange}
      />
    </OnboardingStepLayout>
  );
};

export default IgnoreAppsStep;
