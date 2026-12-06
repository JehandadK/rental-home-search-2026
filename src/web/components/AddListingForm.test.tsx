// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildPlaceCatalog } from "../../domain/places";
import { geocodeAddress, type GeocodeOutcome } from "../../integrations/geocode";
import { AddListingForm } from "./AddListingForm";

vi.mock("../../integrations/geocode", () => ({ geocodeAddress: vi.fn() }));
const geocode = vi.mocked(geocodeAddress);

const catalog = buildPlaceCatalog([
  { id: "st1", category: "station", name: "Soka Station", lat: 35.8255, lon: 139.8045 },
]);

beforeEach(() => geocode.mockReset());
afterEach(cleanup);

const field = (label: string) => screen.getByLabelText(label) as HTMLInputElement;
const fill = (label: string, value: string) => fireEvent.change(field(label), { target: { value } });
const submit = () => fireEvent.click(screen.getByRole("button", { name: /Add & score/ }));

function setup() {
  const onAdd = vi.fn();
  render(<AddListingForm catalog={catalog} onAdd={onAdd} />);
  return onAdd;
}

describe("AddListingForm with coordinates", () => {
  it("adds a scored listing without asking the geocoder", async () => {
    const onAdd = setup();
    fill("Name", "メゾン草加 301");
    fill("Rent (¥/mo)", "85000");
    fill("Layout", "2LDK");
    fill("Size (㎡)", "45.5");
    fill("Built (year)", "2010");
    fill("Stn walk (min)", "8");
    fill("Address", "埼玉県草加市氷川町1");
    fill("Lat (optional)", "35.83");
    fill("Lon (optional)", "139.8");
    submit();

    await waitFor(() => expect(onAdd).toHaveBeenCalledTimes(1));
    expect(geocode).not.toHaveBeenCalled();
    const added = onAdd.mock.calls[0][0];
    expect(added).toMatchObject({
      name: "メゾン草加 301",
      address: "埼玉県草加市氷川町1",
      rent: 85000,
      layout: "2LDK",
      sizeM2: 45.5,
      builtYear: 2010,
      stationWalkMin: 8,
      source: "manual",
      url: null,
      geocoded: true,
      lat: 35.83,
      lon: 139.8,
    });
    // Enriched like a scraped listing: the nearest station is measured.
    expect(added.station?.name).toBe("Soka Station");
    expect(await screen.findByText("Added ✓ (manual coordinates)")).toBeTruthy();
  });

  it("clears the form after adding", async () => {
    setup();
    fill("Name", "Somewhere");
    fill("Rent (¥/mo)", "70000");
    fill("Lat (optional)", "35.8");
    fill("Lon (optional)", "139.8");
    submit();
    await screen.findByText(/Added/);
    expect(field("Name").value).toBe("");
    expect(field("Rent (¥/mo)").value).toBe("");
    expect(field("Lat (optional)").value).toBe("");
  });

  it("stores the optional fields left blank as unknown", async () => {
    const onAdd = setup();
    fill("Name", "Bare minimum");
    fill("Rent (¥/mo)", "60000");
    fill("Lat (optional)", "35.8");
    fill("Lon (optional)", "139.8");
    submit();
    await waitFor(() => expect(onAdd).toHaveBeenCalled());
    expect(onAdd.mock.calls[0][0]).toMatchObject({
      layout: null,
      sizeM2: null,
      builtYear: null,
      stationWalkMin: null,
      address: "",
    });
  });

  it("accepts coordinates of 0 as given", async () => {
    const onAdd = setup();
    fill("Name", "Null island");
    fill("Rent (¥/mo)", "60000");
    fill("Lat (optional)", "0");
    fill("Lon (optional)", "0");
    submit();
    await waitFor(() => expect(onAdd).toHaveBeenCalled());
    expect(geocode).not.toHaveBeenCalled();
    expect(onAdd.mock.calls[0][0]).toMatchObject({ lat: 0, lon: 0 });
  });

  it("trims the name and address", async () => {
    const onAdd = setup();
    fill("Name", "  Padded  ");
    fill("Rent (¥/mo)", "60000");
    fill("Address", "  埼玉県草加市  ");
    fill("Lat (optional)", "35.8");
    fill("Lon (optional)", "139.8");
    submit();
    await waitFor(() => expect(onAdd).toHaveBeenCalled());
    expect(onAdd.mock.calls[0][0]).toMatchObject({ name: "Padded", address: "埼玉県草加市" });
  });
});

