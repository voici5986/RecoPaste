import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import * as commands from "@/commands";
import { TAURI_EVENT } from "@/constants/events";
import SavedClipsPanel from "@/pages/Clipboard/components/SavedClipsPanel";
import { replaceSearchInputText } from "@/pages/Clipboard/components/SearchInput";
import type { SavedClip } from "@/types/savedClip";
import { MAX_RENDERED_PREVIEW_CHARS } from "@/utils/textPreviewMode";
import { deferred } from "./deferred";

vi.mock("@/stores/windowLifecycle", () => {
  return { windowLifecycleState: { visible: true } };
});

const mocks = vi.hoisted(() => ({
  buttonClickCount: 0,
  buttonHandlerLabels: [] as string[],
  confirm: vi.fn(),
  form: { setFieldsValue: vi.fn(), validateFields: vi.fn() },
  listeners: new Map<string, (event: { payload: unknown }) => void>(),
  onClose: vi.fn(),
}));

vi.mock("@/commands", () => {
  return {
    createSavedClip: vi.fn(),
    deleteSavedClip: vi.fn(),
    listSavedClips: vi.fn(),
    runSavedClip: vi.fn(),
    updateSavedClip: vi.fn(),
  };
});

vi.mock("react-i18next", () => {
  return { useTranslation: () => ({ t: (key: string) => key }) };
});

vi.mock("@/hooks/useTauriListen", () => {
  return {
    useTauriListen: (
      name: string,
      listener: (event: { payload: unknown }) => void,
    ) => {
      mocks.listeners.set(name, listener);
    },
  };
});

vi.mock("@/utils/feedback", () => {
  return {
    getModalApi: () => {
      return { confirm: mocks.confirm };
    },
  };
});

vi.mock("@/hooks/useClipboardWindowEditableFocus", () => {
  return { prepareClipboardWindowEditableFocus: vi.fn() };
});

vi.mock("@/components/CustomIconButton", () => {
  return {
    default: (props: {
      "aria-label"?: string;
      children?: React.ReactNode;
      icon?: React.ReactNode;
      onClick?: () => void;
    }) => {
      const { icon, children, onClick, ...rest } = props;
      return createElement(
        "button",
        {
          ...rest,
          onClick: () => {
            mocks.buttonClickCount += 1;
            mocks.buttonHandlerLabels.push(rest["aria-label"] ?? "missing");
            onClick?.();
          },
          type: "button",
        },
        icon,
        children,
      );
    },
  };
});

vi.mock("@/components/Tooltip", () => {
  return { default: (props: { children: React.ReactNode }) => props.children };
});

vi.mock("@/components/RenderedTextPreview", () => {
  return { default: () => createElement("div", null, "rendered preview") };
});

vi.mock("react-virtuoso", () => {
  return {
    Virtuoso: (props: {
      data: unknown[];
      itemContent: (index: number, item: unknown) => React.ReactNode;
    }) =>
      createElement(
        "div",
        null,
        props.data.map((item, index) => {
          return createElement(
            "div",
            { key: index },
            props.itemContent(index, item),
          );
        }),
      ),
  };
});

vi.mock("@/components/VirtuosoScroller", () => {
  return {
    default: (props: {
      children: (input: { scrollerRef: () => void }) => React.ReactNode;
    }) => props.children({ scrollerRef: () => {} }),
  };
});

