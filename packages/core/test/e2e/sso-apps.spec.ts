import { expect, test } from "playwright/test";
import type { Page } from "playwright/test";
import { z } from "zod";

async function openAdminApps(page: Page) {
  await page.goto("/");
  await Promise.all([
    page.waitForResponse(
      (response) =>
        response.url().endsWith("/api/auth/mock/login") && response.ok()
    ),
    page.getByRole("button", { name: "Open seeded local demo" }).click(),
  ]);
  await page.goto("/admin/sso-applications");
  await expect(
    page.getByRole("heading", { name: "Single sign-on apps" })
  ).toBeVisible();
}

test("a browser app on another origin reads OIDC discovery and signing keys", async ({
  page,
  baseURL,
}, testInfo) => {
  test.skip(
    testInfo.project.name !== "desktop",
    "Browser CORS is covered once"
  );
  const discoveryUrl = new URL("/.well-known/openid-configuration", baseURL);
  // Serve both origins over loopback, so this exercises CORS in the browser.
  const otherOrigin = new URL(discoveryUrl);
  otherOrigin.hostname = "127.0.0.1";
  await page.goto(otherOrigin.href);

  const read = (url: string) =>
    page.evaluate(async (target) => (await fetch(target)).json(), url);

  const metadata = z
    .object({ jwks_uri: z.url() })
    .parse(await read(discoveryUrl.href));

  const jwks = z
    .object({ keys: z.array(z.object({ kid: z.string() })) })
    .parse(await read(metadata.jwks_uri));

  expect(jwks.keys.length).toBeGreaterThan(0);
});

test("adds an OpenID Connect app and shows what to give it", async ({
  page,
}, testInfo) => {
  test.skip(testInfo.project.name !== "desktop", "The wizard is covered once");
  await openAdminApps(page);
  await page.getByRole("button", { name: "Add an app" }).click();
  await expect(page.getByRole("heading", { name: "Add an app" })).toBeVisible();

  const add = page.getByRole("button", { name: "Add app", exact: true });
  await expect(
    page.getByText("To continue: Choose how the app signs people in")
  ).toBeVisible();
  await page.getByRole("radio", { name: /OpenID Connect/u }).check();
  await page.getByLabel("Name", { exact: true }).fill("Grafana");
  await expect(
    page.getByText(/Also called the redirect URI, callback URL/u)
  ).toBeVisible();
  await page
    .getByLabel("Redirect URL", { exact: true })
    .fill("app.immich:///oauth-callback");
  await page.getByRole("button", { name: /^Advanced/u }).click();
  await page
    .getByLabel("Extra redirect URLs")
    .fill("https://grafana.example.com/login/generic_oauth");

  // Nobody may sign in until a team is picked.
  await expect(page.getByText("Nobody can sign in yet")).toBeVisible();
  await expect(add).toBeDisabled();
  await page.getByRole("checkbox", { name: /Customer care/u }).click();
  await expect(page.getByText("Nobody can sign in yet")).toHaveCount(0);
  await add.click();

  // The secret is shown once, in a window that stays until it is closed.
  const secret = page.getByRole("dialog", { name: "Copy the client secret" });
  await expect(secret.getByText(/^owsec_/u)).toBeVisible();
  await secret.press("Escape");
  await expect(secret).toBeHidden();

  const details = page.getByRole("region", { name: "Give these to the app" });
  await expect(details.getByText(/Shown only once/u)).toBeVisible();
  await expect(
    details.getByText(/\/\.well-known\/openid-configuration$/u)
  ).toBeVisible();
  await expect(details.getByText(/\/oauth\/token$/u)).toBeVisible();
  await expect(
    details.getByText(/Also called the issuer URL, authority/u)
  ).toBeVisible();
  await expect(
    page.getByRole("link", { name: "Test sign-in" })
  ).toHaveAttribute("href", "https://grafana.example.com");
  await page.getByRole("button", { name: "Open app settings" }).click();

  await expect(page.getByRole("heading", { name: "Grafana" })).toBeVisible();
  await expect(
    page.getByRole("region", { name: "Give these to the app" })
  ).toBeVisible();
  const testSignIn = page.getByRole("link", { name: "Test sign-in" });
  await expect(testSignIn).toHaveAttribute(
    "href",
    "https://grafana.example.com"
  );
  await page.getByRole("tab", { name: "Advanced" }).click();
  await page.getByLabel("Extra redirect URLs").fill("");
  await page.getByRole("button", { name: "Save changes" }).click();
  await page.getByRole("tab", { name: "Overview" }).click();
  await expect(
    page.getByText(
      "Open Grafana and choose its single sign-on option to try it."
    )
  ).toBeVisible();
  await expect(testSignIn).toHaveCount(0);
  await page.getByRole("tab", { name: "Access" }).click();
  await expect(
    page.getByRole("button", { name: "Save changes" })
  ).toBeDisabled();
  await expect(page.getByText("To save: make a change first.")).toBeVisible();
  await expect(
    page.getByRole("checkbox", { name: /Customer care/u })
  ).toBeChecked();
  const sendTeams = page.getByRole("checkbox", { name: /^groups/u });
  await expect(sendTeams).not.toBeChecked();
  await expect(
    page.getByRole("textbox", { name: /sent to the app as/u })
  ).toHaveCount(0);
  await sendTeams.click();
  // With the groups scope, each team can carry a value; only teams with one are sent.
  await page.getByRole("checkbox", { name: /^Everyone/u }).click();
  await expect(
    page.getByText("A team without a value is not sent.")
  ).toBeVisible();
  await page
    .getByRole("textbox", { name: "Customer care: sent to the app as" })
    .fill("Editor");
  await page
    .getByRole("textbox", { name: "Everyone: sent to the app as" })
    .fill("Viewer");
  await page.getByRole("button", { name: "Save changes" }).click();
  await expect(page.getByText("Changes saved")).toBeVisible();

  await page.getByRole("button", { name: "Back to list" }).click();
  const row = page.getByRole("button", { name: /Grafana/u }).first();
  await expect(row).toContainText("OIDC");
});

