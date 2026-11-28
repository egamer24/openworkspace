import { getText, getTextSerializersFromSchema } from "@tiptap/react";
import type { Editor } from "@tiptap/react";

export function linkTargetSuffix(label: string, href: string) {
  return href && label.trim() !== href ? ` (${href})` : "";
}

export function composerPlainText(editor: Editor) {
  let label = "";

  const textSerializers = getTextSerializersFromSchema(editor.schema);

  // Plain mail keeps spreadsheet rows and columns, including links or inline assets in cells.
  textSerializers.table = ({ node }) =>
    node.children
      .map((row) =>
        row.children
          .map((cell) => getText(cell, { textSerializers }))
          .join("\t")
      )
      .join("\n");

  textSerializers.text = ({ node, parent, index }) => {
    const text = node.text ?? "";
    const link = node.marks.find((mark) => mark.type.name === "link");

    if (!link) return text;

    // Bold or italic can split one link into several text nodes.
    label += text;
    const next = parent.maybeChild(index + 1);

    if (next?.isText && link.isInSet(next.marks)) return text;

    const suffix = linkTargetSuffix(label, String(link.attrs.href ?? ""));
    label = "";

    return text + suffix;
  };

  return getText(editor.state.doc, { textSerializers });
}
