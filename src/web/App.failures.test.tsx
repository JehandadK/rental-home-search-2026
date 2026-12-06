// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "./App";
import { createStaticWebDataClient } from "./data/staticClient";
import { WebDataBoundary } from "./data/WebDataBoundary";
import { createMemoryUserStateStore } from "./userState/store";
import { UserStateProvider } from "./userState/UserStateContext";
import { FIXTURE_LISTINGS, FIXTURE_REFERENCE } from "./testing/referenceFixture.contract";

// The work the dashboard does after its first paint, made to fail.
vi.mock("../domain/possibleDuplicates", async (original) => ({
  ...(await original<typeof import("../domain/possibleDuplicates")>()),
  findPossibleDuplicates: () => { throw new Error("duplicates blew up"); },
}));
vi.mock("../domain/marketRent", async (original) => ({
  ...(await original<typeof import("../domain/marketRent")>()),
  estimateMarketRents: () => { throw new Error("market blew up"); },
}));

window.HTMLCanvasElement.prototype.getContext = (() => null) as never;
window.HTMLElement.prototype.scrollIntoView = () => {};
window.HTMLElement.prototype.scrollTo = () => {};

afterEach(cleanup);

describe("work done after the first paint", () => {
  it("says so when it fails, and leaves the dashboard up", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    render(
      <UserStateProvider store={createMemoryUserStateStore()}>
        <WebDataBoundary client={createStaticWebDataClient({ listings: FIXTURE_LISTINGS, reference: FIXTURE_REFERENCE })}>
          {(data) => <App data={data} />}
        </WebDataBoundary>
      </UserStateProvider>,
    );
    const alerts = await screen.findAllByRole("alert");
    expect(alerts.map((alert) => alert.textContent)).toEqual([
      expect.stringMatching(/Finding possible duplicates failed.*duplicates blew up/),
      expect.stringMatching(/Estimating market rents failed.*market blew up/),
    ]);
    // The homes are still there, and the duplicates count reads 0 rather than staying blank.
    expect(screen.getByText(/2 \/ 2 listings/)).toBeTruthy();
    expect(screen.getByRole("button", { name: /Possible duplicates · 0/ })).toBeTruthy();
    expect(logged).toHaveBeenCalled();
    logged.mockRestore();
  });
});