vi.mock("antd", () => {
  const Input = Object.assign(
    (
      props: React.InputHTMLAttributes<HTMLInputElement> & {
        allowClear?: boolean;
      },
    ) => {
      const { allowClear: _allowClear, size: _size, ...rest } = props;
      return createElement("input", rest);
    },
    {
      TextArea: () => null,
    },
  );
  const Modal = Object.assign(
    (props: {
      children?: React.ReactNode;
      open?: boolean;
      okText?: string;
      onOk?: () => void;
      title?: React.ReactNode;
    }) => {
      return props.open
        ? createElement(
            "div",
            null,
            props.title,
            props.children,
            createElement(
              "button",
              {
                onClick: () => {
                  props.onOk?.();
                },
                type: "button",
              },
              props.okText,
            ),
          )
        : null;
    },
    { confirm: vi.fn() },
  );
  const Empty = Object.assign(() => null, { PRESENTED_IMAGE_SIMPLE: "simple" });

  return {
    Empty,
    Form: Object.assign(() => null, {
      Item: () => null,
      useForm: () => {
        return [mocks.form];
      },
      useWatch: () => null,
    }),
    Input,
    Modal,
    Select: () => null,
    Spin: () => {
      return createElement("div", null, "loading");
    },
  };
});

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const listSavedClips = vi.mocked(commands.listSavedClips);
const runSavedClip = vi.mocked(commands.runSavedClip);
const clip: SavedClip = {
  content: "Hello {{name}}",
  createdAt: "2026-12-23T00:00:00Z",
  format: "plainText",
  id: "greeting",
  isSensitive: false,
  language: null,
  name: "Greeting",
  templateVariables: ["name"],
  updatedAt: "2026-12-23T00:00:00Z",
};
let root: ReturnType<typeof createRoot>;
let container: HTMLDivElement;

beforeEach(async () => {
  vi.useFakeTimers();
  mocks.buttonClickCount = 0;
  mocks.buttonHandlerLabels = [];
  mocks.listeners.clear();
  mocks.confirm.mockReset();
  mocks.onClose.mockClear();
  mocks.form.validateFields.mockReset();
  vi.mocked(commands.createSavedClip).mockReset();
  listSavedClips.mockReset().mockResolvedValue([clip]);
  runSavedClip.mockReset().mockResolvedValue(void 0);
  container = document.createElement("div");
  root = createRoot(container);

  await act(async () => {
    root.render(createElement(SavedClipsPanel, { onClose: mocks.onClose }));
    await Promise.resolve();
  });
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  vi.useRealTimers();
});

async function searchFor(value: string) {
  await act(async () => {
    replaceSearchInputText(
      container.querySelector("input") as HTMLInputElement,
      value,
    );
  });
  await act(async () => {
    vi.advanceTimersByTime(120);
  });
}

test("mount loads saved clips once even after the debounce interval", async () => {
  await act(async () => {
    vi.advanceTimersByTime(240);
  });
  expect(listSavedClips).toHaveBeenCalledTimes(1);
});

test("a late search cannot replace results for the newer keyword", async () => {
  const first = deferred<SavedClip[]>();
  listSavedClips
    .mockReturnValueOnce(first.promise)
    .mockResolvedValueOnce([{ ...clip, name: "Latest" }]);
  await searchFor("L");
  await searchFor("Late");
  expect(container.textContent).toContain("Latest");
  await act(async () => {
    first.resolve([{ ...clip, name: "Lost" }]);
  });
  expect(container.textContent).toContain("Latest");
});

test("copying a template labels the confirmation as copy and submits copy", async () => {
  await act(async () => {
    container
      .querySelector<HTMLButtonElement>('button[aria-label="savedClips.copy"]')
      ?.click();
  });
  const submit = container.querySelector<HTMLButtonElement>(
    "button:not([aria-label])",
  );
  expect(submit?.textContent).toBe("savedClips.copy");
  await act(async () => {
    submit?.click();
  });
  expect(runSavedClip).toHaveBeenCalledWith({
    action: "copy",
    id: clip.id,
    values: {},
  });
});

test.each(["markdown", "code"] as const)(
  "oversized %s clips show the same literal excerpt as plain text",
  async (format) => {
    const content = `# <b>literal</b>${"x".repeat(MAX_RENDERED_PREVIEW_CHARS)}`;
    listSavedClips.mockResolvedValueOnce([{ ...clip, content, format }]);
    await searchFor("literal");
    expect(container.querySelector("article")?.textContent).toContain(
      `${content.slice(0, 512)}…`,
    );
    expect(container.querySelector("article b")).toBeNull();
  },
);

test("敏感的超长内容仍然隐藏，不能通过摘要暴露原文", async () => {
  listSavedClips.mockResolvedValueOnce([
    {
      ...clip,
      content: "Sensitive literal".repeat(16_000),
      format: "markdown",
      isSensitive: true,
    },
  ]);
  await searchFor("secret");
  expect(container.querySelector("article")?.textContent).toContain(
    "savedClips.sensitivePreview",
  );
  expect(container.textContent).not.toContain("Sensitive literal");
  expect(container.textContent).not.toContain("rendered preview");
});

