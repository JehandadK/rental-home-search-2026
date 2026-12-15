// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_CONFIG, type ScoringConfig } from "../../domain/scoringConfig";
import type { ParameterDiagnosis } from "../../domain/diagnostics";
import { BUILT_IN_PRESETS, type WeightPreset } from "../../domain/weightPresets";
import { WeightPanel } from "./WeightPanel";

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const makeHandlers = () => ({
  onSetWeight: vi.fn(),
  onSetFeatureWeight: vi.fn(),
  onSetFeaturePreference: vi.fn(),
  onUpdate: vi.fn(),
  onSetWalkZero: vi.fn(),
  onZeroAllWeights: vi.fn(),
  onReset: vi.fn(),
  onExportCsv: vi.fn(),
  onExportMarkdown: vi.fn(),
  onFitAnchor: vi.fn(),
  onFitAll: vi.fn(),
});

type Extra = Partial<React.ComponentProps<typeof WeightPanel>>;

function setup(config: Partial<ScoringConfig> = {}, extra: Extra = {}) {
  const handlers = makeHandlers();
  const view = (next: Partial<ScoringConfig>, more: Extra = {}) => (
    <WeightPanel config={{ ...DEFAULT_CONFIG, ...next }} diagnoses={[]} {...handlers} {...extra} {...more} />
  );
  const { rerender } = render(view(config));
  return { ...handlers, rerender: (next: Partial<ScoringConfig>, more: Extra = {}) => rerender(view(next, more)) };
}

/** The weight box of one criterion, found by the label beside it. */
const weightBox = (label: string) =>
  within(screen.getByText(label, { selector: "span" }).closest("summary")!).getByRole("spinbutton") as HTMLInputElement;

/** An anchor box: its label is a plain span around the input, not a <label>. */
const anchorBox = (label: string, scope: HTMLElement = document.body) =>
  within(within(scope).getByText(label, { selector: "span" })).getByRole("spinbutton") as HTMLInputElement;

const labelledNumber = (label: string | RegExp) => screen.getByLabelText(label) as HTMLInputElement;

describe("WeightPanel weights", () => {
  it("reports a weight as a number, and an emptied box as 0", () => {
    const { onSetWeight } = setup();
    fireEvent.change(weightBox("Rent"), { target: { value: "12" } });
    expect(onSetWeight).toHaveBeenCalledWith("rent", 12);
    fireEvent.change(weightBox("Rent"), { target: { value: "" } });
    expect(onSetWeight).toHaveBeenLastCalledWith("rent", 0);
  });

  it("sets a feature's weight and its preference", () => {
    const { onSetFeatureWeight, onSetFeaturePreference } = setup();
    const preference = screen.getByLabelText("Separate bath/toilet preference");
    fireEvent.change(preference, { target: { value: "avoid" } });
    expect(onSetFeaturePreference).toHaveBeenCalledWith("bathToiletSeparate", "avoid");

    const weight = within(screen.getByText("Separate bath/toilet", { selector: "span" }).closest("div")!)
      .getByRole("spinbutton");
    fireEvent.change(weight, { target: { value: "5" } });
    expect(onSetFeatureWeight).toHaveBeenCalledWith("bathToiletSeparate", 5);
  });
});

describe("WeightPanel travel mode and speed", () => {
  it("switches between walking and cycling", () => {
    const { onUpdate } = setup();
    fireEvent.click(screen.getByRole("button", { name: /Bicycle/ }));
    expect(onUpdate).toHaveBeenCalledWith({ travelMode: "bicycle" });
    fireEvent.click(screen.getByRole("button", { name: /Walk/ }));
    expect(onUpdate).toHaveBeenCalledWith({ travelMode: "walk" });
  });

  it("offers the speed of the chosen mode only, and keeps it at a sensible minimum", () => {
    const { onUpdate, rerender } = setup({ travelMode: "walk" });
    expect(screen.queryByLabelText(/Cycling speed/)).toBeNull();
    fireEvent.change(labelledNumber(/Walk speed/), { target: { value: "5" } });
    expect(onUpdate).toHaveBeenLastCalledWith({ walkSpeedMPerMin: 20 });

    rerender({ travelMode: "bicycle" });
    expect(screen.queryByLabelText(/Walk speed/)).toBeNull();
    fireEvent.change(labelledNumber(/Cycling speed/), { target: { value: "10" } });
    expect(onUpdate).toHaveBeenLastCalledWith({ bicycleSpeedMPerMin: 60 });
  });
});

