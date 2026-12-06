// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ListingNote, NoteDraft } from "../../domain/notes";
import { createMemoryUserStateStore } from "../userState/store";
import { recordWrite, UserStateProvider } from "../userState/UserStateContext";
import { NoteEditor } from "./NoteEditor";

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const note = (over: Partial<ListingNote> = {}): ListingNote => ({
  text: "Landlord is friendly",
  viewingAt: null,
  updatedAt: "2026-12-01T03:00:00.000Z",
  ...over,
});

const notesBox = () => screen.getByLabelText(/My notes/) as HTMLTextAreaElement;
const viewingBox = () => screen.getByLabelText(/Viewing/) as HTMLInputElement;
const type = (value: string) => fireEvent.change(notesBox(), { target: { value } });
const wait = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });

describe("NoteEditor typing and saving", () => {
  it("shows the saved note text", () => {
    render(<NoteEditor note={note()} onSave={vi.fn()} />);
    expect(notesBox().value).toBe("Landlord is friendly");
  });

  it("does not save before the typing pause is over", () => {
    const onSave = vi.fn();
    render(<NoteEditor note={note()} onSave={onSave} />);
    type("Landlord is friendly, pets ok");
    wait(499);
    expect(onSave).not.toHaveBeenCalled();
  });

  it("saves once after typing stops", () => {
    const onSave = vi.fn();
    render(<NoteEditor note={note()} onSave={onSave} />);
    type("Landlord is friendly, pets ok");
    wait(500);
    expect(onSave).toHaveBeenCalledTimes(1);
    expect(onSave).toHaveBeenCalledWith({ text: "Landlord is friendly, pets ok", viewingAt: null } satisfies NoteDraft);
    wait(5000);
    expect(onSave).toHaveBeenCalledTimes(1);
  });

  it("keeps waiting while the user keeps typing, then saves the last text only", () => {
    const onSave = vi.fn();
    render(<NoteEditor note={undefined} onSave={onSave} />);
    type("a");
    wait(400);
    type("ab");
    wait(400);
    type("abc");
    wait(400);
    expect(onSave).not.toHaveBeenCalled();
    wait(100);
    expect(onSave).toHaveBeenCalledTimes(1);
    expect(onSave).toHaveBeenCalledWith({ text: "abc", viewingAt: null });
  });

  it("saves when the field loses focus, without waiting", () => {
    const onSave = vi.fn();
    render(<NoteEditor note={undefined} onSave={onSave} />);
    type("Call back Monday");
    fireEvent.blur(notesBox());
    expect(onSave).toHaveBeenCalledWith({ text: "Call back Monday", viewingAt: null });
    wait(1000);
    expect(onSave).toHaveBeenCalledTimes(1);
  });

  it("does not save when nothing changed", () => {
    const onSave = vi.fn();
    render(<NoteEditor note={note()} onSave={onSave} />);
    fireEvent.blur(notesBox());
    wait(2000);
    type("changed");
    type("Landlord is friendly");
    wait(2000);
    expect(onSave).not.toHaveBeenCalled();
  });

  it("saves an emptied note as empty text", () => {
    const onSave = vi.fn();
    render(<NoteEditor note={note()} onSave={onSave} />);
    type("");
    wait(500);
    expect(onSave).toHaveBeenCalledWith({ text: "", viewingAt: null });
  });

  it("keeps a draft when the editor closes mid-sentence", () => {
    const onSave = vi.fn();
    const { unmount } = render(<NoteEditor note={undefined} onSave={onSave} />);
    type("half a thought");
    unmount();
    expect(onSave).toHaveBeenCalledWith({ text: "half a thought", viewingAt: null });
  });

  it("keeps a draft when the tab is hidden", () => {
    const onSave = vi.fn();
    render(<NoteEditor note={undefined} onSave={onSave} />);
    type("before switching tabs");
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    document.dispatchEvent(new Event("visibilitychange"));
    expect(onSave).toHaveBeenCalledWith({ text: "before switching tabs", viewingAt: null });
    visibility.mockRestore();
  });

  it("keeps a draft when the page is closed", () => {
    const onSave = vi.fn();
    render(<NoteEditor note={undefined} onSave={onSave} />);
    type("closing the page");
    window.dispatchEvent(new Event("pagehide"));
    expect(onSave).toHaveBeenCalledWith({ text: "closing the page", viewingAt: null });
  });
});

