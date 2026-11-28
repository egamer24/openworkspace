import { afterAll, describe, expect, it } from "bun:test";

import { JSDOM } from "jsdom";

// DOMPurify binds to the global window when its module loads, so the DOM
// exists before the sanitizer is imported, and only for this file.
const { window } = new JSDOM("", { url: "https://mail.example.test/" });

Reflect.set(globalThis, "window", window);

Reflect.set(globalThis, "DOMParser", window.DOMParser);

afterAll(() => {
  Reflect.deleteProperty(globalThis, "window");
  Reflect.deleteProperty(globalThis, "DOMParser");
  window.close();
});

const { sanitizeEmailHtml } =
  await import("@open-workspace/email/src/mail/sanitize-email-html.ts");

const TOKENS = {
  "https://img.example.net/a.png": "tok_a",
  "https://img.example.net/bg.png": "tok_bg",
};

const PROXIED_A =
  "/api/mail/remote?mailboxId=mbx_1&amp;token=tok_a&amp;url=https%3A%2F%2Fimg.example.net%2Fa.png";

const PROXIED_BG =
  "/api/mail/remote?mailboxId=mbx_1&amp;token=tok_bg&amp;url=https%3A%2F%2Fimg.example.net%2Fbg.png";

function sanitize(html: string) {
  return sanitizeEmailHtml({
    html,
    mailboxId: "mbx_1",
    messageId: "msg_1",
    attachments: [
      {
        id: "att_logo",
        filename: "logo.png",
        contentType: "image/png",
        size: 10,
        contentId: "<Logo@Example>",
        disposition: "inline",
        pdfPreviewStatus: null,
      },
      {
        id: "att_doc",
        filename: "doc.pdf",
        contentType: "application/pdf",
        size: 10,
        contentId: "<doc@example>",
        disposition: "inline",
        pdfPreviewStatus: null,
      },
    ],
    remoteTokens: TOKENS,
  });
}

/** The message body inside the iframe document. */
function body(html: string) {
  const { srcDoc } = sanitize(html);

  return srcDoc.slice(srcDoc.indexOf("<body>") + 6, srcDoc.indexOf("</body>"));
}

describe("sanitizeEmailHtml links", () => {
  it.each([
    '<a href="javascript:alert(1)">x</a>',
    '<a href=" JaVaScRiPt:alert(1)">x</a>',
    '<a href="java&#x09;script:alert(1)">x</a>',
    '<a href="java&#x0A;script:alert(1)">x</a>',
    '<a href="&#106;&#97;vascript:alert(1)">x</a>',
    '<a href="&#x6A;avascript&colon;alert(1)">x</a>',
    '<a href="\u0001javascript:alert(1)">x</a>',
    '<a href="data:text/html,<script>alert(1)</script>">x</a>',
    '<a href="DATA:text/html;base64,PHNjcmlwdD4=">x</a>',
    '<a href="vbscript:msgbox(1)">x</a>',
    '<a href="file:///etc/passwd">x</a>',
    '<a href="/api/mail/mailboxes">x</a>',
    '<a href="//evil.example/x">x</a>',
  ])("drops the link of %s", (html) => {
    expect(body(html)).toBe("<a>x</a>");
    expect(sanitize(html).composerHtml).toBe("<a>x</a>");
  });

  it.each([
    [
      '<a href="https://example.net/x?a=1&amp;b=2">x</a>',
      '<a href="https://example.net/x?a=1&amp;b=2" target="_blank" rel="noopener noreferrer">x</a>',
    ],
    [
      '<a href="HTTP://example.net/" target="_self" rel="opener">x</a>',
      '<a href="HTTP://example.net/" rel="noopener noreferrer" target="_blank">x</a>',
    ],
    [
      '<a href="mailto:anna@example.net">x</a>',
      '<a href="mailto:anna@example.net">x</a>',
    ],
  ])("keeps %s", (html, expected) => {
    expect(body(html)).toBe(expected);
    expect(sanitize(html).composerHtml).toBe(expected);
  });
});