describe("WeightPanel parking", () => {
  it("reveals the unstated-parking price only once parking is added to rent", () => {
    const { onUpdate, rerender } = setup({ includeParking: false });
    expect(screen.queryByLabelText("Parking if unstated (¥/mo)")).toBeNull();

    fireEvent.click(screen.getByLabelText("Add parking to rent"));
    expect(onUpdate).toHaveBeenCalledWith({ includeParking: true });

    rerender({ includeParking: true });
    expect(labelledNumber("Parking if unstated (¥/mo)").value).toBe(String(DEFAULT_CONFIG.parkingIfUnstatedYen));
  });

  it("keeps a positive entry and clamps a negative one to 0", () => {
    const { onUpdate } = setup({ includeParking: true });
    const box = labelledNumber("Parking if unstated (¥/mo)");
    fireEvent.change(box, { target: { value: "12000" } });
    expect(onUpdate).toHaveBeenLastCalledWith({ parkingIfUnstatedYen: 12000 });
    fireEvent.change(box, { target: { value: "-500" } });
    expect(onUpdate).toHaveBeenLastCalledWith({ parkingIfUnstatedYen: 0 });
  });
});

describe("WeightPanel anchors", () => {
  it("changes the rent anchors", () => {
    const { onUpdate } = setup();
    fireEvent.change(anchorBox("100 ≤ ¥"), { target: { value: "70000" } });
    expect(onUpdate).toHaveBeenCalledWith({ rentFullScoreBelow: 70000 });
    fireEvent.change(anchorBox("0 ≥ ¥"), { target: { value: "180000" } });
    expect(onUpdate).toHaveBeenCalledWith({ rentZeroScoreAbove: 180000 });
  });

  it("changes a walking-time anchor for its own parameter", () => {
    const { onSetWalkZero } = setup();
    const station = screen.getByText("Station", { selector: "span" }).closest("details")!;
    fireEvent.change(anchorBox("0 at min", station), { target: { value: "25" } });
    expect(onSetWalkZero).toHaveBeenCalledWith("station", 25);
  });

  it("keeps the deposit-loss share between 0 and 100 percent", () => {
    const { onUpdate } = setup();
    const box = anchorBox("敷金 lost %");
    fireEvent.change(box, { target: { value: "150" } });
    expect(onUpdate).toHaveBeenLastCalledWith({ moveIn: { ...DEFAULT_CONFIG.moveIn, depositLossRate: 1 } });
    fireEvent.change(box, { target: { value: "-20" } });
    expect(onUpdate).toHaveBeenLastCalledWith({ moveIn: { ...DEFAULT_CONFIG.moveIn, depositLossRate: 0 } });
  });
});

