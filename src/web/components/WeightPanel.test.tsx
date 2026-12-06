// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_CONFIG } from "../../domain/scoringConfig";
import { WeightPanel } from "./WeightPanel";

afterEach(cleanup);

const renderPanel = (over: Partial<Parameters<typeof WeightPanel>[0]> = {}) => {
  const nothing = () => {};
  return render(
    <WeightPanel
      config={DEFAULT_CONFIG}
      onSetWeight={nothing}
      onSetFeatureWeight={nothing}
      onSetFeaturePreference={nothing}
      onUpdate={nothing}
      onSetWalkZero={nothing}
      onZeroAllWeights={nothing}
      onReset={nothing}
      onExportCsv={nothing}
      onExportMarkdown={nothing}
      diagnoses={[]}
      onFitAnchor={nothing}
      onFitAll={nothing}
      presets={[]}
      onApplyPreset={nothing}
      onSavePreset={nothing}
      onDeletePreset={nothing}
      {...over}
    />,
  );
};

describe("WeightPanel copy buttons", () => {
  it("confirms a copy that worked", async () => {
    const onExportCsv = vi.fn().mockResolvedValue(undefined);
    renderPanel({ onExportCsv });
    fireEvent.click(screen.getByRole("button", { name: "Copy CSV" }));
    expect(await screen.findByRole("button", { name: "Copied ✓" })).toBeTruthy();
    expect(onExportCsv).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("says so when the browser has no clipboard, as on a plain-HTTP address", async () => {
    // What `navigator.clipboard.writeText` does there: clipboard is undefined.
    const onExportMarkdown = () => (undefined as unknown as Clipboard).writeText("x");
    renderPanel({ onExportMarkdown });
    fireEvent.click(screen.getByRole("button", { name: "Copy Markdown" }));
    expect((await screen.findByRole("alert")).textContent).toMatch(/Copying is not available here/);
  });

  it("says so when the browser refuses the copy", async () => {
    renderPanel({ onExportCsv: () => Promise.reject(new DOMException("denied", "NotAllowedError")) });
    fireEvent.click(screen.getByRole("button", { name: "Copy CSV" }));
    expect((await screen.findByRole("alert")).textContent).toMatch(/Copying is not available here/);
  });
});
