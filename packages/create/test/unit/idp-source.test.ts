import { describe, expect, test } from "bun:test";

import { readGoogleDirectory } from "../../import/directory/google.ts";
import { planDirectory } from "../../import/directory/plan.ts";
import { readEntra } from "../../import/idp/entra.ts";
import { person, team } from "../../import/idp/model.ts";
import { readOkta } from "../../import/idp/okta.ts";

describe("IdP source responses", () => {
  test("excludes source-suspended local accounts from nested team membership", () => {
    const email = "former@example.test";
    const parent = team("parent", "Parent", "parent@example.test");
    const child = team("child", "Child", "child@example.test");
    child.members.push(email);
    parent.members.push(child.email);

    const plan = planDirectory(
      {
        users: [person(email, "Former member", true)],
        groups: [parent, child],
      },
      {
        domains: ["example.test"],
        mailboxes: [],
        teams: [],
        teamPermissions: ["send_mail"],
        users: [
          {
            id: "local",
            name: "Former member",
            email,
            status: "active",
          },
        ],
      },
      { includeSuspended: false, groupDelivery: "inbox" }
    );

    expect(
      plan.actions.filter((a) => a.kind === "team").map((a) => a.memberEmails)
    ).toEqual([[], []]);
  });

  test("plans only Google group addresses whose requested settings can be preserved", async () => {
    const rules = [
      "ALL_OWNERS_CAN_POST",
      "NONE_CAN_POST",
      "HTTP_503",
      "ALL_MEMBERS_CAN_POST",
      "ANYONE_CAN_POST",
    ];

    let retriedSettings = false;

    function answer(input: string) {
      const path = decodeURIComponent(new URL(input).pathname);

      if (path.endsWith("/users")) return Response.json({ users: [] });

      if (path.endsWith("/members")) return Response.json({ members: [] });

      if (path.endsWith("/groups")) {
        return Response.json({
          groups: rules.map((name, i) => ({
            name,
            email: `group${i}@example.test`,
          })),
        });
      }

      const rule = rules[Number(/group(\d+)@/u.exec(path)?.[1])];

      if (rule === "ALL_MEMBERS_CAN_POST" && !retriedSettings) {
        retriedSettings = true;

        return new Response(null, {
          status: 429,
          headers: { "retry-after": "0" },
        });
      }

      return rule === "HTTP_503"
        ? new Response(null, { status: 503 })
        : Response.json({
            whoCanPostMessage: rule,
            enableCollaborativeInbox: "false",
            membersCanPostAsTheGroup: "false",
            messageModerationLevel:
              rule === "ANYONE_CAN_POST"
                ? "MODERATE_NON_MEMBERS"
                : "MODERATE_NONE",
          });
    }

    const directory = await readGoogleDirectory("test", {
      groupSettings: true,
      fetch: (input) => Promise.resolve(answer(input)),
    });

    const plan = planDirectory(
      directory,
      {
        domains: ["example.test"],
        users: [],
        teams: [],
        mailboxes: [],
        teamPermissions: ["send_mail"],
      },
      { groupDelivery: "list", includeSuspended: false }
    );

    expect(
      plan.actions
        .filter((action) => action.kind === "team-mailbox")
        .map((action) => [action.address, action.listPosting])
    ).toEqual([["group3@example.test", "members"]]);
    expect(plan.skipped.map((entry) => entry.reason)).toEqual([
      "unsupported Google posting policy: ALL_OWNERS_CAN_POST",
      "unsupported Google posting policy: NONE_CAN_POST",
      "Google requires message moderation (MODERATE_NON_MEMBERS)",
    ]);
    expect(
      plan.actions.find((a) => a.kind === "team" && a.slug === "group3")
    ).toMatchObject({ canSend: false });
    expect(plan.sourceErrors).toEqual([
      {
        what: "group2@example.test",
        reason: "could not read Google group settings: HTTP 503",
      },
    ]);
  });

  test("plans Google's domain aliases for both people and groups", async () => {
    function page(input: string) {
      const path = new URL(input).pathname;

      if (path.endsWith("/users")) {
        return {
          users: [
            {
              primaryEmail: "lee@example.test",
              aliases: ["l@example.test"],
              nonEditableAliases: ["L@example.test", "lee@second.test"],
            },
          ],
        };
      }

      if (path.endsWith("/groups")) {
        return {
          groups: [
            {
              email: "staff@example.test",
              nonEditableAliases: ["staff@second.test"],
            },
          ],
        };
      }

      return { members: [] };
    }

    const directory = await readGoogleDirectory("test", {
      groupSettings: false,
      fetch: (input) => Promise.resolve(Response.json(page(input))),
    });

    const plan = planDirectory(
      directory,
      {
        domains: ["example.test", "second.test"],
        users: [],
        teams: [],
        mailboxes: [],
        teamPermissions: ["send_mail"],
      },
      { groupDelivery: "list", includeSuspended: false }
    );

    expect(
      plan.actions
        .filter((a) => a.kind === "alias")
        .map((a) => [a.address, a.target])
    ).toEqual([
      ["l@example.test", "lee@example.test"],
      ["lee@second.test", "lee@example.test"],
      ["staff@second.test", "staff@example.test"],
    ]);
  });

  test.each([
    [
      "userRateLimitExceeded",
      ["first", "second", "second"],
      "lee@example.test",
    ],
    ["quotaExceeded", ["first", "second", "second"], "lee@example.test"],
    ["forbidden", ["first", "second"], "Google Directory API: forbidden"],
  ] as const)(
    "handles Google Directory 403 with reason %s",
    async (reason, requestedPages, outcome) => {
      const pages: string[] = [];

      function answer(input: string) {
        const url = new URL(input);

        if (url.pathname.endsWith("/groups")) return Response.json({});
        const page = url.searchParams.get("pageToken") ?? "first";
        pages.push(page);

        if (page === "first") {
          return Response.json({ nextPageToken: "second" });
        }

        if (pages.length === 2) {
          return Response.json(
            { error: { message: reason, errors: [{ reason }] } },
            { status: 403, headers: { "retry-after": "0" } }
          );
        }

        return Response.json({ users: [{ primaryEmail: "lee@example.test" }] });
      }

      const directory = readGoogleDirectory("test", {
        groupSettings: false,
        fetch: (input) => Promise.resolve(answer(input)),
      });

      // The first user's email after a retry, or the error without one.
      const result = await directory.then(
        (read) => read.users[0]?.email,
        (error: Error) => error.message
      );

      expect(result).toContain(outcome);
      expect(pages).toEqual([...requestedPages]);
    }
  );

  test("reads paged Graph members, aliases and a SAML enterprise app once", async () => {
    const appId = "00000003-0000-0000-c000-000000000000";
    const graph = "https://graph.microsoft.com/v1.0/";

    const pages = new Map<string, object>([
      ["users", { value: [], "@odata.nextLink": `${graph}nextUsers` }],
      [
        "nextUsers",
        {
          value: [
            {
              id: "u1",
              displayName: "Lee",
              mail: null,
              userPrincipalName: "lee@acme.test",
              accountEnabled: true,
              userType: "Member",
              proxyAddresses: [
                "SMTP:lee@acme.test",
                "smtp:studio@acme.test",
                "X500:legacy",
              ],
            },
          ],
        },
      ],
      [
        "groups",
        {
          value: [
            {
              id: "g1",
              displayName: "Studio",
              mail: null,
              groupTypes: [],
              proxyAddresses: [],
            },
          ],
        },
      ],
      ["groups/g1/members", { value: [{ id: "u1" }] }],
      [
        "applications",
        {
          value: [
            {
              appId,
              displayName: "Docs",
              web: { redirectUris: ["https://docs.example/acs"] },
            },
            {
              appId: "portal",
              displayName: "Portal",
              spa: {
                redirectUris: [
                  "https://portal.example/callback",
                  "https://portal.example/return",
                  "http://localhost:4200/callback",
                ],
              },
              publicClient: {
                redirectUris: ["https://native.example/callback"],
              },
            },
          ],
        },
      ],
      [
        "servicePrincipals",
        {
          value: [
            {
              appId,
              displayName: "Docs",
              preferredSingleSignOnMode: "saml",
              servicePrincipalNames: [appId, "urn:acme:docs"],
              replyUrls: ["https://docs.example/acs"],
            },
          ],
        },
      ],
    ]);

    const userPages: string[] = [];

    const result = await readEntra("tenant", "read-token", (input) => {
      const path = new URL(input).pathname.slice("/v1.0/".length);

      if (path === "users" || path === "nextUsers") userPages.push(path);

      if (path === "nextUsers" && userPages.length === 2) {
        return Promise.resolve(
          new Response(null, {
            status: 429,
            headers: { "retry-after": new Date(0).toUTCString() },
          })
        );
      }

      return Promise.resolve(Response.json(pages.get(path) ?? null));
    });

    expect(userPages).toEqual(["users", "nextUsers", "nextUsers"]);
    expect(result.directory.users[0]?.aliases).toEqual(["studio@acme.test"]);
    expect(result.directory.groups[0]?.members).toEqual(["lee@acme.test"]);
    expect(result.apps).toEqual([
      {
        kind: "oidc",
        sourceId: "portal",
        name: "Portal",
        publicClient: true,
        redirectUris: [
          "https://portal.example/callback",
          "https://portal.example/return",
          "http://localhost:4200/callback",
          "https://native.example/callback",
        ],
        allowedOrigins: ["https://portal.example", "http://localhost:4200"],
      },
      {
        kind: "saml",
        name: "Docs",
        entityId: "urn:acme:docs",
        acsUrl: "https://docs.example/acs",
      },
    ]);
  });

  test("plans Microsoft 365 lists with their external sender policy", async () => {
    const policies = [
      "public",
      "internal",
      "exchange",
      "unavailable",
      "missing",
    ];

    function answer(input: string) {
      const url = new URL(input);
      const path = url.pathname.slice("/v1.0/".length);

      if (path === "groups") {
        return Response.json({
          value: policies.map((id) => ({
            id,
            displayName: id,
            mail: `${id}@acme.test`,
            groupTypes: id === "exchange" ? [] : ["Unified"],
            proxyAddresses: [],
          })),
        });
      }

      if (url.searchParams.get("$select") === "allowExternalSenders") {
        if (path === "groups/unavailable") {
          return new Response(null, { status: 403 });
        }

        if (path === "groups/missing") return Response.json({});

        return Response.json({
          allowExternalSenders: path === "groups/public",
        });
      }

      return Response.json({ value: [] });
    }

    const result = await readEntra("tenant", "test", (input) =>
      Promise.resolve(answer(input))
    );

    const plan = planDirectory(
      result.directory,
      {
        domains: ["acme.test"],
        users: [],
        teams: [],
        mailboxes: [],
        teamPermissions: ["send_mail"],
      },
      { groupDelivery: "list", includeSuspended: false }
    );

    expect(
      plan.actions
        .filter((a) => a.kind === "team-mailbox")
        .map((a) => [a.address, a.listPosting])
    ).toEqual([
      ["public@acme.test", "anyone"],
      ["internal@acme.test", "workspace"],
      ["exchange@acme.test", "workspace"],
    ]);
    expect(result.skipped.join(" ")).toContain(
      "Exchange posting settings for exchange@acme.test"
    );
    expect(plan.sourceErrors.map((e) => e.what)).toEqual([
      "unavailable@acme.test",
      "missing@acme.test",
    ]);
  });

  test("reads Okta group membership across Link pages and handles non-sign-in apps", async () => {
    const org = "https://acme.okta.com";

    const pages = new Map<string, object[]>([
      [
        "users",
        [
          {
            id: "u1",
            status: "ACTIVE",
            profile: { email: "ada@example.test" },
          },
        ],
      ],
      [
        "groups",
        [{ id: "g1", type: "OKTA_GROUP", profile: { name: "Authors" } }],
      ],
      ["groups/g1/users", []],
      ["next", [{ id: "u1" }]],
      [
        "apps",
        [
          {
            id: "private",
            label: "Private",
            signOnMode: "OPENID_CONNECT",
            credentials: {
              oauthClient: {
                token_endpoint_auth_method: "client_secret_basic",
              },
            },
            settings: {
              oauthClient: {
                application_type: "native",
                redirect_uris: ["https://private.example/cb"],
                post_logout_redirect_uris: ["https://private.example/out"],
              },
            },
          },
          {
            id: "portal",
            label: "Portal",
            signOnMode: "OPENID_CONNECT",
            settings: {
              oauthClient: {
                application_type: "browser",
                redirect_uris: [
                  "https://portal.example/cb",
                  "https://portal.example/return",
                  "http://localhost:4200/callback",
                ],
              },
            },
          },
          {
            id: "service",
            label: "Service",
            signOnMode: "OPENID_CONNECT",
            settings: { oauthClient: { redirect_uris: null } },
          },
        ],
      ],
    ]);

    let resetAt = 0;
    let nextRequests = 0;

    const result = await readOkta(org, "read-token", (input) => {
      const path = new URL(input).pathname.slice("/api/v1/".length);

      if (path === "next") {
        nextRequests++;
        resetAt ||= Math.ceil(Date.now() / 1000) + 1;

        if (Date.now() < resetAt * 1000) {
          return Promise.resolve(
            new Response(null, {
              status: 429,
              headers: { "x-rate-limit-reset": String(resetAt) },
            })
          );
        }
      }

      return Promise.resolve(
        Response.json(
          pages.get(path) ?? null,
          path === "groups/g1/users"
            ? { headers: { link: `<${org}/api/v1/next>; rel="next"` } }
            : {}
        )
      );
    });

    expect(nextRequests).toBe(2);
    expect(result.directory.groups[0]?.members).toEqual(["ada@example.test"]);
    expect(result.apps).toEqual([
      {
        kind: "oidc",
        sourceId: "private",
        name: "Private",
        publicClient: false,
        redirectUris: ["https://private.example/cb"],
        logoutUris: ["https://private.example/out"],
      },
      {
        kind: "oidc",
        sourceId: "portal",
        name: "Portal",
        publicClient: true,
        redirectUris: [
          "https://portal.example/cb",
          "https://portal.example/return",
          "http://localhost:4200/callback",
        ],
        logoutUris: [],
        allowedOrigins: ["https://portal.example", "http://localhost:4200"],
      },
    ]);
    expect(result.skipped).toEqual([
      "Service: no portable OPENID_CONNECT settings",
    ]);
  });

  test("stops before sending the directory token to a different pagination origin", async () => {
    const requested: string[] = [];

    const read = readOkta("https://acme.okta.com", "test", (input) => {
      requested.push(new URL(input).origin);

      return Promise.resolve(
        Response.json([], {
          headers: { link: '<https://another.example/users>; rel="next"' },
        })
      );
    });

    await expect(read).rejects.toThrow("Invalid directory pagination link");
    expect([...new Set(requested)]).toEqual(["https://acme.okta.com"]);
  });
});
