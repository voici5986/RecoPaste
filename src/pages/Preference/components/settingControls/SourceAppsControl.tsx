import { Button, Modal } from "antd";
import { type FC, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { saveExcludedApps } from "@/commands";
import { refreshSourceApps } from "@/stores/sourceApps";
import type { Settings } from "@/types/settings";
import type { PreferenceSetting } from "../../types/preferences";
import { translatePreferenceSetting } from "../../utils/preferenceI18n";
import SourceAppsTransfer from "../SourceAppsTransfer";

interface SourceAppsControlProps {
  disabled: boolean;
  setting: PreferenceSetting;
  settings: Settings;
}

/**
 * 设置页只在确认后写入忽略列表，取消时丢弃本次编辑。
 */
const SourceAppsControl: FC<SourceAppsControlProps> = (props) => {
  const { disabled, setting, settings } = props;
  const { t } = useTranslation("preferences");
  const { t: commonT } = useTranslation("common");
  const [draftIds, setDraftIds] = useState<string[] | null>(null);
  const baseline = useRef<string[]>([]);
  const pendingPaths = useRef(new Set<string>());
  const [adding, setAdding] = useState(false);
  const [saving, setSaving] = useState(false);
  const excludedIds = settings.clipboard.filters.excludedAppIds;

  const openModal = () => {
    baseline.current = excludedIds;
    pendingPaths.current.clear();
    setDraftIds(excludedIds);
    void refreshSourceApps(excludedIds);
  };

  const closeModal = () => {
    if (!saving && !adding) setDraftIds(null);
  };

  const updateDraft = (ids: string[], path?: string) => {
    if (path) pendingPaths.current.add(path);
    setDraftIds(ids);
  };

  const saveChanges = async () => {
    if (!draftIds || saving || adding) return;
    setSaving(true);
    try {
      const paths = draftIds.filter((id) => {
        return pendingPaths.current.has(id);
      });
      await saveExcludedApps(baseline.current, draftIds, paths);
      setDraftIds(null);
    } catch {
      // 命令层已提示失败，保留草稿供用户重试。
    } finally {
      setSaving(false);
    }
  };

  return (
    <>
      <Button disabled={disabled} onClick={openModal}>
        {t("schema.settings.source.excludedApps.controlLabel")}
      </Button>
      <Modal
        cancelText={commonT("actions.cancel")}
        centered
        confirmLoading={saving}
        destroyOnHidden
        okButtonProps={{ disabled: adding }}
        okText={commonT("actions.save")}
        onCancel={closeModal}
        onOk={saveChanges}
        open={draftIds !== null}
        title={translatePreferenceSetting(t, setting, "title")}
        width="46rem"
      >
        <div className="h-96 max-h-[60vh]" inert={saving}>
          <SourceAppsTransfer
            excludedAppIds={draftIds ?? excludedIds}
            onAddingChange={setAdding}
            onChange={updateDraft}
          />
        </div>
      </Modal>
    </>
  );
};

export default SourceAppsControl;