test("an update during debounce loads the current query once and ignores an older completion", async () => {
  const earlier = deferred<SavedClip[]>();
  const latest = deferred<SavedClip[]>();
  listSavedClips.mockResolvedValueOnce([]);
  await searchFor("empty");
  listSavedClips
    .mockReturnValueOnce(earlier.promise)
    .mockReturnValueOnce(latest.promise);
  await searchFor("a");
  await act(async () => {
    replaceSearchInputText(
      container.querySelector("input") as HTMLInputElement,
      "ab",
    );
  });
  await act(async () => {
    mocks.listeners.get(TAURI_EVENT.SAVED_CLIPS_UPDATED)?.({ payload: null });
    earlier.resolve([]);
    vi.advanceTimersByTime(200);
  });
  expect(
    listSavedClips.mock.calls.map(([query]) => {
      return query;
    }),
  ).toEqual(["", "empty", "a", "ab"]);
  expect(container.textContent).toContain("loading");
  await act(async () => {
    latest.resolve([{ ...clip, name: "ab match" }]);
  });
  expect(container.textContent).toContain("ab match");
});

test("delete uses the contextual dialog and Escape leaves the panel open behind it", async () => {
  const destroy = vi.fn();
  mocks.confirm.mockReturnValue({ destroy });
  await act(async () => {
    container
      .querySelector<HTMLButtonElement>(
        'button[aria-label="savedClips.delete"]',
      )
      ?.click();
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
  });
  expect(mocks.confirm).toHaveBeenCalledWith(
    expect.objectContaining({ title: "savedClips.deleteTitle" }),
  );
  expect(mocks.onClose).not.toHaveBeenCalled();
  await act(async () => {
    root.render(null);
  });
  expect(destroy).toHaveBeenCalledTimes(1);
});

test("the editor stays open for validation and save failures and can retry", async () => {
  mocks.form.validateFields
    .mockRejectedValueOnce({ errorFields: [{ name: ["name"] }] })
    .mockResolvedValue(clip);
  vi.mocked(commands.createSavedClip)
    .mockRejectedValueOnce(new Error("save failed"))
    .mockResolvedValueOnce(clip);
  await act(async () => {
    container
      .querySelector<HTMLButtonElement>(
        'button[aria-label="savedClips.create"]',
      )
      ?.click();
  });
  for (const calls of [0, 1, 2]) {
    const submit = container.querySelector<HTMLButtonElement>(
      "button:not([aria-label])",
    );
    expect(submit).not.toBeNull();
    await act(async () => {
      submit?.click();
    });
    expect(commands.createSavedClip).toHaveBeenCalledTimes(calls);
  }
  expect(container.textContent).not.toContain("savedClips.createTitle");
});

test("pasting a saved template opens its variable fields", async () => {
  const paste = container.querySelector<HTMLButtonElement>(
    'button[aria-label="savedClips.paste"]',
  );
  expect(paste).not.toBeNull();

  let clicked = 0;
  paste?.addEventListener("click", () => {
    clicked += 1;
  });

  await act(async () => {
    paste?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await Promise.resolve();
  });

  expect(clicked).toBe(1);
  expect(mocks.buttonClickCount).toBe(1);
  expect(mocks.buttonHandlerLabels).toEqual(["savedClips.paste"]);
  expect(runSavedClip).not.toHaveBeenCalled();
  expect(container.textContent).toContain("savedClips.templateTitle");

  const input = container.querySelector<HTMLInputElement>(
    "#saved-clip-variable-name",
  );
  expect(input).not.toBeNull();

  await act(async () => {
    replaceSearchInputText(input as HTMLInputElement, "Lin");
  });

  const submit = container.querySelector<HTMLButtonElement>(
    "button:not([aria-label])",
  );
  expect(submit?.textContent).toBe("savedClips.paste");
  await act(async () => {
    submit?.click();
    await Promise.resolve();
  });

  expect(runSavedClip).toHaveBeenCalledWith({
    action: "paste",
    id: clip.id,
    values: { name: "Lin" },
  });
});