async function createImportedApp(page: Page) {
  const installed = await page.request.post("/api/admin/oidc-clients", {
    data: {
      name: "Imported wiki",
      clientType: "public",
      enabled: false,
      accessTeams: [],
      redirectUris: ["https://wiki.example.test/callback"],
      allowedScopes: ["openid"],
      allowedOrigins: [],
      postLogoutRedirectUris: [],
      trusted: false,
      requirePkce: true,
    },
  });

  expect(installed.ok()).toBe(true);

  const { clientId } = z
    .object({ clientId: z.string() })
    .parse(await installed.json());

  return clientId;
}

test("edits a disabled imported app before assigning access", async ({
  page,
}) => {
  await openAdminApps(page);
  const clientId = await createImportedApp(page);
  await page.goto(`/admin/sso-applications/${clientId}`);

  const toggle = page.getByRole("switch", {
    name: "Allow sign-in to this app",
  });

  const redirect = page.getByLabel("Redirect URL", { exact: true });
  const save = page.getByRole("button", { name: "Save changes" });
  await expect(toggle).toBeDisabled();
  const name = page.getByLabel("Name", { exact: true });
  await page.route(
    `**/api/admin/oidc-clients/${clientId}`,
    async (route) => {
      await name.fill("Renamed wiki");
      await route.continue();
    },
    { times: 1 }
  );
  await redirect.fill("https://wiki.example.test/login");
  await save.click();
  await expect(page.getByText("Changes saved")).toBeVisible();
  await expect(save).toBeEnabled();
  await expect(name).toHaveValue("Renamed wiki");
  await save.click();
  await expect(
    page.getByRole("heading", { name: "Renamed wiki" })
  ).toBeVisible();
  await page.reload();
  await expect(name).toHaveValue("Renamed wiki");
  await expect(redirect).toHaveValue("https://wiki.example.test/login");
  await expect(toggle).not.toBeChecked();
  await page.getByRole("tab", { name: "Access" }).click();
  await page.getByRole("checkbox", { name: /^Everyone/u }).click();
  await expect(toggle).toBeDisabled();
  await save.click();
  await toggle.click();
  await expect(toggle).toBeChecked();
});

test("SCIM setup stays paused on a disabled app", async ({ page }) => {
  await openAdminApps(page);
  const clientId = await createImportedApp(page);
  await page.goto(`/admin/sso-applications/${clientId}`);
  await page.getByRole("tab", { name: "Provisioning" }).click();
  await page
    .getByLabel("SCIM base URL")
    .fill("https://wiki.example.test/scim/v2");
  await page.getByLabel("Bearer token").fill("fixture");
  await page.getByRole("button", { name: "Set up provisioning" }).click();
  await expect(
    page.getByText("Sync paused while sign-in is off")
  ).toBeVisible();
  await expect(page.getByRole("button", { name: "Sync now" })).toBeDisabled();
});

