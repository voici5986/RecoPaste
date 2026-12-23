import { Form, Input, Modal, Select } from "antd";
import type { FC } from "react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { createSavedClip, updateSavedClip } from "@/commands";
import type {
  SavedClip,
  SavedClipFormat,
  SavedClipInput,
} from "@/types/savedClip";

interface SavedClipEditorProps {
  clip: SavedClip | null;
  open: boolean;
  onCancel: () => void;
  onSaved: (clip: SavedClip) => void;
}

interface SavedClipFormValues {
  name: string;
  content: string;
  format: SavedClipFormat;
  language?: string;
}

/**
 * 独立编辑用户保存的片段或模板。
 */
const SavedClipEditor: FC<SavedClipEditorProps> = (props) => {
  const { clip, open, onCancel, onSaved } = props;
  const { t } = useTranslation(["clipboard", "common"]);
  const [form] = Form.useForm<SavedClipFormValues>();
  const [saving, setSaving] = useState(false);
  const format = Form.useWatch("format", form) ?? clip?.format ?? "plainText";

  useEffect(() => {
    if (!open) return;

    form.setFieldsValue({
      content: clip?.content ?? "",
      format: clip?.format ?? "plainText",
      language: clip?.language ?? "",
      name: clip?.name ?? "",
    });
  }, [clip, form, open]);

  const handleSubmit = async () => {
    setSaving(true);

    try {
      const values = await form.validateFields();
      const input: SavedClipInput = {
        content: values.content,
        format: values.format,
        language: values.format === "code" ? values.language : void 0,
        name: values.name,
      };
      const saved = clip
        ? await updateSavedClip(clip.id, input)
        : await createSavedClip(input);

      onSaved(saved);
    } catch {
      // 表单标出校验错误，命令包装层报告保存失败，保留输入供用户修改或重试。
    } finally {
      setSaving(false);
    }
  };

  const formatOptions = [
    { label: t("savedClips.formats.plainText"), value: "plainText" },
    { label: t("savedClips.formats.markdown"), value: "markdown" },
    { label: t("savedClips.formats.code"), value: "code" },
  ];

  return (
    <Modal
      cancelText={t("common:actions.cancel")}
      confirmLoading={saving}
      destroyOnHidden
      okText={t("common:actions.save")}
      onCancel={onCancel}
      onOk={handleSubmit}
      open={open}
      title={t(clip ? "savedClips.editTitle" : "savedClips.createTitle")}
      width={332}
    >
      <Form<SavedClipFormValues>
        form={form}
        initialValues={{ format: "plainText" }}
        layout="vertical"
      >
        <Form.Item
          label={t("savedClips.name")}
          name="name"
          rules={[
            { max: 80, message: t("savedClips.nameTooLong") },
            { required: true, whitespace: true },
          ]}
        >
          <Input autoComplete="off" maxLength={80} />
        </Form.Item>

        <Form.Item label={t("savedClips.format")} name="format">
          <Select options={formatOptions} />
        </Form.Item>

        {format === "code" ? (
          <Form.Item label={t("savedClips.language")} name="language">
            <Input
              autoComplete="off"
              maxLength={32}
              placeholder="rust, ts, python..."
            />
          </Form.Item>
        ) : null}

        <Form.Item
          extra={t("savedClips.templateHelp")}
          label={t("savedClips.content")}
          name="content"
          rules={[{ required: true, whitespace: true }]}
        >
          <Input.TextArea autoSize={{ maxRows: 16, minRows: 6 }} />
        </Form.Item>
      </Form>
    </Modal>
  );
};

export default SavedClipEditor;
