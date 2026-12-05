/** Header carrying the URL the Worker meant to fetch, on requests sent to the test process. */
export const ORIGINAL_URL_HEADER = "x-test-original-url";

const loopback = new Set(["127.0.0.1", "localhost", "[::1]"]);

/**
 * Routes the test Worker's outgoing requests (its own and its Durable
 * Objects', which share the isolate): `answer` may answer one inside the
 * Worker (email's offline DNS-over-HTTPS), and every other request to the
 * internet goes to the stack suite's process at `testProcess`, which
 * answers it from the running test or passes it through (internet.ts).
 * Requests to loopback addresses (the Worker itself) are left alone.
 */
export function routeOutboundFetch(
  testProcess: string,
  answer?: (request: Request) => Response | undefined
) {
  const fetchInternet = globalThis.fetch;

  // A function, not an arrow, so it sees what it was called on: workerd's
  // fetch throws when called as another object's method (`this.fetcher()`),
  // and so does this one, or that would pass here and fail in production.
  function routed(
    this: typeof globalThis | undefined,
    ...[input, init]: Parameters<typeof fetch>
  ) {
    if (this !== undefined && this !== globalThis) {
      throw new TypeError(
        "Illegal invocation: function called with incorrect `this` reference."
      );
    }

    const request = new Request(input, init);
    const answered = answer?.(request);

    if (answered) return Promise.resolve(answered);
    const url = new URL(request.url);

    if (loopback.has(url.hostname)) return fetchInternet(request);
    const forwarded = new Request(testProcess, request);
    forwarded.headers.set(ORIGINAL_URL_HEADER, request.url);

    return fetchInternet(forwarded);
  }

  // Whatever else the runtime's fetch has (Bun's `preconnect`) stays as it was.
  // oxlint-disable-next-line landmines/no-test-doubles -- this is the fake-network harness itself: workerd has no MSW, and Alchemy's local runtime offers no outbound service, so the test Worker's fetch is rerouted to the test process (internet.ts), which answers or passes it through
  globalThis.fetch = Object.assign(routed, {
    preconnect: fetchInternet.preconnect,
  });
}