test("sync now follows provisioning through completion on the open tab", async ({
  page,
}) => {
  await openAdminApps(page);
  const clientId = await createImportedApp(page);
  expect(
    (
      await page.request.patch(`/api/admin/oidc-clients/${clientId}`, {
        data: { enabled: true },
      })
    ).ok()
  ).toBe(true);
  const path = `/api/admin/oidc-clients/${clientId}/provisioning`;
  const baseUrl = "https://wiki.example.test/scim/v2";

  // Keep a sync pending until the browser has displayed it, then finish it
  // without any browser interaction. The stack tests cover the actual queue.
  const provisioning = {
    enabled: true,
    baseUrl,
    lastSyncAt: new Date().toISOString(),
    lastSuccessAt: new Date().toISOString(),
    lastError: null,
    paused: false,
    syncing: false,
    users: 1,
    deactivatedUsers: 0,
    groups: 0,
  };

  let configured = false;

  await page.route(path, async (route) => {
    if (route.request().method() === "PUT") configured = true;

    await route.fulfill({
      json: { ok: true, provisioning: configured ? provisioning : null },
    });
  });
  await page.route(`${path}/sync`, async (route) => {
    provisioning.syncing = true;
    await route.fulfill({ json: { ok: true } });
  });
  await page.goto(`/admin/sso-applications/${clientId}`);
  await page.getByRole("tab", { name: "Provisioning" }).click();

  // Seed the status through the same refresh performed after setup.
  await page.getByLabel("SCIM base URL").fill(baseUrl);
  await page.getByLabel("Bearer token").fill("scim-test");
  await page.getByRole("button", { name: "Set up provisioning" }).click();
  const synced = page.getByText("In sync", { exact: true });
  const sync = page.getByRole("button", { name: "Sync now" });
  await expect(synced).toBeVisible();
  await sync.click();
  await expect(page.getByText("Sync in progress")).toBeVisible();
  await expect(synced).toBeHidden();
  await expect(sync).toBeDisabled();
  provisioning.users = 12;
  provisioning.syncing = false;
  await expect(synced).toBeVisible({ timeout: 10_000 });
  await expect(page.getByText("12", { exact: true })).toBeVisible();
  await expect(sync).toBeEnabled();
});