describe("sanitizeEmailHtml images", () => {
  it.each([
    [
      '<img src="https://img.example.net/a.png">',
      `<img src="${PROXIED_A}" loading="lazy" referrerpolicy="no-referrer">`,
    ],
    ['<img src="https://img.example.net/untokened.png">', "<img>"],
    ['<img src="//img.example.net/a.png">', "<img>"],
    ['<img src="/api/mail/remote?url=x">', "<img>"],
    ['<img src="javascript:alert(1)">', "<img>"],
    ['<img src="data:image/svg+xml;base64,PHN2Zz4=">', "<img>"],
    ['<img src="data:text/html;base64,PHNjcmlwdD4=">', "<img>"],
    [
      '<img src="data:image/png;base64,iVBORw0KGgo=">',
      '<img src="data:image/png;base64,iVBORw0KGgo=">',
    ],
    [
      '<img src="cid:logo@example">',
      '<img src="/api/mail/messages/msg_1/attachments/att_logo/inline?mailboxId=mbx_1" loading="lazy">',
    ],
    [
      '<img src="CID:%3Clogo%40example%3E">',
      '<img src="/api/mail/messages/msg_1/attachments/att_logo/inline?mailboxId=mbx_1" loading="lazy">',
    ],
    ['<img src="cid:doc@example">', "<img>"],
    ['<img src="cid:missing@example">', "<img>"],
    [
      '<img srcset="https://img.example.net/a.png 1x, /relative.png 2x, //img.example.net/a.png 3x, javascript:alert(1) 4x, https://img.example.net/untokened.png 5x">',
      `<img srcset="${PROXIED_A} 1x">`,
    ],
    ['<img srcset="/a.png 1x, //img.example.net/a.png 2x">', "<img>"],
    ['<img src="x" onerror="alert(1)">', "<img>"],
  ])("%s → %s", (html, expected) => {
    expect(body(html)).toBe(expected);
  });

  it("counts the images it proxies", () => {
    expect(
      sanitize(
        '<img src="https://img.example.net/a.png"><img src="https://img.example.net/b.png"><table><tr><td background="https://img.example.net/bg.png">x</td></tr></table>'
      ).proxiedRemoteImages
    ).toBe(2);
  });

  it.each([
    [
      '<table><tr><td background="https://img.example.net/bg.png">x</td></tr></table>',
      `<table><tbody><tr><td background="${PROXIED_BG}">x</td></tr></tbody></table>`,
    ],
    [
      '<table><tr><td background="javascript:alert(1)">x</td></tr></table>',
      "<table><tbody><tr><td>x</td></tr></tbody></table>",
    ],
    [
      '<table><tr><td background="//img.example.net/bg.png">x</td></tr></table>',
      "<table><tbody><tr><td>x</td></tr></tbody></table>",
    ],
    [
      '<table background="https://img.example.net/untokened.png"><tr><td>x</td></tr></table>',
      "<table><tbody><tr><td>x</td></tr></tbody></table>",
    ],
  ])("background %s → %s", (html, expected) => {
    expect(body(html)).toBe(expected);
  });
});

