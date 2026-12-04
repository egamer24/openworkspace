/* oxlint-disable eslint/no-await-in-loop -- one browser walks the demo, one screen after another */

/**
 * Retakes the app's screenshots on the landing page and in the README from the
 * local demo: `bun run dev` at the repository root, then
 * `bun run --cwd apps/landing screenshots` (SCREENSHOTS_URL if the demo isn't
 * on http://localhost:5173). It signs in to the seeded demo, adds the SSO apps
 * the pictures show if they are missing, and sets which conversations are read.
 */
import { createHash, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";

import { chromium } from "playwright";
import type { BrowserContextOptions, Page } from "playwright";
import sharp from "sharp";

const base = process.env.SCREENSHOTS_URL ?? "http://localhost:5173";
const root = new URL("../../../", import.meta.url).pathname;
const images = `${root}apps/landing/public/images`;
const schemes = ["light", "dark"] as const;

type Scheme = (typeof schemes)[number];

const desktop = { viewport: { width: 1440, height: 900 } };

const phone = {
  viewport: { width: 390, height: 844 },
  isMobile: true,
  hasTouch: true,
};

const browser = await chromium.launch();

async function signedIn(options: BrowserContextOptions) {
  const context = await browser.newContext({
    deviceScaleFactor: 2,
    reducedMotion: "reduce",
    ...options,
  });

  // The demo always offers an update; the pictures show a workspace that's current.
  await context.route("**/api/admin/updates", async (route) => {
    const response = await route.fetch();
    await route.fulfill({
      response,
      json: { ...(await response.json()), releases: [] },
    });
  });
  // Notifications not asked for yet, so This device offers Enable.
  await context.grantPermissions(["notifications"], { origin: base });
  await context.addInitScript(() => {
    Object.defineProperty(Notification, "permission", { get: () => "default" });
  });
  const page = await context.newPage();
  await page.goto(`${base}/`);
  await page.getByRole("button", { name: "Open seeded local demo" }).click();
  await page.waitForURL(/\/mail\//u);
  await settle(page);

  return page;
}

/** Lets data arrive, the hover leave and pictures decode. */
async function settle(page: Page) {
  await page.waitForLoadState("networkidle");
  await page.mouse.move(0, (page.viewportSize()?.height ?? 1) - 1);
  await page.waitForTimeout(800);
}

async function visit(page: Page, path: string) {
  await page.goto(`${base}${path}`);
  await settle(page);
}

async function openConversation(page: Page, subject: string) {
  await page
    .getByRole("button", { name: new RegExp(`^Open ${subject}`, "u") })
    .first()
    .click();
  await settle(page);
}

type AdminState = {
  oidcClients: { id: string; name: string }[];
  samlApplications: { name: string }[];
};

async function adminState(page: Page) {
  const response = await page.request.get(`${base}/api/admin/state`);

  if (!response.ok()) throw new Error(await response.text());

  // SAFETY: /api/admin/state lists the workspace's OIDC clients and SAML apps with these fields.
  return (await response.json()) as AdminState;
}

type AccessTeam = { teamId: string; sentAs: null };

/** What POST /api/admin/oidc-clients and /saml-applications take, as sent here. */
type NewApp =
  | {
      name: string;
      clientType: "confidential";
      accessTeams: AccessTeam[];
      redirectUris: string[];
      postLogoutRedirectUris: string[];
      allowedOrigins: string[];
      allowedScopes: string[];
      trusted: boolean;
      enabled: boolean;
    }
  | {
      name: string;
      entityId: string;
      acsUrl: string;
      nameIdFormat: "email";
      accessTeams: AccessTeam[];
      emailAttributeName: string;
      nameAttributeName: string;
      groupsAttributeName: string;
      signResponse: boolean;
      requireSignedAuthnRequests: boolean;
      spSigningCertificate: null;
      allowIdpInitiated: boolean;
      enabled: boolean;
    };

async function create(page: Page, path: string, app: NewApp) {
  const response = await page.request.post(`${base}${path}`, {
    data: app,
    headers: { origin: base },
  });

  if (!response.ok()) throw new Error(`${path}: ${await response.text()}`);
}

/** The apps the SSO pictures and the consent screen show. */
async function ensureSsoApps(page: Page) {
  let state = await adminState(page);
  const everyone: AccessTeam[] = [{ teamId: "team_everyone", sentAs: null }];

  const oidc = {
    clientType: "confidential" as const,
    accessTeams: everyone,
    postLogoutRedirectUris: [],
    allowedOrigins: [],
    allowedScopes: ["openid", "profile", "email", "groups"],
    trusted: false,
    enabled: true,
  };

  for (const [name, redirectUri] of [
    ["Dashboards", "https://dash.acme.com/oauth/callback"],
    ["Grafana", "https://grafana.acme.com/login/generic_oauth"],
  ]) {
    if (!state.oidcClients.some((client) => client.name === name)) {
      await create(page, "/api/admin/oidc-clients", {
        ...oidc,
        name,
        redirectUris: [redirectUri],
      });
    }
  }

  if (!state.samlApplications.some((app) => app.name === "Wiki")) {
    await create(page, "/api/admin/saml-applications", {
      name: "Wiki",
      entityId: "https://wiki.acme.com/saml/metadata",
      acsUrl: "https://wiki.acme.com/saml/acs",
      nameIdFormat: "email" as const,
      accessTeams: everyone,
      emailAttributeName: "email",
      nameAttributeName: "name",
      groupsAttributeName: "groups",
      signResponse: true,
      requireSignedAuthnRequests: false,
      spSigningCertificate: null,
      allowIdpInitiated: true,
      enabled: true,
    });
  }

  state = await adminState(page);

  const dashboards = state.oidcClients.find(
    (client) => client.name === "Dashboards"
  );

  if (!dashboards) throw new Error("Dashboards wasn't created");

  return dashboards.id;
}

/**
 * Sam's inbox as the pictures show it: Kai's conversation on top and unread,
 * the warned and the older ones read.
 */
async function setReadState(page: Page) {
  for (const subject of [
    "Quick favour",
    "Updated bank details",
    "Action required",
    "Your Workers architecture",
    "interaction details",
  ]) {
    await openConversation(page, subject);
  }

  await openConversation(page, "The craft behind fast software");
  await page
    .getByRole("button", { name: "Mark conversation as unread" })
    .first()
    .click();
  await settle(page);
}

type Crop = { left: number; top: number; width: number; height: number };

async function webp(
  png: Buffer,
  file: string,
  crop?: Crop,
  resize?: number,
  quality = 80
) {
  let image = sharp(png);

  if (crop) image = image.extract(crop);

  if (resize) image = image.resize({ width: resize });
  await image.webp({ quality, effort: 6 }).toFile(file);
}

const heroCrop = { left: 0, top: 0, width: 2880, height: 1520 };
const phoneCrop = { left: 0, top: 0, width: 780, height: 1040 };

async function hero(id: string, scheme: Scheme, png: Buffer) {
  await webp(png, `${images}/hero-${id}-${scheme}-2880.webp`, heroCrop);
  await webp(png, `${images}/hero-${id}-${scheme}.webp`, heroCrop, 2400);
  await webp(png, `${images}/hero-${id}-${scheme}-1200.webp`, heroCrop, 1200);
}

function pkce() {
  const verifier = randomBytes(32).toString("base64url");

  return createHash("sha256").update(verifier).digest("base64url");
}

async function warning(page: Page, subject: string, file: string) {
  await openConversation(page, subject);
  const note = page.getByRole("note").first();
  // The width the landing page shows it at.
  await note.evaluate((element: HTMLElement) => {
    element.style.width = "454px";
  });
  await webp(await note.screenshot(), file, undefined, undefined, 90);
}

/**
 * The AI check of the demo's callback phishing: a genuine, authenticated
 * invoice that only the model, reading its text, flags.
 */
async function aiCheck(page: Page, file: string) {
  await visit(page, "/mail/mbx_demo_personal/spam");
  await openConversation(page, "Invoice INV-58213");
  // No rule flags it, so the header has no security line: the message's menu.
  await page
    .getByRole("article")
    .getByRole("button", { name: "More actions" })
    .first()
    .click();
  await page.getByRole("menuitem", { name: "Show original" }).click();

  // The verdict's card, without the sheet around it, like the warnings.
  const check = page
    .locator("section", {
      has: page.getByRole("heading", { name: "AI check", exact: true }),
    })
    .locator("div.rounded-lg")
    .first();

  await check.waitFor();
  await settle(page);
  // The width the landing page shows it at.
  await check.evaluate((element: HTMLElement) => {
    element.style.width = "454px";
  });
  await webp(await check.screenshot(), file, undefined, undefined, 90);
  await page.keyboard.press("Escape");
}

/** og.png: the name, the tagline and the shared inbox, for link previews. */
async function socialCard(shot: Buffer) {
  const dataUrl = async (file: string, type: string) =>
    `data:${type};base64,${(await readFile(file)).toString("base64")}`;

  const font = await dataUrl(
    new URL(
      import.meta
        .resolve("@fontsource-variable/geist/files/geist-latin-wght-normal.woff2")
    ).pathname,
    "font/woff2"
  );

  const icon = await dataUrl(
    `${root}apps/landing/public/icons/app-icon.svg`,
    "image/svg+xml"
  );

  const page = await browser.newPage({
    viewport: { width: 1200, height: 630 },
  });

  await page.setContent(`<!doctype html><html><head><meta charset="utf-8"><style>
@font-face { font-family: "Geist"; src: url("${font}") format("woff2"); font-weight: 100 900; }
* { box-sizing: border-box; margin: 0; }
body { width: 1200px; height: 630px; overflow: hidden; background: #f2f4f9; font-family: "Geist", sans-serif; color: #161a2b; position: relative; }
.brand { position: absolute; left: 72px; top: 64px; display: flex; align-items: center; gap: 16px; font-size: 30px; font-weight: 620; letter-spacing: -0.01em; }
h1 { position: absolute; left: 72px; top: 150px; width: 640px; font-size: 64px; line-height: 1.04; letter-spacing: -0.035em; font-weight: 640; }
p { position: absolute; left: 72px; top: 400px; width: 720px; font-size: 25px; line-height: 1.4; color: #545b6f; }
.shot { position: absolute; left: 760px; top: 120px; width: 900px; border-radius: 18px; box-shadow: 0 1px 0 rgb(22 26 43 / 0.05), 0 30px 60px -28px rgb(22 26 43 / 0.45); }
</style></head><body>
<div class="brand"><img src="${icon}" width="52" height="52">OpenWorkspace</div>
<h1>Team email and SSO, hosted in your Cloudflare account</h1>
<p>An open-source alternative to Google Workspace.<br>It deploys with one command and costs about $5 a month.</p>
<img class="shot" src="data:image/png;base64,${shot.toString("base64")}">
</body></html>`);
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: `${root}apps/landing/public/og.png` });
  await page.close();
}

