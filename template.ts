// Authoring format follows the official dingtalk-card-examples export. The editor compiles widgetInfo on save.
import { writeFileSync } from "node:fs";

const text = (content: string) => ({ type: "dynamicString", content, i18n: false });
const variable = (name: string, type = "global") => ({ type: "variableValue", variable: name, variableType: type });
const visible = {
  type: "dynamicVisible",
  value: true,
  valueType: "condition",
  condition: {
    op: "and",
    conditions: [
      {
        type: "variable",
        variable: "interactive",
        variableType: "global",
        op: "equal",
        value: "true",
        valueType: "fixed",
        valueVariableType: "global",
      },
    ],
  },
};
const param = (name: string, value: string, dynamic = false, type = "global") => ({
  id: name,
  name,
  type: dynamic ? "variable" : "fixed",
  variable: dynamic ? value : "",
  value: dynamic ? "" : value,
  variableType: type,
});
const node = (componentName: string, id: string, props: object, children?: unknown[]) => ({
  componentName,
  id,
  props,
  hidden: false,
  isLocked: false,
  condition: true,
  conditionGroup: "",
  ...(children && { children }),
});
const markdown = (id: string, name: string, loop = false) =>
  node("BaseText", id, {
    text: text(loop ? "${loop.label}" : "${" + name + "}"),
    autoWidth: false,
    autoMaxWidth: true,
    // The default title preset discards maxLine and compiles every text node to two lines.
    fontSizeType: "Standard",
    maxLine: { type: "dynamicNumber", valueType: "fixed", value: 99999 },
    enableHighlight: false,
    enableIcon: false,
    gravity: "left",
    size: "middle",
    marginLeft: 12,
    marginRight: 12,
    marginTop: 8,
    marginBottom: 8,
  });
const button = (id: string, label: string, params: object[]) =>
  node("SingleButton", id, {
    text: text(label),
    status: { type: "dynamicSelect", valueType: "fixed", value: "normal", variable: "", variableType: "global" },
    color: { type: "dynamicSelect", valueType: "fixed", value: "blue", variable: "", variableType: "global" },
    actionType: "request",
    params,
    visible,
    marginLeft: 12,
    marginRight: 12,
    marginTop: 4,
    marginBottom: 8,
  });
// Built-in client fold: a card taller than heightLimit collapses behind the platform's own expand control.
// Fold state is per viewer (local data): expanding changes nothing for others and sends no callback.
const fold = { needFold: true, heightLimit: 960, foldStatusLocalDataKey: "_cardFoldStatusLocalDataKey" };
const root = node("Card", "autoloop_root", { actionType: "none", autoFoldConfig: fold }, [
  node("CardHeaderV2", "autoloop_title", { title: text("${title}") }),
  markdown("autoloop_status", "status"),
  markdown("autoloop_body", "body"),
  node("Loop", "autoloop_options", { listData: variable("options"), direction: "vertical", visible }, [
    node("Grid", "autoloop_option", { direction: "vertical", isAutoHeight: true, visible }, [
      markdown("autoloop_option_label", "options[0].label", true),
      button("autoloop_choice", "${loop.button}", [
        param("action", "choice"),
        param("choice", "options[0].choice", true, "loop"),
      ]),
    ]),
  ]),
  node("Input", "autoloop_input", {
    id: "answer",
    title: text("其他回答 / 处理说明"),
    placeholder: text("填写后点击提交文字"),
    currentValue: text("${local_text}"),
    status: { type: "dynamicSelect", valueType: "fixed", value: "normal", variable: "", variableType: "global" },
    actionType: "setLocalState",
    localVarAction: { ...variable("local_text"), varType: "string" },
    visible,
  }),
  button("autoloop_submit", "提交文字", [param("action", "text"), param("text", "local_text", true)]),
  markdown("autoloop_feedback", "feedback"),
  markdown("autoloop_hint", "hint"),
]);
// Variables every create and update fills; `feedback` is private data, written per viewer.
const shared = ["title", "body", "status", "interactive", "hint"] as const;
// What a card instance shows: the shared variables, and `options` as a JSON array of { label, button, choice }.
export type CardData = Record<(typeof shared)[number] | "options", string>;
const names = [...shared, "feedback"];
const variables = names.map((name) => ({
  name,
  id: name,
  type: "string",
  private: name === "feedback",
  editorVarType: "variables",
}));
const components = ["Card", "CardHeaderV2", "BaseText", "Loop", "Grid", "SingleButton", "Input"];
export const editorData = {
  schemaVersion: "3.0.0",
  schema: {
    version: "1.0.0",
    componentsTree: [root],
    i18n: {},
    componentsMap: components.map((componentName) => ({
      package: "@ali/dxComponent",
      version: "1.0.0",
      exportName: componentName,
      componentName,
      main: "./src/index.tsx",
      destructuring: false,
      subName: "",
    })),
  },
  variableList: [
    ...variables,
    {
      name: "options",
      id: "options",
      type: "loopArray",
      private: false,
      editorVarType: "variables",
      schema: ["label", "button", "choice"].map((name) => ({
        name,
        id: `options[0].${name}`,
        type: "string",
        private: false,
        editorVarType: "variables",
      })),
    },
  ],
  localList: [{ name: "local_text", id: "local_text", type: "string", private: true, editorVarType: "localList" }],
  mockData: {
    cardData: {
      title: "Agent Autoloop 问答",
      status: "#56 · 等待回答",
      body: "来源：试一下\n\n请选择颜色。",
      interactive: "true",
      options: [
        { label: "1. 蓝色（推荐）", button: "选择第 1 项", choice: "0" },
        { label: "2. 绿色", button: "选择第 2 项", choice: "1" },
      ],
      hint: "也可 @机器人 回复 #56 2",
    },
    cardPrivateData: { feedback: "" },
    localData: { local_text: "" },
    richTextData: {},
  },
  editVersion: 0,
  customWidgetInfo: "",
  useCustomWidgetInfo: false,
  formList: [],
  expList: [],
  hsfList: [],
  lwpList: [],
  extension: { extendType: "NORMAL", fileTypeList: [{ fileName: "event_chain", fileSource: "{}", fileType: "json" }] },
};
if (process.argv[1] === import.meta.filename) {
  const file = process.argv[2];
  if (!file) throw new Error("请指定模板导出文件路径");
  writeFileSync(
    file,
    JSON.stringify({ editorData: JSON.stringify(editorData), widgetInfo: "", type: "im", mode: "card" }, null, 2),
  );
}