test("adds a SAML app from pasted metadata and reopens it from its link", async ({
  page,
}, testInfo) => {
  test.skip(testInfo.project.name !== "desktop", "The wizard is covered once");
  await openAdminApps(page);
  await page.getByRole("button", { name: "Add an app" }).click();
  await page.getByRole("radio", { name: /^SAML/u }).check();
  await page.getByLabel("Name", { exact: true }).fill("Metadata wiki");
  await page.getByRole("checkbox", { name: /^Everyone/u }).click();
  await expect(
    page.getByText("Paste the app's metadata URL or upload its XML")
  ).toBeVisible();
  await page.getByLabel("Metadata XML file").setInputFiles({
    name: "metadata.xml",
    mimeType: "application/xml",
    buffer: Buffer.from(
      `<md:EntityDescriptor xmlns:md="urn:oasis:names:tc:SAML:2.0:metadata" entityID="urn:example:wiki">` +
        `<md:SPSSODescriptor protocolSupportEnumeration="urn:oasis:names:tc:SAML:2.0:protocol">` +
        `<md:NameIDFormat>urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress</md:NameIDFormat>` +
        `<md:AssertionConsumerService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST" Location="https://wiki.example.test/saml/acs" index="0"/>` +
        `</md:SPSSODescriptor></md:EntityDescriptor>`
    ),
  });
  await expect(page.getByLabel("App's entity ID")).toHaveValue(
    "urn:example:wiki"
  );
  await expect(page.getByLabel("App's ACS URL")).toHaveValue(
    "https://wiki.example.test/saml/acs"
  );
  await page.getByRole("button", { name: "Add app", exact: true }).click();
  await expect(page.getByText("Metadata wiki added")).toBeVisible();
  const details = page.getByRole("region", { name: "Give these to the app" });
  await expect(details.getByText(/\/saml\/sso$/u)).toBeVisible();
  await expect(details.getByText(/BEGIN CERTIFICATE/u)).toBeVisible();
  await expect(
    details.getByRole("link", { name: "Download .pem" })
  ).toHaveAttribute("href", /idp-certificate\?format=pem$/u);
  await expect(
    details.getByRole("link", { name: "Download .cer" })
  ).toBeVisible();
  await expect(
    page.getByRole("link", { name: "Test sign-in" })
  ).toHaveAttribute("href", /\/saml\/launch\//u);
  await page.getByRole("button", { name: "Open app settings" }).click();
  await expect(
    page.getByRole("heading", { name: "Metadata wiki" })
  ).toBeVisible();
  const id = new URL(page.url()).pathname.split("/").at(-1);

  await page.getByRole("tab", { name: "Advanced" }).click();
  await page.getByRole("button", { name: "Use Microsoft-style names" }).click();
  await expect(page.getByLabel("Email address")).toHaveValue(
    "http://schemas.xmlsoap.org/ws/2005/05/identity/claims/emailaddress"
  );

  await page.goto(`/admin/sso-applications/${id}`);
  await expect(
    page.getByRole("heading", { name: "Metadata wiki" })
  ).toBeVisible();
  await expect(page.getByRole("tab", { name: "Provisioning" })).toBeVisible();

  // The SCIM token goes with the save it was typed for, and not again.
  const saved = () =>
    page.waitForRequest(
      (request) =>
        request.method() === "PUT" &&
        request.url().endsWith(`/saml-applications/${id}/provisioning`)
    );

  await page.getByRole("tab", { name: "Provisioning" }).click();
  await page
    .getByLabel("SCIM base URL")
    .fill("https://wiki.example.test/scim/v2");
  await page.getByLabel("Bearer token").fill("scim-secret");
  await page
    .getByRole("switch", { name: "Sync changes to this application" })
    .click();

  const first = saved();

  await page.getByRole("button", { name: "Set up provisioning" }).click();
  expect((await first).postDataJSON()).toEqual({
    enabled: false,
    baseUrl: "https://wiki.example.test/scim/v2",
    token: "scim-secret",
  });
  await expect(page.getByText("Provisioning saved")).toBeVisible();
  await expect(page.getByLabel("Bearer token")).toHaveValue("");
  await page
    .getByLabel("SCIM base URL")
    .fill("https://wiki.example.test/scim/v3");

  const second = saved();

  await page.getByRole("button", { name: "Save", exact: true }).click();
  expect((await second).postDataJSON()).toEqual({
    enabled: false,
    baseUrl: "https://wiki.example.test/scim/v3",
  });
});

test("serves direct SAML login links through the SPA", async ({
  page,
}, testInfo) => {
  test.skip(
    testInfo.project.name !== "desktop",
    "Direct route is covered once"
  );
  const response = await page.goto("/saml/login/missing-request");
  expect(response?.status()).toBe(200);
  await expect(
    page.getByRole("heading", { name: "Sign-in request expired" })
  ).toBeVisible();
});

test("an app manager cannot let an app skip consent or reach mail", async ({
  page,
}, testInfo) => {
  test.skip(
    testInfo.project.name !== "desktop",
    "Desktop administration assertion"
  );
  await openAdminApps(page);

  const created = await page.evaluate(async () => {
    const response = await fetch("/api/admin/oidc-clients", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "Delegated wiki",
        clientType: "public",
        accessTeams: [{ teamId: "team_everyone", sentAs: null }],
        redirectUris: ["https://wiki.example.com/callback"],
        postLogoutRedirectUris: [],
        allowedOrigins: [],
        allowedScopes: ["openid", "profile"],
        trusted: false,
        enabled: true,
      }),
    });

    await fetch("/api/admin/users/usr_demo_member", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ permissions: ["manage_apps"] }),
    });

    return response.json();
  });

  const { clientId } = z.object({ clientId: z.string() }).parse(created);

  const signIn = (userId: string) =>
    page.evaluate(
      async (id) =>
        (
          await fetch("/api/auth/mock/login", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ userId: id }),
          })
        ).status,
      userId
    );

  try {
    expect(await signIn("usr_demo_member")).toBe(200);
    await page.goto(`/admin/sso-applications/${clientId}`);
    await expect(
      page.getByRole("heading", { name: "Delegated wiki" })
    ).toBeVisible();
    await page.getByRole("tab", { name: "Access" }).click();
    await expect(
      page.getByRole("checkbox", { name: /^people\.read/u })
    ).toBeDisabled();
    await expect(
      page.getByText(/Only administrators can allow it/u)
    ).toBeVisible();
    await page.getByRole("tab", { name: "Advanced" }).click();
    await expect(
      page.getByRole("switch", { name: /Skip the consent screen/u })
    ).toBeDisabled();
    await expect(
      page.getByText(/Only administrators can turn this on/u)
    ).toBeVisible();
  } finally {
    expect(await signIn("usr_demo_admin")).toBe(200);
    await page.evaluate(async () => {
      await fetch("/api/admin/users/usr_demo_member", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ permissions: [] }),
      });
    });
  }
});
