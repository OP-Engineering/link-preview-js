import { describe, it, expect, spyOn } from "bun:test";
import { getLinkPreview, getPreviewFromContent } from "../index";
import { CONSTANTS } from "../constants";
import prefetchedResponse from "./sampleResponse.json";
import dns from "node:dns/promises";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { spawnSync } from "node:child_process";

/**
 * GitHub Actions' network egress to youtube.com is unreliable (bot detection, rate
 * limiting, or just YouTube's markup drifting), which makes these otherwise-real
 * requests flaky in CI specifically. Mock the response only there so local runs keep
 * exercising the real integration.
 */
function mockYoutubeFetchOnCI() {
  if (!process.env.CI) {
    return undefined;
  }

  const fetchResponse = new Response(
    `<html><head>
        <meta charset="utf-8">
        <meta property="og:site_name" content="YouTube">
        <meta property="og:title" content="Geography Now! Germany">
        <meta property="og:description" content="Mocked description for CI">
        <meta property="og:type" content="video.other">
        <meta property="og:image" content="https://i.ytimg.com/vi/wuClZjOdT30/maxresdefault.jpg">
        <link rel="icon" href="https://www.youtube.com/favicon.ico">
      </head></html>`,
    { headers: { "content-type": "text/html; charset=utf-8" } },
  );
  Object.defineProperty(fetchResponse, "url", {
    value: "https://www.youtube.com/watch?v=wuClZjOdT30",
  });

  return spyOn(globalThis, "fetch").mockResolvedValue(fetchResponse);
}

/**
 * Answers the built-in resolver's `dns.lookup` from a fixed table instead of real DNS,
 * so tests can point hostnames at whatever addresses they need.
 */