let ogShot: Buffer | undefined;

const setup = await signedIn(desktop);
const dashboardsId = await ensureSsoApps(setup);

await setReadState(setup);

await setup.context().close();

for (const scheme of schemes) {
  const page = await signedIn({ ...phone, colorScheme: scheme });
  await webp(
    await page.screenshot(),
    `${images}/hero-inbox-${scheme}-phone.webp`,
    phoneCrop
  );

  for (const [id, path] of [
    ["people", "/admin/people"],
    ["sso", "/admin/sso-applications"],
    ["notifications", "/settings/notifications"],
  ]) {
    await visit(page, path);
    await webp(
      await page.screenshot(),
      `${images}/hero-${id}-${scheme}-phone.webp`,
      phoneCrop
    );
  }

  await page.context().close();
}

for (const scheme of schemes) {
  const page = await signedIn({ ...desktop, colorScheme: scheme });

  await visit(page, "/mail/mbx_demo_support");
  await openConversation(page, "Can we use our own sending domain");
  const inbox = await page.screenshot();
  await hero("inbox", scheme, inbox);

  if (scheme === "light") ogShot = inbox;

  for (const [id, path] of [
    ["people", "/admin/people"],
    ["sso", "/admin/sso-applications"],
    ["notifications", "/settings/notifications"],
  ]) {
    await visit(page, path);
    await hero(id, scheme, await page.screenshot());
  }

  const url = new URL(`${base}/oauth/authorize`);

  for (const [key, value] of Object.entries({
    client_id: dashboardsId,
    response_type: "code",
    redirect_uri: "https://dash.acme.com/oauth/callback",
    scope: "openid profile email groups",
    state: "screenshots",
    code_challenge: pkce(),
    code_challenge_method: "S256",
    prompt: "consent",
  })) {
    url.searchParams.set(key, value);
  }

  await page.goto(url.toString());
  await settle(page);
  await webp(
    await page.screenshot({
      clip: { x: 515, y: 180, width: 410, height: 550 },
    }),
    `${images}/consent-${scheme}.webp`,
    undefined,
    undefined,
    85
  );

  await visit(page, "/");
  await warning(
    page,
    "Action required",
    `${images}/warning-lookalike-${scheme}.webp`
  );
  await aiCheck(page, `${images}/ai-check-${scheme}.webp`);
  await page.context().close();
}

// The README's picture, last: opening Kai's conversation reads it.
for (const scheme of schemes) {
  const page = await signedIn({
    viewport: { width: 1440, height: 860 },
    colorScheme: scheme,
  });

  await openConversation(page, "The craft behind fast software");
  // Kai's message too, not only the reply.
  await page
    .getByText("I kept thinking about our conversation")
    .first()
    .click();
  await settle(page);
  await webp(
    await page.screenshot(),
    `${root}.github/assets/mail-${scheme}.webp`,
    undefined,
    undefined,
    88
  );
  await page.context().close();
}

if (ogShot) await socialCard(ogShot);

await browser.close();
