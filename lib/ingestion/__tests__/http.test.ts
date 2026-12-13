import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchWithDeadline, USER_AGENT } from "@/lib/ingestion/http";

describe("fetchWithDeadline", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("identifies PaperPuffin, since Zenodo refuses anonymous clients", async () => {
    const fetchMock = vi.fn(async () => new Response("{}"));
    vi.stubGlobal("fetch", fetchMock);
    await fetchWithDeadline("https://zenodo.org/api/records?q=x", Date.now() + 30_000);
    const init = (fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1];
    expect((init.headers as Record<string, string>)["User-Agent"]).toBe(USER_AGENT);
  });
});
