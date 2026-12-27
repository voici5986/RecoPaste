import { open } from "@tauri-apps/plugin-dialog";
import { Empty, Transfer } from "antd";
import type { TransferKey } from "antd/es/transfer/interface";
import type { TFunction } from "i18next";
import type { FC } from "react";
import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { useSnapshot } from "valtio";
import AssetImage from "@/components/AssetImage";
import CustomIconButton from "@/components/CustomIconButton";
import Tooltip from "@/components/Tooltip";
import { refreshSourceApps, sourceAppsState } from "@/stores/sourceApps";
import type { ClipboardApp } from "@/types/clipboard";
import { log } from "@/utils/log";
import PreferenceCountTag from "./PreferenceCountTag";

interface SourceAppsTransferProps {
  excludedAppIds: string[];
  onAddingChange?: (adding: boolean) => void;
  onChange: (ids: string[], path?: string) => void | Promise<void>;
}

interface SourceAppTransferItem {
  description: string;
  iconPath: string | null;
  key: string;
  title: string;
}

/**
 * 来源应用复合设置：左侧展示可忽略应用，右侧维护已忽略应用。
 */
const SourceAppsTransfer: FC<SourceAppsTransferProps> = (props) => {
  const { t } = useTranslation("preferences");
  const { excludedAppIds, onChange, onAddingChange } = props;
  const sourceApps = useSnapshot(sourceAppsState);
  const [adding, setAdding] = useState(false);

  const dataSource = useMemo(() => {
    return buildTransferItems(sourceApps.apps, excludedAppIds);
  }, [sourceApps.apps, excludedAppIds]);

  /**
   * 手动添加一个来源应用，成功后直接加入已忽略列表。
   */
  const handleAddApp = async () => {
    setAdding(true);
    onAddingChange?.(true);

    try {
      const selected = await open({
        directory: false,
        filters: [
          {
            extensions: ["exe"],
            name: t("schema.settings.source.appTransfer.appFileFilter"),
          },
        ],
        multiple: false,
        title: t("schema.settings.source.appTransfer.addApp"),
      });
      if (!selected) return;

      if (!excludedAppIds.includes(selected))
        await onChange([...excludedAppIds, selected], selected);
    } catch (error) {
      log.warn("add source app failed", error);
    } finally {
      setAdding(false);
      onAddingChange?.(false);
    }
  };

  /**
   * 手动触发可忽略应用刷新，完成后刷新穿梭框数据。
   */
  const handleRefreshApps = async () => {
    await refreshSourceApps(excludedAppIds);
  };

  /**
   * 根据穿梭框右侧 key 列表保存忽略应用。
   */
  const handleTransferChange = async (nextKeys: TransferKey[]) => {
    const nextExcludedAppIds = nextKeys.map((key) => {
      return String(key);
    });

    await onChange(nextExcludedAppIds);
  };

  const sourceCountLabel = formatCountLabel(
    t,
    dataSource.length - excludedAppIds.length,
  );
  const targetCountLabel = formatCountLabel(t, excludedAppIds.length);
  const sourceTitle = (
    <div className="flex min-w-0 items-center justify-between gap-2">
      <span className="flex min-w-0 items-center gap-1">
        <span className="truncate">
          {t("schema.settings.source.appTransfer.allTitle")}
        </span>
        <PreferenceCountTag>{sourceCountLabel}</PreferenceCountTag>
      </span>
      <div className="flex shrink-0 items-center gap-1">
        <Tooltip title={t("schema.settings.source.appTransfer.refreshApps")}>
          <CustomIconButton
            aria-label={t("schema.settings.source.appTransfer.refreshApps")}
            icon={<i aria-hidden="true" className="i-lucide:refresh-cw" />}
            loading={sourceApps.loading}
            onClick={handleRefreshApps}
            size="small"
            type="text"
          />
        </Tooltip>
      </div>
    </div>
  );

  const targetTitle = (
    <span className="flex min-w-0 items-center justify-between gap-2">
      <span className="flex min-w-0 items-center gap-1">
        <span className="truncate">
          {t("schema.settings.source.appTransfer.ignoredTitle")}
        </span>
        <PreferenceCountTag>{targetCountLabel}</PreferenceCountTag>
      </span>
      <Tooltip title={t("schema.settings.source.appTransfer.addApp")}>
        <CustomIconButton
          aria-label={t("schema.settings.source.appTransfer.addApp")}
          icon={<i aria-hidden="true" className="i-ph:plus-bold text-base" />}
          loading={adding}
          onClick={handleAddApp}
          size="small"
          type="text"
        />
      </Tooltip>
    </span>
  );

  return (
    <div className="flex h-full min-h-0 flex-col">
      <Transfer<SourceAppTransferItem>
        className="source-apps-transfer h-full min-h-0"
        classNames={{
          header: "[&_.ant-transfer-list-header-selected]:hidden",
          root: "h-full",
          section: "h-full! flex-1",
          title: "ms-0! min-w-0 flex-1! text-start!",
        }}
        dataSource={dataSource}
        disabled={adding}
        filterOption={filterTransferItem}
        locale={{
          itemsUnit: t("schema.settings.source.appTransfer.itemsUnit"),
          itemUnit: t("schema.settings.source.appTransfer.itemUnit"),
          notFoundContent: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} />,
          searchPlaceholder: t(
            "schema.settings.source.appTransfer.searchPlaceholder",
          ),
        }}
        onChange={handleTransferChange}
        oneWay
        render={renderTransferItem}
        showSearch
        showSelectAll={false}
        targetKeys={excludedAppIds}
        titles={[sourceTitle, targetTitle]}
      />
    </div>
  );
};