describe("NoteEditor viewing", () => {
  it("saves a booked viewing at once, with the text typed so far", () => {
    const onSave = vi.fn();
    render(<NoteEditor note={note()} onSave={onSave} />);
    fireEvent.change(viewingBox(), { target: { value: "2026-12-20T10:30" } });
    expect(onSave).toHaveBeenCalledWith({ text: "Landlord is friendly", viewingAt: "2026-12-20T10:30" });
    expect(screen.getByText(/Sun 20 Dec 10:30/)).toBeTruthy();
  });

  it("clears a booked viewing and keeps the text", () => {
    const onSave = vi.fn();
    render(<NoteEditor note={note({ viewingAt: "2026-12-20T10:30" })} onSave={onSave} />);
    expect(viewingBox().value).toBe("2026-12-20T10:30");
    fireEvent.click(screen.getByRole("button", { name: "clear" }));
    expect(onSave).toHaveBeenCalledWith({ text: "Landlord is friendly", viewingAt: null });
    expect(viewingBox().value).toBe("");
    expect(screen.queryByRole("button", { name: "clear" })).toBeNull();
  });

  it("offers no clear button when no viewing is booked", () => {
    render(<NoteEditor note={note()} onSave={vi.fn()} />);
    expect(screen.queryByRole("button", { name: "clear" })).toBeNull();
  });

  it("treats an emptied date box as no viewing", () => {
    const onSave = vi.fn();
    render(<NoteEditor note={note({ viewingAt: "2026-12-20T10:30" })} onSave={onSave} />);
    fireEvent.change(viewingBox(), { target: { value: "" } });
    expect(onSave).toHaveBeenCalledWith({ text: "Landlord is friendly", viewingAt: null });
  });
});

describe("NoteEditor saved date", () => {
  it("shows no date for a home without a note", () => {
    render(<NoteEditor note={undefined} onSave={vi.fn()} />);
    expect(screen.queryByText(/^saved /)).toBeNull();
  });

  it("shows the Japan date of a timestamp earlier in the UTC day", () => {
    render(<NoteEditor note={note({ updatedAt: "2026-12-01T03:00:00.000Z" })} onSave={vi.fn()} />);
    expect(screen.getByText("saved 2026-12-01")).toBeTruthy();
  });

  it("shows the next day for a timestamp between 15:00 and 23:59 UTC", () => {
    render(<NoteEditor note={note({ updatedAt: "2026-12-01T15:00:00.000Z" })} onSave={vi.fn()} />);
    expect(screen.getByText("saved 2026-12-02")).toBeTruthy();
    cleanup();
    render(<NoteEditor note={note({ updatedAt: "2026-12-01T23:59:00.000Z" })} onSave={vi.fn()} />);
    expect(screen.getByText("saved 2026-12-02")).toBeTruthy();
  });

  it("still shows the same day one minute before 15:00 UTC", () => {
    render(<NoteEditor note={note({ updatedAt: "2026-12-01T14:59:00.000Z" })} onSave={vi.fn()} />);
    expect(screen.getByText("saved 2026-12-01")).toBeTruthy();
  });

  it("rolls over a month end in Japan time", () => {
    render(<NoteEditor note={note({ updatedAt: "2026-12-31T20:00:00.000Z" })} onSave={vi.fn()} />);
    expect(screen.getByText("saved 2027-01-01")).toBeTruthy();
  });
});

describe("NoteEditor when the store cannot keep the write", () => {
  it("says the note was not saved, and goes back once a write is kept", () => {
    const store = createMemoryUserStateStore();
    const onSave = vi.fn((draft: NoteDraft) => recordWrite(store, "notes", draft.text !== "fails"));
    render(
      <UserStateProvider store={store}>
        <NoteEditor note={note()} onSave={onSave} />
      </UserStateProvider>,
    );
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByText(/^saved /)).toBeTruthy();

    type("fails");
    wait(500);
    expect(screen.getByRole("alert").textContent).toMatch(/not saved/);
    expect(screen.queryByText(/^saved /)).toBeNull();

    type("works");
    wait(500);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByText(/^saved /)).toBeTruthy();
  });
});

describe("NoteEditor following a note saved elsewhere", () => {
  it("shows a changed note when nothing is being typed", () => {
    const { rerender } = render(<NoteEditor note={note()} onSave={vi.fn()} />);
    rerender(<NoteEditor note={note({ text: "Edited in another row", viewingAt: "2026-12-22T09:00" })} onSave={vi.fn()} />);
    expect(notesBox().value).toBe("Edited in another row");
    expect(viewingBox().value).toBe("2026-12-22T09:00");
  });

  it("does not replace what is being typed", () => {
    const onSave = vi.fn();
    const { rerender } = render(<NoteEditor note={note()} onSave={onSave} />);
    type("my unsaved words");
    rerender(<NoteEditor note={note({ text: "Edited elsewhere" })} onSave={onSave} />);
    expect(notesBox().value).toBe("my unsaved words");
  });

  it("does not echo a note it only received back to the store", () => {
    const onSave = vi.fn();
    const { rerender } = render(<NoteEditor note={note()} onSave={onSave} />);
    rerender(<NoteEditor note={note({ text: "Edited elsewhere" })} onSave={onSave} />);
    wait(2000);
    expect(onSave).not.toHaveBeenCalled();
  });
});