describe("AddListingForm with an address", () => {
  const found: GeocodeOutcome = { lat: 35.8301, lon: 139.8002, matched: "埼玉県草加市氷川町" };

  it("geocodes the address and uses what the geocoder matched", async () => {
    geocode.mockResolvedValue(found);
    const onAdd = setup();
    fill("Name", "Hikawa home");
    fill("Rent (¥/mo)", "90000");
    fill("Address", "埼玉県草加市氷川町1");
    submit();

    await waitFor(() => expect(onAdd).toHaveBeenCalledTimes(1));
    expect(geocode).toHaveBeenCalledWith("埼玉県草加市氷川町1");
    expect(onAdd.mock.calls[0][0]).toMatchObject({ lat: 35.8301, lon: 139.8002, geocodeMatched: "埼玉県草加市氷川町" });
    expect(await screen.findByText("Added ✓ (埼玉県草加市氷川町)")).toBeTruthy();
  });

  it("geocodes when only one of lat and lon is given", async () => {
    geocode.mockResolvedValue(found);
    const onAdd = setup();
    fill("Name", "Half coordinates");
    fill("Rent (¥/mo)", "90000");
    fill("Address", "埼玉県草加市氷川町1");
    fill("Lat (optional)", "35.9");
    submit();
    await waitFor(() => expect(onAdd).toHaveBeenCalled());
    expect(onAdd.mock.calls[0][0]).toMatchObject({ lat: 35.8301, lon: 139.8002 });
  });

  it("shows a busy state and blocks a second submit while geocoding", async () => {
    let finish!: (value: GeocodeOutcome) => void;
    geocode.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    const onAdd = setup();
    fill("Name", "Slow");
    fill("Rent (¥/mo)", "90000");
    fill("Address", "埼玉県草加市");
    submit();

    expect(screen.getByText("Geocoding…")).toBeTruthy();
    expect((screen.getByRole("button", { name: /Add & score/ }) as HTMLButtonElement).disabled).toBe(true);

    await act(async () => finish(found));
    expect(onAdd).toHaveBeenCalledTimes(1);
    expect((screen.getByRole("button", { name: /Add & score/ }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("says when the address is not found, and keeps what was typed", async () => {
    geocode.mockResolvedValue(null);
    const onAdd = setup();
    fill("Name", "Nowhere");
    fill("Rent (¥/mo)", "90000");
    fill("Address", "存在しない住所");
    submit();
    expect((await screen.findByText(/Address not found/)).textContent).toMatch(/lat\/lon/);
    expect(onAdd).not.toHaveBeenCalled();
    expect(field("Address").value).toBe("存在しない住所");
    expect(field("Name").value).toBe("Nowhere");
  });

  it("says when geocoding failed, and keeps what was typed", async () => {
    geocode.mockImplementationOnce(() => { throw new Error("offline"); });
    const onAdd = setup();
    fill("Name", "Offline");
    fill("Rent (¥/mo)", "90000");
    fill("Address", "埼玉県草加市");
    submit();
    expect(await screen.findByText(/Geocoding failed/)).toBeTruthy();
    expect(onAdd).not.toHaveBeenCalled();
    expect(field("Name").value).toBe("Offline");
  });

  it("can be retried after a failure", async () => {
    geocode.mockImplementationOnce(async () => { throw new Error("offline"); }).mockResolvedValueOnce(found);
    const onAdd = setup();
    fill("Name", "Retry");
    fill("Rent (¥/mo)", "90000");
    fill("Address", "埼玉県草加市");
    submit();
    await screen.findByText(/Geocoding failed/);
    submit();
    await screen.findByText(/Added/);
    expect(onAdd).toHaveBeenCalledTimes(1);
  });
});

describe("AddListingForm validation", () => {
  it("asks for an address or coordinates when neither is given", async () => {
    const onAdd = setup();
    fill("Name", "No location");
    fill("Rent (¥/mo)", "90000");
    submit();
    expect(await screen.findByText("Enter an address or lat/lon.")).toBeTruthy();
    expect(geocode).not.toHaveBeenCalled();
    expect(onAdd).not.toHaveBeenCalled();
  });

  it("marks name and rent as required, and does not submit without them", () => {
    const onAdd = setup();
    expect(field("Name").required).toBe(true);
    expect(field("Rent (¥/mo)").required).toBe(true);
    expect(field("Address").required).toBe(false);

    fill("Lat (optional)", "35.8");
    fill("Lon (optional)", "139.8");
    submit();
    expect(onAdd).not.toHaveBeenCalled();
    expect(geocode).not.toHaveBeenCalled();
  });
});