describe("sanitizeEmailHtml CSS", () => {
  it.each([
    [
      '<div style="background: url(https://img.example.net/bg.png)">x</div>',
      '<div style="background: url(&quot;/api/mail/remote?mailboxId=mbx_1&amp;token=tok_bg&amp;url=https%3A%2F%2Fimg.example.net%2Fbg.png&quot;)">x</div>',
    ],
    [
      "<div style=\"background: URL( 'https://img.example.net/untokened.png' )\">x</div>",
      '<div style="background: /* remote url blocked */">x</div>',
    ],
    [
      '<div style="background: url(//img.example.net/bg.png)">x</div>',
      '<div style="background: /* remote url blocked */">x</div>',
    ],
    [
      '<div style="background: url(/api/mail/mailboxes)">x</div>',
      '<div style="background: /* remote url blocked */">x</div>',
    ],
    [
      '<div style="background: url(data:image/png;base64,iVBORw0KGgo=)">x</div>',
      '<div style="background: url(data:image/png;base64,iVBORw0KGgo=)">x</div>',
    ],
    [
      '<div style="background: url(data:image/svg+xml;base64,PHN2Zz4=)">x</div>',
      '<div style="background: /* remote url blocked */">x</div>',
    ],
    [
      '<div style="width: expression(alert(1))">x</div>',
      '<div style="width: /* blocked */alert(1))">x</div>',
    ],
    [
      '<div style="width: exp/**/ression(alert(1))">x</div>',
      '<div style="width: /* blocked */alert(1))">x</div>',
    ],
    [
      '<div style="-moz-binding: url(https://evil.example/x.xml#x)">x</div>',
      '<div style="/* blocked */: /* remote url blocked */">x</div>',
    ],
    [
      `<div style='background: url("https://evil.example/p.gif?x=)")'>x</div>`,
      '<div style="background: /* remote url blocked */">x</div>',
    ],
    [
      `<div style="background: url('https://evil.example/p.gif?x=)')">x</div>`,
      '<div style="background: /* remote url blocked */">x</div>',
    ],
    [
      `<p>a</p><style>p { background: url("https://evil.example/it's.gif") }</style><p>x</p>`,
      "<p>a</p><style>p { background: /* remote url blocked */ }</style><p>x</p>",
    ],
    [
      `<p>a</p><style>p { background: url('https://evil.example/say-"hi".gif') }</style><p>x</p>`,
      "<p>a</p><style>p { background: /* remote url blocked */ }</style><p>x</p>",
    ],
    [
      `<p>a</p><style>p { background: url( "https://evil.example/x.gif" x) }</style><p>x</p>`,
      `<p>a</p><style>p { background: /* blocked */ "https://evil.example/x.gif" x) }</style><p>x</p>`,
    ],
    [
      `<p>a</p><style>p { background: url("https://evil.example/x.gif }</style><p>x</p>`,
      `<p>a</p><style>p { background: /* blocked */"https://evil.example/x.gif }</style><p>x</p>`,
    ],
  ])("%s → %s", (html, expected) => {
    expect(body(html)).toBe(expected);
  });

  // Each leaves the sender's URL as inert text: no url() token remains.
  it.each([
    [
      '<div style="background: u\\72l(https://evil.example/x.png)">x</div>',
      '<div style="background: u/* blocked */72l(https://evil.example/x.png)">x</div>',
    ],
    [
      '<div style="background: \\75 rl(https://evil.example/x.png)">x</div>',
      '<div style="background: /* blocked */75 rl(https://evil.example/x.png)">x</div>',
    ],
    [
      '<div style="background: url\\(https://evil.example/x.png)">x</div>',
      '<div style="background: url/* blocked */(https://evil.example/x.png)">x</div>',
    ],
    [
      '<div style="background: url(https\\3a //evil.example/x.png)">x</div>',
      '<div style="background: /* remote url blocked */">x</div>',
    ],
    [
      "<div style=\"background: image-set('https://evil.example/x.png' 1x)\">x</div>",
      "<div style=\"background: /* blocked */'https://evil.example/x.png' 1x)\">x</div>",
    ],
    [
      '<div style="background: -webkit-image-set(url(https://evil.example/x.png) 1x)">x</div>',
      '<div style="background: -webkit-/* blocked *//* remote url blocked */ 1x)">x</div>',
    ],
    [
      "<p>a</p><style>p { background: u\\rl(https://evil.example/x.png) }</style><p>x</p>",
      "<p>a</p><style>p { background: u/* blocked */rl(https://evil.example/x.png) }</style><p>x</p>",
    ],
  ])("%s → %s", (html, expected) => {
    expect(body(html)).toBe(expected);
  });

  it.each([
    [
      "<style>@import 'https://evil.example/x.css';</style><p>x</p>",
      "<style>/* blocked */ 'https://evil.example/x.css';</style>",
    ],
    [
      "<style>@\\69mport 'https://evil.example/x.css';</style><p>x</p>",
      "<style>@/* blocked */69mport 'https://evil.example/x.css';</style>",
    ],
  ])("%s → %s in the head", (html, expected) => {
    expect(sanitize(html).srcDoc).toContain(expected);
    expect(body(html)).toBe("<p>x</p>");
  });

  it("keeps the sender's <head> styles, scrubbed, in the iframe only", () => {
    const result = sanitize(
      "<html><head><title>Hi</title><style>p { color: red; background: url(https://img.example.net/untokened.png) }</style></head><body><p>x</p></body></html>"
    );

    expect(result.srcDoc).toContain(
      "<style>p { color: red; background: /* remote url blocked */ }</style>"
    );
    expect(result.srcDoc).not.toContain("<title>");
    expect(
      body("<html><head><style>p {}</style></head><body><p>x</p></body></html>")
    ).toBe("<p>x</p>");
    expect(result.composerHtml).toBe("<p>x</p>");
  });

  it("scrubs <style> blocks and keeps them out of the app document", () => {
    const result = sanitize(
      '<style>p { color: red; background: url(https://img.example.net/untokened.png) } @import url(https://img.example.net/x.css);</style><p style="color: red">x</p>'
    );

    expect(result.srcDoc).toContain(
      "p { color: red; background: /* remote url blocked */ } /* blocked */ /* remote url blocked */;"
    );
    expect(result.composerHtml).toBe("<p>x</p>");
  });
});

