import { expect, it } from "bun:test";

import { JSDOM } from "jsdom";

import {
  draftAttachments,
  restoredComposerAssets,
  restoredDraftHtml,
} from "../../src/mail/draft-attachments";

it("retains a MIME draft's referenced inline upload through the editor's next save", () => {
  const { window } = new JSDOM();
  Reflect.set(globalThis, "DOMParser", window.DOMParser);

  try {
    const image = {
      assetId: "photo",
      uploadId: "upload-photo",
      disposition: "inline" as const,
      filename: "photo.png",
      size: 84,
      contentType: "image/png",
      contentId: "pic@example.test",
    };

    const draft = {
      editorHtml: null,
      bodyText: "See photo",
      bodyHtml: '<p>See photo<img src="cid:pic%40example.test"></p>',
      attachments: [image],
    };

    const html = restoredDraftHtml(draft);
    expect(html).toBe(
      '<p>See photo<span data-composer-asset="photo" data-composer-asset-intent="inline"></span></p>'
    );
    expect(
      draftAttachments(restoredComposerAssets("box", draft, html))
    ).toEqual([
      {
        assetId: "photo",
        uploadId: "upload-photo",
        disposition: "inline",
        contentId: "pic@example.test",
      },
    ]);
  } finally {
    Reflect.deleteProperty(globalThis, "DOMParser");
    window.close();
  }
});