export default SourceAppsTransfer;

/**
 * 把 Rust 返回的应用列表转换成 Transfer 数据。
 */
function buildTransferItems(
  apps: ReadonlyArray<ClipboardApp>,
  excludedAppIds: string[],
): SourceAppTransferItem[] {
  const items = new Map(
    apps.map((app) => {
      return [
        app.id,
        {
          description: app.id,
          iconPath: app.iconPath,
          key: app.id,
          title: app.name,
        },
      ];
    }),
  );

  // 尚未保存的路径和暂时无法枚举的应用也必须可以移出忽略名单。
  for (const id of excludedAppIds) {
    if (!items.has(id))
      items.set(id, {
        description: id,
        iconPath: null,
        key: id,
        title: id.split(/[\\/]/).pop() || id,
      });
  }

  return Array.from(items.values()).sort((left, right) => {
    return left.title
      .toLocaleLowerCase()
      .localeCompare(right.title.toLocaleLowerCase());
  });
}

/**
 * 搜索应用名和 bundle id / 可执行路径。
 */
function filterTransferItem(inputValue: string, item: SourceAppTransferItem) {
  const query = inputValue.trim().toLocaleLowerCase();
  if (!query) return true;

  return `${item.title}\n${item.description}`
    .toLocaleLowerCase()
    .includes(query);
}

/**
 * 渲染应用条目，只展示对用户可识别的应用名。
 */
function renderTransferItem(item: SourceAppTransferItem) {
  return {
    label: (
      <div className="flex min-w-0 items-center gap-2">
        <span className="rounded-1.5 bg-ant-fill-quaternary text-ant-secondary flex size-7 shrink-0 items-center justify-center overflow-hidden">
          {item.iconPath ? (
            <AssetImage
              alt={item.title}
              className="size-7"
              src={item.iconPath}
            />
          ) : (
            <i aria-hidden="true" className="i-lucide:app-window text-base" />
          )}
        </span>
        <span className="min-w-0">
          <span className="block truncate text-sm font-medium">
            {item.title}
          </span>
        </span>
      </div>
    ),
    value: item.title,
  };
}

/**
 * 格式化标题里的数量标签。
 */
function formatCountLabel(t: TFunction<"preferences">, count: number) {
  const unitKey =
    count === 1
      ? "schema.settings.source.appTransfer.itemUnit"
      : "schema.settings.source.appTransfer.itemsUnit";

  return `${count} ${t(unitKey)}`;
}