describe("WeightPanel diagnoses", () => {
  const diagnosis: ParameterDiagnosis = {
    key: "rent",
    kind: "allZero",
    zeroShare: 1,
    fullShare: 0,
    sampleCount: 10,
    suggestedAnchor: 150000,
    message: "Every home scores 0 on rent",
  };

  it("counts the criteria that decide nothing and fits them all", () => {
    const { onFitAll } = setup({}, { diagnoses: [diagnosis] });
    expect(screen.getByText(/1 criteria decide nothing/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Fit anchors to data" }));
    expect(onFitAll).toHaveBeenCalledTimes(1);
  });

  it("fits one parameter to the suggested anchor", () => {
    const { onFitAnchor } = setup({}, { diagnoses: [diagnosis] });
    fireEvent.click(screen.getByRole("button", { name: /Fit to data \(150000/ }));
    expect(onFitAnchor).toHaveBeenCalledWith("rent", 150000);
  });

  it("explains a problem even when there is no anchor to suggest", () => {
    setup({}, { diagnoses: [{ ...diagnosis, kind: "noData", suggestedAnchor: null, message: "No homes give a rent" }] });
    expect(screen.getByText("No homes give a rent")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Fit anchors to data" })).toBeNull();
  });
});

describe("WeightPanel presets", () => {
  const saved: WeightPreset = { ...BUILT_IN_PRESETS[0], id: "mine", label: "My mix", custom: true };

  it("offers deletion for saved presets only", () => {
    const onDeletePreset = vi.fn();
    setup({}, { presets: [...BUILT_IN_PRESETS, saved], onApplyPreset: vi.fn(), onDeletePreset });
    expect(screen.queryByRole("button", { name: "Delete preset Balanced" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Delete preset My mix" }));
    expect(onDeletePreset).toHaveBeenCalledWith("mine");
  });

  it("saves the current weights under a name, and closes the form", () => {
    const onSavePreset = vi.fn();
    setup({}, { presets: BUILT_IN_PRESETS, onApplyPreset: vi.fn(), onSavePreset });
    fireEvent.click(screen.getByRole("button", { name: "Save current as…" }));
    const save = screen.getByRole("button", { name: "Save" }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);

    fireEvent.change(screen.getByLabelText("Preset name"), { target: { value: "  Commuter " } });
    expect(save.disabled).toBe(false);
    fireEvent.click(save);
    expect(onSavePreset).toHaveBeenCalledTimes(1);
    expect(onSavePreset.mock.calls[0][0].trim()).toBe("Commuter");
    expect(screen.queryByLabelText("Preset name")).toBeNull();
    expect(screen.getByRole("button", { name: "Save current as…" })).toBeTruthy();
  });

  it("does not save a blank name", () => {
    const onSavePreset = vi.fn();
    setup({}, { presets: BUILT_IN_PRESETS, onApplyPreset: vi.fn(), onSavePreset });
    fireEvent.click(screen.getByRole("button", { name: "Save current as…" }));
    fireEvent.change(screen.getByLabelText("Preset name"), { target: { value: "   " } });
    fireEvent.submit(screen.getByLabelText("Preset name").closest("form")!);
    expect(onSavePreset).not.toHaveBeenCalled();
    expect(screen.getByLabelText("Preset name")).toBeTruthy();
  });

  it("cancels naming with the button or Escape", () => {
    setup({}, { presets: BUILT_IN_PRESETS, onApplyPreset: vi.fn(), onSavePreset: vi.fn() });
    fireEvent.click(screen.getByRole("button", { name: "Save current as…" }));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByLabelText("Preset name")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Save current as…" }));
    fireEvent.keyDown(screen.getByLabelText("Preset name"), { key: "Escape" });
    expect(screen.queryByLabelText("Preset name")).toBeNull();
  });
});

describe("WeightPanel copy buttons", () => {
  const flush = () => act(async () => { await Promise.resolve(); });

  it("confirms a CSV copy, then goes back to normal after two seconds", async () => {
    const { onExportCsv } = setup();
    fireEvent.click(screen.getByRole("button", { name: "Copy CSV" }));
    await flush();
    expect(onExportCsv).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "Copied ✓" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Copy Markdown" })).toBeTruthy();

    act(() => { vi.advanceTimersByTime(2000); });
    expect(screen.getByRole("button", { name: "Copy CSV" })).toBeTruthy();
  });

  it("says copying is unavailable when the clipboard rejects", async () => {
    const { onExportCsv } = setup();
    onExportCsv.mockRejectedValue(new Error("no clipboard"));
    fireEvent.click(screen.getByRole("button", { name: "Copy CSV" }));
    await flush();
    expect(screen.getByRole("alert").textContent).toMatch(/Copying is not available here/);
    expect(screen.queryByText("Copied ✓")).toBeNull();
  });

  it("says copying is unavailable when the clipboard throws at once", async () => {
    const { onExportMarkdown } = setup();
    onExportMarkdown.mockImplementation(() => { throw new Error("no clipboard"); });
    fireEvent.click(screen.getByRole("button", { name: "Copy Markdown" }));
    await flush();
    expect(screen.getByRole("alert")).toBeTruthy();
  });

  it("drops the failure notice after a later copy works", async () => {
    const { onExportCsv } = setup();
    onExportCsv.mockRejectedValueOnce(new Error("no clipboard"));
    fireEvent.click(screen.getByRole("button", { name: "Copy CSV" }));
    await flush();
    expect(screen.getByRole("alert")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Copy CSV" }));
    await flush();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByRole("button", { name: "Copied ✓" })).toBeTruthy();
  });
});