describe("sanitizeEmailHtml markup", () => {
  it.each([
    ["<script>alert(1)</script><p>x</p>", "<p>x</p>"],
    ['<iframe src="https://evil.example"></iframe><p>x</p>', "<p>x</p>"],
    ['<object data="https://evil.example/x.swf"></object><p>x</p>', "<p>x</p>"],
    ['<embed src="https://evil.example/x.swf"><p>x</p>', "<p>x</p>"],
    [
      '<form action="https://evil.example"><input name="password"><button formaction="https://evil.example">Go</button></form><p>x</p>',
      "Go<p>x</p>",
    ],
    [
      '<meta http-equiv="refresh" content="0;url=https://evil.example"><p>x</p>',
      "<p>x</p>",
    ],
    ['<base href="https://evil.example/"><p>x</p>', "<p>x</p>"],
    [
      '<link rel="stylesheet" href="https://evil.example/x.css"><p>x</p>',
      "<p>x</p>",
    ],
    [
      '<video poster="https://evil.example/x.png"><source src="https://evil.example/x.mp4"></video><p>x</p>',
      "<p>x</p>",
    ],
    ['<p onclick="alert(1)" onmouseover="alert(1)">x</p>', "<p>x</p>"],
    ['<body onload="alert(1)"><p>x</p></body>', "<p>x</p>"],
    [
      '<svg><a href="javascript:alert(1)"><text>x</text></a></svg><p>x</p>',
      "<p>x</p>",
    ],
    ["<svg><script>alert(1)</script></svg><p>x</p>", "<p>x</p>"],
    ['<svg onload="alert(1)"></svg><p>x</p>', "<p>x</p>"],
    [
      "<math><mtext><table><mglyph><style><img src=x onerror=alert(1)></style></mglyph></table></mtext></math><p>x</p>",
      "<p>x</p>",
    ],
    [
      '<noscript><p title="</noscript><img src=x onerror=alert(1)>"></noscript><p>x</p>',
      "",
    ],
    ["<p>x</p><template><img src=x onerror=alert(1)></template>", "<p>x</p>"],
  ])("%s → %s", (html, expected) => {
    expect(sanitize(html).composerHtml).toBe(expected);
    expect(body(html)).not.toMatch(
      /<script|<iframe|<object|<embed|<form|<input|<svg|<math|\son[a-z]+=|javascript:|evil\.example/iu
    );
  });

  it("lets only plain markup into the app document", () => {
    const result = sanitize(
      '<div class="hero" id="main" style="position: fixed; inset: 0" data-x="1" aria-label="x" bgcolor="#000"><table width="600"><tr><th colspan="2">Cost</th></tr><tr><td>Design</td><td>300</td></tr></table><h1>Title</h1><p><b>Bold</b> <a href="https://example.net/">link</a></p></div>'
    );

    expect(result.composerHtml).toBe(
      '<div><table><tbody><tr><th colspan="2">Cost</th></tr><tr><td>Design</td><td>300</td></tr></tbody></table>Title<p><b>Bold</b> <a href="https://example.net/" target="_blank" rel="noopener noreferrer">link</a></p></div>'
    );
    expect(result.renderAsHtml).toBe(true);
  });

  it("renders plain paragraphs as text", () => {
    expect(sanitize("<p>Hello</p><p>there</p>").renderAsHtml).toBe(false);
  });
});