function mockDNS(table: Record<string, string | string[]>) {
  return spyOn(dns, "lookup").mockImplementation((async (hostname: string) => {
    const addresses = table[hostname];

    if (!addresses) {
      throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${hostname}`), { code: "ENOTFOUND" });
    }

    return [addresses].flat().map((address) => ({
      address,
      family: address.includes(":") ? 6 : 4,
    }));
  }) as any);
}

function htmlResponse(url: string, title: string) {
  const response = new Response(`<html><head><title>${title}</title></head></html>`, {
    headers: { "content-type": "text/html" },
  });
  Object.defineProperty(response, "url", { value: url });
  return response;
}

describe(`#REGEX_LOOPBACK`, () => {
  it(`matches IPv6 loopback and local ranges`, () => {
    expect(CONSTANTS.REGEX_LOOPBACK.test(`::1`)).toBe(true);
    expect(CONSTANTS.REGEX_LOOPBACK.test(`::ffff:127.0.0.1`)).toBe(true);
    expect(CONSTANTS.REGEX_LOOPBACK.test(`fc00::1`)).toBe(true);
    expect(CONSTANTS.REGEX_LOOPBACK.test(`fd12:3456:789a::1`)).toBe(true);
    expect(CONSTANTS.REGEX_LOOPBACK.test(`fe80::abcd`)).toBe(true);
    expect(CONSTANTS.REGEX_LOOPBACK.test(`febf::abcd`)).toBe(true);
  });

  it(`does not match non-local IPv6 addresses`, () => {
    expect(CONSTANTS.REGEX_LOOPBACK.test(`2001:4860:4860::8888`)).toBe(false);
  });
});

describe(`#REGEX_VALID_URL`, () => {
  it(`accepts common URL shapes`, () => {
    for (const url of [
      `https://example.com`,
      `https://sub-domain.my--site.co.uk:8080/a?b#c`,
      `http://user:pass@example.com/p`,
      `http://a@b@example.com`,
      `http://user@example.com/a@b`,
      `https://www.xn--80ak6aa92e.xn--p1ai/`,
    ]) {
      expect(CONSTANTS.REGEX_VALID_URL.test(url)).toBe(true);
    }
  });

  it(`does not treat text after "/", "?" or "#" as userinfo`, () => {
    // The real host here is the private IP, not example.com
    expect(CONSTANTS.REGEX_VALID_URL.test(`http://127.0.0.1/@example.com`)).toBe(false);
    expect(CONSTANTS.REGEX_VALID_URL.test(`http://10.0.0.1#@example.com`)).toBe(false);
    expect(CONSTANTS.REGEX_VALID_URL.test(`http://192.168.0.1?@example.com`)).toBe(false);
  });

  it(`rejects pathological tokens in linear time (ReDoS)`, () => {
    const n = 65536;
    for (const token of [
      `http://` + `a`.repeat(n) + `!`,
      `http://` + `:`.repeat(n),
      `http://a` + `:a`.repeat(n / 2),
      `http://` + `a@`.repeat(n / 2) + `!`,
      `http://` + `a-`.repeat(n / 2) + `!`,
      `http://a.xn--` + `a-`.repeat(n / 2) + `!`,
    ]) {
      const start = performance.now();
      expect(CONSTANTS.REGEX_VALID_URL.test(token)).toBe(false);
      // Linear matching takes ~1ms here; the old regex took seconds
      expect(performance.now() - start).toBeLessThan(200);
    }
  });
});

describe(`#getLinkPreview()`, () => {
  it(`should extract link info from just URL`, async () => {
    const fetchSpy = mockYoutubeFetchOnCI();

    try {
      const linkInfo: any = await getLinkPreview(`https://www.youtube.com/watch?v=wuClZjOdT30`, {
        headers: { "Accept-Language": `en-US` },
      });

      expect(linkInfo.url).toEqual(`https://www.youtube.com/watch?v=wuClZjOdT30`);
      expect(linkInfo.siteName).toEqual(`YouTube`);
      expect(linkInfo.title).toEqual(`Geography Now! Germany`);
      expect(linkInfo.description).toBeTruthy();
      expect(linkInfo.mediaType).toEqual(`video.other`);
      expect(linkInfo.images.length).toEqual(1);
      expect(linkInfo.images[0]).toEqual(`https://i.ytimg.com/vi/wuClZjOdT30/maxresdefault.jpg`);
      expect(linkInfo.videos.length).toEqual(0);
      expect(linkInfo.favicons[0]).not.toBe(``);
      expect(linkInfo.contentType.toLowerCase()).toEqual(`text/html`);
      expect(linkInfo.charset?.toLowerCase()).toEqual(`utf-8`);
    } finally {
      fetchSpy?.mockRestore();
    }
  });

  it("returns charset of website", async () => {
    const linkInfo: any = await getLinkPreview(`https://www.pravda.com.ua`);

    expect(linkInfo.url).toEqual(`https://www.pravda.com.ua/`);
    expect(linkInfo.contentType.toLowerCase()).toEqual(`text/html`);
    expect(linkInfo.charset?.toLowerCase()).toEqual(`utf-8`);
  });

  it.skip("should extract author from news article", async () => {
    const linkInfo: any = await getLinkPreview(
      `https://www.usatoday.com/story/special/contributor-content/2025/10/15/why-chaos-engineering-is-more-important-than-ever-in-the-ai-era/86712877007/`,
    );

    expect(linkInfo.author).toEqual(`Matt Emma`);
  });

  it(`should extract link info from a URL with a newline`, async () => {
    const fetchSpy = mockYoutubeFetchOnCI();

    try {
      const linkInfo: any = await getLinkPreview(
        `
      https://www.youtube.com/watch?v=wuClZjOdT30
    `,
        { headers: { "Accept-Language": `en-US` } },
      );

      expect(linkInfo.url).toEqual(`https://www.youtube.com/watch?v=wuClZjOdT30`);
      expect(linkInfo.title).toEqual(`Geography Now! Germany`);
      expect(linkInfo.siteName).toBeTruthy();
      expect(linkInfo.description).toBeTruthy();
      expect(linkInfo.mediaType).toEqual(`video.other`);
      expect(linkInfo.images.length).toEqual(1);
      expect(linkInfo.images[0]).toEqual(`https://i.ytimg.com/vi/wuClZjOdT30/maxresdefault.jpg`);
      expect(linkInfo.videos.length).toEqual(0);
      expect(linkInfo.favicons[0]).not.toBe(``);
      expect(linkInfo.contentType.toLowerCase()).toEqual(`text/html`);
    } finally {
      fetchSpy?.mockRestore();
    }
  });

  it(`should extract link info from just text with a URL`, async () => {
    const fetchSpy = mockYoutubeFetchOnCI();

    try {
      const linkInfo: any = await getLinkPreview(
        `This is some text blah blah https://www.youtube.com/watch?v=wuClZjOdT30 and more text`,
        { headers: { "Accept-Language": `en-US` } },
      );

      expect(linkInfo.url).toEqual(`https://www.youtube.com/watch?v=wuClZjOdT30`);
      expect(linkInfo.title).toEqual(`Geography Now! Germany`);
      expect(linkInfo.siteName).toEqual(`YouTube`);
      expect(linkInfo.description).toBeTruthy();
      expect(linkInfo.mediaType).toEqual(`video.other`);
      expect(linkInfo.images.length).toEqual(1);
      expect(linkInfo.images[0]).toEqual(`https://i.ytimg.com/vi/wuClZjOdT30/maxresdefault.jpg`);
      expect(linkInfo.videos.length).toEqual(0);
      expect(linkInfo.favicons[0]).toBeTruthy();
      expect(linkInfo.contentType.toLowerCase()).toEqual(`text/html`);
    } finally {
      fetchSpy?.mockRestore();
    }
  });

  // it(`should make request with different languages`, async () => {
  //   let linkInfo: any = await getLinkPreview(`https://www.wikipedia.org/`, {
  //     headers: { "Accept-Language": `es` },
  //     followRedirects: `follow`,
  //   });
  //   expect(linkInfo.title).toContain(`Wikipedia, la enciclopedia libre`);

  //   linkInfo = await getLinkPreview(`https://www.wikipedia.org/`);
  //   expect(linkInfo.title).toContain(`Wikipedia`);
  // });

  it(`should handle audio urls`, async () => {
    const linkInfo = await getLinkPreview(
      `https://ondemand.npr.org/anon.npr-mp3/npr/atc/2007/12/20071231_atc_13.mp3`,
    );
    expect(linkInfo.url).toEqual(
      `https://ondemand.npr.org/anon.npr-mp3/npr/atc/2007/12/20071231_atc_13.mp3`,
    );
    expect(linkInfo.mediaType).toEqual(`audio`);
    expect(linkInfo.contentType?.toLowerCase()).toEqual(`audio/mpeg`);
    expect(linkInfo.favicons[0]).toBeTruthy();
  });

  it(`should handle video urls`, async () => {
    const linkInfo = await getLinkPreview(`https://www.w3schools.com/html/mov_bbb.mp4`);

    expect(linkInfo.url).toEqual(`https://www.w3schools.com/html/mov_bbb.mp4`);
    expect(linkInfo.mediaType).toEqual(`video`);
    expect(linkInfo.contentType?.toLowerCase()).toEqual(`video/mp4`);
    expect(linkInfo.favicons[0]).toBeTruthy();
  });

  it(`should handle image urls`, async () => {
    const linkInfo = await getLinkPreview(
      `https://media.npr.org/assets/img/2018/04/27/gettyimages-656523922nunes-4bb9a194ab2986834622983bb2f8fe57728a9e5f-s1100-c15.jpg`,
    );

    expect(linkInfo.url).toEqual(
      `https://media.npr.org/assets/img/2018/04/27/gettyimages-656523922nunes-4bb9a194ab2986834622983bb2f8fe57728a9e5f-s1100-c15.jpg`,
    );
    expect(linkInfo.mediaType).toEqual(`image`);
    expect(linkInfo.contentType?.toLowerCase()).toEqual(`image/jpeg`);
    expect(linkInfo.favicons[0]).toBeTruthy();
  });

  it(`should handle unknown content type urls`, async () => {
    const linkInfo = await getLinkPreview(`https://mjml.io/try-it-live`);

    expect(linkInfo.url).toEqual(`https://mjml.io/try-it-live`);
    expect(linkInfo.mediaType).toEqual(`website`);
  });

  // This site changed? it is not returning application any more but rather website
  // it.skip(`should handle application urls`, async () => {
  //   const linkInfo = await getLinkPreview(
  //     `https://assets.curtmfg.com/masterlibrary/56282/installsheet/CME_56282_INS.pdf`
  //   );

  //   expect(linkInfo.url).toEqual(
  //     `https://assets.curtmfg.com/masterlibrary/56282/installsheet/CME_56282_INS.pdf`
  //   );
  //   expect(linkInfo.mediaType).toEqual(`application`);
  //   expect(linkInfo.contentType?.toLowerCase()).toEqual(`application/pdf`);
  //   expect(linkInfo.favicons[0]).toBeTruthy();
  // });

  it(`no link in text should fail gracefully`, async () => {
    await expect(getLinkPreview(`no link`)).rejects.toThrow(
      `link-preview-js did not receive a valid a url or text`,
    );
  });

  it(`should handle malformed urls gracefully`, async () => {
    await expect(
      getLinkPreview(`this is a malformed link: ahttps://www.youtube.com/watch?v=wuClZjOdT30`),
    ).rejects.toThrow(`link-preview-js did not receive a valid a url or text`);
  });

  it(`should block .internal hostnames`, async () => {
    await expect(
      getLinkPreview(
        `http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token`,
      ),
    ).rejects.toThrow(`link-preview-js did not receive a valid a url or text`);
  });

  it(`should block internal and wildcard DNS hostnames written with a trailing dot`, async () => {
    for (const link of [
      `http://metadata.google.internal./computeMetadata/v1/`,
      `http://metadata.google.internal.:80/computeMetadata/v1/`,
      `http://printer.local./status`,
      `http://169.254.169.254.nip.io./latest/meta-data/`,
      `http://127.0.0.1.sslip.io./`,
    ]) {
      await expect(getLinkPreview(link)).rejects.toThrow(
        `link-preview-js did not receive a valid a url or text`,
      );
      await expect(getLinkPreview(link, { resolveDNSHost: false })).rejects.toThrow(
        `link-preview-js did not receive a valid a url or text`,
      );
    }
  });

  it(`should block .local hostnames`, async () => {
    await expect(getLinkPreview(`http://printer.local/status`)).rejects.toThrow(
      `link-preview-js did not receive a valid a url or text`,
    );
  });

  it(`should block nip.io wildcard hostnames`, async () => {
    await expect(
      getLinkPreview(`http://169.254.169.254.nip.io/latest/meta-data/iam/security-credentials/`),
    ).rejects.toThrow(`link-preview-js did not receive a valid a url or text`);
  });

  it(`should block sslip.io wildcard hostnames`, async () => {
    await expect(getLinkPreview(`http://127.0.0.1.sslip.io/`)).rejects.toThrow(
      `link-preview-js did not receive a valid a url or text`,
    );
  });

  it(`should handle empty strings gracefully`, async () => {
    await expect(getLinkPreview(``)).rejects.toThrow(
      `link-preview-js did not receive a valid url or text`,
    );
  });

  it.skip(`should handle a proxy url option`, async () => {
    // origin header is required by cors-anywhere
    const linkInfo: any = await getLinkPreview(`https://www.youtube.com/watch?v=wuClZjOdT30`, {
      proxyUrl: `https://cors-anywhere.herokuapp.com/`,
      headers: {
        Origin: `http://localhost:8000`,
        "Accept-Language": `en-US`,
      },
    });

    expect(linkInfo.url).toEqual(`https://www.youtube.com/watch?v=wuClZjOdT30`);
    expect(linkInfo.siteName).toEqual(`YouTube`);
    expect(linkInfo.title).toEqual(`Geography Now! Germany`);
    expect(linkInfo.description).toBeTruthy();
    expect(linkInfo.mediaType).toEqual(`video.other`);
    expect(linkInfo.images.length).toEqual(1);
    expect(linkInfo.images[0]).toEqual(`https://i.ytimg.com/vi/wuClZjOdT30/maxresdefault.jpg`);
    expect(linkInfo.videos.length).toEqual(0);
    expect(linkInfo.favicons[0]).not.toBe(``);
    expect(linkInfo.contentType.toLowerCase()).toEqual(`text/html`);
  });

  // A mock that never settles on its own, only when the AbortSignal index.ts ties to
  // its timeout fires - the same way a real fetch against a server that never
  // responds would behave, without depending on an actual slow-loading website.
  function mockHangingFetch() {
    return spyOn(globalThis, "fetch").mockImplementation(
      ((_url: any, init?: { signal?: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            const abortError = new Error("The operation was aborted.");
            abortError.name = "AbortError";
            reject(abortError);
          });
        })) as typeof fetch,
    );
  }

  it("should timeout (default 3s) with infinite loading link", async () => {
    const fetchSpy = mockHangingFetch();

    try {
      // resolveDNSHost: false keeps the request on the global fetch mocked above; the
      // built-in resolution would pin it to a dispatcher and send it through undici.
      await expect(
        getLinkPreview(`https://example.com/infinite-loading`, { resolveDNSHost: false }),
      ).rejects.toThrow("Request timeout");
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    } finally {
      fetchSpy.mockRestore();
    }
  }, 5000);

  it("should timeout (custom 1s) with infinite loading link", async () => {
    const fetchSpy = mockHangingFetch();

    try {
      await expect(
        getLinkPreview(`https://example.com/infinite-loading`, {
          timeout: 1000,
          resolveDNSHost: false,
        }),
      ).rejects.toThrow("Request timeout");
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    } finally {
      fetchSpy.mockRestore();
    }
  }, 3000);

  it(`should handle followRedirects option is error`, async () => {
    try {
      await getLinkPreview(`http://google.com/`, { followRedirects: `error` });
    } catch (e: any) {
      expect(e.message).toContain(`UnexpectedRedirect`);
    }
  });

  it(`should handle followRedirects option is manual but handleRedirects was not provided`, async () => {
    try {
      await getLinkPreview(`http://google.com/`, { followRedirects: `manual` });
    } catch (e: any) {
      expect(e.message).toEqual(
        `link-preview-js followRedirects is set to manual, but no handleRedirects function was provided`,
      );
    }
  });

  it(`should handle followRedirects option is manual with handleRedirects function`, async () => {
    const response = await getLinkPreview(`http://google.com/`, {
      followRedirects: `manual`,
      handleRedirects: (_baseURL: string, forwardedURL: string) => {
        if (forwardedURL !== `http://www.google.com/`) {
          return false;
        }
        return true;
      },
    });

    expect(response.contentType).toEqual(`text/html`);
    expect(response.url).toEqual(`http://www.google.com/`);
    expect(response.mediaType).toEqual(`website`);
  });

  it(`should fetch the resolved DNS address after validation`, async () => {
    const fetchResponse = new Response(
      `<html><head>
          <meta property="og:title" content="Resolved host">
          <meta property="og:description" content="Resolved address test">
        </head></html>`,
      {
        headers: {
          "content-type": "text/html",
        },
      },
    );
    Object.defineProperty(fetchResponse, "url", {
      value: "http://example.com/",
    });
    const fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(fetchResponse);

    try {
      const response = await getLinkPreview(`http://example.com/`, {
        resolveDNSHost: async () => "93.184.216.34",
      });

      expect((response as any).title).toEqual("Resolved host");
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(fetchSpy.mock.calls[0][0]).toEqual("http://93.184.216.34/");
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it(`should trust a resolveDNSHost result that is itself a URL with a hostname, not just a bare IP`, async () => {
    const fetchResponse = new Response(
      `<html><head>
          <meta property="og:title" content="Resolved host">
        </head></html>`,
      { headers: { "content-type": "text/html" } },
    );
    Object.defineProperty(fetchResponse, "url", {
      value: "http://replacement.example.com/",
    });
    const fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(fetchResponse);

    try {
      const response = await getLinkPreview(`http://example.com/`, {
        resolveDNSHost: async () => "http://replacement.example.com/",
      });

      expect((response as any).title).toEqual("Resolved host");
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(fetchSpy.mock.calls[0][0]).toEqual("http://replacement.example.com/");
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it(`should keep the original hostname for HTTPS requests to preserve SNI/TLS`, async () => {
    // Real network, real DNS, no mocking: this is the exact scenario from the bug
    // report (issue #182) - resolveDNSHost validating a real address for an HTTPS URL
    // used to rewrite the request to that bare IP and break the TLS handshake (SNI /
    // certificate validation is done against the hostname, not an IP).
    const { address } = await dns.lookup("example.com");

    const response: any = await getLinkPreview(`https://example.com/`, {
      resolveDNSHost: async () => address,
    });

    expect(response.title).toBeTruthy();
    expect(response.url).toEqual("https://example.com/");
  });

  it(`should pin the HTTPS connection to the resolveDNSHost-validated address and reject DNS rebinding`, async () => {
    // Bun replaces the "undici" package with its own native implementation, which
    // doesn't honor undici's `connect.lookup` override that createPinnedDispatcher
    // (index.ts) relies on to pin the connection - so this can only be verified
    // against the real undici package, run under plain `node`.
    const fixture = path.join(__dirname, "fixtures", "verify-undici-pinning.node.cjs");
    const result = spawnSync("node", [fixture], { encoding: "utf-8" });

    expect(result.stdout.trim()).toEqual("PASS");
    expect(result.status).toEqual(0);
  });

  it(`should block followed redirects to loopback/private addresses`, async () => {
    const blockedTargets = [
      "http://127.0.0.1/",
      "http://169.254.169.254/latest/meta-data/",
      "http://[::1]/",
      "http://localhost/",
      "http://service.internal/",
      "http://service.internal./",
      "http://198.18.0.1/",
      "http://192.0.0.192/latest/",
    ];

    for (const target of blockedTargets) {
      const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
        (async () =>
          new Response(null, {
            status: 302,
            headers: { location: target },
          })) as any,
      );

      try {
        await expect(
          getLinkPreview(`http://example.com/`, { followRedirects: `follow` }),
        ).rejects.toThrow("SSRF request detected");
        expect(fetchSpy).toHaveBeenCalledTimes(1);
        expect(fetchSpy.mock.calls[0][1]?.redirect).toEqual("manual");
      } finally {
        fetchSpy.mockRestore();
      }
    }
  });

  it(`should revalidate every followed redirect hop with resolveDNSHost`, async () => {
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
      (async () =>
        new Response(null, {
          status: 302,
          headers: { location: "http://attacker.example.net/" },
        })) as any,
    );
    const resolveDNSHost = async (url: string) =>
      url.includes("attacker") ? "10.0.0.5" : "93.184.216.34";

    try {
      await expect(
        getLinkPreview(`http://example.com/`, {
          followRedirects: `follow`,
          resolveDNSHost,
        }),
      ).rejects.toThrow("SSRF request detected");
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(fetchSpy.mock.calls[0][0]).toEqual("http://93.184.216.34/");
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it(`should follow safe redirects hop by hop, pinning each to its resolved address`, async () => {
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (url: string) => {
      if (url === "http://93.184.216.34/") {
        return new Response(null, {
          status: 301,
          headers: { location: "/next" },
        });
      }

      const finalResponse = new Response(
        `<html><head><meta property="og:title" content="Redirected"></head></html>`,
        { headers: { "content-type": "text/html" } },
      );
      Object.defineProperty(finalResponse, "url", { value: url });
      return finalResponse;
    }) as any);
    const resolvedUrls: string[] = [];

    try {
      const response: any = await getLinkPreview(`http://example.com/`, {
        followRedirects: `follow`,
        resolveDNSHost: async (url) => {
          resolvedUrls.push(url);
          return "93.184.216.34";
        },
      });

      expect(response.title).toEqual("Redirected");
      expect(resolvedUrls).toEqual(["http://example.com/", "http://example.com/next"]);
      expect(fetchSpy.mock.calls.map((call) => call[0])).toEqual([
        "http://93.184.216.34/",
        "http://93.184.216.34/next",
      ]);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it(`should strip credential headers when a redirect leaves the origin`, async () => {
    const chains: Record<string, Record<string, string>> = {
      "cross-host": {
        "https://example.com/": "https://attacker.example.net/",
      },
      "https-to-http": {
        "https://example.com/": "http://example.com/",
      },
      "cross-port": {
        "https://example.com/": "https://example.com:8443/",
      },
      "back-to-origin": {
        "https://example.com/": "https://attacker.example.net/",
        "https://attacker.example.net/": "https://example.com/final",
      },
    };

    for (const [name, redirects] of Object.entries(chains)) {
      for (const followRedirects of [`follow`, `manual`] as const) {
        const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (url: string) => {
          if (redirects[url]) {
            return new Response(null, { status: 302, headers: { location: redirects[url] } });
          }

          return htmlResponse(url, "Final");
        }) as any);

        try {
          const response: any = await getLinkPreview(`https://example.com/`, {
            followRedirects,
            handleRedirects: () => true,
            resolveDNSHost: async (url) => url,
            headers: {
              Authorization: "Bearer test",
              cookie: "sid=test",
              "Proxy-Authorization": "Basic test",
              Host: "example.com",
              "user-agent": "test-agent",
            },
          });

          expect(response.title).toEqual("Final");

          const sentHeaders = fetchSpy.mock.calls.map(
            (call) => (call[1]?.headers ?? {}) as Record<string, string>,
          );

          expect(sentHeaders.length).toBeGreaterThan(1);
          expect(sentHeaders[0]).toEqual({
            Authorization: "Bearer test",
            cookie: "sid=test",
            "Proxy-Authorization": "Basic test",
            Host: "example.com",
            "user-agent": "test-agent",
          });

          for (const hopHeaders of sentHeaders.slice(1)) {
            expect({ name, followRedirects, hopHeaders }).toEqual({
              name,
              followRedirects,
              hopHeaders: { "user-agent": "test-agent" },
            });
          }
        } finally {
          fetchSpy.mockRestore();
        }
      }
    }
  });

  it(`should keep request headers on same-origin redirects`, async () => {
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (url: string) => {
      if (url === "https://example.com/") {
        return new Response(null, { status: 301, headers: { location: "/next" } });
      }

      return htmlResponse(url, "Final");
    }) as any);
    const headers = { authorization: "Bearer test", cookie: "sid=test" };

    try {
      await getLinkPreview(`https://example.com/`, {
        followRedirects: `follow`,
        resolveDNSHost: async (url) => url,
        headers,
      });

      expect(fetchSpy.mock.calls.map((call) => call[1]?.headers)).toEqual([headers, headers]);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it(`should ask handleRedirects about every hop of a manual redirect chain`, async () => {
    const redirects: Record<string, string> = {
      "http://example.com/": "http://www.example.com/",
      "http://www.example.com/": "https://www.example.com/",
    };
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (url: string) => {
      if (redirects[url]) {
        return new Response(null, { status: 302, headers: { location: redirects[url] } });
      }

      const finalResponse = new Response(
        `<html><head><meta property="og:title" content="Final"></head></html>`,
        { headers: { "content-type": "text/html" } },
      );
      Object.defineProperty(finalResponse, "url", { value: url });
      return finalResponse;
    }) as any);
    const approvedHops: string[][] = [];

    try {
      const response: any = await getLinkPreview(`http://example.com/`, {
        followRedirects: `manual`,
        handleRedirects: (baseURL, forwardedURL) => {
          approvedHops.push([baseURL, forwardedURL]);
          return true;
        },
      });

      expect(response.title).toEqual("Final");
      expect(approvedHops).toEqual([
        ["http://example.com/", "http://www.example.com/"],
        ["http://www.example.com/", "https://www.example.com/"],
      ]);

      await expect(
        getLinkPreview(`http://example.com/`, {
          followRedirects: `manual`,
          handleRedirects: (baseURL) => baseURL === "http://example.com/",
        }),
      ).rejects.toThrow("could not handle redirect");
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it(`should stop following redirect loops`, async () => {
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
      (async () =>
        new Response(null, {
          status: 302,
          headers: { location: "http://example.com/" },
        })) as any,
    );

    try {
      await expect(
        getLinkPreview(`http://example.com/`, { followRedirects: `follow` }),
      ).rejects.toThrow("maximum number of redirects");
      expect(fetchSpy).toHaveBeenCalledTimes(21);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it(`should block resolved local addresses in normalized IPv6 forms`, async () => {
    const fetchSpy = spyOn(globalThis, "fetch").mockRejectedValue(
      new Error("fetch should not be called"),
    );
    const blockedAddresses = [
      "0.0.0.0",
      "0:0:0:0:0:0:0:1",
      "::a9fe:a9fe",
      "::ffff:a9fe:a9fe",
      "64:ff9b::a9fe:a9fe",
      "64:ff9b:1::a9fe:a9fe",
      "2001:db8::1",
      "100::1",
      "fec0::1",
      "ff02::1",
      "198.18.0.1",
      "192.0.0.170",
      "[::1]",
      "fe80::1%lo0",
      "http://127.0.0.1/",
      "http://[::1]/",
    ];

    try {
      for (const address of blockedAddresses) {
        await expect(
          getLinkPreview(`http://example.com/`, {
            resolveDNSHost: async () => address,
          }),
        ).rejects.toThrow("SSRF request detected");
      }

      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it(`should reject initial links that normalize to a blocked host`, async () => {
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
      (async () => new Response(`<html></html>`)) as any,
    );
    const blockedLinks = [
      // Fullwidth digits normalize to private IPv4 addresses
      "http://127.0.0.１１:8099/",
      "http://127.0.0.０１/",
      "http://10.0.0.１１/",
      "http://192.168.0.１１/",
      "http://169.254.169.２５４/",
      // Fullwidth letters normalize to blocked hostnames
      "http://foo.ｉｎｔｅｒｎａｌ/",
      "http://foo.ｌｏｃａｌ/",
      "http://127.0.0.1.ｎｉｐ.ｉｏ/",
      // Blocked for redirect targets, but not matched by REGEX_VALID_URL
      "http://100.100.100.200/",
      "http://192.0.2.10/",
      "http://198.18.0.1/",
      "http://198.19.255.254/",
      "http://192.0.0.170/",
      "http://192.0.0.192/latest/",
    ];

    try {
      for (const link of blockedLinks) {
        await expect(getLinkPreview(link)).rejects.toThrow("SSRF request detected");
      }

      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it(`should keep accepting international domains as links and redirect targets`, async () => {
    const htmlResponse = (url: string) => {
      const response = new Response(`<html><head><title>IDN</title></head></html>`, {
        headers: { "content-type": "text/html" },
      });
      Object.defineProperty(response, "url", { value: url });
      return response;
    };
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (url: string) => {
      if (url === "https://redirect.example.com/") {
        return new Response(null, {
          status: 302,
          headers: { location: "https://xn--fsqu00a.xn--fiqs8s/" },
        });
      }

      return htmlResponse(url);
    }) as any);
    const dnsSpy = mockDNS({
      "xn--e1afmkfd.xn--p1ai": "89.253.237.94",
      "redirect.example.com": "93.184.216.34",
      "xn--fsqu00a.xn--fiqs8s": "93.184.216.35",
    });

    try {
      const direct: any = await getLinkPreview(`https://пример.рф/`);
      expect(direct.title).toEqual("IDN");

      const redirected: any = await getLinkPreview(`https://redirect.example.com/`, {
        followRedirects: `follow`,
      });
      expect(redirected.title).toEqual("IDN");
      expect(fetchSpy.mock.calls[2][0]).toEqual("https://xn--fsqu00a.xn--fiqs8s/");
    } finally {
      fetchSpy.mockRestore();
      dnsSpy.mockRestore();
    }
  });

  it("should handle override response body using onResponse option", async () => {
    let firstParagraphText;

    const res: any = await getLinkPreview(`https://www.example.com/`, {
      onResponse: (result, doc) => {
        firstParagraphText = doc("p")
          .first()
          .text()
          .split("\n")
          .map((x: any) => x.trim())
          .join(" ");
        result.siteName = `SiteName has been overridden`;
        result.description = firstParagraphText;

        return result;
      },
    });

    expect(res.siteName).toEqual("SiteName has been overridden");
    expect(res.description).toEqual(firstParagraphText);
  });

  // it("should handle video tags without type or secure_url tags", async () => {
  //   const res: any = await getLinkPreview(
  //     `https://newpathtitle.com/falling-markets-how-to-stop-buyer-from-getting-out/`,
  //     { followRedirects: `follow` },
  //   );

  //   expect(res.siteName).toEqual(`New Path Title`);
  //   expect(res.title).toEqual(
  //     `Falling Markets: How To Stop A Buyer From Getting Out | New Path Title`,
  //   );
  //   expect(res.description).toBeTruthy();
  //   expect(res.mediaType).toEqual(`article`);
  //   expect(res.images.length).toBeGreaterThan(0);
  //   expect(res.videos.length).toBeGreaterThan(0);
  //   expect(res.videos[0].url).toEqual(
  //     `https://www.youtube.com/embed/nqNXjxpAPkU`,
  //   );
  //   expect(res.favicons.length).toBeGreaterThan(0);
  //   expect(res.contentType.toLowerCase()).toEqual(`text/html`);
  // });
});

describe(`#getLinkPreview() default DNS resolution`, () => {
  it(`should not fetch a local server through a hostname that resolves to loopback`, async () => {
    // The reported attack: lvh.me (and friends) publicly resolve to 127.0.0.1, so the
    // URL passes every string check but the request would land on the server itself.
    let requests = 0;
    const server = http.createServer((_req, res) => {
      requests++;
      res.setHeader("content-type", "text/html");
      res.end(`<html><head><title>INTERNAL SECRET</title></head></html>`);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    const dnsSpy = mockDNS({ "lvh.me": "127.0.0.1" });

    try {
      await expect(getLinkPreview(`http://lvh.me:${port}/`)).rejects.toThrow(
        "SSRF request detected",
      );
      expect(requests).toEqual(0);
    } finally {
      dnsSpy.mockRestore();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it(`should block hostnames resolving to any loopback/private/link-local address`, async () => {
    const fetchSpy = spyOn(globalThis, "fetch").mockRejectedValue(
      new Error("fetch should not be called"),
    );
    const blockedAddresses = [
      "127.0.0.1",
      "10.0.0.5",
      "172.16.0.1",
      "192.168.1.1",
      "169.254.169.254",
      "100.64.0.1",
      "0.0.0.0",
      "::1",
      "::ffff:127.0.0.1",
      "::ffff:a9fe:a9fe",
      "64:ff9b::a9fe:a9fe",
      "fe80::1",
      "fd00::1",
      "198.18.0.1",
      "192.0.0.170",
      "192.0.0.192",
      "2001:db8::1",
      "100::1",
      "64:ff9b:1::a9fe:a9fe",
      "fec0::1",
      "ff02::1",
      "2001::1",
    ];

    try {
      for (const address of blockedAddresses) {
        const dnsSpy = mockDNS({ "attacker.example.net": address });

        try {
          await expect(getLinkPreview(`http://attacker.example.net/`)).rejects.toThrow(
            "SSRF request detected",
          );
        } finally {
          dnsSpy.mockRestore();
        }
      }

      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it(`should allow public addresses, including ones embedded in NAT64 and 6to4`, async () => {
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (url: string) =>
      htmlResponse(url, "Public")) as any);
    const publicAddresses = [
      "93.184.216.34",
      "2606:2800:220:1:248:1893:25c8:1946",
      "64:ff9b::5db8:d822",
      "64:ff9b:1::5db8:d822",
      "2002:5db8:d822::1",
    ];

    try {
      for (const address of publicAddresses) {
        const response: any = await getLinkPreview(`http://example.com/`, {
          resolveDNSHost: async () => address,
        });

        expect(response.title).toEqual("Public");
      }
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it(`should block a hostname if any of its addresses is blocked, not just the first`, async () => {
    const fetchSpy = spyOn(globalThis, "fetch").mockRejectedValue(
      new Error("fetch should not be called"),
    );
    const dnsSpy = mockDNS({ "attacker.example.net": ["93.184.216.34", "169.254.169.254"] });

    try {
      await expect(getLinkPreview(`https://attacker.example.net/`)).rejects.toThrow(
        "SSRF request detected",
      );
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
      dnsSpy.mockRestore();
    }
  });

  it(`should fetch public hostnames with the original URL, keeping the Host header`, async () => {
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (url: string) =>
      htmlResponse(url, "Public")) as any);
    const dnsSpy = mockDNS({ "example.com": ["93.184.216.34", "2606:2800:220:1::1"] });

    try {
      for (const url of [`http://example.com/page`, `https://example.com/page`]) {
        const response: any = await getLinkPreview(url);
        expect(response.title).toEqual("Public");
      }

      expect(fetchSpy.mock.calls.map((call) => call[0])).toEqual([
        "http://example.com/page",
        "https://example.com/page",
      ]);
      expect(dnsSpy.mock.calls.map((call) => call[0])).toEqual(["example.com", "example.com"]);
      expect((dnsSpy.mock.calls[0] as unknown[])[1]).toEqual({ all: true });
    } finally {
      fetchSpy.mockRestore();
      dnsSpy.mockRestore();
    }
  });

  it(`should not do a DNS lookup for literal public IP addresses`, async () => {
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (url: string) =>
      htmlResponse(url, "Literal")) as any);
    const dnsSpy = mockDNS({});

    try {
      const response: any = await getLinkPreview(`http://93.184.216.34/`);

      expect(response.title).toEqual("Literal");
      expect(dnsSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
      dnsSpy.mockRestore();
    }
  });

  it(`should resolve and validate every redirect hop`, async () => {
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
      (async () =>
        new Response(null, {
          status: 302,
          headers: { location: "http://metadata.attacker.example.net/latest/meta-data/" },
        })) as any,
    );
    const dnsSpy = mockDNS({
      "example.com": "93.184.216.34",
      "metadata.attacker.example.net": "169.254.169.254",
    });

    try {
      await expect(
        getLinkPreview(`http://example.com/`, { followRedirects: `follow` }),
      ).rejects.toThrow("SSRF request detected");
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(dnsSpy.mock.calls.map((call) => call[0])).toEqual([
        "example.com",
        "metadata.attacker.example.net",
      ]);
    } finally {
      fetchSpy.mockRestore();
      dnsSpy.mockRestore();
    }
  });

  it(`should propagate DNS resolution failures without fetching`, async () => {
    const fetchSpy = spyOn(globalThis, "fetch").mockRejectedValue(
      new Error("fetch should not be called"),
    );
    const dnsSpy = mockDNS({});

    try {
      await expect(getLinkPreview(`http://does-not-exist.example.net/`)).rejects.toThrow(
        "ENOTFOUND",
      );
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
      dnsSpy.mockRestore();
    }
  });

  it(`should use a custom resolveDNSHost instead of the built-in resolver`, async () => {
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (url: string) =>
      htmlResponse(url, "Custom")) as any);
    const dnsSpy = mockDNS({});

    try {
      const response: any = await getLinkPreview(`http://example.com/`, {
        resolveDNSHost: async () => "93.184.216.34",
      });

      expect(response.title).toEqual("Custom");
      expect(dnsSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
      dnsSpy.mockRestore();
    }
  });

  it(`should skip DNS resolution entirely with resolveDNSHost: false`, async () => {
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (url: string) =>
      htmlResponse(url, "Unresolved")) as any);
    const dnsSpy = mockDNS({ "intranet.example.com": "10.0.0.5" });

    try {
      const response: any = await getLinkPreview(`http://intranet.example.com/`, {
        resolveDNSHost: false,
      });

      expect(response.title).toEqual("Unresolved");
      expect(dnsSpy).not.toHaveBeenCalled();
      expect(fetchSpy.mock.calls[0][0]).toEqual("http://intranet.example.com/");

      // Literal blocked addresses are still rejected by the URL checks.
      await expect(
        getLinkPreview(`http://100.100.100.200/`, { resolveDNSHost: false }),
      ).rejects.toThrow("SSRF request detected");
    } finally {
      fetchSpy.mockRestore();
      dnsSpy.mockRestore();
    }
  });

  it(`should pin the connection to the validated addresses under Node, defeating DNS rebinding`, async () => {
    // Bun ignores undici's `connect.lookup` override (see the resolveDNSHost pinning
    // test above), so this builds the real library and runs it under plain `node`.
    // Built inside the repo so the bundle's external "undici" import resolves.
    const cacheDir = path.join(__dirname, "..", "node_modules", ".cache");
    fs.mkdirSync(cacheDir, { recursive: true });
    const outDir = fs.mkdtempSync(path.join(cacheDir, "link-preview-js-"));
    const bundle = path.join(outDir, "node.cjs");

    try {
      const build = spawnSync(
        process.execPath,
        [
          "build",
          path.join(__dirname, "..", "node.ts"),
          "--target=node",
          "--format=cjs",
          "--packages=external",
          `--outfile=${bundle}`,
        ],
        { encoding: "utf-8" },
      );
      expect(build.status).toEqual(0);

      const fixture = path.join(__dirname, "fixtures", "verify-default-dns-pinning.node.cjs");
      const result = spawnSync("node", [fixture, bundle], {
        encoding: "utf-8",
        cwd: path.join(__dirname, ".."),
      });

      expect(result.stderr.trim()).toEqual("");
      expect(result.stdout.trim()).toEqual("PASS");
      expect(result.status).toEqual(0);
    } finally {
      fs.rmSync(outDir, { recursive: true, force: true });
    }
  }, 15000);
});

describe(`#getPreviewFromContent`, () => {
  it(`Basic parsing`, async () => {
    const linkInfo: any = await getPreviewFromContent(prefetchedResponse);

    expect(linkInfo.url).toEqual(`https://www.youtube.com/watch?v=wuClZjOdT30`);
    expect(linkInfo.siteName).toEqual(`YouTube`);
    expect(linkInfo.title).toEqual(`Geography Now! Germany`);
    expect(linkInfo.description).toBeTruthy();
    expect(linkInfo.mediaType).toEqual(`video.other`);
    expect(linkInfo.images.length).toEqual(1);
    expect(linkInfo.images[0]).toEqual(`https://i.ytimg.com/vi/wuClZjOdT30/maxresdefault.jpg`);
    expect(linkInfo.videos.length).toEqual(0);
    expect(linkInfo.favicons[0]).not.toBe(``);
    expect(linkInfo.contentType.toLowerCase()).toEqual(`text/html`);
  });
});
