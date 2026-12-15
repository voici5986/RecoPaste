import { useMount, useUnmount } from "ahooks";
import { Checkbox, Empty } from "antd";
import type { FC } from "react";
import { useEffect, useEffectEvent, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  detectLegacyData,
  importLegacyData,
  type LegacyImportSelection,
  type OnboardingLegacyDataDetection,
} from "@/commands";
import CustomIconButton from "@/components/CustomIconButton";
import { log } from "@/utils/log";
import type { OnboardingStepProps } from "../types";
import OnboardingStepLayout from "./OnboardingStepLayout";

const LegacyImportStep: FC<OnboardingStepProps> = (props) => {
  const { onActionLoadingChange, onActionsChange, requestNext } = props;
  const { t } = useTranslation("onboarding");
  const [detection, setDetection] =
    useState<OnboardingLegacyDataDetection | null>(null);
  const [loading, setLoading] = useState(false);
  const [importing, setImporting] = useState(false);
  const [selectedTypes, setSelectedTypes] = useState<LegacyImportSelection[]>([
    "normal",
    "favorite",
  ]);

  useEffect(() => {
    onActionLoadingChange?.(loading || importing);
  }, [importing, loading, onActionLoadingChange]);

  useUnmount(() => {
    onActionLoadingChange?.(false);
    onActionsChange?.(null);
  });

  const runDetection = async () => {
    setLoading(true);

    try {
      const result = await detectLegacyData();
      setDetection(result);
    } catch (error) {
      log.warn("detect legacy data failed", error);
    } finally {
      setLoading(false);
    }
  };

  useMount(() => {
    void runDetection();
  });

  const handleRefreshClick = async () => {
    await runDetection();
  };

  const handleImportSelectionChange = (
    nextChecked: LegacyImportSelection[],
  ) => {
    setSelectedTypes(nextChecked);
  };

  const handleImportClick = async () => {
    if (selectedTypes.length === 0) {
      return false;
    }

    setImporting(true);

    try {
      await importLegacyData(selectedTypes);
      const refreshed = await detectLegacyData();
      setDetection(refreshed);
      return true;
    } catch (error) {
      log.warn("import legacy data failed", error);
      return false;
    } finally {
      setImporting(false);
    }
  };

  const handleImportAndContinue = useEffectEvent(async () => {
    const imported = await handleImportClick();
    if (!imported) {
      return;
    }

    await requestNext?.();
  });

  const handleSkip = useEffectEvent(async () => {
    await requestNext?.();
  });

  const hasImportableData =
    detection?.importableItemCount !== void 0 &&
    detection.importableItemCount > 0;
  const hasLegacyDataWithoutImportableItems =
    detection?.found === true && !hasImportableData;

  useEffect(() => {
    onActionsChange?.({
      extraText: t("actions.skip"),
      nextDisabled: !hasImportableData || selectedTypes.length === 0,
      nextText: t("legacyImport.importAction"),
      onExtra: handleSkip,
      onNext: handleImportAndContinue,
    });
  }, [hasImportableData, onActionsChange, selectedTypes.length, t]);

  return (
    <OnboardingStepLayout
      description={t("legacyImport.description")}
      icon={<i aria-hidden="true" className="i-lucide:database-backup" />}
      title={t("legacyImport.title")}
    >
      <section className="rounded-2 border-ant-border-secondary bg-ant-container flex flex-col gap-3 border p-4">
        <div className="flex items-center justify-between gap-4">
          <div>
            <h2 className="text-ant-text m-0 text-lg font-semibold">
              {t("legacyImport.cardTitle")}
            </h2>
            <p className="text-ant-secondary m-0 mt-1 text-sm">
              {t("legacyImport.cardDescription")}
            </p>
          </div>
          <CustomIconButton
            icon={<i aria-hidden="true" className="i-lucide:refresh-cw" />}
            loading={loading}
            onClick={handleRefreshClick}
          >
            {t("legacyImport.refresh")}
          </CustomIconButton>
        </div>

        {detection?.found ? (
          <>
            <div className="rounded-2 border-ant-border-secondary bg-ant-bg-layout/30 text-ant-secondary border px-4 py-3 text-sm">
              <span className="text-ant-text font-medium">
                {t("legacyImport.summary.detectedValue")}
              </span>
              <span className="mx-2">·</span>
              <span>
                {t("legacyImport.summary.compactItems", {
                  count: detection.importableItemCount,
                })}
              </span>
            </div>

            {hasLegacyDataWithoutImportableItems ? (
              <p className="rounded-2 border-ant-border-secondary/70 bg-ant-bg-layout/30 text-ant-secondary m-0 border px-4 py-3 text-sm">
                {t("legacyImport.noImportableNote")}
              </p>
            ) : null}
          </>
        ) : (
          <Empty
            description={
              loading
                ? t("legacyImport.detecting")
                : t("legacyImport.emptyDescription")
            }
            image={Empty.PRESENTED_IMAGE_SIMPLE}
          />
        )}

        {hasImportableData && detection ? (
          <section className="rounded-2 border-ant-border-secondary/70 bg-ant-bg-layout/30 flex flex-col gap-2 border p-3">
            <span className="text-ant-text text-sm font-medium">
              {t("legacyImport.importSectionTitle")}
            </span>
            <Checkbox.Group
              className="flex flex-col gap-2"
              onChange={(checked) => {
                handleImportSelectionChange(checked as LegacyImportSelection[]);
              }}
              value={selectedTypes}
            >
              <div className="rounded-2 border-ant-border-secondary bg-ant-container flex items-center justify-between border px-3 py-2.5">
                <Checkbox value="normal">
                  {t("legacyImport.types.normal")}
                </Checkbox>
                <span className="text-ant-text text-sm font-semibold">
                  {detection.normalItemCount}
                </span>
              </div>
              <div className="rounded-2 border-ant-border-secondary bg-ant-container flex items-center justify-between border px-3 py-2.5">
                <Checkbox value="favorite">
                  {t("legacyImport.types.favorite")}
                </Checkbox>
                <span className="text-ant-text text-sm font-semibold">
                  {detection.favoriteItemCount}
                </span>
              </div>
            </Checkbox.Group>
          </section>
        ) : null}
      </section>
    </OnboardingStepLayout>
  );
};

export default LegacyImportStep;
